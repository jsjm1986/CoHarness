/** Window-local Inspector frontend in the layout's bottom slot. */
import type { Context } from '@deepseek-ai/cordis'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { Button, IconCloseOutline16, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { resolveSlotLabel, type HostObservable, type InjectFace, type PropsLocale, type PropsRuntime, type PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { InspectorSourceId } from '../../shared/bridge/ids.ts'
import { INSPECTOR_CLIENT_QUERY, INSPECTOR_SOURCE_SCOPE_QUERY } from '../../shared/source-selection.ts'
import { bindInspectorKeyboard } from './keyboard.ts'
import { InspectorResizeHandle } from './resize.tsx'
import { zh, en } from './locales.ts'
import css from './page.module.css'

const ID = 'inspector.toggle' as ShortcutCommandId
type PanelState = 'unopened' | 'visible' | 'hidden'

const TAB_SLOT = 'devtools.bottom.tab'

interface Tab {
  id: string
  label: string
}

function tabList(ctx: Context): HostObservable<readonly Tab[]> {
  let version = -1
  let revision = -1
  let cached: readonly Tab[] = []
  return {
    getSnapshot() {
      const current = ctx.slots.getVersion(TAB_SLOT)
      const language = ctx.locale.getSnapshot().revision
      if (current !== version || language !== revision) {
        version = current
        revision = language
        cached = ctx.slots.entriesOfSlot(TAB_SLOT).flatMap(({ options: { id, label } }) =>
          id === undefined ? [] : [{ id, label: resolveSlotLabel(label) ?? id }])
      }
      return cached
    },
    subscribe(listener) {
      const endSlots = ctx.slots.subscribe(TAB_SLOT, listener)
      const endLanguage = ctx.locale.subscribe(listener)
      return () => { endSlots(); endLanguage() }
    },
  }
}

interface InspectorPanelInjected {
  readonly frontendUrl: string
  readonly hostOnly: boolean
  readonly close: () => void
  readonly panelRef: (element: HTMLElement | null) => void
  readonly bindFrame: (frame: HTMLIFrameElement) => () => void
  readonly hooks: { readonly panel: HostObservable<PanelState>; readonly tabs: HostObservable<readonly Tab[]> }
}

interface Stall {
  id: string
  durationMs: number
  capturedAt: number
}

function isStall(value: unknown): value is Stall {
  return typeof value === 'object' && value !== null
    && 'id' in value && typeof value.id === 'string' && /^[1-9]\d{0,15}$/u.test(value.id)
    && 'durationMs' in value && typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs > 0
    && 'capturedAt' in value && typeof value.capturedAt === 'number' && Number.isSafeInteger(value.capturedAt)
}

function Captures({ t, route }: PropsRuntime<typeof TAB_SLOT> & PropsLocale<'inspectorPanel'> & { route: string }) {
  const [revision, refresh] = useState(0)
  const [rows, setRows] = useState<readonly Stall[] | null>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void fetch(route, { signal, mode: 'same-origin', redirect: 'error', cache: 'no-store' }).then(async (response) => {
      if (!response.ok) return null
      const value: unknown = await response.json()
      return Array.isArray(value) && value.every(isStall) ? value : null
    }).then((result) => {
      if (!signal.aborted) setRows(result)
    }).catch(() => {
      if (!signal.aborted) setRows(null)
    })
    return () => { controller.abort() }
  }, [revision, route])
  return (
    <div className={css.captures}>
      <Button variant="ghost" size="sm" onClick={() => { setRows(undefined); refresh(value => value + 1) }}>{t('refresh')}</Button>
      <div role="status">{rows === null ? t('unavailable') : rows?.length === 0 ? t('empty') : null}</div>
      {rows?.map(row => (
        <a key={row.id} href={route + '/' + row.id} download={`stall-${row.id}.cpuprofile`} referrerPolicy="no-referrer">
          {t('download')} · {new Date(row.capturedAt).toLocaleString()} · {t('duration', { milliseconds: Math.round(row.durationMs) })}
        </a>
      ))}
    </div>
  )
}

function InspectorPage({ t, frontendUrl, hostOnly, close, panelRef, bindFrame, usePanel, useTabs, renderSlot }:
  PropsRuntime<'shell.bottom'> & PropsRenderSlots<typeof TAB_SLOT> & PropsLocale<'inspectorPanel'> & InjectFace<InspectorPanelInjected>) {
  const state = usePanel(value => value)
  const tabs = useTabs(value => value)
  const [selected, select] = useState<string>()
  const active = tabs.find(tab => tab.id === selected)
  const title = t(hostOnly ? 'hostOnlyTitle' : 'title')
  const [height, setHeight] = useState(45)
  const panelId = useId()
  const release = useRef<(() => void) | undefined>(undefined)
  const frameRef = useCallback((frame: HTMLIFrameElement | null) => {
    release.current?.()
    release.current = frame === null ? undefined : bindFrame(frame)
  }, [bindFrame])
  return <section ref={panelRef} id={panelId} className={css.panel} style={{ '--inspector-height': `${height}dvh` } as CSSProperties}
    hidden={state !== 'visible'} aria-label={title} data-inspector-panel>
    {state === 'visible' && <InspectorResizeHandle height={height} onResize={setHeight} label={t('resize')} panelId={panelId} />}
    <header className={css.header}>
      {tabs.length === 0 ? <span>{title}</span> : (
        <div className={css.tabs} role="group" aria-label={title}>
          <Button variant="ghost" size="sm" aria-pressed={!active} onClick={() => { select(undefined) }}>{title}</Button>
          {tabs.map(tab => (
            <Button key={tab.id} variant="ghost" size="sm" aria-pressed={tab === active} onClick={() => { select(tab.id) }}>
              {tab.label}
            </Button>
          ))}
        </div>
      )}
      <Tooltip label={t('close')} side="top" portal>
        <Button variant="ghost" size="sm" className={css.close} aria-label={t('close')} onClick={close}
          icon={<IconCloseOutline16 size={14} />} />
      </Tooltip>
    </header>
    {state !== 'unopened' && <iframe hidden={active !== undefined} ref={frameRef} className={css.page} src={frontendUrl} title={hostOnly ? title : t('frameTitle')}
      name="dsh-nodejs-inspector" referrerPolicy="no-referrer" data-inspector-devtools />}
    {state === 'visible' && active && (
      <div className={css.body} key={active.id}>{renderSlot(TAB_SLOT, {}, { only: active.id })}</div>
    )}
  </section>
}

/**
 * Register bottom content and its window-local toggle command for the page's inspection scope.
 * Closing restores the opener only if this panel still owns focus.
 * @param ctx - Inspector context owning the registrations.
 * @param sourceId - Claimed Client identity, or null for Host-only inspection.
 * @param bootstrapRoute - application-relative authenticated bootstrap path.
 */
export function registerInspectorPage(ctx: Context, sourceId: InspectorSourceId | null, bootstrapRoute: string): void {
  const query = new URLSearchParams({ disableLocaleInfoBar: 'true' })
  if (sourceId === null) query.set(INSPECTOR_SOURCE_SCOPE_QUERY, 'host')
  else query.set(INSPECTOR_CLIENT_QUERY, sourceId)
  const frontendUrl = `inspector/devtools/devtools_app.html?${query}`
  ctx.effect(() => ctx.locale.register('inspectorPanel', { zh, en }))
  const t = ctx.locale.bind('inspectorPanel')
  ctx.slots.inject('shell.bottom', function* () {
    const panel = createSnapshotStore<PanelState>('unopened')
    let opener: HTMLElement | undefined
    let panelElement: HTMLElement | null = null
    const close = (): void => {
      if (panel.getSnapshot() !== 'visible') return
      const restore = panelElement?.contains(panelElement.ownerDocument.activeElement) ? opener : undefined
      opener = undefined
      panel.set('hidden')
      if (restore?.isConnected) restore.focus()
    }
    yield ctx.shortcuts.register({
      id: ID, label: () => t(sourceId === null ? 'hostOnlyToggle' : 'toggle'), aliases: ['inspector', 'nodejs', 'devtools'],
      defaults: {
        'desktop:macos': { code: 'Period', modifiers: ['primary', 'shift'] },
        'desktop:windows': { code: 'Period', modifiers: ['primary', 'shift'] },
        'desktop:linux': { code: 'Period', modifiers: ['primary', 'shift'] },
        'web:macos': { code: 'Period', modifiers: ['primary', 'shift'] },
        'web:windows': { code: 'Period', modifiers: ['primary', 'shift'] },
        'web:linux': { code: 'Period', modifiers: ['primary', 'shift'] },
      },
      regions: ['page', 'editable', 'terminal'], modals: [],
      resolve: ({ target }) => ({ status: 'handled', run: () => {
        if (panel.getSnapshot() === 'visible') close()
        else {
          opener = target instanceof HTMLElement ? target : undefined
          panel.set('visible')
        }
      } }),
    })
    yield ctx.slots.register({
      name: 'shell.bottom', locale: 'inspectorPanel',
      children: { 'devtools.bottom.tab': { kind: 'list', scope: 'root' } },
      inject: (): InspectorPanelInjected => ({
        frontendUrl, hostOnly: sourceId === null, close, hooks: { panel, tabs: tabList(ctx) },
        panelRef: (node) => { panelElement = node },
        bindFrame: frame => bindInspectorKeyboard(frame, () => ctx.shortcuts.catalog.getSnapshot().find(row => row.id === ID)?.binding),
      }),
    }, InspectorPage)
    if (globalThis.__DSH_INSPECTOR_STALLS__ === true) {
      yield ctx.slots.register({
        name: TAB_SLOT, id: 'host-stalls', label: () => t('stalls'), locale: 'inspectorPanel',
        inject: () => ({ route: bootstrapRoute + '/stalls' }),
      }, Captures)
    }
  })
}
