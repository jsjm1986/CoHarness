/** Stage a retired attachment under Gateway ownership before discarding its verified bytes. */
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, parse, relative, sep } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { withDocumentDirectoryMoveRoots } from '@deepseek-ai/dsh-userdoc-local'
import { z } from 'zod'
import { privateDirectoryState, syncStateDirectory, tightenPrivateFileAcl } from './node-private-file.ts'
import { archiveDirectoryIdentity, archiveFileVersionMatches, confirmNodeArchiveFile, locateArchiveFile, readArchiveFileEvidence,
  type ArchiveFileLocation, type NodeArchiveFileProof, type PendingNodeArchiveFile } from './node-archive-file-proof.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const receiptSchema = z.strictObject({
  state: z.enum(['prepared', 'deleting', 'retained']),
  source: z.strictObject({ path: z.string(), parent: z.string(), workspace: z.string().optional() }),
  file: z.strictObject({ object: z.string(), changed: z.string(), bytes: z.string(), digest }),
  root: z.string().nullable(),
})
type StagingReceipt = z.infer<typeof receiptSchema>

/** Run only the final unlink while the database excludes reference writers. */
export type ArchiveDiscardGuard = (discard: () => Promise<void>) => Promise<boolean>

/** A deletion verdict keeps its verified bytes until the caller acknowledges the committed claim. */
export type ArchiveFileCleanup =
  | { readonly status: 'deleted' | 'missing' | 'retained'; readonly acknowledge?: (guard?: ArchiveDiscardGuard) => Promise<void> }
  | { readonly status: 'deferred' | 'quarantined'; readonly error: string }

interface Slot {
  readonly root: string
  readonly receipt: string
  readonly guard: string
  readonly cargo: string
}

async function optional<T>(operation: Promise<T>): Promise<T | undefined> {
  try { return await operation } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function privateStageRoot(stateRoot: string): Promise<string> {
  const parent = await realpath(stateRoot)
  if (await privateDirectoryState(parent, await lstat(parent)) !== 'private') {
    throw new Error('Archive staging requires a Gateway-private state directory.')
  }
  const root = join(parent, 'archive-file-staging')
  const created = await mkdir(root, { mode: 0o700 }).then(() => true).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  })
  if (created) {
    await tightenPrivateFileAcl(root)
    await syncStateDirectory(parent)
  }
  if (await realpath(root) !== root || await privateDirectoryState(root, await lstat(root)) !== 'private') {
    throw new Error('Archive staging is unavailable or not Gateway-private.')
  }
  return root
}

async function cargoPresent(slot: Slot): Promise<boolean> {
  const cargo = await optional(lstat(slot.cargo, { bigint: true }))
  if (!cargo) return false
  const guard = await optional(lstat(slot.guard, { bigint: true }))
  return !guard || guard.dev !== cargo.dev || guard.ino !== cargo.ino
}

async function preparePlaceholder(slot: Slot): Promise<void> {
  const guard = await optional(lstat(slot.guard))
  if (guard === undefined) {
    const file = await open(slot.guard, 'wx', 0o600)
    await file.close()
  }
  // A directory substituted for the leaf cannot replace a regular file.
  if (await optional(lstat(slot.cargo)) === undefined) await link(slot.guard, slot.cargo)
  await syncStateDirectory(slot.root)
}

async function checkParent(source: ArchiveFileLocation, workspace: string | null): Promise<void> {
  const actual = await locateArchiveFile(source.path, workspace ?? undefined)
  if (actual.parent !== source.parent || actual.workspace !== source.workspace) {
    throw new Error('Archive attachment directory changed before the move.')
  }
}

async function restore(slot: Slot, receipt: StagingReceipt): Promise<void> {
  const { source, root } = receipt
  await withDocumentDirectoryMoveRoots({ path: slot.root }, slot.cargo, { path: parse(source.path).root }, source.path, async move => {
    await checkParent(source, root)
    await move.rename()
  })
}

async function save(slot: Slot, receipt: StagingReceipt): Promise<void> {
  const temporary = `${slot.receipt}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(receipt), { mode: 0o600, flag: 'wx', flush: true })
    await rename(temporary, slot.receipt)
    await syncStateDirectory(slot.root)
  } finally { await optional(unlink(temporary)) }
}

/** File-side recovery receipts for the shared and node-local PostgreSQL cleanup queues. */
export class ArchiveFileStaging {
  constructor(private readonly stateRoot: string) {}

  /**
   * Inspect or resume the exact claimed attachment. The caller holds the database claim through the attempt.
   * @param scope - organization, node and queue schema of the claimant.
   * @param row - the durable task for this path.
   * @param referenced - current database references require keeping the attachment.
   * @param project - when applicable, the current workspace and its pre-read evidence.
   * @param canDiscard - recheck the retained database transaction and references before deleting staged bytes.
   * @param progress - check the retained transactions while reading the original or staged file.
   * @param awaitingAcknowledgement - the queue committed its verdict, so an absent receipt means no work remains.
   * @returns the verdict and a callback to finish staged work only after the claim commits.
   */
  async clean(scope: string, row: PendingNodeArchiveFile, referenced: boolean,
    project: { root: string; proof: NodeArchiveFileProof | undefined } | undefined,
    canDiscard: () => Promise<boolean>, progress?: () => Promise<void> | undefined,
    awaitingAcknowledgement = false): Promise<ArchiveFileCleanup> {
    const expectedDigest = row.expected_sha256
    const expectedBytes = row.expected_bytes
    if (expectedDigest == null || expectedBytes == null) {
      return { status: 'quarantined', error: 'Archive cleanup requires the attachment digest and byte length recorded before purge.' }
    }
    try {
      const root = await privateStageRoot(this.stateRoot)
      const key = createHash('sha256').update(JSON.stringify([scope, row.id, row.archive_id, row.local_path])).digest('hex')
      const slot = { root, receipt: join(root, `${key}.json`), guard: join(root, `${key}.guard`), cargo: join(root, `${key}.attachment`) }
      return await withFileLock(slot.receipt, async () => {
        const recorded = await optional(readFile(slot.receipt, 'utf8'))
        if (recorded !== undefined) {
          let parsed: unknown
          try { parsed = JSON.parse(recorded) } catch (error) {
            if (!(error instanceof SyntaxError)) throw error
            return { status: 'quarantined', error: 'Archive staging receipt is not valid JSON. The attachment is held for review.' }
          }
          const receipt = receiptSchema.safeParse(parsed)
          if (!receipt.success) return { status: 'quarantined', error: 'Archive staging receipt has an unsupported format. The attachment is held for review.' }
          return this.resume(slot, receipt.data, row, referenced, project?.root, canDiscard, progress)
        }
        if (awaitingAcknowledgement) return { status: 'missing' }
        if (referenced) return { status: 'retained' }
        const source = await locateArchiveFile(row.local_path, project?.root)
        const fromStage = relative(root, source.path)
        if (!isAbsolute(fromStage) && fromStage !== '..' && !fromStage.startsWith(`..${sep}`)) {
          throw new Error('Archive cleanup cannot claim a private staging entry.')
        }
        if (project !== undefined) {
          const confirmed = await confirmNodeArchiveFile(project.proof, row, project.root)
          if (confirmed === 'missing') return { status: 'missing' }
          if (confirmed !== 'match') throw new Error('Archive file identity requires verification.')
        }
        const file = project?.proof?.file ?? await readArchiveFileEvidence(source.path, progress)
        if (file === null) return { status: 'missing' }
        if (expectedDigest !== file.digest || expectedBytes !== file.bytes) {
          throw new Error('Archive attachment does not match the recorded bytes.')
        }
        if (source.parent.split('/')[0] !== String((await lstat(root, { bigint: true })).dev)) {
          throw new Error('Archive cleanup needs Gateway-private staging on the attachment filesystem.')
        }
        const receipt: StagingReceipt = { state: 'prepared', source, file, root: project?.root ?? null }
        await save(slot, receipt)
        return await this.resume(slot, receipt, row, false, project?.root, canDiscard, progress)
      })
    } catch (error) {
      return { status: 'deferred', error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async resume(slot: Slot, receipt: StagingReceipt, row: PendingNodeArchiveFile, referenced: boolean,
    root: string | undefined, canDiscard: () => Promise<boolean>, progress?: () => Promise<void> | undefined): Promise<ArchiveFileCleanup> {
    if (receipt.root !== (root ?? null) || (row.expected_sha256 != null && row.expected_sha256 !== receipt.file.digest)
        || (row.expected_bytes != null && row.expected_bytes !== receipt.file.bytes)) {
      throw new Error('Archive staging receipt no longer belongs to this attachment.')
    }
    const finish = async (status: 'deleted' | 'retained'): Promise<ArchiveFileCleanup> => {
      if (await cargoPresent(slot)) throw new Error('Archive staging still holds an attachment.')
      await optional(unlink(slot.cargo))
      await optional(unlink(slot.guard))
      await syncStateDirectory(slot.root)
      if (status === 'retained' && receipt.state !== 'retained') await save(slot, { ...receipt, state: 'retained' })
      return { status, acknowledge: async () => {
        await withFileLock(slot.receipt, async () => {
          if (await cargoPresent(slot)) throw new Error('Archive staging still holds an attachment.')
          await optional(unlink(slot.receipt))
          await syncStateDirectory(slot.root)
        })
      } }
    }
    if (receipt.state === 'retained') return finish('retained')
    const staged = await cargoPresent(slot)
    if (referenced) {
      if (staged) await restore(slot, receipt)
      else if (receipt.state === 'deleting' && await optional(lstat(receipt.source.path)) === undefined) {
        throw new Error('A reference appeared after the retired attachment was removed.')
      }
      return finish('retained')
    }
    if (!staged) {
      if (receipt.state === 'deleting') return finish('deleted')
      const { source, file } = receipt
      await preparePlaceholder(slot)
      const moved = await withDocumentDirectoryMoveRoots({ path: parse(source.path).root }, source.path, { path: slot.root }, slot.cargo, async move => {
        await checkParent(source, receipt.root)
        if (!await archiveFileVersionMatches(source.path, file)) return false
        await move.replaceFile()
        return true
      })
      if (!moved) return { status: 'quarantined', error: 'Archive attachment changed before staging.' }
    }
    const file = await readArchiveFileEvidence(slot.cargo, progress).catch((error: unknown) => {
      // A nonregular entry can result from a change while the move was in flight. Leave it available for restoration.
      if (error instanceof Error && error.message === 'Archive cleanup requires a regular file with an identity.') return null
      throw error
    })
    if (file?.object !== receipt.file.object || file.digest !== receipt.file.digest) {
      await restore(slot, receipt)
      throw new Error('The staged entry changed and was restored without replacement.')
    }
    if (!await canDiscard()) {
      await restore(slot, receipt)
      return finish('retained')
    }
    const deleting = { ...receipt, state: 'deleting' as const }
    if (receipt.state === 'prepared') await save(slot, deleting)
    if (!await archiveFileVersionMatches(slot.cargo, file)) throw new Error('The staged attachment changed before deletion.')
    return { status: 'deleted', acknowledge: async guard => {
      await withFileLock(slot.receipt, async () => {
        const recorded = await optional(readFile(slot.receipt, 'utf8'))
        if (recorded === undefined) return
        if (recorded !== JSON.stringify(deleting)) throw new Error('Archive staging receipt changed before acknowledgement.')
        const discard = async () => {
          if (!await archiveFileVersionMatches(slot.cargo, file)) throw new Error('The staged attachment changed before deletion.')
          await unlink(slot.cargo)
        }
        if (await cargoPresent(slot)) {
          if (guard) {
            if (!await guard(discard)) await restore(slot, receipt)
          } else if (await canDiscard()) await discard()
          else await restore(slot, receipt)
        }
        await optional(unlink(slot.guard))
        await syncStateDirectory(slot.root)
        await optional(unlink(slot.receipt))
        await syncStateDirectory(slot.root)
      })
    } }
  }
}
