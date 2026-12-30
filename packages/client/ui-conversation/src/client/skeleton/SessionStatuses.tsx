import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  IconClockOutline16, IconCloseOutline16, IconEllipsisOutline16, IconLoadingOutline16, IconShieldAlertOutline16,
  IconWarningOutline16, isBehindModal, observeComposition, Tooltip, useAnchoredPosition, useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationSessionHeaderSlotProps } from '../contract/slots.ts'
import css from './ConversationRoot.module.css'

type Props = Pick<ConversationSessionHeaderSlotProps, 't'> & {
  children: ReactNode
  menuTools: ReactNode
  compact: boolean
}

// One cue on the disclosure, in priority order. The label includes every state.
const marks = [
  ['failed', IconWarningOutline16],
  ['approval', IconShieldAlertOutline16],
  ['waiting', IconClockOutline16],
  ['running', IconLoadingOutline16],
] as const
const empty = { total: 0, failed: 0, approval: 0, waiting: 0, running: 0 }

/**
 * Measure the ordered slot without cloning, moving or activating plugin controls.
 * On phones, actions and utilities share the remaining space with statuses.
 * @param props - Status outlet, secondary tools, layout and heading translations.
 * @returns One disclosure and the original status entries.
 */
export function SessionStatuses({ children, menuTools, compact, t }: Props) {
  const combined = Boolean(menuTools)
  const menuOnly = combined && !compact
  const [expanded, setExpanded] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const counter = useRef<HTMLSpanElement>(null)
  const [hidden, setHidden] = useState(empty)
  const [gapBelow, setGapBelow] = useState(6)

  useLayoutEffect(() => {
    const row = list.current
    const button = toggle.current
    const lane = button?.parentElement
    if (!row || !button || !lane) return
    const header = button.closest('header')

    const fit = () => {
      const items = Array.from(row.querySelectorAll<HTMLElement>(
        '[data-slot^="conversation.session.header."] > [data-slot-item], [data-session-panel-toggle]',
      ))
      const entries = items.filter(item => item.hasChildNodes()
        && !(item.childNodes.length === 1 && item.firstElementChild?.hasAttribute('hidden')))
      lane.toggleAttribute('data-empty', !entries.length)
      const next = { ...empty }
      // Measure the normal row before laying out the dropdown. Only the list
      // anchors change position. Plugin-owned elements stay in their slot.
      if (expanded && !menuOnly) lane.removeAttribute('data-panel')
      const room = menuOnly ? 0 : lane.getBoundingClientRect().width
      const bounds = menuOnly ? undefined : row.getBoundingClientRect()
      const overflow = bounds && bounds.width > room
      // The indicator uses the counter's padding, so it cannot evict a neighbour.
      const gap = overflow ? Number.parseFloat(getComputedStyle(row).columnGap) : 0
      const disclosure = compact ? button : counter.current
      const edge = room - gap - (disclosure?.getBoundingClientRect().width ?? 0)
      let offset = 0
      const folded = new Set<HTMLElement>()
      const inline = new Map<HTMLElement, DOMRect>()
      for (const item of entries) {
        const root = item.childNodes.length === 1 ? item.firstElementChild : null
        if (!menuOnly) {
          if (!overflow) continue
          // Phone anchors have boxes. Desktop anchors use display:contents
          // and may contain plain text or sibling elements.
          const range = compact ? item : (root ?? document.createRange())
          if (range instanceof Range) range.selectNodeContents(item)
          const rect = range.getBoundingClientRect()
          if (!rect.width) continue
          // On phones, a wide label can fold while a later icon still fits.
          const end = compact ? offset + rect.width : rect.right - bounds.left
          if (end <= edge) {
            if (expanded) inline.set(item, rect)
            offset = end + gap
            continue
          }
          folded.add(item)
        }
        next.total++
        const status = root?.getAttribute('data-header-status')
        const key = marks.find(([name]) => name === status)?.[0]
        if (key) next[key]++
      }
      // Only a newly folded entry should follow focus. During outside pointerdown
      // the browser can still have focus on the control being dismissed.
      if (!expanded && entries.some(item => (menuOnly || folded.has(item))
        && !item.hasAttribute('data-folded') && item.contains(document.activeElement))) {
        setExpanded(true)
        return
      }
      button.style.setProperty('--status-offset', String(offset) + 'px')
      for (const item of items) {
        const fold = menuOnly || folded.has(item)
        item.toggleAttribute('data-folded', fold)
        item.toggleAttribute('inert', fold && !expanded)
      }
      if (expanded && bounds) {
        for (const [item, before] of inline) {
          const rect = compact ? item.getBoundingClientRect() : before
          item.style.setProperty('--inline-x', String(rect.x) + 'px')
          item.style.setProperty('--inline-y', String(rect.y) + 'px')
        }
        lane.style.setProperty('--row-height', String(bounds.height) + 'px')
        lane.toggleAttribute('data-panel', true)
      }
      if (expanded && header) {
        // Clear a second row of tabs and actions when the header wraps.
        setGapBelow(Math.max(6, header.getBoundingClientRect().bottom - button.getBoundingClientRect().bottom + 4))
      }
      if (expanded && (menuOnly ? !button.getClientRects().length : !next.total)) setExpanded(false)
      setHidden(previous => previous.total === next.total && marks.every(([key]) => previous[key] === next[key])
        ? previous : next)
    }
    fit()
    const size = !menuOnly && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : undefined
    size?.observe(lane)
    size?.observe(row)
    if (header && expanded) size?.observe(header)
    if (counter.current) size?.observe(counter.current)
    const content = new MutationObserver(fit)
    content.observe(row, { childList: true, subtree: true, attributeFilter: ['data-header-status', 'hidden'] })
    return () => {
      size?.disconnect()
      content.disconnect()
      lane.removeAttribute('data-panel')
    }
  }, [compact, menuOnly, expanded])

  const position = useAnchoredPosition({ anchorRef: toggle, panelRef: panel, open: expanded, align: 'end', gap: gapBelow, margin: 8 })
  useDismissOnOutsidePointer(toggle, expanded, setExpanded, panel)
  const close = useCallback(() => {
    setExpanded(false)
    toggle.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    const button = toggle.current
    if (!expanded || !button) return
    const composition = observeComposition(document)
    // A disabled or removed control leaves Escape targeting the page. Let
    // nested tools handle it first and leave focus in other panes alone.
    const escape = (event: KeyboardEvent) => {
      if (composition.guards(event) || event.key !== 'Escape' || event.defaultPrevented || event.repeat
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isBehindModal(button)) return
      const target = event.target
      if (target !== document.body && target !== document.documentElement
        && !(target instanceof Node && button.closest('header')?.contains(target))) return
      event.preventDefault()
      close()
    }
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('keydown', escape)
      composition.dispose()
    }
  }, [expanded, close])
  const action = combined ? t('header.tools') : expanded ? t('header.collapse') : t('header.more', { count: hidden.total })
  const active = marks.filter(([key]) => hidden[key] > 0)
  const [status, Icon] = active[0] ?? []
  const summary = active.map(([key]) => t(`header.status.${key}`, { count: hidden[key] })).join(t('header.status.separator'))
  const label = summary ? action + ' · ' + summary : action
  return (
    <div className={css.titleMeta} data-tools={menuOnly || undefined} data-expanded={expanded || undefined}>
      <Tooltip label={label} side="bottom" portal disabled={combined || expanded || !hidden.total}>
        <button ref={toggle} type="button" className={combined ? css.toolsToggle : css.statusToggle}
          aria-expanded={expanded} aria-controls={panelId} aria-label={label} data-visible={expanded || hidden.total > 0 || undefined}
          onClick={() => { setExpanded(!expanded) }}
        >
          {combined ? <>
            {Icon && <span className={css.statusMark} data-folded-status={status} aria-hidden="true"><Icon size={16} /></span>}
            <IconEllipsisOutline16 />
          </> : (
            <span className={css.statusCounter} ref={counter} data-folded-status={status}>
              {'+' + String(hidden.total)}
            </span>
          )}
        </button>
      </Tooltip>
      <div ref={panel} id={panelId} className={css.statusPanel} style={expanded && position || undefined}
        role={expanded ? 'group' : undefined} aria-label={expanded ? t(combined ? 'header.tools' : 'header.statuses') : undefined}>
        {expanded && <div className={css.statusHeading}>
          <strong>{t(combined ? 'header.tools' : 'header.statuses')}</strong>
          <button type="button" aria-label={t('close')} className={css.closeStatuses}
            onClick={close}><IconCloseOutline16 /></button>
        </div>}
        <span className={expanded && summary ? css.statusSummary : css.srOnly}
          aria-live="polite" aria-atomic="true">{summary}</span>
        <div ref={list} className={css.statusItems}>{children}{compact && menuTools}</div>
        {menuOnly && menuTools}
      </div>
    </div>
  )
}
