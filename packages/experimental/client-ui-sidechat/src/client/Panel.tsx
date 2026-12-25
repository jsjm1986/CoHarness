import { useState } from 'react'
import { IconQueueOutline14, IconRightUpOutline14, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { createSidechat } from './control.ts'
import type { NS } from './locales.ts'
import css from './Panel.module.css'

type Props = PropsRuntime<'conversation.session.header.actions'> & PropsLocale<typeof NS> & InjectFace<ReturnType<typeof createSidechat>>

/**
 * Present the current source's side conversations and their management actions.
 * @param props - session header and injected controls.
 * @returns a trigger and an on-demand dialog for eligible sessions.
 */
export function SidePanel({ sessionId, useListing, useFeedback, children, eligible, focus, fork, manage, undo, t }: Props) {
  const [dialog, show] = useState<SessionId>()
  const [editing, edit] = useState<{ id: SessionId; name?: string }>()
  const feedback = useFeedback(value => value?.source === sessionId ? value : undefined)
  useListing(value => value)
  if (!eligible(sessionId)) return null
  const rows = children(sessionId)
  const archived = feedback?.archived
  const close = () => { show(undefined); edit(undefined) }
  const notice = feedback?.notice ? <span role="status">{t(feedback.notice)}</span> : null
  return (
    <div className={css.controls}>
      <button type="button" aria-label={t('title')} title={t('title')} onClick={() => { show(sessionId) }}>
        <IconQueueOutline14 />{rows.length || null}
      </button>
      {dialog !== sessionId && notice}
      <Modal open={dialog === sessionId} title={t('title')} closeLabel={t('close')} onClose={close} mobilePresentation="sheet">
        <div className={css.content}>
          <button type="button" data-modal-autofocus="" disabled={feedback?.busy} onClick={() => { close(); void fork(sessionId) }}>
            {t('command')}
          </button>
          {rows.map(row => (
            <div className={css.row} key={row.id}>
              <button type="button" className={css.title} onClick={() => { close(); focus(sessionId, row.id) }}>{row.displayTitle}</button>
              {editing?.id === row.id ? (
                <>
                  {editing.name !== undefined && (
                    <input aria-label={t('rename')} value={editing.name} onChange={(event) => { edit({ id: row.id, name: event.target.value }) }} />
                  )}
                  <button type="button" onClick={() => { edit(undefined) }}>{t('cancel')}</button>
                  <button type="button" disabled={feedback?.busy || editing.name?.trim() === ''} onClick={() => {
                    void manage(sessionId, row.id, editing.name === undefined ? 'archive' : 'rename', editing.name)
                    edit(undefined)
                  }}>{t(editing.name === undefined ? 'confirm' : 'save')}</button>
                </>
              ) : (
                <>
                  <button type="button" disabled={feedback?.busy} onClick={() => { edit({ id: row.id, name: row.displayTitle }) }}>{t('rename')}</button>
                  <button type="button" disabled={feedback?.busy} onClick={() => { void manage(sessionId, row.id, 'copy') }}>{t('copy')}</button>
                  <button type="button" disabled={feedback?.busy || row.running || Boolean(row.pendingInteraction)}
                    onClick={() => { edit({ id: row.id }) }}>{t('archive')}</button>
                </>
              )}
            </div>
          ))}
          {notice}
          {archived && <button type="button" onClick={() => { undo(sessionId, archived) }}>{t('undo')}</button>}
        </div>
      </Modal>
    </div>
  )
}

type QuoteProps = PropsRuntime<'conversation.chat.assistant-actions'> & PropsLocale<typeof NS>
  & InjectFace<Pick<ReturnType<typeof createSidechat>, 'hooks' | 'quote' | 'canQuote'>>

/**
 * Quote the final, visible text of one side reply in its original parent's unsent draft.
 * @param props - selected message and verified parent operation.
 * @returns an action only for a visible side chat of the selected conversation.
 */
export function QuoteSideReply({ sessionId, messageId, canQuote, useListing, useSession, quote, t }: QuoteProps) {
  const parent = useListing(({ current }) => current && canQuote(current, sessionId) ? current : undefined)
  const reply = useSession(value => parent && value.nodes.find(node => node.kind === 'assistant' && node.messageId === messageId))
  const [notice, show] = useState<'inserted' | 'failed'>()
  if (!parent || reply?.kind !== 'assistant') return null
  const text = reply.blocks.flatMap(block => block.kind === 'text' ? [block.text] : []).join('\n')
  if (!text.trim()) return null
  return (
    <span className={css.controls}>
      <button type="button" aria-label={t('insert')} title={t('insert')}
        onClick={() => { show(quote(parent, sessionId, text) ? 'inserted' : 'failed') }}>
        <IconRightUpOutline14 />
      </button>
      {notice && <span role="status">{t(notice)}</span>}
    </span>
  )
}
