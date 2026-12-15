/**
 * Sidebar shell: column geometry only. Collapse is a slide plus crossfade:
 * content freezes at its expanded width (inline style) and fades out in place
 * while the sliding column (AppFrame grid tracks) clips it — nothing reflows
 * mid-slide. At settle the wide-only content unmounts and the four upper
 * controls enter the 56px rail from the same horizontal offset (one icon each,
 * same top-down order) on one fade that ends with the slide. The bottom-pinned
 * settings group only fades. The workspace/session browsing region between
 * the New Session button and the foot is the `sidebar.workspaces` registrant's.
 * The foot holds `sidebar.footer.action` as the workspace action group,
 * `sidebar.settings` as the account-settings trigger, and
 * `sidebar.settings.action` as its compact adjacent action group; the shell
 * hands them the wide flag (plus an expand request callback for the browser).
 *
 * The column also owns whether the scroll regions nested in it draw a
 * scrollbar at all: the shell tracks the pointer and rebinds ui-theme's
 * scrollbar indirection away while it is elsewhere, so a list the user is not
 * pointing at carries no bar.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  CoHarnessMascot, focusWithoutRing, holdInert, IconNewChatOutline16, IconPanelLeftOutline16, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  SidebarPanelMetadata, SidebarRootComponentProps, SidebarRootInjected, SidebarSectionOwnerProps,
} from './contract/slots.ts'
import css from './SidebarRoot.module.css'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/**
 * How long the column's scrollbars stay drawn after the pointer leaves it.
 * The bar is a pointer affordance here, and hiding it on the leave event
 * itself makes it blink out while the pointer is only crossing the column's
 * edge — on the way to the conversation, or around a portalled menu.
 */
const SCROLLBAR_LINGER_MS = 2000

type PanelRowProps =
  Pick<SidebarPanelMetadata, 'id' | 'label'>
  & Pick<SidebarSectionOwnerProps, 'wide'>
  & Pick<PropsRuntime<'sidebar'>, 'usePanelInfo'>
  & Pick<InjectFace<SidebarRootInjected>, 'selectPanel'>
  & PropsRenderSlots<'sidebar.panellist'>

/** Each panel row subscribes only to its own selection state. */
function PanelRow({ id, label, wide, usePanelInfo, selectPanel, renderSlot }: PanelRowProps) {
  const active = usePanelInfo(info => info.activePanelId === id)
  return (
    <Tooltip label={label} delayMs={500} disabled={wide}>
      <button
        type="button"
        className={clsx(css.panelRow, active && css.panelActive)}
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        onClick={() => { selectPanel(id) }}
      >
        <span className={css.panelGlyph} aria-hidden="true">
          {renderSlot('sidebar.panellist', { size: wide ? 16 : 18, active }, { only: id })}
        </span>
        {wide && (
          <span className={clsx(css.panelTitle, css.wide)}>
            {label}
          </span>
        )}
      </button>
    </Tooltip>
  )
}

/**
 * Render the sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  width,
  startSession,
  useViewport,
  exitWorkbench,
  toggleSidebar,
  selectPanel,
  usePanels,
  usePanelInfo,
  t,
  renderSlot,
}: SidebarRootComponentProps) {
  const panels = usePanels(snapshot => snapshot)
  const workbenchMode = useViewport(state => state.mode === 'workbench')
  // Wide content stays mounted while the collapse animates (fading via
  // .collapsed .wide), unmounts at settle, and remounts right away on expand.
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (!collapsed) { setSettled(false); return }
    const timer = window.setTimeout(() => { setSettled(true) }, COLLAPSE_SETTLE_MS)
    return () => { window.clearTimeout(timer) }
  }, [collapsed])
  const wide = !collapsed || !settled

  // Freeze the content at its expanded width while it fades out (collapsed
  // && wide): the sliding column then clips it instead of reflowing it. The
  // rail layout (.collapsed styles) only applies once the fade settles.
  const lastWideWidth = useRef(width)
  if (!collapsed) lastWideWidth.current = width

  // Rail-in only crossfades a live collapse: a refresh straight into the
  // collapsed state renders the rail statically (no delay-hidden icons).
  const everWide = useRef(!collapsed)
  if (!collapsed) everWide.current = true

  // Scrollbars in the column follow the pointer (.quietBars rebinds them
  // away): drawn while it is inside, and for SCROLLBAR_LINGER_MS after it
  // leaves. A pointer that returns within that window cancels the pending
  // hide rather than restarting from a hidden bar.
  const column = useRef<HTMLDivElement>(null)
  const fadingFocus = useRef<HTMLElement | null>(null)
  const fading = collapsed && wide
  useLayoutEffect(() => {
    const element = column.current
    if (element === null) return
    if (fading) {
      const active = element.ownerDocument.activeElement
      fadingFocus.current = active instanceof HTMLElement && element.contains(active) ? active : null
      return holdInert(element)
    }
    const previous = fadingFocus.current
    fadingFocus.current = null
    // A native inert subtree can lose focus to the body during the fade.
    // Restore only that displaced focus; navigation outside remains intact.
    if (previous === null || element.ownerDocument.activeElement !== element.ownerDocument.body) return
    const target = previous.isConnected ? previous : element.querySelector('button')
    if (target !== null && target.closest('[inert], [aria-hidden="true"]') === null) {
      focusWithoutRing(target, { preventScroll: true })
    }
  }, [fading])
  const [pointerInside, setPointerInside] = useState(false)
  const lingerTimer = useRef<number | undefined>(undefined)
  const armLinger = (): void => {
    if (lingerTimer.current !== undefined) return
    lingerTimer.current = window.setTimeout(() => {
      lingerTimer.current = undefined
      setPointerInside(false)
    }, SCROLLBAR_LINGER_MS)
  }
  const cancelLinger = (): void => {
    window.clearTimeout(lingerTimer.current)
    lingerTimer.current = undefined
  }
  const revealScrollbars = (): void => {
    cancelLinger()
    setPointerInside(true)
  }
  const isPointInsideColumn = (event: { clientX: number; clientY: number }): boolean => {
    const rect = column.current?.getBoundingClientRect()
    /* v8 ignore next -- pointer listeners only fire while the column is mounted. */
    if (rect === undefined) return false
    return event.clientX >= rect.left && event.clientX < rect.right
      && event.clientY >= rect.top && event.clientY < rect.bottom
  }
  // Leaving is decided by the column's BOX, not by DOM containment, and only
  // while the bars are drawn. ui-settings renders its full-viewport panel as a
  // fixed-position DESCENDANT of this column, so a pointer moved onto that
  // panel — or onto the conversation once it closes — fires no `pointerleave`
  // here, and the bars would stay drawn over a column nobody is pointing at.
  // The element's own leave stays as the one signal geometry cannot give: a
  // pointer that leaves the window emits no further moves.
  useEffect(() => {
    if (!pointerInside) return
    const onMove = (event: PointerEvent): void => {
      if (event.pointerType === 'touch') return
      if (isPointInsideColumn(event)) cancelLinger()
      else armLinger()
    }
    document.addEventListener('pointermove', onMove)
    return () => {
      document.removeEventListener('pointermove', onMove)
      cancelLinger()
    }
  }, [pointerInside])

  // The scope control aligns to the browsing region's post-layout box.
  const region = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const seat = region.current
    const rootEl = column.current
    if (seat === null || rootEl === null) return
    const observer = new ResizeObserver(() => {
      const top = `${seat.offsetTop}px`
      const height = `${seat.offsetHeight}px`
      if (rootEl.style.getPropertyValue('--dsh-sidebar-region-top') !== top) {
        rootEl.style.setProperty('--dsh-sidebar-region-top', top)
      }
      if (rootEl.style.getPropertyValue('--dsh-sidebar-region-height') !== height) {
        rootEl.style.setProperty('--dsh-sidebar-region-height', height)
      }
    })
    observer.observe(seat)
    return () => { observer.disconnect() }
  }, [])

  return (
    <div
      ref={column}
      data-sidebar-root=""
      className={clsx(
        css.root, !wide && css.collapsed, !wide && everWide.current && css.railIn,
        fading && css.fading, !pointerInside && css.quietBars,
      )}
      style={wide ? { width: collapsed ? lastWideWidth.current : width } : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType === 'touch') return
        revealScrollbars()
      }}
      onPointerMove={(event) => {
        // When the column mounts underneath an already-parked pointer (e.g. initial
        // cursor at (0, 0)), later movement inside the column never crosses the
        // boundary to fire pointerenter; checking the column box still excludes
        // fixed-position descendants like ui-settings outside the column.
        if (event.pointerType === 'touch') return
        if (!pointerInside && isPointInsideColumn(event)) revealScrollbars()
      }}
      onPointerLeave={() => { armLinger() }}
    >
      <div className={css.logoRow}>
        {/* The expanded brand exits the workbench or starts a session. The
            collapsed rail's logo is the expand toggle below instead. */}
        {wide && (
          <button
            type="button"
            className={clsx(css.brand, css.wide)}
            aria-label={t(workbenchMode ? 'workbench.exit' : 'session.new.label')}
            onClick={() => { if (workbenchMode) exitWorkbench?.(); else startSession() }}
          >
            <span className={css.brandIdentity} aria-hidden="true">
              <span className={css.brandMark}>
                {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <CoHarnessMascot size={24} /> })}
              </span>
              <span className={css.brandName}>
                {renderSlot('sidebar.brand.name', {}, {
                  fallback: (
                    <>
                      <span className={css.fallbackBrandName}>{t('brand.product')}</span>
                      {process.env.DSH_CLIENT_COMMIT_HASH
                        ? <span className={css.buildRevision}>{process.env.DSH_CLIENT_COMMIT_HASH}</span>
                        : null}
                    </>
                  ),
                })}
              </span>
            </span>
          </button>
        )}
        {/* Rail resting state is the brand mark; hovering swaps in the panel
            icon (the expand affordance, figma sidebar-hover flow). */}
        <Tooltip label={collapsed ? t('toggle.open') : t('toggle.collapse')} delayMs={500}>
          <button
            type="button"
            className={clsx(css.iconButton, css.toggle)}
            aria-label={collapsed ? t('toggle.open') : t('toggle.collapse')}
            onClick={() => { toggleSidebar() }}
          >
            {!wide && (
              <span className={css.railMark} aria-hidden="true">
                {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <CoHarnessMascot size={24} /> })}
              </span>
            )}
            {/* Rail icons render at 18 (figma rail spec); the rail-head seat
                holds a 24px brand mark, so the hover-reveal glyph rides at 20
                to keep the swap from shrinking the visible control. */}
            <IconPanelLeftOutline16 className={css.panelIcon} size={wide ? 16 : 20} />
          </button>
        </Tooltip>
      </div>

      {/* Expanded, the button carries its own label — tooltip only on the rail. */}
      {!workbenchMode && <Tooltip label={t('session.new.label')} delayMs={500} disabled={wide}>
        <button
          type="button"
          className={css.newSession}
          aria-label={t('session.new.label')}
          onClick={() => { startSession() }}
        >
          <IconNewChatOutline16 size={wide ? 14 : 18} />
          {wide && <span className={clsx(css.newSessionLabel, css.wide)}>{t('session.new')}</span>}
        </button>
      </Tooltip>}

      {panels.length > 0 && (
        <nav className={css.panelList} aria-label={t('panels.label')}>
          {panels.map(({ id, label }) => (
            <PanelRow
              key={id}
              id={id}
              label={label}
              wide={wide}
              usePanelInfo={usePanelInfo}
              selectPanel={selectPanel}
              renderSlot={renderSlot}
            />
          ))}
        </nav>
      )}

      {/* The browsing region fills the column between the controls and the
          foot in both states; its rail icon column rides the same slot. Its
          box is published on the column for overlay alignment (see the
          ResizeObserver above). */}
      <div ref={region} className={css.regionArea} data-sidebar-browsing="">
        {renderSlot('sidebar.workspaces', {
          wide,
          expandSidebar: () => { if (collapsed) toggleSidebar() },
        })}
      </div>

      {/* Footer actions share one row rhythm; Settings is separated as the
          account group so a destructive action cannot dominate the shell. */}
      <div className={css.footArea}>
        {!workbenchMode && <div className={css.footerActions}>
          {renderSlot('sidebar.footer.action', { wide })}
        </div>}
        <div className={css.settingsArea}>
          <div className={css.settingsRow}>
            <div className={css.settingsTrigger}>
              {renderSlot('sidebar.settings', { wide })}
            </div>
            <div className={css.settingsActions}>
              {renderSlot('sidebar.settings.action', { wide })}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
