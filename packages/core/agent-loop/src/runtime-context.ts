/**
 * Durable projection state for the two loop-owned surface messages the system
 * prompt plugin forms: the system prompt (surface node 0 and any in-history
 * replacement) and the dynamic runtime-context snapshot.
 * @module @deepseek-ai/dsh-agent-loop/runtime-context
 */

import type { RenderedPromptSection } from '@deepseek-ai/dsh-system-prompt'
import { assembleSystemAdmission, type SectionAdmissions } from './section-admission.ts'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'

import type { ContextFormed, ContextSnapshotSection, Message, TextBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq, SurfaceIntent, SystemMessage, UserMessage } from '@deepseek-ai/dsh-session'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const CLEARED = 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.'

function isOwned(message: UserMessage): boolean {
  return message.source.kind === SOURCE
}

// Session surface validation requires all attributed blocks to be text and
// checks every active section index before the event enters the log.
function attributedBlocks(message: SystemMessage): readonly TextBlock[] {
  return message.content as readonly TextBlock[]
}

function textOf(message: Message): string | undefined {
  if (message.role === 'system' && message.source.sections !== undefined) {
    // Match the renderer's separator when reconciling a previously admitted prompt.
    return attributedBlocks(message).map(block => block.text).join('\n\n')
  }
  const [block] = message.content
  return message.content.length === 1 && block?.type === 'text' ? block.text : undefined
}

/** Contributions a snapshot-form message attributed itself to; absent on the cleared marker and legacy entries. */
function sectionsOf(message: Message): readonly ContextSnapshotSection[] | undefined {
  const source = message.source
  return source.kind === SOURCE && 'sections' in source ? source.sections : undefined
}

/** One uncommitted system-prompt surface operation for request admission or reconciliation. */
export interface SystemPromptCommit {
  /** Rendered prompt or empty content: an empty head records no prompt; empty tails are dormant. */
  message: SystemMessage
  /** `append` for a new system node, otherwise a replacement of one surviving system node. */
  intent: SurfaceIntent<'system/message'>
}

/** The request-series facts one prompt decision is made under. */
export interface SystemPromptDecisionInput {
  /** Whether the prepared route for this attempt reads a later `system` message as the effective prompt. */
  inHistory: boolean
  /**
   * Whether prompt admission must consolidate: a pre-step listener declared a
   * new series, the surface changed since the last request, or assembled tools
   * changed on a route without tool-update support.
   */
  startsSeries: boolean
}

/** Committed events from the newest backward; the restore scans stop at the first match. */
function eventsNewestFirst(session: Session): readonly SessionEvent[] {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return session.snapshotEvents().toReversed()
}

/**
 * Decides how a rendered system prompt reaches the surface without owning the
 * commit. The first prompt, even empty, reserves surface node 0.
 * A capable continuing series appends changed nonempty text after the
 * cached history. An incapable route, broken series, or cleared prompt instead
 * normalizes the first system node and empties later active nodes. Dormant empty
 * tails do not supply effective text or require repeated replacements.
 */
export class SystemPromptProjection {
  /** Legacy full prompts keep their original bytes. Only an observed matching message can supply live source identities. */
  private last?: { id: SystemMessage['id']; state: SectionAdmissions }

  constructor(private readonly session: Session) {}

  /** Recover explicitly attributed contributions. Older whole prompts require a complete rebuild after an uncached delta. */
  private stateOf(nodes: readonly { message: SystemMessage }[]): SectionAdmissions {
    const active = new Map<string, RenderedPromptSection>()
    let complete = false
    let needsRebuild = true
    for (const { message } of nodes) {
      if (message.content.length === 0) continue
      const { source } = message
      if (source.sections === undefined) {
        active.clear()
        needsRebuild = true
        continue
      }
      if (source.reset) {
        active.clear()
        needsRebuild = false
      }
      for (const section of source.sections) {
        if (section.state === 'retired') active.delete(section.name)
        else {
          const content = attributedBlocks(message)[section.contentIndex] as TextBlock
          active.set(section.name, { name: section.name, text: content.text, order: section.order })
        }
      }
      complete = source.complete === true
    }
    return { sections: [...active.values()], complete, needsRebuild }
  }

  private remember(message: SystemMessage, sections: readonly RenderedPromptSection[]): void {
    this.last = { id: message.id, state: { sections, complete: sections.some(section => section.complete), needsRebuild: false } }
  }

  private initial(text: string, sections?: readonly RenderedPromptSection[]): SystemMessage {
    let message = createSystemMessage(text)
    if (sections === undefined) return message
    if (sections.some(section => section.replacement !== undefined || section.retirement !== undefined)) {
      const first = assembleSystemAdmission({ sections: [], complete: false, needsRebuild: true }, sections)
      message = first.message
    }
    this.remember(message, sections)
    return message
  }

  /** The surviving `system/message` nodes in surface order. */
  private systemNodes(): { seq: SessionSeq; text: string | undefined; message: SystemMessage }[] {
    const nodes: { seq: SessionSeq; text: string | undefined; message: SystemMessage }[] = []
    for (const seq of this.session.surface.nodes) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const event = this.session.eventAt(seq)
      if (event?.type !== 'system/message') continue
      const content = event.data.message.content
      const text = content.length === 0 ? '' : textOf(event.data.message)
      nodes.push({ seq, text, message: event.data.message })
    }
    return nodes
  }

  /**
   * Reserve the first system surface node before entered messages publish.
   * Reconciliation stays with {@link project} once the prepared route's
   * capability is known; a session that already holds a system node needs no
   * pre-admission commit.
   * @param rendered - the fully rendered system prompt.
   * @param sections - source contributions captured with the prompt.
   * @returns the initial append commit, or an empty list when a node exists.
   */
  reserve(rendered: string, sections?: readonly RenderedPromptSection[]): SystemPromptCommit[] {
    if (this.systemNodes().length > 0) return []
    return [{ message: this.initial(rendered, sections), intent: { surfaceOp: 'append' } }]
  }

  /**
   * Reconcile effective text and retained nodes with the prepared route and series.
   * @param rendered - the fully rendered system prompt; `''` when none is active.
   * @param input - the route capability and series facts for this step.
   * @param sections - captured source contributions, omitted for a legacy whole prompt.
   * @returns ordered per-node updates; an empty list means no update is needed.
   */
  project(rendered: string, input: SystemPromptDecisionInput, sections?: readonly RenderedPromptSection[]): SystemPromptCommit[] {
    const nodes = this.systemNodes()
    const head = nodes[0]
    if (head === undefined) {
      return [{ message: this.initial(rendered, sections), intent: { surfaceOp: 'append' } }]
    }
    const latest = nodes.findLast(node => node.text !== '') ?? head
    const attributed = latest.message.source.sections !== undefined
    const previous = this.last?.id === latest.message.id ? this.last.state : this.stateOf(nodes)
    const incremental = sections !== undefined && (attributed || previous.sections.length > 1 || sections.length > 1)
    if (!input.inHistory || rendered.length === 0 || (input.startsSeries && (attributed || latest.text !== rendered))
      || (attributed && previous.needsRebuild)) {
      const updates = nodes.slice(1).filter(node => node.text !== '')
        .map(node => this.replace(node.seq, ''))
      if (head.text !== rendered) {
        const replacement = this.replace(head.seq, rendered)
        updates.push(replacement)
        if (sections !== undefined) this.remember(replacement.message, sections)
      } else if (sections !== undefined) this.remember(head.message, sections)
      return updates
    }
    if (incremental) {
      if (previous.needsRebuild && latest.text === rendered) {
        this.remember(latest.message, sections)
        return []
      }
      const admission = assembleSystemAdmission(previous, sections)
      if (admission.kind === 'rebuild') {
        const updates = nodes.slice(1).filter(node => node.text !== '').map(node => this.replace(node.seq, ''))
        this.remember(admission.message, sections)
        updates.push({ ...this.replace(head.seq, ''), message: admission.message })
        return updates
      }
      return admission.messages.map((message) => {
        this.remember(message, sections)
        return { message, intent: { surfaceOp: 'append' } }
      })
    }
    if (latest.text === rendered) return []
    return [{ message: this.initial(rendered, sections), intent: { surfaceOp: 'append' } }]
  }

  private replace(seq: SessionSeq, text: string): SystemPromptCommit {
    return {
      message: createSystemMessage(text),
      intent: { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] },
    }
  }
}

/** Tracks the last retained runtime-context snapshot without owning its commit. */
export class RuntimeContextProjection {
  /** `undefined` means no snapshot ever existed; `null` means none is retained. */
  private retained: {
    seq: SessionSeq
    text: string | undefined
    sections: readonly ContextSnapshotSection[] | undefined
  } | null | undefined

  /**
   * Restore projection state once, then follow authoritative session events.
   * @param ctx - agent-scoped event context.
   * @param session - session receiving projected messages.
   */
  constructor(ctx: Context, session: Session) {
    const surface = new Set(session.surface.nodes)
    for (const event of eventsNewestFirst(session)) {
      if (event.type !== 'user/message' || !isOwned(event.data)) continue
      this.retained ??= null
      if (surface.has(event.seq)) {
        this.retained = { seq: event.seq, text: textOf(event.data), sections: sectionsOf(event.data) }
        break
      }
    }

    ctx.on('session/event', (subject, event) => {
      if (subject !== session) return
      if (event.type === 'user/message' && isOwned(event.data)) {
        this.retained = { seq: event.seq, text: textOf(event.data), sections: sectionsOf(event.data) }
      } else if (this.retained
        && isReplacementSurfaceEvent(event)
        && event.sourceEventSeqs?.includes(this.retained.seq) === true) {
        this.retained = null
      }
    })
  }

  /**
   * Create an uncommitted snapshot only when the retained value differs.
   * @param current - fully rendered dynamic context.
   * @param sections - named contributions that formed the current snapshot.
   * @returns a candidate user message, or `undefined` when no update is needed.
   */
  project(current: string, sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
    if (this.retained === undefined && current.length === 0) return
    if (this.retained?.sections !== undefined && deepEqualJson(this.retained.sections, sections)) return
    const intro = this.retained === undefined
      ? 'The following information describes your current session:'
      : 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
    const snapshot = current.length === 0 ? CLEARED : `${intro}\n\n${current}`
    // Restored entries that predate the snapshot form compare on their text.
    if (this.retained?.sections === undefined
      && (this.retained?.text === snapshot || (current.length > 0 && this.retained?.text === current))) return
    return createUserMessage({
      content: [{ type: 'text', text: snapshot }],
      // The cleared marker has no contributions left to attribute.
      source: sections.length === 0
        ? { kind: SOURCE }
        : { kind: SOURCE, form: 'snapshot', sections },
    })
  }
}
