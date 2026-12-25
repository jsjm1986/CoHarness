/** A single-use owner decision for one GitLab request. */
import clsx from 'clsx'
import { useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ForgeWriteFrame, ForgeWriteId } from '../types.ts'
import type { NS } from './locales.ts'
import type { StreamSnapshot } from './source.ts'
import css from './WriteConfirmation.module.css'

/** Connection-local confirmation subscription and its one-shot answer action. */
export interface WriteConfirmationInjected {
  readonly hooks: { readonly prompt: HostObservable<StreamSnapshot<ForgeWriteFrame | null>> }
  readonly answer: (id: ForgeWriteId, accepted: boolean) => Promise<boolean>
}

type Props = PropsLocale<typeof NS> & InjectFace<WriteConfirmationInjected>

/**
 * Render one pending write. Dismissing it always declines.
 * @param props - owner connection's decision stream, sender and localized copy.
 * @returns a dialog for this write only.
 */
export function WriteConfirmation({ usePrompt, answer, t }: Props): ReactNode {
  const request = usePrompt(current => current.state?.prompt ?? null)
  const [submitted, setSubmitted] = useState<ForgeWriteId | null>(null)
  if (request === null) return null
  const pending = submitted === request.id
  const decide = (accepted: boolean): void => {
    if (pending) return
    setSubmitted(request.id)
    void answer(request.id, accepted).then((delivered) => {
      if (!delivered) setSubmitted(null)
    }, () => { setSubmitted(null) })
  }
  const decline = (): void => { decide(false) }
  return <Modal key={request.id} open onClose={decline} title={t('write.title')} closeLabel={t('write.decline')}
    contentClassName={clsx(css.content)} pinShortChrome footer={<>
      <Button variant="outline" disabled={pending} onClick={decline}>{t('write.decline')}</Button>
      <Button variant="primary" disabled={pending} onClick={() => { decide(true) }}>{t('write.allow')}</Button>
    </>}>
    <dl className={css.details}>
      <dt>{t('write.destination')}</dt>
      <dd>{request.url}<br />{request.account} (#{request.accountId}) · {request.host}</dd>
      <dt>{t('write.action')}</dt>
      <dd><code>{JSON.stringify(['glab', 'api', '--hostname', request.host, ...request.args])}</code></dd>
      {request.body !== null && <><dt>{t('write.body')}</dt><dd><code>{request.body}</code></dd></>}
    </dl>
  </Modal>
}
