/** Durable DeepSeek attachment-to-file-id index. @module dsh-llm-deepseek/upload-index */

import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { mkdir, open, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId, ImageVariantId as ImageVariantIdType } from '@deepseek-ai/dsh-attachment/types'
import type { DeepSeekFileId as DeepSeekFileIdType, DeepSeekFileScope as DeepSeekFileScopeType } from './file-id.ts'

/** One durable remote upload mapping. Unix times are milliseconds. */
export interface DeepSeekUploadRecord {
  scope: DeepSeekFileScopeType
  /** Provider-independent normalized attachment from which the uploaded request version was derived. */
  attachmentId: AttachmentId
  /** Complete request transformation identity, including route budgets and encoder parameters. */
  variantId: ImageVariantIdType
  fileId: DeepSeekFileIdType
  bytes: number
  createdAt: number
  expiresAt: number
}

interface StoredIndex {
  formatVersion: 3
  records: DeepSeekUploadRecord[]
}

interface ParsedIndex {
  records: DeepSeekUploadRecord[]
  byKey: ReadonlyMap<string, DeepSeekUploadRecord>
}

class InvalidUploadIndexError extends Error {}

/** Candidate commit outcome when another process already published a reusable upload. */
export interface UploadIndexCommit {
  record: DeepSeekUploadRecord
  accepted: boolean
}

/**
 * Derive a non-secret stable index namespace without persisting or logging authentication headers.
 * @param baseURL - normalized provider endpoint namespace.
 * @param credentials - serialized authentication headers used only as hash input.
 * @returns branded SHA-256 namespace digest.
 */
export function deepSeekFileScope(baseURL: string, credentials: string): DeepSeekFileScopeType {
  const digest = createHash('sha256')
    .update(baseURL.replace(/\/+$/u, ''))
    .update('\0')
    .update(credentials)
    .digest('hex')
  return brandString<DeepSeekFileScopeType>(digest)
}

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

function parseRecord(value: unknown): DeepSeekUploadRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidUploadIndexError('llm-deepseek: upload index contains a non-object record')
  }
  const record = value as Record<string, unknown>
  if (typeof record.scope !== 'string' || !/^[0-9a-f]{64}$/u.test(record.scope)
    || typeof record.attachmentId !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(record.attachmentId)
    || typeof record.variantId !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(record.variantId)
    || typeof record.fileId !== 'string' || record.fileId.length === 0
    || !Number.isSafeInteger(record.bytes) || (record.bytes as number) < 0
    || !Number.isSafeInteger(record.createdAt) || (record.createdAt as number) < 0
    || !Number.isSafeInteger(record.expiresAt) || (record.expiresAt as number) < 0) {
    throw new InvalidUploadIndexError('llm-deepseek: upload index contains an invalid record')
  }
  return {
    scope: brandString<DeepSeekFileScopeType>(record.scope),
    attachmentId: record.attachmentId as AttachmentId,
    variantId: brandString<ImageVariantIdType>(record.variantId),
    fileId: brandString<DeepSeekFileIdType>(record.fileId),
    bytes: record.bytes as number,
    createdAt: record.createdAt as number,
    expiresAt: record.expiresAt as number,
  }
}

function mappingKey(scope: DeepSeekFileScopeType, variantId: ImageVariantIdType): string {
  return `${scope}\0${variantId}`
}

function parseIndex(text: string): ParsedIndex {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error: unknown) {
    throw new InvalidUploadIndexError('llm-deepseek: upload index is not valid JSON', { cause: error })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidUploadIndexError('llm-deepseek: upload index is not an object')
  }
  const index = value as { formatVersion?: unknown; records?: unknown }
  if (index.formatVersion !== 3 || !Array.isArray(index.records)) {
    throw new InvalidUploadIndexError('llm-deepseek: unsupported upload index format')
  }
  const records = index.records.map(parseRecord)
  const byKey = new Map<string, DeepSeekUploadRecord>()
  for (const record of records) {
    const key = mappingKey(record.scope, record.variantId)
    if (byKey.has(key)) throw new InvalidUploadIndexError('llm-deepseek: upload index contains duplicate mappings')
    byKey.set(key, record)
  }
  return { records, byKey }
}

function reusable(record: DeepSeekUploadRecord, now: number, refreshMarginMs: number): boolean {
  return record.expiresAt - now > refreshMarginMs
}

/** One multi-image resolution shares a read only while the opened index has the same revision. */
export class UploadIndexReads {
  private latest?: { revision: string; contents: Promise<ParsedIndex> }

  /**
   * Open for each lookup so replacement, removal and access failures remain visible to queued images.
   * @param path - index shared by the workers in this attempt.
   * @param signal - cancels this worker's wait and any physical read it starts.
   * @returns all validated mappings for the opened revision.
   */
  async load(path: string, signal: AbortSignal): Promise<ParsedIndex> {
    // Stat and read the same handle. A rename between separate path operations could associate bytes with the wrong revision.
    await using file = await open(path, 'r')
    const { dev, ino, size, mtimeNs, ctimeNs } = await file.stat({ bigint: true })
    signal.throwIfAborted()
    const revision = [dev, ino, size, mtimeNs, ctimeNs].join(':')
    if (ino !== 0n && this.latest?.revision === revision) {
      // The first worker to finish stat may have a later deadline than a waiter.
      const cancelled = Promise.withResolvers<never>()
      using _listener = addAbortListener(signal, () => { cancelled.reject(signal.reason) })
      return await Promise.race([this.latest.contents, cancelled.promise])
    }
    const contents = readFile(file, { encoding: 'utf8', signal }).then(parseIndex)
    this.latest = { revision, contents }
    return await contents
  }
}

/** Atomic local index shared by every DeepSeek session in this DSH home. */
export class DeepSeekUploadIndex {
  /** Absolute owner-private JSON index path. */
  readonly path: string

  /**
   * @param path - explicit test path; omission uses `DSH_HOME/llm-deepseek/files-v3.json`.
   */
  constructor(path = join(resolveDshHome(), 'llm-deepseek', 'files-v3.json')) {
    this.path = path
  }

  private async load(signal?: AbortSignal, reads?: UploadIndexReads): Promise<ParsedIndex> {
    try {
      if (reads !== undefined && signal !== undefined) return await reads.load(this.path, signal)
      return parseIndex(await readFile(this.path, { encoding: 'utf8', signal }))
    } catch (error: unknown) {
      if (absent(error) || error instanceof InvalidUploadIndexError) {
        return { records: [], byKey: new Map() }
      }
      throw error
    }
  }

  private async save(index: StoredIndex): Promise<void> {
    await writeFileAtomic(this.path, `${JSON.stringify(index, undefined, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
    })
  }

  /**
   * Read one reusable mapping.
   * @param scope - endpoint/API-key namespace.
   * @param variantId - complete request-image transformation identity.
   * @param now - current Unix time in milliseconds.
   * @param refreshMarginMs - remaining lifetime below which a mapping is not reused.
   * @param signal - cancellation of the index read.
   * @param reads - shares reads within one multi-image attempt when supplied with a signal. Otherwise reads independently.
   * @returns the mapping when it has enough lifetime remaining.
   */
  async get(
    scope: DeepSeekFileScopeType,
    variantId: ImageVariantIdType,
    now: number,
    refreshMarginMs: number,
    signal?: AbortSignal,
    reads?: UploadIndexReads,
  ): Promise<DeepSeekUploadRecord | undefined> {
    const record = (await this.load(signal, reads)).byKey.get(mappingKey(scope, variantId))
    return record !== undefined && reusable(record, now, refreshMarginMs) ? record : undefined
  }

  /**
   * Publish a completed upload unless another process already published a reusable mapping.
   * @param candidate - completed remote upload.
   * @param now - current Unix time in milliseconds.
   * @param refreshMarginMs - minimum reusable remaining lifetime.
   * @returns the winning record and whether the candidate entered the index.
   */
  async commit(
    candidate: DeepSeekUploadRecord,
    now: number,
    refreshMarginMs: number,
  ): Promise<UploadIndexCommit> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    return withFileLock(this.path, async () => {
      const index = await this.load()
      const existing = index.records.find(record => (
        record.scope === candidate.scope
        && record.variantId === candidate.variantId
        && reusable(record, now, refreshMarginMs)
      ))
      if (existing !== undefined) return { record: existing, accepted: false }
      const records = index.records.filter(record => (
        reusable(record, now, refreshMarginMs)
        && !(record.scope === candidate.scope && record.variantId === candidate.variantId)
      ))
      records.push(candidate)
      await this.save({ formatVersion: 3, records })
      return { record: candidate, accepted: true }
    })
  }

  /**
   * Remove exact mappings in one locked rewrite without deleting concurrently installed successors.
   * @param scope - endpoint/API-key namespace.
   * @param generations - exact remote generations being invalidated; pairs absent from the index are ignored.
   */
  async remove(
    scope: DeepSeekFileScopeType,
    generations: readonly Pick<DeepSeekUploadRecord, 'variantId' | 'fileId'>[],
  ): Promise<void> {
    const invalidated = new Set(generations.map(generation => `${generation.variantId}\0${generation.fileId}`))
    await this.removeWhere(scope, record => invalidated.has(`${record.variantId}\0${record.fileId}`))
  }

  /**
   * Remove every mapping that still references a confirmed remote deletion.
   * @param scope - endpoint and credential used for deletion.
   * @param fileIds - ids confirmed by the provider. An empty batch skips all index I/O.
   */
  async removeFiles(scope: DeepSeekFileScopeType, fileIds: readonly DeepSeekFileIdType[]): Promise<void> {
    if (fileIds.length === 0) return
    const deleted = new Set(fileIds)
    await this.removeWhere(scope, record => deleted.has(record.fileId))
  }

  /**
   * Remove every local mapping for one remote namespace.
   * @param scope - endpoint/API-key namespace.
   */
  async clear(scope: DeepSeekFileScopeType): Promise<void> {
    await this.removeWhere(scope, () => true)
  }

  private async removeWhere(scope: DeepSeekFileScopeType, matches: (record: DeepSeekUploadRecord) => boolean): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    await withFileLock(this.path, async () => {
      const index = await this.load()
      const records = index.records.filter(record => record.scope !== scope || !matches(record))
      if (records.length !== index.records.length) await this.save({ formatVersion: 3, records })
    })
  }
}
