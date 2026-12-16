/**
 * The read-aloud control in an assistant message's action row: a speaker while idle, four pulsing bars from the click
 * until sound, and a moving waveform while the reply is read. A second click stops the reading.
 */
import { useCallback } from 'react'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { CloudDestination, ReadAloudStatus } from '@deepseek-ai/dsh-experimental-read-aloud/types'
import type {} from '@deepseek-ai/dsh-experimental-read-aloud/remote'
import type { NS } from './locales.ts'
import { ReadControl } from './ReadControl.tsx'
import type { ReaderState } from './reader.ts'

/** Entry-injected reading state and the one verb of the control. */
export interface ReadAloudActionInjected {
  hooks: {
    reader: HostObservable<ReaderState>
    readAloudStatus: HostObservable<ReadAloudStatus>
  }
  /**
   * Start or stop reading one message of the entry's Session; a message whose reading was interrupted continues.
   * @param messageId - message of the clicked control.
   * @param cloud - confirmed provider and public origin, absent for local speech or a stop.
   */
  toggle: (messageId: MessageId, cloud?: CloudDestination) => void
}

/** Full props of one message's read-aloud control. */
export type ReadAloudActionProps = PropsRuntime<'conversation.chat.assistant-actions'>
  & InjectFace<ReadAloudActionInjected> & PropsLocale<typeof NS>

/**
 * One message's control. It is offered while synthesis is available and the current Peer may use it, and it stays
 * while this message is being read so the reading can always be stopped.
 * @param props - the owner's message identity, the injected state hooks and verb, and the translator.
 * @returns the control, or nothing while a reading cannot start.
 */
export function ReadAloudAction({ sessionId, messageId, toggle, useReader, useReadAloudStatus, t }: ReadAloudActionProps) {
  const cloud = useReadAloudStatus(status => status.synthesis?.cloud)
  const ready = useReadAloudStatus(status => status.state === 'ready')
  const phase = useReader(({ reading }) => reading?.sessionId === sessionId && reading.messageId === messageId ? reading.phase : undefined)
  const onToggle = useCallback((): void => {
    if (phase !== undefined) { toggle(messageId); return }
    if (cloud && !window.confirm(t('confirm.reply', { destination: cloud.destination }))) return
    toggle(messageId, cloud)
  }, [toggle, messageId, phase, cloud, t])
  if (!ready && phase === undefined) return null
  return <ReadControl phase={phase} idleLabel={t('read')} busyLabel={t('stop')} onToggle={onToggle} />
}
