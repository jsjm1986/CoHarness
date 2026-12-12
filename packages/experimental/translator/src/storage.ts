/** Durable provider-independent translations through an existing Session writer. */
import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord, pluginRecordOf, SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError, type SessionHandle, type SessionHandleReadResult, type SessionPersistence, type SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { deepEqualJson, deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { TranslationIdentity, TranslationRequestRecord } from './types.ts'
import { TranslationError } from './error.ts'

/** One live Session's translation writes; failures preserve safe diagnostics or the caller's abort reason. */
export interface TranslationLog {
  /**
   * Retain one immutable request before dispatch.
   * @param data - common input and optional exact provider-owned request details.
   * @returns the request sequence used by its eventual result, after durability is verified.
   */
  request(data: TranslationRequestRecord): Promise<SessionSeq>
  /**
   * Retain a successful result before returning it to the caller.
   * @param requestSeq - this operation's durable request sequence.
   * @param text - complete validated translated text.
   */
  result(requestSeq: SessionSeq, text: string): Promise<void>
}

function required(): TranslationError {
  return new TranslationError('TRANSLATION_SESSION_REQUIRED', 'Translation requires an existing durable Session')
}

function invalid(): TranslationError {
  return new TranslationError('TRANSLATION_STORAGE_ERROR', 'Stored translation records are invalid or unavailable')
}

function failure(error: unknown, signal: AbortSignal): never {
  signal.throwIfAborted()
  if (error instanceof SessionPersistenceNotFoundError) throw required()
  if (error instanceof TranslationError) throw error
  throw invalid()
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requestData(value: unknown): TranslationRequestRecord {
  if (!object(value) || !['provider', 'text', 'sourceLanguage', 'targetLanguage', 'recipe'].every(key => typeof value[key] === 'string')
    || (value.metadata !== undefined && !object(value.metadata))) throw invalid()
  return { provider: String(value.provider), text: String(value.text), sourceLanguage: String(value.sourceLanguage),
    targetLanguage: String(value.targetLanguage), recipe: String(value.recipe),
    ...value.metadata === undefined ? {} : { metadata: value.metadata } }
}

function identityKey(identity: TranslationIdentity): string {
  return JSON.stringify([identity.provider, identity.text, identity.sourceLanguage, identity.targetLanguage, identity.recipe])
}

/** Default maximum UTF-16 code units retained for a live or most recently queried cold Session. */
export const DEFAULT_MAX_INDEX_CHARS = 2 * 1024 * 1024

/** Default event count per history slice returned to the translator. */
export const DEFAULT_INDEX_READ_EVENTS = 256

interface TranslationIndex {
  revision: SessionPersistenceRevision
  end: number
  chars: number
  /** A null entry validates a request reference without retaining another fragment's source. */
  requests: Map<SessionSeq, string | null>
  results: Map<string, string>
}

interface IndexSlot {
  readonly owner: unknown
  reading?: Promise<void>
  index?: TranslationIndex
}

function fold(index: TranslationIndex, events: readonly SessionEvent[], budget: number, wanted: string): void {
  const enforceBudget = (): void => {
    if (index.chars <= budget || index.chars === Infinity) return
    index.chars = Infinity
    for (const [seq, key] of index.requests) {
      if (key !== wanted) index.requests.set(seq, null)
    }
    for (const key of index.results.keys()) {
      if (key !== wanted) index.results.delete(key)
    }
  }
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record?.type === 'plugin:translator/request') {
      const key = identityKey(requestData(record.data))
      index.requests.set(record.seq, index.chars > budget && key !== wanted ? null : key)
      index.chars += key.length
      enforceBudget()
    }
    if (record?.type !== 'plugin:translator/result') continue
    const data = record.data
    if (!object(data) || typeof data.requestSeq !== 'number' || !Number.isSafeInteger(data.requestSeq)
      || data.requestSeq < 0 || Object.is(data.requestSeq, -0) || typeof data.text !== 'string') throw invalid()
    const key = index.requests.get(SessionSeq(data.requestSeq))
    if (key === undefined) throw invalid()
    if (key === null) continue
    index.chars += data.text.length - (index.results.get(key)?.length ?? 0)
    index.results.set(key, data.text)
    enforceBudget()
  }
  index.end += events.length
}

/** Saved results need no live Session; uncached translations use its existing writer. */
export class TranslationStorage {
  private readonly liveIndexes = new WeakMap<Session, IndexSlot>()
  private readonly unconfirmed = new WeakSet<Session>()
  private cold?: { id: SessionId; slot: IndexSlot }
  private readonly translations = new Map<string, Promise<void>>()

  /**
   * @param ctx - translator context with optional live Sessions and durable persistence.
   * @param maxIndexChars - maximum retained identity and result code units per Session.
   * @param indexReadEvents - maximum event count requested per read.
   */
  constructor(private readonly ctx: Context, private readonly maxIndexChars = DEFAULT_MAX_INDEX_CHARS,
    private readonly indexReadEvents = DEFAULT_INDEX_READ_EVENTS) {
    ctx.effect(() => async () => { await Promise.all(this.translations.values()) })
  }

  /**
   * Reuse a saved result, or retain a new translation through the live Session writer.
   * @param id - existing Session; a cache miss without a live Session rejects with
   * `TRANSLATION_SESSION_INACTIVE` before invoking `operation`.
   * @param identity - provider, exact source, languages, and recipe; identical concurrent attempts share cache admission.
   * @param signal - operation cancellation, also observed after every storage await.
   * @param operation - uncached translation using the pinned live Session.
   * @param retain - optionally include accepted writes in the caller's quiescence barrier.
   * @returns saved or newly translated text, durably retained. Operation rejection returns without
   * waiting for accepted writes; identical retries and storage disposal wait for those writes to settle.
   */
  run(id: SessionId, identity: TranslationIdentity, signal: AbortSignal,
    operation: (log: TranslationLog) => Promise<string>, retain?: (settled: Promise<void>) => void): Promise<string> {
    const persistence = this.ctx.get('sessionPersistence')
    const key = JSON.stringify([id, identityKey(identity)])
    const writes: Promise<void>[] = []
    let reader: Promise<SessionHandle> | undefined
    const close = async (): Promise<void> => {
      const opening = reader
      reader = undefined
      // A rejected open owns no handle; its error is reported by the read.
      const handle = await opening?.catch(() => undefined)
      await handle?.close()
    }
    const task = (this.translations.get(key) ?? Promise.resolve()).then(async () => {
      signal.throwIfAborted()
      if (persistence === undefined) throw required()
      const held: unknown = Reflect.get(persistence, Symbol.for('cordis.original')) ?? persistence
      const current = (): void => {
        signal.throwIfAborted()
        // Traceable proxies differ per access; the cordis.original symbol unwraps the target.
        const provided = this.ctx.get('sessionPersistence') as { [key: symbol]: unknown } | undefined
        const unwrapped = provided?.[Symbol.for('cordis.original')] ?? provided
        if (unwrapped !== held) throw required()
      }
      try {
        current()
        const initial = this.ctx.get('sessions')?.get(id)
        // A buffered result can be readable before a durability listener has accepted the write.
        if (initial !== undefined && this.unconfirmed.has(initial)) {
          await this.checkpoint(initial)
          current()
          if (this.ctx.get('sessions')?.get(id) !== initial) throw required()
        }
        const slot = this.slot(id, initial, held)
        const read = async (start: number, count?: number): Promise<SessionHandleReadResult> => {
          current()
          reader ??= persistence.open(id, 'read', { signal })
          const handle = await reader
          current()
          const result = await handle.read(start, count, { signal, trackAppend: true })
          current()
          return result
        }
        const cached = await this.lookup(id, identity, slot, persistence, signal, current, read)
        current()
        if (cached !== undefined) { await close(); current(); return cached }
        const sessions = this.ctx.get('sessions'), session = sessions?.get(id)
        if (sessions === undefined || session === undefined) {
          throw new TranslationError('TRANSLATION_SESSION_INACTIVE', 'Uncached translation requires an active Session')
        }
        const live = (): void => {
          current()
          if (this.ctx.get('sessions')?.get(id) !== session) throw required()
        }
        const append = <K extends 'plugin:translator/request' | 'plugin:translator/result'>(type: K,
          data: import('@deepseek-ai/dsh-session/types').PluginRecordMap[K]): Promise<SessionSeq> => {
          const writing = (async () => {
            try {
              live()
              const previous = slot.index
              const snapshot = deepFreeze(structuredClone(data))
              const seq = appendPluginRecord(session, type, snapshot)
              await this.checkpoint(session)
              live()
              const start = previous !== undefined && previous.end <= seq && seq - previous.end < this.indexReadEvents
                ? previous.end : seq
              const { events, revision, appendedToRevision } = await read(start, this.indexReadEvents)
              live()
              const stored = events[seq - start]
              if (stored === undefined || pluginRecordOf(stored)?.type !== type || !deepEqualJson(stored.data, snapshot)) throw invalid()
              if (previous !== undefined && slot.index === previous && previous.end === start
                && events.length < this.indexReadEvents && revision !== undefined && appendedToRevision === previous.revision) {
                delete slot.index
                fold(previous, events, this.maxIndexChars, identityKey(identity))
                previous.revision = revision
                this.retain(slot, previous)
              }
              return seq
            } catch (error) {
              if (error instanceof SessionPersistenceNotFoundError) { signal.throwIfAborted(); throw invalid() }
              failure(error, signal)
            }
          })()
          writes.push(writing.then(() => {}, () => {}))
          return writing
        }
        const translated = await operation({
          request: data => append('plugin:translator/request', data),
          async result(requestSeq, text) { await append('plugin:translator/result', { requestSeq, text }) },
        })
        await Promise.all(writes)
        await close()
        current()
        return translated
      } catch (error) {
        failure(error, signal)
      }
    })
    const settled = task.then(() => {}, () => {})
    const tail = settled.then(async () => {
      await Promise.all(writes)
      try { await close() }
      catch { this.ctx.logger.warn('Translation read handle did not close after a failed request') }
      if (this.translations.get(key) === tail) this.translations.delete(key)
    })
    this.translations.set(key, tail)
    retain?.(tail)
    return task
  }

  private async checkpoint(session: Session): Promise<void> {
    try {
      if (!await this.ctx.get('sessions')?.flush(session)) throw invalid()
    } catch (error) {
      this.unconfirmed.add(session)
      throw error
    }
    this.unconfirmed.delete(session)
  }

  private slot(id: SessionId, session: Session | undefined, owner: unknown): IndexSlot {
    if (session === undefined) {
      if (this.cold?.id !== id || this.cold.slot.owner !== owner) this.cold = { id, slot: { owner } }
      return this.cold.slot
    }
    const saved = this.liveIndexes.get(session)
    if (saved !== undefined && saved.owner === owner) return saved
    const slot = { owner }
    this.liveIndexes.set(session, slot)
    return slot
  }

  private retain(slot: IndexSlot, index: TranslationIndex): void {
    // Large histories remain fully readable; only smaller translation indexes stay resident.
    if (index.chars <= this.maxIndexChars) slot.index = index
  }

  private async lookup(id: SessionId, identity: TranslationIdentity, slot: IndexSlot, persistence: SessionPersistence,
    signal: AbortSignal, current: () => void,
    read: (start: number, count?: number) => Promise<SessionHandleReadResult>): Promise<string | undefined> {
    // Admission serializes prefix reads only. Different provider requests may proceed together.
    const key = identityKey(identity)
    const task = (slot.reading ?? Promise.resolve()).then(async () => {
      current()
      const saved = slot.index
      let revision: SessionPersistenceRevision | undefined
      if (saved !== undefined && persistence.readAccessRevision !== undefined) {
        revision = await persistence.readAccessRevision(id, signal)
      } else {
        const witness = saved === undefined ? undefined : await read(saved.end, 0)
        revision = witness?.revision ?? (await persistence.stat(id, { signal }))?.revision
      }
      current()
      if (revision === undefined) throw required()
      if (saved?.revision === revision) return saved.results.get(key)
      delete slot.index
      const index: TranslationIndex = { revision, end: 0, chars: 0, requests: new Map(), results: new Map() }
      let needsWitness = false
      for (;;) {
        const slice = await read(index.end, this.indexReadEvents)
        if (slice.revision === undefined) needsWitness = true
        else if (index.end === 0) index.revision = slice.revision
        else if (slice.revision !== index.revision) throw invalid()
        fold(index, slice.events, this.maxIndexChars, key)
        if (slice.events.length < this.indexReadEvents) break
      }
      if (needsWitness && (await persistence.stat(id, { signal }))?.revision !== index.revision) throw invalid()
      this.retain(slot, index)
      current()
      return index.results.get(key)
    })
    const settled = task.then(() => {}, () => {})
    slot.reading = settled
    try { return await task } finally { if (slot.reading === settled) delete slot.reading }
  }
}
