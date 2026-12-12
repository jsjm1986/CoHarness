/**
 * Per-invocation plan Nodes: one hidden Chat Node per `exit_plan_mode`
 * invocation keeps the submitted plan readable in the per-Session node
 * store, where the Turn-tail cards and the Sidebar reader resolve it.
 */
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the dsh-tools SessionEventMap merge (`tool/ptc-dispatch*`).
import type {} from '@deepseek-ai/dsh-tool-executor-ptc/client'
import type {
  ChatSnapshot, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-runtime/client'
import { submittedPlan, type SubmittedPlan } from './plan.ts'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** Complete plan submitted through `exit_plan_mode`, including rejected or dismissed reviews. */
    'submitted-plan': SubmittedPlan
  }
}

/**
 * Collect one Turn's submitted plans in invocation order. Hidden Nodes stay
 * in the node store while staying out of `order` and the Location index, so
 * this scans the materialized set rather than a visible-only index.
 * @param chat - current Chat snapshot.
 * @param turn - Turn number owning the plans.
 * @returns submitted plans anchored inside the Turn, by anchor seq.
 */
export function plansForTurn(chat: ChatSnapshot, turn: number): readonly SubmittedPlan[] {
  const nodes = chat.nodes.values()
  let index = plansByNodes.get(nodes)
  if (index === undefined) {
    index = new Map()
    const plans = nodes.filter((node): node is ChatNode<'submitted-plan'> => node.kind === 'submitted-plan')
      .sort((a, b) => a.anchorSeq - b.anchorSeq)
    for (const node of plans) {
      if (node.location.kind !== 'turn' && node.location.kind !== 'step') continue
      const owner = node.location.turn.turn
      const list = index.get(owner) ?? []
      list.push(node.data)
      index.set(owner, list)
    }
    plansByNodes.set(nodes, index)
  }
  return index.get(turn) ?? []
}

/** The live node store is stable across changes. Its immutable values array is replaced on updates. */
const plansByNodes = new WeakMap<ReturnType<ChatSnapshot['nodes']['values']>, Map<number, SubmittedPlan[]>>()

/** One card per invocation; a later PTC settlement retains the original card position. */
export const submittedPlanDefinition: ConversationNodeDefinition<SubmittedPlan> = {
  kind: 'submitted-plan',
  target: 'chat',
  match: (event) => {
    const plan = submittedPlan(event)
    return plan === undefined ? null : { id: plan.callId, role: event.type === 'tool/ptc-dispatch' ? 'update' : 'start' }
  },
  start: (_context, match) => submittedPlan(match.event) as SubmittedPlan,
  update: context => context.state,
  buildViewNode: (context) => {
    const start = context.start ?? context.matches[0]
    const data = context.state ?? (start === undefined ? undefined : submittedPlan(start.event))
    if (data === undefined || start === undefined) return null
    return {
      key: context.key, kind: 'submitted-plan', id: context.id, target: 'chat',
      anchorSeq: start.event.seq, location: start.location,
      visibility: 'hidden', data,
    } satisfies ChatNode<'submitted-plan'>
  },
}
