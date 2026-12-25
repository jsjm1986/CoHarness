/** Progress of recently delivered chat tasks, scoped to resident Sessions. */
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import type { PromptProgress, RpcId } from './api/index.ts'

interface Task {
  input: MessageId
  confirmed: boolean
  status: PromptProgress['status']
  seq: number
}

type Pending = ReadonlyMap<RpcId, { sessionId: SessionId; userId?: number }>

/** No transcript, approval payload or background polling is retained. */
export class PromptWatches {
  private readonly tasks = new WeakMap<Session, Map<string, Task>>()
  private readonly subscribers = new Map<SessionId, Set<() => void>>()

  constructor(private readonly approvals: Pending, private readonly questions: Pending, private readonly lifetime: AbortSignal) {}

  private enqueue(session: Session, key: string, input: MessageId, seq: number): void {
    const tasks = this.tasks.get(session) ?? new Map<string, Task>()
    if (tasks.has(key)) return
    tasks.set(key, { input, confirmed: false, status: 'queued', seq })
    this.tasks.set(session, tasks)
    // Keep at most one wait_threads window of recent receipts per target.
    if (tasks.size > 8) {
      for (const oldest of tasks.keys()) {
        tasks.delete(oldest)
        break
      }
      this.notify(session.id)
    }
  }

  /**
   * Make an observed admission readable after persistence. Retrying an older receipt cannot requeue it.
   * @param session - recipient.
   * @param key - submitter's participant-bound receipt key.
   */
  confirm(session: Session, key: string): void {
    const task = this.tasks.get(session)?.get(key)
    if (task) task.confirmed = true
  }

  /**
   * Record inbox insertions before asynchronous confirmation so early cancellation or completion survives.
   * @param session - owner of the appended event.
   * @param event - committed Session event.
   */
  accept(session: Session, event: SessionEvent): void {
    if (event.type === 'agent/inbox/spliced') {
      for (const { id, source } of event.data.inserted) {
        if (source.kind === 'user' && 'admission' in source
          && source.rpcId.startsWith('thread-message-NEW_TASK-')) this.enqueue(session, source.admission.key, id, event.seq)
      }
      return
    }
    if (event.type === 'user/message') {
      const { source } = event.data
      if (source.kind !== 'user' || !('admission' in source)) return
      const task = this.tasks.get(session)?.get(source.admission.key)
      if (!task || task.status !== 'queued') return
      task.status = 'running'
      task.seq = event.seq
    } else if (event.type === 'turn/end') {
      const tasks = this.tasks.get(session)
      if (!tasks) return
      const { kind } = event.data.reason
      for (const task of tasks.values()) {
        if (task.status !== 'running') continue
        task.status = kind === 'completed' ? 'completed' : kind === 'aborted' || kind === 'interrupted' ? 'interrupted' : 'failed'
        task.seq = event.seq
      }
    } else return
    this.notify(session.id)
  }

  /**
   * Resolve a task removed from the inbox before consumption without waking unrelated queued tasks.
   * @param session - recipient.
   * @param items - current inbox after a cancellation.
   */
  cancelMissing(session: Session, items: readonly { id: MessageId }[]): void {
    const tasks = this.tasks.get(session)
    if (!tasks) return
    for (const task of tasks.values()) {
      if (task.status !== 'queued' || items.some(item => item.id === task.input)) continue
      task.status = 'interrupted'
      task.seq = session.seq
    }
    this.notify(session.id)
  }

  /**
   * Withdraw an evicted recipient without reviving it.
   * @param session - Session leaving the store.
   */
  remove(session: Session): void {
    if (this.tasks.delete(session)) this.notify(session.id)
  }

  /**
   * Recheck an affected recipient on progress or interaction requests.
   * @param id - recipient ID.
   */
  notify(id: SessionId): void {
    this.subscribers.get(id)?.forEach((check) => { check() })
  }

  /**
   * Read a live receipt and optionally wait for the first new completion or actionable state.
   * @param session - already authorized recipient.
   * @param key - participant-bound receipt key.
   * @param watch - maximum wait and optional last observed cursor.
   * @param signal - request cancellation.
   * @param userId - authenticated project operator, omitted for a personal watch. Only the addressed operator sees a private approval.
   * @returns the bounded status, or undefined on eviction, cancellation or missing proof.
   */
  async wait(session: Session, key: string, watch: { timeoutMs: number; afterCursor?: string },
    signal?: AbortSignal, userId?: number): Promise<PromptProgress | undefined> {
    const active = signal ? AbortSignal.any([signal, this.lifetime]) : this.lifetime
    const snapshot = (): PromptProgress | undefined => {
      const task = this.tasks.get(session)?.get(key)
      if (!task?.confirmed || active.aborted) return undefined
      let { status } = task
      if (status === 'queued' || status === 'running') {
        for (const entry of this.approvals.values()) {
          if (entry.sessionId === session.id && (entry.userId === undefined || entry.userId === userId)) status = 'approval'
        }
        for (const entry of this.questions.values()) if (entry.sessionId === session.id) status = 'input'
      }
      return { status, cursor: String(task.seq) + '-' + status }
    }
    const ready = (progress: PromptProgress | undefined) => !progress || progress.status === 'input' || progress.status === 'approval'
      || progress.status !== 'queued' && progress.status !== 'running' && progress.cursor !== watch.afterCursor
    const first = snapshot()
    if (!watch.timeoutMs || ready(first)) return first
    return new Promise((resolve) => {
      const listeners = this.subscribers.get(session.id) ?? new Set<() => void>()
      const finish = () => {
        clearTimeout(timer)
        active.removeEventListener('abort', finish)
        listeners.delete(check)
        if (!listeners.size) this.subscribers.delete(session.id)
        resolve(snapshot())
      }
      const check = () => { if (ready(snapshot())) finish() }
      const timer = setTimeout(finish, watch.timeoutMs)
      listeners.add(check)
      this.subscribers.set(session.id, listeners)
      active.addEventListener('abort', finish, { once: true })
    })
  }
}
