/** A recorded business question opens its current, permission-checked form in place. */
import { useState, useSyncExternalStore } from 'react'
import type { ProjectUiPolicyRuntime } from '@deepseek-ai/dsh-client-runtime/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from './project-question.ts'
import css from './ProjectQuestionView.module.css'

type Props = PropsRuntime<'conversation.chat.node', 'project-question'> & PropsLocale<'question'> & {
  address: ((decisionId: string, callId: string, principalId: number) => string) | undefined
  policy: ProjectUiPolicyRuntime | undefined
}

/**
 * Render question text from history and mount the Gateway view only while the reader has it open.
 * @param props - chat node, localized labels and its exact project address.
 * @returns an inline question and, for a known assignment, its answer controls.
 */
export function ProjectQuestionView({ node, t, address, policy }: Props) {
  const principal = useSyncExternalStore(listener => policy?.subscribe(listener) ?? (() => {}),
    () => policy?.getSnapshot().verifiedAccountId)
  const [openedBy, setOpenedBy] = useState<number>()
  const { decisionId, callId, questions } = node.data
  const url = principal === undefined ? undefined : address?.(decisionId, callId, principal)
  const open = openedBy !== undefined && openedBy === principal
  return (
    <section className={css.question} data-project-question={decisionId} aria-label={t('project.title')}>
      {questions.map((question, index) => <p key={index}>{question}</p>)}
      {url !== undefined && (
        <>
          <button type="button" className={css.toggle} aria-expanded={open} onClick={() => { setOpenedBy(open ? undefined : principal) }}>
            {t(open ? 'project.hide' : 'project.open')}
          </button>
          {open && <iframe className={css.form} title={t('project.title')} src={url} />}
        </>
      )}
    </section>
  )
}
