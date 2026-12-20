import { useCallback, useMemo, useState } from 'react'
import type { ConversationSnapshot, TurnErrorNode } from '@deepseek-ai/dsh-client-runtime/client'
import { Button, hasMaskedCredential, Toast, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNode } from '../contract/chat-nodes.ts'
import { emptyDraftRevision } from '../contract/composer-submission.ts'
import type { ChatNodeViewProps } from '../contract/slots.ts'
import css from './MessageItem.module.css'

type FailureProps = ChatNodeViewProps<'turn-error'>
type DraftActionProps = Pick<FailureProps, 'useInput' | 'inputActions' | 't'> & { onConflict: () => void }
type Notice = 'copied' | 'copy.failed' | 'message.resource.draftChanged'

// undefined hides the action outside the idle tail. null leaves review
// guidance when the request cannot be safely restored.
function originalMessage(snapshot: ConversationSnapshot, failure: TurnErrorNode): string | null | undefined {
  const { chat } = snapshot
  const last = chat.order.at(-1)
  if (last === undefined || chat.timeline.turnOrder.at(-1) !== failure.turn || snapshot.openState !== 'open'
    || snapshot.removed || snapshot.running || snapshot.openTurn !== undefined || snapshot.subagent !== null
    || snapshot.pending.length || snapshot.pendingSubmissions?.length || snapshot.queue.length) return undefined
  const tail = chat.nodes.get(last)
  if (tail?.kind !== 'turn-error' && tail?.kind !== 'turn-tail') return undefined
  const turn = chat.timeline.turns.get(failure.turn)
  if (failure.step !== 1 || turn?.start === undefined || turn.end?.seq !== failure.seq) return null
  let text: string | null = null
  for (const key of chat.locations.getTurn(failure.turn)) {
    const node = chat.nodes.get(key) as ChatNode
    if (node.kind === 'context' || node.kind === 'system-prompt' || node.kind === 'turn-process'
      || node.kind === 'turn-error' || node.kind === 'turn-tail') continue
    if (node.kind !== 'user' || text !== null) return null
    const { content, source } = node.data
    // A document-only prompt is also one text block. Its attachment lives on the source.
    if (content.length !== 1 || content[0]?.type !== 'text'
      || typeof source !== 'object' || source === null || !('kind' in source) || source.kind !== 'user'
      || 'participant' in source || 'documents' in source) return null
    text = content[0].text
  }
  return text
}

function RestoreMessage({ text, useInput, inputActions, t, onConflict }: DraftActionProps & {
  text: string
}) {
  const revision = useInput(emptyDraftRevision)
  if (revision === undefined) return null
  const restore = () => {
    const span = { start: 0, end: 0, draftRev: revision }
    if (!inputActions.insertText(text, span, { onlyIfEmpty: true })) onConflict()
  }
  return <Button variant="soft" size="sm" onClick={restore}>{t('message.resource.restore')}</Button>
}

function RetryDraft({ node, sessionId, useSessions, useSession, ...actions }: DraftActionProps
  & Pick<FailureProps, 'node' | 'sessionId' | 'useSessions' | 'useSession'>) {
  const current = useSessions((sessions) => {
    const entry = sessions.byId[sessionId]
    return sessions.current === sessionId && entry !== undefined && !entry.running
      && entry.executionRestriction === undefined && entry.origin !== 'subagent'
  })
  const text = useSession(snapshot => originalMessage(snapshot, node.data))
  const plain = useMemo(() => typeof text === 'string' && text.trim() !== ''
    && !/@|(?:^|\s)\//u.test(text) && !hasMaskedCredential(text), [text])
  if (!current || text === undefined) return null
  if (!plain || text === null) return <span className={css.turnErrorMessage}>{actions.t('message.resource.review')}</span>
  return <RestoreMessage text={text} {...actions} />
}

/**
 * Offer a reviewable draft for eligible requests and copy only diagnostic fields.
 * @param props - session controls, terminal failure and known resource code.
 * @returns wrapping actions below the localized failure.
 */
export function ResourceFailureActions({ code, retryable, ...props }: FailureProps & {
  code: string
  retryable: boolean
}) {
  const { node: { data }, t } = props
  const [notice, setNotice] = useState<{ label: Notice; seq: number }>()
  const [copying, setCopying] = useState(false)
  const notify = (label: Notice) => { setNotice(previous => ({ label, seq: (previous?.seq ?? 0) + 1 })) }
  const dismiss = useCallback(() => { setNotice(undefined) }, [])
  const copy = () => {
    setCopying(true)
    const diagnostics = { code, time: new Date(data.time), turn: data.turn, step: data.step }
    void writeClipboard(JSON.stringify(diagnostics)).then((ok) => {
      setCopying(false)
      notify(ok ? 'copied' : 'copy.failed')
    })
  }
  return (
    <div className={css.resourceActions}>
      <code className={css.turnErrorCode}>{code}</code>
      {retryable && <RetryDraft {...props} onConflict={() => { notify('message.resource.draftChanged') }} />}
      <Button size="sm" onClick={copy} disabled={copying}>{t('message.resource.copy')}</Button>
      {notice !== undefined && (
        <Toast
          key={notice.seq}
          text={t(notice.label)}
          {...notice.label === 'copied' ? { tone: 'success' } : {}}
          onDone={dismiss}
        />
      )}
    </div>
  )
}
