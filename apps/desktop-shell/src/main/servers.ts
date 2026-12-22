/** Server registry: the shell-level list of configured CoHarness gateways. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readJsonFile, writeJsonFile } from './store.js'

/** One configured server. `id` derives from the origin and keys the storage partition. */
export interface ServerEntry {
  readonly id: string
  readonly origin: string
  readonly label: string
  readonly secure: boolean
  readonly addedAt: number
  readonly lastOpenedAt?: number
}

/** Stable partition-friendly identifier for an origin: lowercase hex, filesystem-safe. */
export function serverIdForOrigin(origin: string): string {
  return createHash('sha256').update(origin).digest('hex').slice(0, 16)
}

/** Electron session partition name for one server; persistent across restarts. */
export function partitionForServer(entry: Pick<ServerEntry, 'id'>): string {
  return `persist:svr-${entry.id}`
}

function validateEntry(value: unknown): ServerEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || typeof record.origin !== 'string' || typeof record.label !== 'string') return undefined
  if (typeof record.addedAt !== 'number') return undefined
  return {
    id: record.id,
    origin: record.origin,
    label: record.label,
    secure: record.secure !== false,
    addedAt: record.addedAt,
    ...(typeof record.lastOpenedAt === 'number' ? { lastOpenedAt: record.lastOpenedAt } : {}),
  }
}

function validateFile(value: unknown): ServerEntry[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const servers = (value as Record<string, unknown>).servers
  if (!Array.isArray(servers)) return undefined
  const entries: ServerEntry[] = []
  for (const item of servers) {
    const entry = validateEntry(item)
    if (entry === undefined) return undefined
    entries.push(entry)
  }
  return entries
}

export interface AddServerInput {
  readonly origin: string
  readonly label: string
  readonly secure: boolean
}

/**
 * The durable server list, stored at `<userData>/servers.json`.
 * Adding an existing origin is idempotent and returns the existing entry.
 */
export class ServerRegistry {
  readonly #file: string
  #entries: ServerEntry[] = []
  #loaded = false

  /** @param userDataDir - Electron userData directory. */
  constructor(userDataDir: string) {
    this.#file = join(userDataDir, 'servers.json')
  }

  async #load(): Promise<void> {
    if (this.#loaded) return
    this.#entries = await readJsonFile(this.#file, validateFile) ?? []
    this.#loaded = true
  }

  async #save(): Promise<void> {
    await writeJsonFile(this.#file, { version: 1, servers: this.#entries })
  }

  /** All configured servers in insertion order. */
  async list(): Promise<readonly ServerEntry[]> {
    await this.#load()
    return [...this.#entries]
  }

  /** Find one server by its stable id. */
  async find(id: string): Promise<ServerEntry | undefined> {
    await this.#load()
    return this.#entries.find(entry => entry.id === id)
  }

  /** Add one probed server; a repeated origin returns the existing entry unchanged. */
  async add(input: AddServerInput): Promise<{ entry: ServerEntry; existing: boolean }> {
    await this.#load()
    const id = serverIdForOrigin(input.origin)
    const existing = this.#entries.find(entry => entry.id === id)
    if (existing !== undefined) return { entry: existing, existing: true }
    const entry: ServerEntry = {
      id,
      origin: input.origin,
      label: input.label,
      secure: input.secure,
      addedAt: Date.now(),
    }
    this.#entries = [...this.#entries, entry]
    await this.#save()
    return { entry, existing: false }
  }

  /** Remove one server; returns whether it was present. */
  async remove(id: string): Promise<boolean> {
    await this.#load()
    const remaining = this.#entries.filter(entry => entry.id !== id)
    if (remaining.length === this.#entries.length) return false
    this.#entries = remaining
    await this.#save()
    return true
  }

  /** Record that a server window was opened; drives the most-recent startup target. */
  async touch(id: string): Promise<void> {
    await this.#load()
    this.#entries = this.#entries.map(entry => entry.id === id ? { ...entry, lastOpenedAt: Date.now() } : entry)
    await this.#save()
  }

  /** The most recently opened server, if any. */
  async mostRecent(): Promise<ServerEntry | undefined> {
    await this.#load()
    let best: ServerEntry | undefined
    for (const entry of this.#entries) {
      if (entry.lastOpenedAt !== undefined && (best === undefined || entry.lastOpenedAt > (best.lastOpenedAt ?? 0))) best = entry
    }
    return best
  }
}
