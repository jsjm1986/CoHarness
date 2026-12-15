/**
 * GoalBar: the goal indicator docked above the message composer (input dock
 * strip). A present goal shows a goal glyph, a phase label, the truncated
 * objective, and actions to pause, resume, edit, or clear. Resume is available
 * for paused, blocked and disarmed active goals with rounds remaining. Goal
 * creation belongs to `/goal`; absent, loading, and complete goals render
 * nothing. Durable state comes from the Session projection; activation and
 * mutation callbacks come from the injected face. Blocked reasons expand
 * below the controls for pointer, touch, and keyboard access.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { GoalActivation, GoalRef, GoalSnapshot } from '@deepseek-ai/dsh-goal/client'
import {
  IconCheckOutline16, IconCloseOutline16, IconEditOutline16, IconGoalOutline16,
  IconPauseOutline16, IconPlayOutline16, IconTrashOutline16, InlineEditor, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { GoalActionResult, GoalBarActions, GoalBarInjected } from './slots.ts'
import type { GoalKey } from './locales.ts'
import css from './GoalBar.module.css'

export interface GoalBarProps extends GoalBarActions {
  /** Current goal snapshot; undefined = capability absent or loading, null = no goal set. */
  goal: GoalSnapshot | null | undefined
  /** Process-local continuation state; absent until confirmed for this goal revision. */
  activation?: GoalActivation
  /** A goal at its admitted round limit needs a higher budget before resuming. */
  roundsExhausted?: boolean
}

/** Strip label keys per visible phase; complete goals render nothing. */
const PHASE_LABELS = {
  active: 'phase.active',
  paused: 'phase.paused',
  blocked: 'phase.blocked',
} as const satisfies Record<string, GoalKey>

/** Strip label for an active goal using its process-local activation. */
function activeLabel(activation: GoalActivation | undefined, t: TranslateNS<'goal'>): string {
  if (activation === 'disarmed') return t('phase.active.disarmed')
  return t(PHASE_LABELS.active)
}

export function GoalBar({ goal, activation, roundsExhausted, onEdit, onPause, onResume, onClear, t }: GoalBarProps & PropsLocale<'goal'>) {
  const [editing, setEditing] = useState<GoalRef | null>(null)
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [clearedGoalId, setClearedGoalId] = useState<GoalSnapshot['id'] | null>(null)
  const pendingRef = useRef(false)

  // A new goal identity (cleared/completed/replaced externally) invalidates the local edit
  // state: without the reset a surviving draft's Enter would write over the NEW goal.
  const goalId = goal?.id
  useEffect(() => {
    setEditing(null)
    setActionError(null)
    setClearedGoalId(null)
  }, [goalId])

  // React state disables the controls on the next render; the ref closes the
  // same-render window so rapid clicks cannot submit the same CAS twice.
  const runAction = useCallback(async (action: () => Promise<GoalActionResult>): Promise<GoalActionResult | undefined> => {
    if (pendingRef.current) return undefined
    pendingRef.current = true
    setPending(true)
    setActionError(null)
    const result = await action()
    pendingRef.current = false
    setPending(false)
    if (!result.ok) setActionError(`${result.error.message} (${result.error.code})`)
    return result
  }, [])

  const handleEdit = useCallback(async () => {
    const trimmed = draft.trim()
    if (trimmed === '' || editing === null) return
    const result = await runAction(() => onEdit(trimmed, editing))
    if (result?.ok) setEditing(null)
  }, [draft, editing, onEdit, runAction])

  const handleClear = useCallback(async (clearedId: GoalSnapshot['id']) => {
    const result = await runAction(onClear)
    if (result?.ok) setClearedGoalId(clearedId)
  }, [onClear, runAction])

  // Loading, absent, and complete goals have no strip at all.
  if (goal === undefined || goal === null || goal.phase === 'complete' || goal.id === clearedGoalId) return null

  if (editing?.id === goal.id) {
    return (
      <div className={css.dock} data-goal-bar>
        <div className={css.bar}>
          <InlineEditor
            value={draft}
            label={t('objective.aria')}
            onChange={setDraft}
            onSave={() => { void handleEdit() }}
            onCancel={() => { setEditing(null) }}
          />
          {actionError !== null && <span className={css.error} role="alert">{actionError}</span>}
          <div className={css.actions}>
            <Tooltip portal label={t('action.save')} side="bottom" delayMs={500}>
              <button
                type="button"
                className={css.iconBtn}
                onClick={() => { void handleEdit() }}
                disabled={pending || draft.trim() === ''}
                aria-label={t('action.save')}
              >
                <IconCheckOutline16 size={14} />
              </button>
            </Tooltip>
            <Tooltip portal label={t('action.cancel')} side="bottom" delayMs={500}>
              <button
                type="button"
                className={css.iconBtn}
                onClick={() => { setEditing(null) }}
                disabled={pending}
                aria-label={t('action.cancel')}
              >
                <IconCloseOutline16 size={14} />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>
    )
  }

  const blockedReason = goal.phase === 'blocked' ? goal.blockedReason?.message : undefined
  const label = goal.phase === 'active' ? activeLabel(activation, t) : t(PHASE_LABELS[goal.phase])
  const showResume = !roundsExhausted && (goal.phase === 'paused' || goal.phase === 'blocked'
    || activation === 'disarmed')
  return (
    <div className={css.dock} data-goal-bar>
      <div className={css.bar}>
        <span className={css.goalGlyph}><IconGoalOutline16 size={14} /></span>
        <span className={css.label}>{label}</span>
        <span className={css.objective}>{goal.objective}</span>
        {actionError !== null && <span className={css.error} role="alert">{actionError}</span>}
        <div className={css.actions}>
          {goal.phase === 'active' && activation !== 'disarmed' && (
            <Tooltip portal label={t('action.pause')} side="bottom" delayMs={500}>
              <button type="button" className={css.iconBtn} disabled={pending} onClick={() => { void runAction(onPause) }} aria-label={t('action.pause')}>
                <IconPauseOutline16 size={14} />
              </button>
            </Tooltip>
          )}
          {showResume && (
            <Tooltip portal label={t('action.resume')} side="bottom" delayMs={500}>
              <button type="button" className={css.iconBtn} disabled={pending} onClick={() => { void runAction(onResume) }} aria-label={t('action.resume')}>
                <IconPlayOutline16 size={14} />
              </button>
            </Tooltip>
          )}
          <Tooltip portal label={t('action.edit')} side="bottom" delayMs={500}>
            <button
              type="button"
              className={css.iconBtn}
              disabled={pending}
              onClick={() => { setDraft(goal.objective); setEditing({ id: goal.id, revision: goal.revision }) }}
              aria-label={t('action.edit')}
            >
              <IconEditOutline16 size={14} />
            </button>
          </Tooltip>
          <Tooltip portal label={t('action.clear')} side="bottom" delayMs={500}>
            <button type="button" className={css.iconBtn} disabled={pending} onClick={() => { void handleClear(goal.id) }} aria-label={t('action.clear')}>
              <IconTrashOutline16 size={14} />
            </button>
          </Tooltip>
        </div>
        {blockedReason !== undefined && (
          <details className={css.blockedReason} key={`${goal.id}:${blockedReason}`}>
            <summary>{t('blocked.reason')}</summary>
            <div className={css.reasonBody} tabIndex={0}>{blockedReason}</div>
          </details>
        )}
      </div>
    </div>
  )
}

/** Full props of the dock entry: InputZone owner share + injected verbs/activation hook + the locale seat. */
export type GoalDockProps =
  import('@deepseek-ai/dsh-client-ui-slots').PropsRuntime<'conversation.input.dock'>
  & InjectFace<GoalBarInjected>
  & PropsLocale<'goal'>

/** Dock adapter: overlays process-local activation on the durable goal projection. */
export function GoalDock({
  useProjection, useGoalActivation, onEdit, onPause, onResume, onClear, t,
}: GoalDockProps) {
  const projection = useProjection('goal')
  const goal = projection === undefined || projection === null ? projection : projection.goal
  const goalId = goal?.id
  const revision = goal?.revision
  const activation = useGoalActivation(next => (
    next.id === goalId && next.revision === revision ? next.activation : undefined
  ))

  return (
    <GoalBar
      goal={goal}
      roundsExhausted={projection != null && projection.roundsStarted >= projection.goal.maxGoalRounds}
      {...activation === undefined ? {} : { activation }}
      onEdit={onEdit}
      onPause={onPause}
      onResume={onResume}
      onClear={onClear}
      t={t}
    />
  )
}
