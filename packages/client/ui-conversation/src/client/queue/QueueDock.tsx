// Queue dock entry: renders the authoritative transient inbox snapshot and
// addresses per-row mutations through the session-scoped conversation face.
//
// The 'conversation.input.dock' SlotMap declaration lives in
// ../contract/slots.ts beside the other input-region slots.
import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { PendingSubmission, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import {
  IconCheckOutline16, IconChevronDownOutline14, IconChevronUpOutline14, IconCloseOutline16,
  IconEditOutline16, IconQueueOutline14, IconSendOutline14, IconTrashOutline16, InlineEditor, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MessageImageLoader } from '../contract/slots.ts'
import type { QueueAction, QueueItemId, QueueRow } from '../contract/queue.ts'
import { NS } from '../locales.ts'
import { messageSender } from '../message-sender.ts'
import css from './QueueDock.module.css'

/** Queue operations injected by the session-scoped registration. */
export interface QueueDockInjected {
  updateQueue: (itemId: QueueItemId, action: QueueAction) => Promise<void>
  /** Append unsent text to this editor's original Session while it remains writable. */
  appendToDraft: (text: string) => boolean
  notify: (level: 'info' | 'error', text: string) => void
  /** Resolve one durable queued image through the session authorization scope. */
  loadImage: MessageImageLoader
}

const EMPTY_PENDING_SUBMISSIONS: readonly PendingSubmission[] = []

/** Durable image references carried by one queued row. */
function queueImageRefs(content: QueueRow['content']): ImageAttachmentRef[] {
  return content.flatMap((block) => {
    if (block.type !== 'image') return []
    // Queue frames are wire data; retain a defensive guard for older fixtures
    // and foreign peers that carry an image marker without its reference.
    const attachment = (block as { attachment?: unknown }).attachment
    return typeof attachment === 'object' && attachment !== null
      ? [attachment as ImageAttachmentRef]
      : []
  })
}

/** One durable queued image thumbnail; a failed read keeps an empty placeholder. */
function QueueThumb({ attachment, loadImage, label }: {
  attachment: ImageAttachmentRef
  loadImage: MessageImageLoader
  label: string
}) {
  const [url, setUrl] = useState<string | null>(() => loadImage.peek?.(attachment) ?? null)
  useEffect(() => {
    let alive = true
    setUrl(loadImage.peek?.(attachment) ?? null)
    void loadImage(attachment).then(
      (resolved) => { if (alive) setUrl(resolved) },
      () => { /* Keep the placeholder; the transcript surface owns diagnostics. */ },
    )
    return () => { alive = false }
  }, [attachment, loadImage])
  return url === null
    ? <span className={css.thumb} aria-hidden="true" />
    : <img className={css.thumb} src={url} alt={label} />
}

/** Full props of a dock entry: InputZone owner share + session standard kit + global seat + the locale seat. */
export type QueueDockProps = PropsRuntime<'conversation.input.dock'> & QueueDockInjected & PropsLocale<'conversation'>

/**
 * Queue strip: one item renders directly; multiple items default to a
 * collapsible count header; an empty queue renders nothing.
 */
export function QueueDock({ sessionId, useSession, updateQueue, appendToDraft, notify, loadImage, t }: QueueDockProps) {
  const inbox = useSession(s => s.queue)
  const pendingSubmissions = useSession(s => s.pendingSubmissions ?? EMPTY_PENDING_SUBMISSIONS)
  const queue = useMemo(() => {
    const rows = inbox.filter(row => row.placement === 'queued')
    // A transcript submission stays in Chat even after the Host queues its
    // message; its Inbox row must not also surface in the Dock.
    const inChat = new Set(
      pendingSubmissions.filter(item => item.placement === 'transcript')
        .map(item => item.requestId as string),
    )
    return inChat.size === 0 ? rows : rows.filter(row => row.rpcId === undefined || !inChat.has(row.rpcId))
  }, [inbox, pendingSubmissions])
  const pendingQueue = useMemo(() => {
    const admitted = new Set(queue.flatMap(row => row.rpcId === undefined ? [] : [row.rpcId]))
    return pendingSubmissions.filter(submission => (
      submission.placement === 'queued' && !admitted.has(submission.requestId)
    ))
  }, [pendingSubmissions, queue])
  const rowCount = queue.length + pendingQueue.length
  const running = useSession(s => s.running)
  const queueMutable = useSession(s => !s.removed && (s.subagent === null || s.subagent.address.mode === 'continuable'))
  const [edit, setEditing] = useState<{
    sessionId: SessionId
    id: QueueItemId
    original: string
    text: string
    appendToDraft: QueueDockInjected['appendToDraft']
  } | null>(null)
  const editing = edit?.sessionId === sessionId ? edit : null
  const [busy, setBusy] = useState(false)
  const actionInFlight = useRef(false)
  const [collapsed, setCollapsed] = useState(true)
  const listId = useId()

  useEffect(() => {
    if (rowCount === 0 && !collapsed) setCollapsed(true)
    if (edit === null) return
    if (editing === null || !queueMutable) {
      setEditing(null)
      return
    }
    // A row may leave before its edit receipt arrives. Only a failed save
    // or text typed after the submitted revision still belongs in the draft.
    if (busy || queue.some(row => row.id === editing.id)) return
    setEditing(null)
    if (editing.text !== editing.original && editing.text.trim() !== '' && !editing.appendToDraft(editing.text)) {
      notify('error', t('queue.editFailed'))
    }
  }, [busy, collapsed, edit, editing, notify, queue, queueMutable, rowCount, t])

  if (rowCount === 0) return null

  const interactionActive = queueMutable && (editing !== null || busy)
  const expanded = !collapsed || interactionActive
  const listVisible = rowCount === 1 || expanded

  const applyAction = async (
    itemId: QueueItemId,
    action: QueueAction,
    failure: string,
    saved?: () => void,
  ): Promise<void> => {
    // Another Enter can arrive before the disabled buttons have rendered.
    if (actionInFlight.current) return
    actionInFlight.current = true
    setBusy(true)
    try {
      await updateQueue(itemId, action)
      saved?.()
    } catch {
      notify('error', failure)
    } finally {
      actionInFlight.current = false
      setBusy(false)
    }
  }

  const saveEdit = async (): Promise<void> => {
    if (editing === null || editing.text.trim() === '') return
    await applyAction(
      editing.id,
      { kind: 'edit', content: [{ type: 'text', text: editing.text }] },
      t('queue.editFailed'),
      () => { setEditing(current => current === editing ? null : current) },
    )
  }

  return (
    <div className={css.dock} data-queue-dock="">
      <div className={css.panel}>
        {rowCount > 1 && (
          <button
            type="button"
            className={css.header}
            aria-controls={listId}
            aria-expanded={expanded}
            disabled={interactionActive}
            onClick={() => { setCollapsed(value => !value) }}
          >
            <span className={css.lead} aria-hidden><IconQueueOutline14 /></span>
            <span className={css.count}>{t('queue.count', { n: rowCount })}</span>
            <span className={css.chevron} aria-hidden>
              {expanded ? <IconChevronDownOutline14 /> : <IconChevronUpOutline14 />}
            </span>
          </button>
        )}
        <ul id={listId} className={css.list} hidden={!listVisible}>
          {listVisible && queue.map((row) => {
            const imageRefs = queueImageRefs(row.content)
            const sender = messageSender(row)
            return (
              <li key={row.id} className={css.row}>
                {/* Single-item strip has no count header, so the row itself carries the queue glyph. */}
                {rowCount === 1 && <span className={css.lead} aria-hidden><IconQueueOutline14 /></span>}
                {editing?.id === row.id
                  ? (
                    <InlineEditor
                      value={editing.text}
                      label={t('queue.edit')}
                      onChange={(text) => { setEditing({ ...editing, text }) }}
                      onSave={() => { void saveEdit() }}
                      onCancel={() => { setEditing(null) }}
                    />
                  )
                  : (
                    <>
                      {sender !== undefined && <span className={css.sender} title={sender.name}>{sender.name}</span>}
                      {imageRefs.length > 0 && (
                        <span className={css.thumbs}>
                          {imageRefs.map((attachment, index) => (
                            <QueueThumb
                              key={`${attachment.attachmentId}:${String(index)}`}
                              attachment={attachment}
                              loadImage={loadImage}
                              label={t('queue.image')}
                            />
                          ))}
                        </span>
                      )}
                      {row.preview !== '' && <span className={css.preview}>{row.preview}</span>}
                    </>
                  )}
                {queueMutable && <div className={css.actions}>
                  {editing?.id === row.id
                    ? (
                      <>
                        <Tooltip portal label={t('queue.save')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.save')}
                            disabled={busy || editing.text.trim() === ''}
                            onClick={() => { void saveEdit() }}
                          >
                            <IconCheckOutline16 size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.cancelEdit')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.cancelEdit')}
                            disabled={busy}
                            onClick={() => { setEditing(null) }}
                          >
                            <IconCloseOutline16 size={14} />
                          </button>
                        </Tooltip>
                      </>
                    )
                    : (
                      <>
                        <Tooltip portal label={t('queue.edit')} side="bottom" delayMs={500} disabled={row.text === null}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.edit')}
                            // Disabled buttons fire no hover events, so the
                            // unsupported hint stays a native title.
                            title={row.text === null ? t('queue.edit.unsupported') : undefined}
                            disabled={busy || row.text === null}
                            onClick={() => {
                              if (row.text !== null) {
                                setEditing({ sessionId, id: row.id, text: row.text, original: row.text, appendToDraft })
                              }
                            }}
                          >
                            <IconEditOutline16 size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.remove')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.remove')}
                            disabled={busy}
                            onClick={() => {
                              void applyAction(
                                row.id,
                                { kind: 'remove' },
                                t('queue.removeFailed'),
                              )
                            }}
                          >
                            <IconTrashOutline16 size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.steer')} side="bottom" delayMs={500} disabled={!running}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.steer')}
                            title={running ? undefined : t('queue.steer.unavailable')}
                            disabled={busy || !running}
                            onClick={() => {
                              void applyAction(
                                row.id,
                                { kind: 'steer' },
                                t('queue.steerFailed'),
                              )
                            }}
                          >
                            <IconSendOutline14 />
                          </button>
                        </Tooltip>
                      </>
                    )}
                </div>}
              </li>
            )
          })}
          {listVisible && pendingQueue.map((submission: PendingSubmission) => (
            <li key={submission.requestId} className={css.row} data-submission-echo="">
              {rowCount === 1 && <span className={css.lead} aria-hidden><IconQueueOutline14 /></span>}
              {submission.images.length > 0 && (
                <span className={css.thumbs}>
                  {submission.images.map((image, index) => (
                    <img
                      key={`${image.previewUrl}:${String(index)}`}
                      className={css.thumb}
                      src={image.previewUrl}
                      alt={t('queue.image')}
                    />
                  ))}
                </span>
              )}
              {submission.text !== '' && <span className={css.preview}>{submission.text}</span>}
              <span className={css.status} role="status">{t(submission.received ? 'queue.received' : 'queue.sending')}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

/**
 * The dock entry as a plain registrant plugin. The conversation service is
 * the action contract; the slot declaration has an independent lifecycle boundary.
 */
export const queueDockEntry = {
  name: 'conversation-queue-dock',
  inject: ['slots', 'conversation', 'sessions'],
  /**
   * Register the queue strip as the terminal input-dock entry (order 20).
   * @param ctx - registrant context (disposal rides ctx.effect inside slots.register).
   */
  apply(ctx: Context): void {
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
      name: 'conversation.input.dock',
      id: 'queue',
      order: 20,
      locale: NS,
      inject: (sessionId: SessionId): QueueDockInjected => {
        const actx = ctx.sessions.scope(sessionId)
        if (actx === undefined) throw new Error(`queue dock: session "${sessionId}" resolved no scope`)
        const conversation = actx.get('conversation')
        if (conversation === undefined) throw new Error('queue dock: conversation service unavailable')
        return {
          updateQueue: (itemId, action) => conversation.updateQueue(itemId, action),
          appendToDraft: conversation.captureDraftAppender(sessionId),
          notify: (level, text) => {
            if (ctx.sessions.scope(sessionId) === actx) conversation.input.for(actx).notify(level, text)
          },
          loadImage: Object.assign(
            (attachment: ImageAttachmentRef) => conversation.resolveImage(sessionId, attachment),
            { peek: (attachment: ImageAttachmentRef) => conversation.peekImage(sessionId, attachment) },
          ),
        }
      },
    }, QueueDock))
  },
}
