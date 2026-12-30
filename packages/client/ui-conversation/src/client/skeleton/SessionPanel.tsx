import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { IconChecklistOutline14, IconCloseOutline16, IconCopyOutline16, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { parseClientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConversationSessionHeaderSlotProps } from '../contract/slots.ts'
import type { SessionPanelActivityItem as Item } from '../panel/activities.ts'
import css from './SessionPanel.module.css'

type Props = Pick<ConversationSessionHeaderSlotProps, 'sessionId' | 'useSessions' | 't' | 'compact' | 'open'>
  & { panel: NonNullable<ConversationSessionHeaderSlotProps['panel']>; inMenu?: boolean }
interface Preference { pinned: boolean; order: string[]; folded: string[] }
interface Section { id: string; title: string; items: readonly Item[]; count?: boolean }
const ongoing = ({ status }: Item) => status === 'running' || status === 'attention' || status === 'waiting'

function readPreference(key: string | undefined): Preference {
  const defaults: Preference = { pinned: false, order: [], folded: [] }
  if (key === undefined) return defaults
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (typeof value !== 'object' || value === null) return defaults
    const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []
    return {
      pinned: 'pinned' in value && value.pinned === true,
      order: 'order' in value ? list(value.order) : [],
      folded: 'folded' in value ? list(value.folded) : [],
    }
  } catch {
    // Invalid saved preferences and browsers without storage use in-memory defaults.
    return defaults
  }
}

function Activity({ item, t, dismiss }: { item: Item; t: Props['t']; dismiss: () => void }) {
  const [detail, setDetail] = useState(false)
  const [stop, setStop] = useState<'confirm' | 'busy' | 'error'>()
  const cancel = async () => {
    if (stop !== 'confirm') { setStop('confirm'); return }
    setStop('busy')
    try {
      setStop(await item.onStop?.() === false ? 'error' : undefined)
    } catch {
      // The action stays available after an unsuccessful stop.
      setStop('error')
    }
  }
  const action = item.action
  return <li>
    <div className={css.row}>
      <button type="button" className={css.info} aria-expanded={detail} onClick={() => { setDetail(!detail) }}>
        <span className={css.label} title={item.text}>{item.text}</span>
        <span data-state={item.status}>{item.details?.statusText ?? t(`panel.${item.status}`)}</span>
      </button>
      {action?.kind === 'goto' && <button type="button" aria-label={item.text} onClick={() => { action.onClick(); dismiss() }}>↗</button>}
      {ongoing(item) && item.onStop !== undefined && <button type="button" disabled={stop === 'busy'}
        onBlur={() => { if (stop === 'confirm') setStop(undefined) }} onClick={() => { void cancel() }}>
        {t(stop === 'busy' ? 'panel.stopping' : stop === 'confirm' ? 'panel.confirmStop' : 'panel.stop')}
      </button>}
    </div>
    {stop === 'error' && <span role="alert">{t('panel.stopError')}</span>}
    {detail && <div className={css.detail}>
      {item.details?.title === null ? null : item.details?.title ?? item.text}
      {item.details?.description?.map((line, index) => <div key={index}>{line}</div>)}
      {typeof item.time === 'number' ? <time>{new Date(item.time).toLocaleString()}</time> : item.time}
    </div>}
  </li>
}

/**
 * Session status header control and dock. The transcript scrollport never owns
 * panel scrolling. A narrow overlay opens only on an explicit press.
 * @param props - session catalog, account preferences, contribution hub and locale.
 * @returns header toggle and the panel for this Session occurrence.
 */
export function SessionPanel({ panel, sessionId, useSessions, compact, inMenu, t, open }: Props) {
  const { hub, preferenceKey } = panel
  const toggle = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const [region, setRegion] = useState<HTMLElement>()
  const [wide, setWide] = useState(false)
  const [overlay, setOverlay] = useState(false)
  const [preference, setPreference] = useState(() => readPreference(preferenceKey))
  const [expanded, setExpanded] = useState<readonly string[]>([])
  const [copied, setCopied] = useState(false)
  const source = useSessions(s => s.byId[sessionId])
  const jobs = useSessions(s => s.jobsBySession[sessionId])
  const children = useSessions(s => Object.values(s.byId).filter(row => row.origin === 'subagent' && row.parentId === sessionId),
    (a, b) => a.length === b.length && a.every((row, i) => row === b[i]))
  const activities = useSyncExternalStore(
    useCallback((listener: () => void) => hub.registeredActivities.subscribe(listener), [hub]),
    () => hub.registeredActivities.getSnapshot(),
  )
  const items = useSyncExternalStore(
    useCallback((listener: () => void) => hub.items.subscribe(listener), [hub]),
    () => hub.items.getSnapshot().get(sessionId),
  )
  useEffect(() => hub.hold(sessionId), [hub, sessionId])
  useLayoutEffect(() => {
    const button = toggle.current
    const column = button?.closest('header')?.parentElement
    let frame = column?.querySelector<HTMLElement>(':scope > [data-conversation-session]')
    if (frame?.dataset.conversationSession !== sessionId) {
      frame = Array.from(document.querySelectorAll<HTMLElement>('[data-conversation-session]'))
        .find(el => el.dataset.conversationSession === sessionId && el.getClientRects().length > 0) ?? null
    }
    const root = frame?.parentElement
    if (!frame || !root) return
    setRegion(frame)
    const resize = () => {
      const width = Number.parseFloat(getComputedStyle(root).getPropertyValue('--dsh-chat-user-width')) || 748
      setWide(!compact && root.dataset.chatFill === undefined && root.clientWidth >= width + 380)
    }
    resize()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    return () => { observer.disconnect() }
  }, [sessionId, compact])
  const visible = wide ? preference.pinned : overlay
  useLayoutEffect(() => {
    if (!wide) return
    setOverlay(false)
    if (!visible || !region) return
    region.dataset.sessionPanelDocked = ''
    return () => { delete region.dataset.sessionPanelDocked }
  }, [wide, visible, region])
  const closeOverlay = useCallback(() => {
    setOverlay(false)
    toggle.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => {
    if (!overlay) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !toggle.current?.contains(event.target)
        && !panelRef.current?.contains(event.target)) setOverlay(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) return
      event.preventDefault()
      closeOverlay()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [overlay, closeOverlay])
  const save = (next: Preference) => {
    setPreference(next)
    if (preferenceKey !== undefined) {
      try {
        localStorage.setItem(preferenceKey, JSON.stringify(next))
      } catch {
        // Keep the new choices for this mount when storage is denied or full.
      }
    }
  }
  const change = () => {
    if (wide) save({ ...preference, pinned: !visible })
    else setOverlay(!visible)
  }
  const sections: Section[] = [
    { id: 'jobs', title: t('panel.jobs'), items: (jobs ?? []).map(job => ({
      id: job.id, text: job.label, time: job.finishedAt ?? job.startedAt,
      status: job.status === 'completed' ? 'done' : job.status === 'killed' ? 'canceled'
        : job.status === 'stopping' ? 'waiting' : job.status,
      details: { description: [job.kind, job.progress ?? job.detail ?? ''] },
    })) },
    { id: 'children', title: t('panel.children'), items: children.map(child => ({
      id: child.id, text: child.displayTitle, time: child.updatedAt,
      status: child.pendingInteraction !== undefined ? 'attention' : child.running ? 'running'
        : child.completionFailed ? 'failed' : 'done', action: { kind: 'goto', onClick: () => { open(child.id) } },
    })) },
    ...activities.map(activity => ({
      id: activity.id, title: activity.title(), items: items?.get(activity.id) ?? [], count: activity.showOnIsland !== false,
    })),
  ]
  const order = preference.order
  const rank = (section: Section) => order.includes(section.id) ? order.indexOf(section.id) : order.length
  const rows = sections.filter(section => section.items.length > 0).sort((a, b) => rank(a) - rank(b))
  const count = rows.reduce((sum, section) => sum + (section.count === false ? 0 : section.items.filter(ongoing).length), 0)
  const move = (id: string, index: number) => {
    const next = rows.map(row => row.id).filter(key => key !== id)
    next.splice(index, 0, id)
    save({ ...preference, order: [...next, ...order.filter(key => !next.includes(key))] })
  }
  const label = count === 0 ? t('panel.title') : `${t('panel.title')} · ${t('panel.count', { n: count })}`
  const rawId = parseClientSessionKey(sessionId)?.sessionId ?? sessionId
  return <>
    <button type="button" ref={toggle} className={css.toggle} aria-label={label} title={label} onClick={change}
      aria-expanded={visible} data-session-panel-toggle="">
      <IconChecklistOutline14 />{count > 0 && <span>{count}</span>}
    </button>
    {visible && region && createPortal(<aside className={css.panel} ref={panelRef}
      data-from-menu={inMenu || undefined}
      onPointerDown={inMenu ? (event) => { event.stopPropagation() } : undefined}
      aria-label={t('panel.title')} data-session-panel={wide ? 'docked' : 'overlay'}>
      <div className={css.row}>
        <strong>{t('panel.environment')}</strong>
        <button type="button" onClick={wide ? change : closeOverlay} aria-label={t('close')}><IconCloseOutline16 /></button>
      </div>
      <div className={css.detail}>{source?.workspaceName ?? source?.cwd ?? source?.displayTitle}</div>
      <button className={css.info} type="button" aria-label={copied ? t('copied') : t('panel.copy')}
        title={rawId} onClick={() => { void writeClipboard(rawId).then(setCopied) }}>
        <span className={css.label}>{rawId}</span><IconCopyOutline16 />
      </button>
      {rows.map(({ id, title, items }, index) => {
        const folded = preference.folded.includes(id)
        const more = expanded.includes(id)
        const active = items.filter(ongoing).length
        return <section key={id}
          onDragOver={(event) => { if (event.dataTransfer.types.includes('application/x-dsh-section')) event.preventDefault() }}
          onDrop={(event) => {
            const from = event.dataTransfer.getData('application/x-dsh-section')
            if (!rows.some(row => row.id === from)) return
            event.preventDefault()
            move(from, index)
          }}>
          <div className={css.row}>
            <button type="button" draggable aria-expanded={!folded} className={css.info}
              onDragStart={(event) => { event.dataTransfer.setData('application/x-dsh-section', id) }}
              onClick={() => {
                save({ ...preference, folded: folded ? preference.folded.filter(key => key !== id) : [...preference.folded, id] })
              }}>
              <strong className={css.label}>{title}</strong>{active > 0 && <span>{active}</span>}
            </button>
            {index > 0 && <button type="button" onClick={() => { move(id, index - 1) }} aria-label={t('panel.moveUp')}>↑</button>}
            {index + 1 < rows.length && <button type="button" onClick={() => { move(id, index + 1) }} aria-label={t('panel.moveDown')}>↓</button>}
          </div>
          {!folded && <ul>
            {items.slice(0, more ? items.length : 5).map(item =>
              <Activity key={item.id} item={item} t={t} dismiss={() => { setOverlay(false) }} />)}
          </ul>}
          {!folded && items.length > 5 && <button type="button"
            onClick={() => { setExpanded(more ? expanded.filter(key => key !== id) : [...expanded, id]) }}>
            {more ? t('panel.less') : t('panel.more', { n: items.length - 5 })}
          </button>}
        </section>
      })}
    </aside>, region)}
  </>
}
