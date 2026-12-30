/** A recorded project question uses the chat card, with the Gateway owning submission and receipts. */
import { useEffect, useRef, useState } from 'react'
import type { ObservableSnapshot, ProjectUiPolicySnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { QuestionAnswer, QuestionComposerProps } from './contract/slots.ts'
import type { QuestionDraftProgress } from './draft-store.ts'
import { projectDecision, type DecisionOperation } from './project-decision.ts'
import type { projectQuestionAddress } from './project-question.ts'
import { QuestionForm } from './QuestionComposer.tsx'
import css from './ProjectQuestionView.module.css'

type Props = PropsRuntime<'conversation.chat.node', 'project-question'> & PropsLocale<'question'> & InjectFace<{
  address: ReturnType<typeof projectQuestionAddress>
  resolveText: QuestionComposerProps['resolveText']
  hooks: { projectPolicy: ObservableSnapshot<ProjectUiPolicySnapshot | undefined> }
}>

interface Draft {
  key: string
  progress: QuestionDraftProgress
}

type DecisionResult = Exclude<Awaited<ReturnType<typeof projectDecision>>, string>
type PanelProps = Pick<Props, 't' | 'resolveText'> & {
  url: string
  questions: Props['node']['data']['questions']
  choices: Props['node']['data']['choices']
  draft: Draft | undefined
  save: (draft: Draft | undefined) => void
  close: () => void
}

function DecisionPanel({ url, questions, choices, draft, save, close, t, resolveText }: PanelProps) {
  const request = useRef<AbortController | null>(null)
  const [result, setResult] = useState<DecisionResult>()
  const row = result?.decision
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<'denied' | 'failed' | 'conflict' | 'invalid' | 'uncertain'>()
  const [uncertain, setUncertain] = useState<DecisionOperation>()
  const key = url + '#' + String(row?.version)
  const editable = row?.canAnswer === true && row.state === 'open' && !row.historical

  async function load(operation?: DecisionOperation) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setNotice(undefined)
    const response = await projectDecision(url, controller.signal, operation)
    if (controller.signal.aborted) return
    request.current = null
    setBusy(false)
    setUncertain(response === 'uncertain' ? operation : undefined)
    if (typeof response === 'string') {
      setNotice(response)
      if (response !== 'invalid' && response !== 'uncertain') setResult(undefined)
      if (response === 'denied' || response === 'conflict') save(undefined)
      return
    }
    const { decision } = response
    if (!decision.canAnswer || draft?.key !== url + '#' + String(decision.version)) save(undefined)
    setResult(response)
  }

  useEffect(() => {
    void load()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [])

  const submit = (answer?: QuestionAnswer) => {
    if (!row || busy || uncertain) return
    const id = crypto.getRandomValues(new Uint32Array(4)).join('-')
    void load({ id, version: row.version, ...(answer && { answer }) })
  }
  const earlier = !busy && !notice && result?.earlier
  const confirmation = earlier && row && (
    <div role="status" className={css.receipt}>
      {t(earlier.state === 'received' ? 'project.earlierAnswer' : 'project.earlierWithdrawal',
        { version: earlier.version, current: row.version })}
    </div>
  )
  const review = row && !row.historical && row.state !== 'adopted' && row.continuation === 'needs-review'
  if (editable && !uncertain) {
    const progress = draft?.key === key ? draft.progress : {
      index: 0, drafts: questions.map(() => ({ selected: [], custom: '', skipped: false })),
    }
    return (
      <>
        {confirmation}
        {review && <div role="status">{t('project.needs-review')}</div>}
        <QuestionForm
          key={key} requestKey={row.decisionId} questions={questions} choices={choices} progress={progress} t={t} resolveText={resolveText}
          replaceProgress={(index, drafts) => { setNotice(undefined); save({ key, progress: { index, drafts } }) }}
          send={submit} dismissFlow={close} busy={busy ? 'answer' : null} error={notice === 'invalid' ? 'project.invalid' : undefined}
        />
      </>
    )
  }

  const all = new URL(url, location.origin)
  for (const name of ['decisionId', 'sessionId', 'callId']) all.searchParams.delete(name)
  const receipt = row?.answer
  return (
    <div className={css.question} aria-busy={busy}>
      <div className={css.heading}>
        <span>{t('project.title')}</span>
        <button type="button" className={css.toggle} onClick={close} disabled={busy}>{t('project.hide')}</button>
      </div>
      {questions.map((question) => {
        const answer = receipt?.answers.find(item => item.id === question.id)
        const names = answer?.selected.map(label => choices?.questionId === question.id
          ? choices.options.find(item => item.label === label)?.name ?? label : label)
        return <p key={question.id}>{question.question}
          {names && <span className={css.answer}>{[...names, answer?.custom].filter(Boolean).join(' · ')}</span>}
        </p>
      })}
      {confirmation}
      <div role="status">
        {notice ? t(`project.${notice}`) : row && (
          row.state === 'adopted' ? t('project.adopted') + ' · ' + t(row.historical ? 'project.readOnly' : `project.${row.continuation}`)
            : review ? t('project.needs-review')
              : t(!row.historical && row.state === 'received' ? 'project.received' : 'project.readOnly')
        )}
      </div>
      {receipt && <div className={css.receipt}>{t('project.receipt', { version: receipt.version, member: receipt.actorDisplayName || String(receipt.actorUserId) })}</div>}
      {notice !== 'denied' && (!busy || row) && (
        <div className={css.actions}>
          {uncertain ? <Button variant="outline" disabled={busy} onClick={() => { void load(uncertain) }}>{t('project.check')}</Button> : (
            <>
              <button type="button" className={css.toggle} disabled={busy} onClick={() => { void load() }}>{t('project.refresh')}</button>
              {row?.canWithdraw && <Button variant="outline" disabled={busy} onClick={() => { submit() }}>{t('project.withdraw')}</Button>}
            </>
          )}
          <a className={css.toggle} href={row?.canVoid ? url : all.href} target="_blank" rel="noopener">{t(row?.canVoid ? 'project.details' : 'project.all')}</a>
        </div>
      )}
    </div>
  )
}

/**
 * Open the latest question inline. Revalidate every time a question reopens or its account reconnects.
 * @param props - Recorded question and its account-scoped Gateway address.
 * @returns A shared answer card or a compact link back to the recorded question.
 */
export function ProjectQuestionView({ node, t, address, resolveText, useProjectPolicy, useSession }: Props) {
  const principal = useProjectPolicy(policy => policy?.verifiedAccountId)
  const location = node.location
  const turn = location.kind === 'step' || location.kind === 'turn' ? location.turn.turn : undefined
  const latest = useSession(s => s.chat.timeline.turnOrder.at(-1))
  const [opened, setOpened] = useState<{ url: string; turn: number | undefined } | null>()
  const [draft, save] = useState<Draft>()
  const { decisionId, callId, questions } = node.data
  const url = principal === undefined ? undefined : address?.(decisionId, callId, principal)
  // A new turn can adopt the answer. Drop stale withdrawal controls even after a manual reopen.
  const open = url !== undefined && (opened === undefined
    ? turn !== undefined && turn === latest
    : opened?.url === url && opened.turn === latest)
  return (
    <section data-project-question={decisionId} aria-label={t('project.title')}>
      {open ? (
        <DecisionPanel key={url} url={url} questions={questions} choices={node.data.choices} draft={draft} save={save}
          t={t} resolveText={resolveText} close={() => { setOpened(null) }} />
      ) : (
        <div className={css.question}>
          <div className={css.heading}>
            <span>{t('project.title')}</span>
            {url && (
              <button type="button" className={css.toggle} aria-expanded={false} onClick={() => { setOpened({ url, turn: latest }) }}>
                {t('project.open')}
              </button>
            )}
          </div>
          {questions.map(question => <p key={question.id}>{question.question}</p>)}
        </div>
      )}
    </section>
  )
}
