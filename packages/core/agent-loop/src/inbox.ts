/**
 * Driver-owned durable agent inbox projection and command facade.
 *
 * @module @deepseek-ai/dsh-agent-loop/inbox
 */

import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionEvent, SessionEventInput, SessionEventMap, UserMessage } from '@deepseek-ai/dsh-session'
import type {
  AgentEventDispatch,
  Inbox as InboxContract,
  InboxState,
  InboxTarget,
  InboxWireState,
} from '@deepseek-ai/dsh-agent'
import { z } from 'zod'

/** Wire validation for pending agent input reconstructed from durable inbox splices. */
const inboxProjectionSchema = z.object({
  'next-turn': z.array(z.custom<UserMessage>()).readonly(),
  'next-step': z.array(z.custom<UserMessage>()).readonly(),
}).readonly()

/**
 * Standard fold that reconstructs pending input and rejects invalid durable
 * splice history.
 */
export const inboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: inboxProjectionSchema,
  init: (): InboxState => ({ 'next-turn': [], 'next-step': [] }),
  apply(state: InboxState, event) {
    if (event.type !== 'agent/inbox/spliced') return state
    const splice = event.data
    try {
      const inbox = state[splice.target]
      const removedCount = splice.removedCount ?? 0
      if (!Number.isSafeInteger(splice.start) || splice.start < 0 || splice.start > inbox.length
        || !Number.isSafeInteger(removedCount) || removedCount < 0
        || splice.start + removedCount > inbox.length) {
        throw new Error('invalid inbox splice')
      }
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted)
      const ids = new Set<string>()
      for (const message of splice.target === 'next-turn'
        ? [...next, ...state['next-step']]
        : [...state['next-turn'], ...next]) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
        ids.add(message.id)
      }
      return splice.target === 'next-turn'
        ? { 'next-turn': next, 'next-step': state['next-step'] }
        : { 'next-turn': state['next-turn'], 'next-step': next }
    } catch (error: unknown) {
      throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`, { cause: error })
    }
  },
  wire: {
    // The wire value is the fold state itself: every pending message already
    // round-trips the session log as lossless JSON. Only the static type
    // narrows to the JSON-safe projection table entry.
    viewSchema: inboxProjectionSchema as unknown as z.ZodType<InboxWireState>,
    view: (state: InboxState) => state as unknown as InboxWireState,
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'inbox', InboxState>

/** Estimate the durable JSON footprint used by the inbox byte budget. */
function messageBytes(message: UserMessage): number {
  let serialized: string
  try {
    serialized = JSON.stringify(message)
  } catch (error: unknown) {
    throw new Error('non-JSON-serializable inbox message', { cause: error })
  }
  return Buffer.byteLength(serialized, 'utf8')
}

/**
 * Restore a claim when admission failed before any input reached history.
 * Completed requests, explicit discards and replacements consume their inputs.
 * @param session - live or prepared owner of the durable queues.
 * @param events - log ending before the failed step or interrupted turn closer.
 */
export function restoreUnenteredClaim(session: Session, events: readonly SessionEvent[]): void {
  // A crash repair may already have closed the unfinished step. Ignore
  // that final closer, but never recover from a preceding step or turn.
  const boundary = events.findLastIndex((event, index) => event.type === 'turn/start' || event.type === 'turn/end'
    || event.type === 'session/end-seed' || event.type === 'user/message' || event.type === 'assistant/message'
    || event.type === 'request/header' || (event.type === 'step/end' && index !== events.length - 1))
  const last = events.at(boundary)
  if (boundary < 0 || (last?.type !== 'turn/start' && last?.type !== 'step/end')) return
  const claims = events.slice(boundary + 1).filter(event => event.type === 'agent/inbox/spliced'
    && event.data.outcome === undefined && event.data.start === 0 && event.data.inserted.length === 0
    && (event.data.removedCount ?? 0) > 0)
  if (claims.length === 0) return
  let state = inboxProjectionDefinition.init()
  const restore: Record<InboxTarget, UserMessage[]> = { 'next-step': [], 'next-turn': [] }
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue
    const { target, removedCount } = event.data
    if (claims.includes(event)) restore[target].push(...state[target].slice(0, removedCount))
    state = inboxProjectionDefinition.apply(state, event)
  }
  const pending = new Set([...state['next-step'], ...state['next-turn']].map(message => message.id))
  const inputs: SessionEventInput[] = []
  for (const target of ['next-step', 'next-turn'] as const) {
    const inserted = restore[target].filter(message => !pending.has(message.id))
    if (inserted.length > 0) inputs.push(['agent/inbox/spliced', { target, start: 0, inserted }])
  }
  session.append(inputs)
}

/** Optional admission limits for one live inbox. Omitted limits are unlimited. */
export interface InboxLimits {
  /** Maximum number of pending messages across both targets. */
  readonly maxMessages?: number
  /** Maximum UTF-8 bytes of the JSON message snapshots held in memory. */
  readonly maxBytes?: number
}

/** Validate one optional positive safe-integer inbox limit. */
function resolveLimit(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`)
  }
  return value
}

/**
 * Driver-owned durable Inbox implementation used by ReactLoopAgent and focused
 * provider tests.
 * @param projections - registry with the agent inbox projection registered by AgentLoop.
 * @param session - session whose durable events store pending input.
 * @param dispatch - agent-scoped notifications for Inbox lifecycle events.
 * @param limits - optional quota on insertions, including replacements. Removal can drain an oversized restored inbox.
 */
export class ReactLoopInbox implements InboxContract {
  private claimDiscarded = false
  private admission: 'open' | 'inserts-closed' | 'draining' = 'open'
  private readonly maxMessages: number | undefined
  private readonly maxBytes: number | undefined
  private pendingMessageSizes = new WeakMap<UserMessage, number | undefined>()

  constructor(
    private readonly projections: SessionProjectionRegistry,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
    limits: InboxLimits = {},
  ) {
    this.maxMessages = resolveLimit(limits.maxMessages, 'inbox maxMessages')
    this.maxBytes = resolveLimit(limits.maxBytes, 'inbox maxBytes')
  }

  /**
   * Close inbox admission for the remainder of the Agent lifetime.
   * @param preserve - protect admitted human input while producers withdraw their own queued records.
   */
  closeAdmission(preserve = false): void {
    if (preserve) this.admission = 'draining'
    else if (this.admission === 'open') this.admission = 'inserts-closed'
  }

  /** Prompts awaiting individual turns. */
  get nextTurn(): readonly UserMessage[] {
    return this.current()['next-turn']
  }

  /** Input awaiting the next step boundary. */
  get nextStep(): readonly UserMessage[] {
    return this.current()['next-step']
  }

  /** Whether either pending-message list contains work. */
  get hasPending(): boolean {
    const state = this.current()
    return state['next-turn'].length > 0 || state['next-step'].length > 0
  }

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear(): void {
    this.claimDiscarded = true
    const removed = this.take('clear')
    for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
  }

  /**
   * Remove and return the complete batch proposed for one step.
   * @param target - whether this boundary also consumes one queued turn.
   * @param turn - turn that will own the claimed batch.
   * @returns next-step input followed by the queued turn, when requested.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    this.claimDiscarded = false
    const claimed = this.take(target)
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  /** Restore an unentered batch ahead of later input, unless the caller cleared it. */
  returnClaim(): void {
    if (this.claimDiscarded) return
    // oxlint-disable-next-line typescript/no-deprecated -- Recovery uses the committed claim and any intervening edits.
    restoreUnenteredClaim(this.session, this.session.snapshotEvents())
  }

  /** Admit both removals before either becomes visible or publishes a notification. */
  private take(mode: InboxTarget | 'clear'): UserMessage[] {
    const state = this.current()
    const step = state['next-step']
    const turn = mode === 'clear' ? state['next-turn'] : state['next-turn'].slice(0, mode === 'next-turn' ? 1 : 0)
    const removed = [...step, ...turn]
    if (removed.length === 0) return removed
    this.assertRemovable(removed)
    const inputs: SessionEventInput[] = []
    for (const [target, messages] of [['next-step', step], ['next-turn', turn]] as const) {
      if (messages.length === 0) continue
      inputs.push(['agent/inbox/spliced', {
        target, start: 0, removedCount: messages.length, inserted: [],
        ...(mode === 'clear' ? { outcome: 'canceled' } : {}),
      }])
    }
    this.session.append(inputs)
    return removed
  }

  private assertRemovable(removed: readonly UserMessage[]): void {
    if (this.admission === 'draining' && removed.some(message => message.source.kind === 'user')) {
      throw new Error(`agent "${this.session.id}" input is closed`)
    }
  }

  /**
   * Append one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to append.
   */
  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.current()[target].length, 0, [message])
  }

  /**
   * Prepend one message to a pending list.
   * @param target - pending list to extend.
   * @param message - message to prepend.
   */
  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  /**
   * Replace one pending message in place.
   * @param messageId - identity of the pending message to replace.
   * @param newMessage - replacement message.
   * @returns whether the message was still pending.
   */
  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [newMessage])
    return true
  }

  /**
   * Remove one pending message.
   * @param messageId - identity of the pending message to remove.
   * @returns whether the message was still pending.
   */
  remove(messageId: MessageId): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [])
    return true
  }

  /**
   * Apply standard splice semantics and durably record the normalized result.
   * @param target - pending list to mutate.
   * @param start - splice position.
   * @param deleteCount - maximum number of messages to remove.
   * @param inserted - messages to insert at the resolved position.
   * @returns messages removed by the splice.
   */
  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted)
  }

  /** Locate one pending identity across both owned lists. */
  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    const state = this.current()
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = state[target].findIndex(message => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  /** Read the current durable projection state. */
  private current(): InboxState {
    const state = this.projections.stateOf(this.session, 'inbox')
    if (state === undefined) {
      throw new Error(
        `agent "${this.session.id}" cannot read inbox state: its projection registration is not active`,
      )
    }
    return state
  }

  /** Commit one normalized mutation and publish its live events. */
  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    if (this.admission !== 'open' && inserted.length > 0) {
      throw new Error(`agent "${this.session.id}" input is closed`)
    }
    const state = this.current()
    const inbox = state[target]
    const truncatedStart = Math.trunc(start)
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart
    const actualStart = offset < 0
      ? Math.max(inbox.length + offset, 0)
      : Math.min(offset, inbox.length)
    const truncatedDeleteCount = Math.trunc(deleteCount)
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart,
    )
    if (actualDeleteCount === 0 && inserted.length === 0) return []
    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount)
    this.assertRemovable(removed)
    const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted)
    const other = target === 'next-turn' ? state['next-step'] : state['next-turn']
    const pending = target === 'next-turn' ? [...candidate, ...other] : [...other, ...candidate]
    const ids = new Set<string>()
    const newMessages = new Set(inserted)
    const insertedSizes = new Map<MessageId, number>()
    const retainedSizes = new WeakMap<UserMessage, number | undefined>()
    let pendingBytes = 0
    for (const message of pending) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
      ids.add(message.id)
      const bytes = this.pendingMessageSizes.get(message) ?? messageBytes(message)
      pendingBytes += bytes
      // Messages from the committed projection are safe to cache by identity;
      // newly inserted sizes attach to the frozen snapshots committed below.
      if (newMessages.has(message)) insertedSizes.set(message.id, bytes)
      else retainedSizes.set(message, bytes)
    }
    if (inserted.length > 0 && this.maxMessages !== undefined && pending.length > this.maxMessages) {
      throw new Error(`inbox message limit reached (limit: ${this.maxMessages})`)
    }
    if (inserted.length > 0 && this.maxBytes !== undefined && pendingBytes > this.maxBytes) {
      throw new Error(`inbox byte limit reached (limit: ${this.maxBytes})`)
    }
    const outcome = actualDeleteCount > 0 ? 'canceled' as const : undefined
    const splice: SessionEventMap['agent/inbox/spliced'] = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    }
    const event = this.session.append('agent/inbox/spliced', splice)
    for (const committed of event.data.inserted) {
      retainedSizes.set(committed, insertedSizes.get(committed.id))
    }
    this.pendingMessageSizes = retainedSizes
    for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
    for (const message of event.data.inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message })
    }
    return removed
  }
}
