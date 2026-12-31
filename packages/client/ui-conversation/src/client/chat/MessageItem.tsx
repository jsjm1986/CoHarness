// MessageItem: simple chat nodes — user and consumed-steering bubbles
// (right-aligned, with clock + copy IconActions; branch lives only under
// assistant answers), pending steering (copy only), context injection,
// compaction marker, retry disclosure, and unknown-surface JSON rows.

import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { memo, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  ModelRetryNode, PendingSubmission, TurnErrorNode, UserMessageNode,
} from '@deepseek-ai/dsh-client-runtime/client'
import { isSessionPersistenceFailureMessage, resourceFailure, threadMessageKind } from '@deepseek-ai/dsh-client-runtime/client'
import { IconBranchOutline16, JsonBlock, projectUserText, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNodeOwnerProps, ChatNodeViewProps, ChatViewSlotProps, MessageImageSource } from '../contract/slots.ts'
import { CompactionActivityItem, CompactionItem } from './CompactionItem.tsx'
import { ContextInjectionRow } from './ContextInjectionRow.tsx'
import { MessageIconActions } from './MessageIconActions.tsx'
import { ResourceFailureActions } from './ResourceFailureActions.tsx'
import { messageSender } from '../message-sender.ts'
import css from './MessageItem.module.css'

type UserImage = Extract<UserMessageNode['content'][number], { type: 'image' }>

function contentParts(content: readonly unknown[]): {
  text: string
  images: MessageImageSource[]
  rest: unknown[]
} {
  const texts: string[] = []
  const images: MessageImageSource[] = []
  const rest: unknown[] = []
  for (const block of content) {
    const b = block as { type?: string; text?: string; attachment?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b.type === 'image' && b.attachment !== undefined) {
      images.push({ attachment: (b as UserImage).attachment })
    }
    else rest.push(block)
  }
  return { text: texts.join(''), images, rest }
}

function retrySeconds(milliseconds: number): number {
  return Math.max(1, Math.ceil(milliseconds / 1_000))
}

interface RetryCountdown {
  deadline: number
  seconds: number
}

function ModelRetryItem({ node, active, t }: {
  node: ModelRetryNode
  active: boolean
  t: ChatViewSlotProps['t']
}) {
  // Anchor the host-scheduled delay to this browser's first render of the
  // retry node. Host event time and Date.now() may belong to different clocks.
  const deadline = useMemo(() => Date.now() + node.delayMs, [node.delayMs, node.seq])
  const scheduledSeconds = retrySeconds(node.delayMs)
  const maximum = node.mode === 'normal' ? node.maxRetries : '∞'
  const [countdown, setCountdown] = useState<RetryCountdown>(() => ({
    deadline,
    seconds: retrySeconds(deadline - Date.now()),
  }))
  const remainingSeconds = countdown.deadline === deadline
    ? countdown.seconds
    : retrySeconds(deadline - Date.now())

  useEffect(() => {
    if (!active) return
    const updateCountdown = (): number => {
      const next = retrySeconds(deadline - Date.now())
      setCountdown(current => (
        current.deadline === deadline && current.seconds === next
          ? current
          : { deadline, seconds: next }
      ))
      return next
    }
    if (updateCountdown() === 1) return
    const timer = window.setInterval(() => {
      if (updateCountdown() === 1) window.clearInterval(timer)
    }, 250)
    return () => { window.clearInterval(timer) }
  }, [active, deadline])

  const label = active
    ? t('message.retry.active')
    : node.retryState === 'cancelled'
      ? t('message.retry.cancelled')
      : node.retryState === 'started'
        ? t('message.retry.started')
        : t('message.retry.scheduled')
  const seconds = active ? remainingSeconds : scheduledSeconds
  const resource = resourceFailure(node.failure.code)

  return (
    <details className={css.retryRow} data-active={active || undefined}>
      <summary className={css.retrySummary}>
        <span className={css.retryText} role="status">
          {t('message.retry.status', { label, retry: node.retry, maximum, seconds })}
        </span>
      </summary>
      <div className={css.retryDetails}>
        <div>
          <span className={css.retryDetailLabel}>{t('message.retry.delay')}</span>
          {t('duration.milliseconds', { milliseconds: Math.round(node.delayMs) })}
        </div>
        <div>
          <span className={css.retryDetailLabel}>{t('message.retry.failure')}</span>
          {resource === undefined ? node.failure.message : t(resource.hint)}
        </div>
      </div>
    </details>
  )
}

// Recorded hook stops carry only a reason string. Translate these two exact Gateway notices for display only.
const gatewayStop = 'Gateway execution authority was revoked or could not be verified.'
const gatewayStopWithQueue = gatewayStop + ' Remaining queued input is kept. Send a new message to continue.'

/** Persistent, turn-positioned feedback for a terminal failure. */
function TurnErrorItem({ node, t }: {
  node: TurnErrorNode
  t: ChatViewSlotProps['t']
}) {
  const persistenceFailure = isSessionPersistenceFailureMessage(node.message)
  const interrupted = node.code === 'INTERRUPTED'
  let message = node.message
  if (persistenceFailure) message = t('message.turnError.persistence')
  else if (interrupted) message = t('message.failure.interrupted')
  else if (node.code === undefined && message === gatewayStop) message = t('message.failure.access')
  else if (node.code === undefined && message === gatewayStopWithQueue) message = t('message.failure.accessQueued')
  const code = node.code === 'UNKNOWN' || persistenceFailure ? undefined : node.code
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="error" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.turnErrorTitle}>{interrupted ? t('message.taskStopped') : t('message.turnError')}</span>{' '}
        <span className={css.turnErrorMessage}>{message}</span>
      </div>
      {code !== undefined && <code className={css.turnErrorCode}>{code}</code>}
    </div>
  )
}

/** Persistent, turn-positioned notice for a turn ended at the output-token cap. */
function TurnMaxTokensItem({ t }: {
  t: ChatViewSlotProps['t']
}) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="warning" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.maxTokensTitle}>{t('message.maxTokens')}</span>
        <span className={css.turnErrorMessage}>{t('message.maxTokens.hint')}</span>
      </div>
    </div>
  )
}

/** Right-aligned bubble shared by user and steering rows. */
function UserStyleBubble({
  content, source, renderMessageImages, actions, pending = false, referenceLabels = [], skillNames = [],
  references, previewImages, deliveryStatus, t,
}: {
  content: readonly unknown[]
  source?: unknown
  renderMessageImages: ChatNodeOwnerProps['renderMessageImages']
  /** Optional IconActions (or similar) below the bubble; receives the joined text. */
  actions?: (text: string, attachments: number) => ReactNode
  /** Whether this is the Host-authoritative pre-admission steering projection. */
  pending?: boolean
  /** Exact session mention labels associated by the adjacent recall node. */
  referenceLabels?: readonly string[]
  /** Skill names the step's `skill-invocation` injections loaded for this message. */
  skillNames?: readonly string[]
  /** Available preview actions; pending submissions keep their references inert. */
  references?: Parameters<typeof projectUserText>[4]
  /** Local submission previews replacing content-derived durable images. */
  previewImages?: readonly MessageImageSource[]
  deliveryStatus?: string
  t: ChatViewSlotProps['t']
}): ReactNode {
  const forwarded = threadMessageKind(source, content)
  const { text, images: contentImages, rest } = contentParts(forwarded === undefined ? content : content.slice(1))
  const images = previewImages ?? contentImages
  const truncated = (total: number): string => t('json.truncated', { total })
  const showBubble = text !== '' || rest.length > 0
  const sender = messageSender(source)
  return (
    <div className={css.userRow} data-pending-steering={pending || undefined} data-time-hover-root>
      <div className={css.userStack}>
        {forwarded !== undefined && (
          <span className={css.sender} data-thread-message={forwarded}>
            {t(forwarded === 'MESSAGE' ? 'message.fromAgent' : 'message.fromChat')}
          </span>
        )}
        {sender !== undefined && (
          <div className={css.sender} data-message-sender>
            <span className={css.senderName}>{sender.name}</span>
            {sender.admin && <span className={css.senderRole}>{t('participant.admin')}</span>}
            {sender.guest && <span className={css.senderRole}>{t('participant.guest')}</span>}
          </div>
        )}
        {renderMessageImages({ images, align: 'end' })}
        {showBubble && <div className={css.bubble} data-quote-source={pending || deliveryStatus !== undefined ? undefined : 'user'}>
          {projectUserText(text, referenceLabels, skillNames, 'skill', references, { reveal: t('secret.reveal'), hide: t('secret.hide') })}
          {rest.map((block, i) => <JsonBlock key={i} label={t('message.extraBlock')} payload={block} truncatedLabel={truncated} />)}
        </div>}
        {deliveryStatus !== undefined && <span className={css.deliveryStatus} role="status">{deliveryStatus}</span>}
        {referenceLabels.length > 0 && (
          <div className={css.referenceSummary}>
            {t('message.referenceSummary', { labels: referenceLabels.join(t('message.referenceSeparator')) })}
          </div>
        )}
      </div>
      {actions?.(text, images.length + (typeof source === 'object' && source !== null && 'documents' in source && Array.isArray(source.documents) ? source.documents.length : 0))}
    </div>
  )
}

/**
 * Render one Host-authoritative pending steering item with the same visual
 * language as its eventual durable transcript node.
 * @param props - Pending message content and conversation translator.
 * @returns the pending steering bubble.
 */
export function PendingSteeringBubble({ content, source, renderMessageImages, t }: {
  source?: unknown
  content: readonly unknown[]
  renderMessageImages: ChatNodeOwnerProps['renderMessageImages']
  t: ChatViewSlotProps['t']
}): ReactNode {
  return (
    <UserStyleBubble
      content={content}
      source={source}
      renderMessageImages={renderMessageImages}
      pending
      t={t}
      actions={text => (
        <MessageIconActions
          text={text}
          clock="start"
          t={t}
        />
      )}
    />
  )
}

/** Render one local submission echo while its durable counterpart is pending. */
export function PendingSubmissionBubble({ submission, renderMessageImages, t }: {
  submission: PendingSubmission
  renderMessageImages: ChatNodeOwnerProps['renderMessageImages']
  t: ChatViewSlotProps['t']
}): ReactNode {
  const content = useMemo(
    () => (submission.text === '' ? [] : [{ type: 'text', text: submission.text }]),
    [submission.text],
  )
  const previewImages = useMemo<readonly MessageImageSource[]>(
    () => submission.images.map(image => ({
      preview: {
        url: image.previewUrl,
        ...(image.name === undefined ? {} : { name: image.name }),
        ...(image.width === undefined ? {} : { width: image.width }),
        ...(image.height === undefined ? {} : { height: image.height }),
      },
    })),
    [submission.images],
  )
  return (
    <UserStyleBubble
      content={content}
      renderMessageImages={renderMessageImages}
      pending={submission.placement === 'steering'}
      previewImages={previewImages}
      deliveryStatus={t(submission.received ? 'queue.received' : 'queue.sending')}
      t={t}
      actions={text => (
        <MessageIconActions
          text={text}
          time={submission.time}
          clock="start"
          t={t}
        />
      )}
    />
  )
}

/** User and admitted-steering keyed Chat renderer. */
export const UserMessageNodeView = memo(function UserMessageNodeView({
  node, renderMessageImages, openFile, openSkill, t, renderUserActions,
}: ChatNodeViewProps<'user' | 'steering'> & { renderUserActions?: PropsRenderSlots<'conversation.chat.user-actions'>['renderSlot'] }) {
  const data = node.data
  const turnStartSeq = node.kind === 'user' && (node.location.kind === 'turn' || node.location.kind === 'step')
    ? node.location.turn.start?.seq : undefined
  return (
    <UserStyleBubble
      content={data.content}
      source={data.source}
      renderMessageImages={renderMessageImages}
      references={{ openFile, openSkill }}
      {...data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }}
      {...data.skillNames === undefined ? {} : { skillNames: data.skillNames }}
      t={t}
      actions={(text, attachmentCount) => (
        <MessageIconActions
          text={text}
          time={data.time}
          clock="start"
          extraActions={turnStartSeq === undefined ? null : renderUserActions?.('conversation.chat.user-actions', {
            messageId: data.messageId, text, attachmentCount, turnStartSeq,
          })}
          t={t}
        />
      )}
    />
  )
})

/**
 * Mount the user-only action list. Steering and pending submissions have no
 * matching turn boundary and share only the bubble renderer.
 * @param props - durable user event and its child action list.
 * @returns the rendered message.
 */
export function DurableUserMessageNodeView(props: ChatNodeViewProps<'user'> & PropsRenderSlots<'conversation.chat.user-actions'>) {
  return <UserMessageNodeView {...props} renderUserActions={props.renderSlot} />
}

/**
 * Mark the exact inherited prefix in a fork or a seeded child Session.
 * @param props - localized conversation labels.
 * @returns a separator following the last inherited event.
 */
export function InheritedHistoryNodeView({ t }: ChatNodeViewProps<'inherited-history'>) {
  return <div className={css.inheritedHistory} role="separator" aria-label={t('message.inheritedHistory')}>
    <IconBranchOutline16 aria-hidden />{t('message.inheritedHistory')}
  </div>
}

/** Injected-context keyed Chat renderer. */
export const ContextMessageNodeView = memo(function ContextMessageNodeView({ node, useDisclosure, t }: ChatNodeViewProps<'context'>) {
  const data = node.data
  return (
    <ContextInjectionRow
      content={data.content}
      source={data.source}
      producer={data.producer}
      form={data.form}
      useDisclosure={useDisclosure}
      t={t}
    />
  )
})

/** Automatic compaction keyed Chat renderer. */
export const CompactionNodeView = memo(function CompactionNodeView({ node, t }: ChatNodeViewProps<'compaction'>) {
  return <CompactionItem node={node.data} t={t} />
})

/** Running, failed, or paused automatic compaction keyed Chat renderer. */
export const CompactionActivityNodeView = memo(function CompactionActivityNodeView({
  node, t,
}: Pick<ChatNodeViewProps<'compaction-activity' | 'compaction-paused'>, 'node' | 't'>) {
  return <CompactionActivityItem activity={node.data} t={t} />
})

/** Correlated retry-chain keyed Chat renderer. */
export const RetryNodeView = memo(function RetryNodeView({ node, t }: ChatNodeViewProps<'model-retry'>) {
  const data = node.data
  return <ModelRetryItem node={data.current} active={data.current.retryState === 'scheduled'} t={t} />
})

/** Terminal turn-error keyed Chat renderer. */
export const TurnErrorNodeView = memo(function TurnErrorNodeView(props: ChatNodeViewProps<'turn-error'>) {
  const { node, t } = props
  const { code } = node.data
  const resource = resourceFailure(code)
  if (code === undefined || resource === undefined) return <TurnErrorItem node={node.data} t={t} />
  return (
    <div className={css.turnErrorRow}>
      <StateDot state="error" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <div role="status">
          <span className={css.turnErrorTitle}>{t('message.turnError')}</span>{' '}
          <span className={css.turnErrorMessage}>{t(resource.hint)}</span>
        </div>
        <ResourceFailureActions {...props} code={code} retryable={resource.retryable} />
      </div>
    </div>
  )
})

/** Max-tokens turn-end notice keyed Chat renderer. */
export const TurnMaxTokensNodeView = memo(function TurnMaxTokensNodeView({ t }: ChatNodeViewProps<'turn-max-tokens'>) {
  return <TurnMaxTokensItem t={t} />
})

/** Explicit unknown-surface keyed Chat renderer. */
export const UnknownNodeView = memo(function UnknownNodeView({ node, t }: ChatNodeViewProps<'unknown'>) {
  const data = node.data
  return (
    <div className={css.contextRow}>
      <JsonBlock
        label={t('message.unknownSurface', { type: data.type })}
        payload={data.data}
        truncatedLabel={total => t('json.truncated', { total })}
      />
    </div>
  )
})
