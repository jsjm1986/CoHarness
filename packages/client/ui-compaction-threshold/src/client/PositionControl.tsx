/**
 * Automatic-compaction position in the context panel: a slider over the shares
 * the route supports, what a reply can still reach there, and the personal
 * default. A selection is saved on release. One at or below the current usage
 * would compact with the next message, so it waits for confirmation.
 */
import { useEffect, useId } from 'react'
import { Button, formatCompactTokens } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PositionControlProps } from './slots.ts'
import { positionOf } from './store.ts'
import css from './PositionControl.module.css'

/**
 * Render the position control for one session.
 * @param props - composed slot props.
 * @returns the control, or nothing while this session has no position to show.
 */
export function PositionControl({
  usedTokens, contextWindow, useProjection, useSession, useStore, actions, refresh, select, saveDefault, t,
}: PositionControlProps) {
  const { budget, draft, failure } = useStore(state => state)
  const selection = useProjection('compactionThreshold')
  const running = useSession(session => session.running)
  const sliderId = useId()

  // The panel mounts this entry when it opens; a selection made elsewhere or a
  // route with another capacity changes the answer while it stays open.
  useEffect(() => { void refresh() }, [selection, contextWindow])

  if (budget === null) {
    return failure?.kind === 'read' ? <p className={css.note} role="status">{t('error.read')}</p> : null
  }
  const tokens = (count: number): string => formatCompactTokens(count)
  const shown = draft === null ? budget.current : positionOf(budget, draft.percent)
  const first = budget.positions[0]
  const last = budget.positions.at(-1)
  if (first === undefined || last === undefined || shown === null) {
    return <p className={css.note}>{shown === null ? t('fixed.none') : t('fixed', { tokens: tokens(shown.tokens) })}</p>
  }

  const latest = (selection?.next ?? selection)?.percent ?? null
  const choose = (percent: number | null): void => {
    const position = positionOf(budget, percent)
    if (position !== null && position.tokens <= usedTokens) {
      actions.choose({ percent, stage: 'confirming' })
      return
    }
    void select(percent)
  }
  const release = (): void => {
    if (draft?.stage !== 'dragging') return
    if (draft.percent === latest) actions.choose(null)
    else choose(draft.percent)
  }
  const personal = budget.personalDefault
  return (
    <section className={css.root} aria-label={t('title')}>
      <div className={css.header}>
        <label htmlFor={sliderId}>{t('title')}</label>
        <output className={css.value} htmlFor={sliderId}>
          {t('position', { tokens: tokens(shown.tokens), percent: shown.percent })}
        </output>
      </div>
      <div className={css.scale}>
        <span>{`${first.percent}%`}</span>
        <input
          id={sliderId}
          className={css.slider}
          type="range"
          min={first.percent}
          max={last.percent}
          step={1}
          value={Math.min(last.percent, Math.max(first.percent, shown.percent))}
          disabled={!budget.writable}
          aria-valuetext={t('position', { tokens: tokens(shown.tokens), percent: shown.percent })}
          onChange={(event) => { actions.choose({ percent: event.currentTarget.valueAsNumber, stage: 'dragging' }) }}
          onPointerUp={release}
          onKeyUp={release}
          onBlur={release}
        />
        <span>{`${last.percent}%`}</span>
      </div>
      <div className={css.facts}>
        {shown.replyTokens !== null && <span>{t('reply', { tokens: tokens(shown.replyTokens) })}</span>}
        {(draft === null ? latest : draft.percent) === null && <span>{t('automatic')}</span>}
      </div>
      {draft?.stage === 'confirming'
        ? (
          <div className={css.confirm} role="alertdialog" aria-label={t('title')}>
            <p>
              {t(running ? 'confirm.running' : 'confirm.idle', {
                from: tokens(usedTokens), to: tokens(budget.afterTokens),
              })}
            </p>
            <div className={css.actions}>
              <Button size="sm" onClick={() => { actions.choose(null) }}>{t('confirm.cancel')}</Button>
              <Button size="sm" variant="primary" onClick={() => { void select(draft.percent) }}>
                {t('confirm.apply')}
              </Button>
            </div>
          </div>
        )
        : (
          <>
            {selection?.next != null && (
              <p className={css.note} role="status">
                {t('pending', {
                  position: selection.next.percent === null ? t('pending.automatic') : `${selection.next.percent}%`,
                })}
              </p>
            )}
            {budget.paused && <p className={css.warning} role="status">{t('paused')}</p>}
            {!budget.writable && <p className={css.note}>{t('readOnly')}</p>}
            {failure?.kind === 'write' && (
              <p className={css.warning} role="alert">{t('error.write', { message: failure.message })}</p>
            )}
            {budget.writable && (
              <div className={css.actions}>
                {latest !== null && (
                  <Button size="sm" onClick={() => { choose(null) }}>{t('reset')}</Button>
                )}
                {personal !== null && personal.percent !== latest && (
                  <Button size="sm" onClick={() => { void saveDefault(latest) }}>{t('setDefault')}</Button>
                )}
                {personal !== null && personal.percent === latest && latest !== null && (
                  <span className={css.saved}>{t('isDefault')}</span>
                )}
              </div>
            )}
          </>
        )}
    </section>
  )
}
