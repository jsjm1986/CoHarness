/** Reading reminders belong to one verified principal and runtime. They never enter shared session history. */
import type { SessionId, SessionSummary } from '@deepseek-ai/dsh-api-remotes/client'

interface Reading {
  seq: number
  time: number
  unread: boolean
  failed: boolean
}

type Summary = Pick<SessionSummary, 'sessionId' | 'updatedAt' | 'visibleContentSeq' | 'running'>

/** Live completion edges and explicit reading choices, indexed by runtime-local session identity. */
export class SessionReading {
  /** Sessions with a new completion or a manual unread mark for the active account. */
  readonly unread = new Set<SessionId>()
  /** Unread completions whose terminal turn reported a failure. */
  readonly failed = new Set<SessionId>()
  private readonly running = new Map<SessionId, boolean>()
  private readonly outcomes = new Map<SessionId, boolean>()
  private key: string | undefined
  private records = new Map<SessionId, Reading>()

  constructor(private readonly scope?: () => string | undefined) {}

  private bind(): void {
    const owner = this.scope?.()
    const key = owner === undefined ? undefined : `dsh.sessions.reading.v1.${owner}`
    if (key === this.key) return
    this.key = key
    this.records.clear()
    this.running.clear()
    this.outcomes.clear()
    this.unread.clear()
    this.failed.clear()
    if (key === undefined) return
    let stored: unknown
    try {
      stored = JSON.parse(localStorage.getItem(key) ?? 'null')
    } catch {
      // Unavailable storage or a broken preference leaves this principal's live reminders usable.
      return
    }
    if (!Array.isArray(stored)) return
    for (const row of stored as unknown[]) {
      if (!Array.isArray(row)) continue
      const [id, seq, time, unread, failed] = row as unknown[]
      if (typeof id !== 'string' || typeof seq !== 'number' || typeof time !== 'number'
        || typeof unread !== 'boolean' || typeof failed !== 'boolean') continue
      this.records.set(id as SessionId, { seq, time, unread, failed })
    }
  }

  private save(): void {
    if (this.key === undefined) return
    const rows = [...this.records].map(([id, r]) => [id, r.seq, r.time, r.unread, r.failed])
    try {
      localStorage.setItem(this.key, JSON.stringify(rows))
    } catch {
      // Storage disabled or quota exhausted. In-memory choices remain available.
    }
  }

  private set(summary: Summary, unread: boolean, failed: boolean): boolean {
    const id = summary.sessionId
    if (unread) this.unread.add(id)
    else this.unread.delete(id)
    if (unread && failed) this.failed.add(id)
    else this.failed.delete(id)
    const previous = this.records.get(id)
    const seq = summary.visibleContentSeq ?? -1
    const time = summary.updatedAt
    if (previous?.seq === seq && previous.time === time && previous.unread === unread && previous.failed === failed) return false
    this.records.set(id, { seq, time, unread, failed })
    return true
  }

  /** Forget an explicitly removed session so a reused id cannot inherit its reminder.
   * @param id - identity withdrawn from the host.
   */
  remove(id: SessionId): void {
    this.bind()
    this.running.delete(id)
    this.outcomes.delete(id)
    this.unread.delete(id)
    this.failed.delete(id)
    if (this.records.delete(id)) this.save()
  }

  /** Record a terminal frame before the corresponding running-to-idle edge.
   * @param id - session that just ended a turn.
   * @param failed - whether the terminal reason was an error.
   */
  finish(id: SessionId, failed: boolean): void {
    this.bind()
    this.outcomes.set(id, failed)
    if (!this.unread.has(id)) return
    const record = this.records.get(id)
    if (record !== undefined && record.failed !== failed) {
      record.failed = failed
      if (failed) this.failed.add(id)
      else this.failed.delete(id)
      this.save()
    }
  }

  /** Apply an explicit choice without opening or retaining a session.
   * @param summary - authorized list summary.
   * @param unread - whether to show the reminder even for an idle row.
   */
  mark(summary: Summary, unread: boolean): void {
    this.bind()
    if (this.set(summary, unread, this.outcomes.get(summary.sessionId) ?? this.records.get(summary.sessionId)?.failed ?? false)) this.save()
  }

  /** Reconcile live edges and saved content watermarks without flagging historical sessions on first discovery.
   * @param summaries - currently visible host rows.
   * @param selected - active session whose completion has already been read.
   * @param seed - fill missing observations before replaying in-flight list changes.
   */
  sync(summaries: readonly Summary[], selected: SessionId | undefined, seed = false): void {
    this.bind()
    const seen = new Set<SessionId>()
    let changed = false
    for (const row of summaries) {
      const id = row.sessionId
      seen.add(id)
      const wasRunning = this.running.get(id)
      if (seed && wasRunning !== undefined) continue
      this.running.set(id, row.running)
      const stored = this.records.get(id)
      if (row.running) {
        this.unread.delete(id)
        this.failed.delete(id)
        if (!wasRunning) this.outcomes.delete(id)
      } else if (wasRunning) {
        changed = this.set(row, selected !== id, this.outcomes.get(id) === true) || changed
      } else if (wasRunning === undefined && stored !== undefined) {
        // Renames and other metadata writes advance updatedAt without adding a reply.
        const newer = row.visibleContentSeq !== undefined && stored.seq >= 0
          ? row.visibleContentSeq > stored.seq : row.updatedAt > stored.time
        changed = this.set(row, selected !== id && (stored.unread || newer), !newer && stored.failed) || changed
      }
    }
    if (changed) this.save()
    if (seed) return
    for (const id of this.running.keys()) {
      if (seen.has(id)) continue
      this.running.delete(id)
      this.outcomes.delete(id)
      this.unread.delete(id)
      this.failed.delete(id)
    }
  }
}
