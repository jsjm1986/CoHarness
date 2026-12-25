/**
 * Settings shell root: the sidebar-foot trigger row plus the centered modal
 * panel (figma 501:29947, 1080x700) with the section nav rail. The overlay
 * portals to document.body (OnboardingSurface / Modal precedent) so a compact
 * sidebar drawer `transform` cannot re-parent this `position: fixed` layer.
 * The shell is a pure composition face — every piece of text (trigger label,
 * panel title, close label, sections) arrives from registrants through slots;
 * accessible names resolve to that content (trigger: its own text; dialog:
 * aria-labelledby the title node; close: visually-hidden slot text). Modal
 * open state and the active section id are component-local viewing state;
 * the onboarding coordinator mounts exactly one ordered registrant while the
 * sessions-derived empty-Hero fact is active. Visible dialog chrome belongs
 * to the step, so a mounted-but-deciding step paints nothing here.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import {
  ConnectionIndicator, IconAgentPresetOutline16, IconArchiveOutline16, IconCloseOutline16,
  IconModelOutline16, IconPluginsOutline16, IconSettingsOutline16, focusWithoutRing, holdInert, useModalLayer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectionIndicatorState } from '@deepseek-ai/dsh-client-ui-primitives'
import { onSettingsNavigation } from '@deepseek-ai/dsh-client-runtime/client'
import type { SettingsRootComponentProps, SettingsSectionRow } from './shell-contract.ts'
import css from './SettingsRoot.module.css'

/** Duration of the transient successful-reconnect confirmation. */
const RECOVERY_CONFIRMATION_MS = 2_000

/** Nav glyph by section id; unknown ids fall back to the settings gear. */
function navIcon(id: string) {
  if (id === 'models') return <IconModelOutline16 className={css.navIcon} size={16} />
  if (id === 'agent-presets') return <IconAgentPresetOutline16 className={css.navIcon} size={16} />
  if (id === 'plugins') return <IconPluginsOutline16 className={css.navIcon} size={16} />
  if (id === 'archived-sessions') return <IconArchiveOutline16 className={css.navIcon} size={16} />
  return <IconSettingsOutline16 className={css.navIcon} size={16} />
}

/** Compact-rail label keys per known section id; other ids show their full label. */
const COMPACT_NAV_KEYS = {
  general: 'nav.compact.general',
  models: 'nav.compact.models',
  plugins: 'nav.compact.plugins',
  'agent-presets': 'nav.compact.presets',
} as const

/** Short labels keep the compact tab rail scannable on 320px phones. */
function compactNavLabel(id: string, label: string, t: PanelProps['t']): string {
  return id in COMPACT_NAV_KEYS ? t(COMPACT_NAV_KEYS[id as keyof typeof COMPACT_NAV_KEYS]) : label
}

type PanelProps = {
  rows: readonly SettingsSectionRow[]
  renderSlot: SettingsRootComponentProps['renderSlot']
  t: SettingsRootComponentProps['t']
  activeId: string | undefined
  onSelect: (id: string) => void
  onClose: () => void
  settingsScope?: 'personal' | 'project'
  projectId?: number
}

/**
 * The modal layer: full-viewport mask + centered panel. Close paths: the
 * header button, a mask click, and document-level Escape (mounted only while
 * open, so the listener lifetime is the panel's).
 */
function SettingsPanel({ rows, renderSlot, t, activeId, onSelect, onClose, settingsScope, projectId }: PanelProps) {
  // Entries can unmount underneath the requested id, so the render-time
  // projection falls back to the first row when the id is gone.
  const active = rows.find(r => r.id === activeId)?.id ?? rows[0]?.id
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const navRefs = useRef(new Map<string, HTMLButtonElement>())
  // Release the background before the modal layer restores its invoking focus.
  useLayoutEffect(() => {
    const appRoot = document.getElementById('root')
    if (appRoot === null) return
    return holdInert(appRoot)
  }, [])
  useModalLayer(panelRef, true, onClose)

  useEffect(() => {
    if (active === undefined) return
    const button = navRefs.current.get(active)
    const scrollIntoView = button === undefined ? undefined : Reflect.get(button, 'scrollIntoView')
    if (button === undefined || typeof scrollIntoView !== 'function') return
    scrollIntoView.call(button, { block: 'nearest', inline: 'center' })
  }, [active])

  return createPortal((
    <div className={css.overlay} role="presentation">
      <div className={css.mask} aria-hidden="true" onClick={onClose} />
      <div ref={panelRef} className={css.panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-shortcut-modal="settings">
        <nav className={css.nav}>
          <div className={css.navTitle} id={titleId} tabIndex={-1}
            data-modal-autofocus={active === undefined ? '' : undefined}>{renderSlot('settings.header', {})}</div>
          <div className={css.navList}>
            {rows.map(row => (
              <button
                key={row.id}
                ref={(button) => {
                  if (button === null) navRefs.current.delete(row.id)
                  else navRefs.current.set(row.id, button)
                }}
                type="button"
                className={clsx(css.navCell, row.id === active && css.active)}
                aria-current={row.id === active ? 'true' : undefined}
                aria-label={row.label}
                onClick={() => { onSelect(row.id) }}
              >
                {row.hasIcon
                  ? <span className={css.navIcon} aria-hidden="true">{renderSlot('settings.section.icon', { size: 16 }, { only: row.id })}</span>
                  : navIcon(row.id)}
                <span className={css.navLabel}>
                  <span className={css.navLabelFull}>{row.label}</span>
                  <span className={css.navLabelCompact}>{compactNavLabel(row.id, row.label, t)}</span>
                </span>
              </button>
            ))}
          </div>
        </nav>
        <div className={css.content}>
          <div className={css.header}>
            <div className={css.actions}>{renderSlot('settings.action', {})}</div>
            <button type="button" className={css.close} onClick={onClose}>
              <IconCloseOutline16 size={14} />
              <span className={css.hiddenLabel}>{renderSlot('settings.close', {})}</span>
            </button>
          </div>
          <div className={css.options}>
            {active !== undefined && renderSlot('settings.section', {
              close: onClose,
              ...settingsScope === undefined ? {} : { settingsScope },
              ...projectId === undefined ? {} : { projectId },
            }, { only: active })}
          </div>
        </div>
      </div>
    </div>
  ), document.body)
}

/**
 * Render the settings trigger and panel.
 * @param props - composed slot props (contract/slots.ts).
 * @returns the settings shell element tree.
 */
export function SettingsRoot(props: SettingsRootComponentProps) {
  const {
    wide, reconnect, useConnectionState, useSections, useOnboardingSteps, useSessions, renderSlot, t,
    useStore, actions,
  } = props
  const { open, activeId, navigationScope } = useStore(state => state)
  const [completedOnboarding, setCompletedOnboarding] = useState<ReadonlySet<string>>(() => new Set())
  const [showRecovery, setShowRecovery] = useState(false)
  const close = useCallback(() => { actions.close() }, [actions])
  const openSection = useCallback((id: string) => { actions.openSection(id) }, [actions])

  useEffect(() => onSettingsNavigation((request) => {
    actions.navigate(request.section, {
      ...request.scope === undefined ? {} : { scope: request.scope },
      ...request.projectId === undefined ? {} : { projectId: request.projectId },
    })
  }), [actions])

  // The ledger tick keeps the nav rows fresh: registrants re-register with
  // freshly localized text on locale change, and the trigger/header/close
  // seats re-render through their own outlets' subscriptions.
  const rows = useSections(s => s)
  const onboardingSteps = useOnboardingSteps(s => s)
  const onboardingActive = useSessions(state =>
    state.phase === 'ready'
    && (state.current === undefined || state.byId[state.current]?.blank === true))
  const onboardingStep = onboardingActive
    ? onboardingSteps.find(step => !completedOnboarding.has(step.id))
    : undefined
  const connectionState = useConnectionState(state => state)
  const previousConnectionState = useRef(connectionState)

  // Keep the success confirmation short-lived; an initial connection should
  // not look like a recovery event.
  useLayoutEffect(() => {
    const previous = previousConnectionState.current
    previousConnectionState.current = connectionState
    if (connectionState !== 'connected') {
      setShowRecovery(false)
      return
    }
    if (previous !== 'reconnecting') return
    setShowRecovery(true)
    const timeout = window.setTimeout(() => { setShowRecovery(false) }, RECOVERY_CONFIRMATION_MS)
    return () => { window.clearTimeout(timeout) }
  }, [connectionState])

  useEffect(() => {
    if (onboardingActive) return
    setCompletedOnboarding(new Set())
  }, [onboardingActive])

  const onboardingStepSeen = useRef(onboardingStep)
  // An onboarding step owns the viewport and marks `#root` inert. The panel portals
  // beside `#root`, outside that mark, so a step that appears while the panel is open
  // takes the panel down rather than leaving it focusable behind the onboarding mask.
  useEffect(() => {
    const appeared = onboardingStepSeen.current === undefined && onboardingStep !== undefined
    onboardingStepSeen.current = onboardingStep
    if (appeared && open) close()
  }, [onboardingStep, open, close])

  const completeOnboardingStep = useCallback((id: string) => {
    setCompletedOnboarding((previous) => {
      if (previous.has(id)) return previous
      return new Set([...previous, id])
    })
  }, [])

  return (
    <>
      <div className={clsx(css.triggerRow, !wide && css.railRow)}>
        <button
          type="button"
          className={clsx(css.trigger, !wide && css.rail)}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={(event) => {
            // Safari pointer activation does not focus buttons.
            focusWithoutRing(event.currentTarget)
            actions.open()
          }}
        >
          {renderSlot('settings.trigger', { wide })}
        </button>
        {wide && (() => {
          let indicatorState: ConnectionIndicatorState | undefined
          if (connectionState === 'reconnecting') indicatorState = 'disconnected'
          else if (showRecovery) indicatorState = 'recovered'
          return (
            <ConnectionIndicator
              state={indicatorState}
              disconnectedLabel={t('connection.error')}
              reconnectLabel={t('connection.retry')}
              connectingLabel={t('connection.connecting')}
              recoveredLabel={t('connection.connected')}
              reconnectActionLabel={t('connection.reconnect')}
              restartActionLabel={t('connection.restart')}
              onReconnect={reconnect}
            />
          )
        })()}
      </div>
      {open && (
        <SettingsPanel
          rows={rows}
          renderSlot={renderSlot}
          t={t}
          activeId={activeId}
          onSelect={actions.select}
          onClose={close}
          {...navigationScope.scope === undefined ? {} : { settingsScope: navigationScope.scope }}
          {...navigationScope.projectId === undefined ? {} : { projectId: navigationScope.projectId }}
        />
      )}
      {/* Dialog chrome and `#root` inert ownership live inside each step's
          visible branch. A step still deciding (private facts loading)
          renders null, so nothing paints or blocks while it decides. */}
      {onboardingStep !== undefined && renderSlot('settings.onboarding', {
        stepId: onboardingStep.id,
        complete: () => { completeOnboardingStep(onboardingStep.id) },
        openSection,
      }, { only: onboardingStep.id })}
    </>
  )
}
