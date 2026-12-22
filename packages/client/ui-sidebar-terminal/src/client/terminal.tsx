/** Sidebar terminal screen and connection recovery. */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Button, IconPlusOutline16, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { downloadTextFile, safeDownloadFilename } from '@deepseek-ai/dsh-client-runtime/client'
import type { TerminalViewState, TerminalView } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type { TerminalScreenActions } from './face.ts'
import type {} from './locales.ts'
import '@xterm/xterm/css/xterm.css'
import css from './terminal.module.css'
import { TerminalTheme } from './terminal-theme.ts'
import { observeTerminalCursor } from './terminal-cursor.ts'
import { observeImeCommits } from './terminal-ime.ts'
import { readTerminalScrollback, registerTerminalLinkProvider } from './terminal-links.ts'

type OpenTab = ReturnType<PropsRuntime<'sidebar.right.pane.tab'>['useTabInfo']>['tab']['actions']['openTab']
type ScreenModel = Pick<TerminalView, 'write' | 'resize' | 'acknowledge'>

/** The sidebar occurrence, state and commands used by the terminal screen. */
export interface TerminalBodyProps extends PropsLocale<'sidebarTerminal'> {
  useTabInfo: () => { panel: { active?: boolean }; tab: { id: string; visible: boolean; actions: { openTab: OpenTab } } }
  useTerminal: (key: string) => TerminalViewState | undefined
  useTheme: (select: (value: ThemeSnapshot) => ThemeSnapshot) => ThemeSnapshot
  view: (key: string) => ScreenModel & Pick<TerminalView, 'mount' | 'refresh' | 'connect' | 'dismissInputNotice'>
  bindActions?: (key: string, actions: TerminalScreenActions) => () => void
  saveToDocuments?: (fileName: string, text: string) => void
}

/**
 * Render the retained terminal with the application theme.
 * @param props - sidebar occurrence, model lookup and translated copy.
 * @returns the terminal screen and any pending or exceptional state.
 */
export function TerminalBody({
  useTabInfo, useTerminal, useTheme, view, bindActions, saveToDocuments, t,
}: TerminalBodyProps): ReactNode {
  const { tab, panel } = useTabInfo()
  const theme = useTheme(value => value)
  const model = view(tab.id)
  const state = useTerminal(tab.id)
  useEffect(() => model.mount(), [model])
  if (state === undefined) return null
  const newTerminal = <Button variant="primary" size={state.issue === 'missingTerminal' ? 'md' : 'sm'}
    icon={<span className={css.actionIcon} aria-hidden="true"><IconPlusOutline16 /></span>}
    onClick={() => { tab.actions.openTab('terminal', { replaceTab: true }) }}>
    {t('new')}
  </Button>
  if (state.issue === 'missingTerminal') return <section className={css.root} data-sidebar-terminal>
    <div className={css.empty}>
      <svg width="36" height="36" viewBox="0 0 28 28" fill="none" aria-hidden="true">
        <rect x="3" y="5" width="22" height="19" rx="3" fill="#17191d" />
        <path d="m8 10 4 4-4 4M15 18h5" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <p className={css.emptyMessage} role="alert">{t('missingTerminal')}</p>
      {newTerminal}
    </div>
  </section>
  const error = state.phase === 'disconnected' ? undefined : state.issue === undefined ? state.error ?? state.info?.error : t(state.issue)
  let status: string | undefined
  if (state.phase === 'idle' || state.phase === 'loading') status = t('loading')
  else if (state.phase === 'creating' || state.phase === 'connecting' || state.phase === 'disconnected') status = t(state.phase)
  else if (state.info?.state === 'exited') status = t('exited', { code: String(state.info.exitCode ?? '—') })
  else if (state.info?.state === 'failed') status = t('unavailable')
  else if (state.phase === 'closed') status = t('closed')
  const ended = state.info?.state === 'exited' || state.phase === 'closed'
  // A permission denial cannot succeed on an unchanged retry, so it gets no retry control.
  const retry = !ended && state.issue !== 'forbidden' && (state.phase === 'failed' || state.phase === 'disconnected')
  const readOnly = state.phase === 'connected' && state.info?.state === 'running' && !state.writable
  return (
    <section className={css.root} data-sidebar-terminal>
      {(status !== undefined || retry || readOnly) && <div className={css.status} role="status">
        {status}
        {readOnly && <>{t('readonly')} <Button variant="outline" size="sm" onClick={() => { model.connect() }}>{t('control')}</Button></>}
        {retry && (state.info === undefined
          ? <Button variant="outline" size="sm" onClick={() => { void model.refresh(state.issue === 'pendingCreation') }}>
            {t(state.issue === 'pendingCreation' ? 'continueCreation' : state.phase === 'disconnected' ? 'reconnect' : 'retry')}
          </Button>
          : <Button variant="outline" size="sm" onClick={() => { model.connect() }}>{t('reconnect')}</Button>)}
        {ended && newTerminal}
      </div>}
      {state.info !== undefined && (
        <TerminalScreen
          tabId={tab.id}
          title={state.info.title}
          state={state}
          model={model}
          visible={tab.visible}
          active={panel.active === true}
          label={t('title')}
          theme={theme}
          bindActions={bindActions}
          saveToDocuments={saveToDocuments}
        />
      )}
      {state.inputUnconfirmed && state.info !== undefined && <div className={css.status}>
        <span role="status">{t('inputUnconfirmed')}</span>
        <Button variant="outline" size="sm" onClick={() => { model.dismissInputNotice() }}>{t('dismissNotice')}</Button>
      </div>}
      {state.renameFailed && error === undefined && !ended && <p className={css.error} role="alert">{t('renameFailed')}</p>}
      {error !== undefined && <p className={css.error} role="alert">{t('failed', { message: error })}</p>}
    </section>
  )
}

/* oxlint-disable typescript/no-non-null-assertion -- React sets the DOM ref, then these effects initialize and use the emulator. */
function TerminalScreen({ tabId, title, state, model, visible, active, label, theme, bindActions, saveToDocuments }: {
  tabId: string
  title: string
  state: TerminalViewState
  model: ScreenModel
  visible: boolean
  active: boolean
  label: string
  theme: ThemeSnapshot
  bindActions?: ((key: string, actions: TerminalScreenActions) => () => void) | undefined
  saveToDocuments?: ((fileName: string, text: string) => void) | undefined
}): ReactNode {
  const element = useRef<HTMLDivElement>(null)
  const terminal = useRef<Terminal | undefined>(undefined)
  const fit = useRef<FitAddon | undefined>(undefined)
  const colors = useRef<TerminalTheme | undefined>(undefined)
  const lastRevision = useRef(0)
  const fontFamily = terminalFontFamily(theme.fontFamilies.terminal)
  const fontSize = theme.fontSizes.terminal
  const current = useRef({ title, state, visible, fontFamily, fontSize, saveToDocuments })
  current.current = { title, state, visible, fontFamily, fontSize, saveToDocuments }

  useLayoutEffect(() => {
    const node = element.current!
    const xterm = new Terminal({
      minimumContrastRatio: 4.5, cursorBlink: true, fontSize: current.current.fontSize, fontFamily: current.current.fontFamily,
      scrollback: current.current.state.environment?.scrollback ?? 0,
    })
    const addon = new FitAddon()
    xterm.loadAddon(addon)
    xterm.open(node)
    const links = registerTerminalLinkProvider(xterm)
    const palette = new TerminalTheme(xterm)
    colors.current = palette
    const cursor = observeTerminalCursor(xterm, node, palette)
    xterm.textarea?.setAttribute('aria-label', label)
    terminal.current = xterm
    fit.current = addon
    lastRevision.current = 0
    const input = xterm.onData((data) => { model.write(data) })
    const ime = observeImeCommits(xterm, node)
    const filename = (): string => safeDownloadFilename(current.current.title, 'terminal', 'txt')
    const unbindActions = bindActions?.(tabId, {
      copy: () => {
        const selected = typeof xterm.getSelection === 'function' ? xterm.getSelection() : ''
        const text = selected !== '' ? selected : readTerminalScrollback(xterm)
        return text === '' ? Promise.resolve(false) : writeClipboard(text)
      },
      paste: async () => {
        if (!current.current.state.writable) return false
        const clipboard = (navigator as Partial<Navigator>).clipboard
        if (clipboard === undefined) return false
        const text = await clipboard.readText().catch(() => '')
        if (!text) return false
        model.write(text)
        return true
      },
      exportScrollback: () => {
        downloadTextFile(readTerminalScrollback(xterm), filename(), 'text/plain; charset=utf-8')
      },
      saveScrollback: () => {
        current.current.saveToDocuments?.(filename(), readTerminalScrollback(xterm))
      },
      writable: () => current.current.state.writable,
    })
    let resizeFrame: number | undefined
    const measure = (): void => {
      if (resizeFrame !== undefined) return
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = undefined
        if (!current.current.visible || !current.current.state.writable || !node.clientWidth || !node.clientHeight) return
        fitScreen(xterm, addon, current.current.state, model)
      })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => {
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
      unbindActions?.()
      observer.disconnect()
      ime.dispose()
      input.dispose()
      cursor.dispose()
      palette.dispose()
      links.dispose()
      xterm.dispose()
      terminal.current = undefined
      fit.current = undefined
    }
  }, [model, bindActions, tabId])

  useLayoutEffect(() => {
    const style = getComputedStyle(element.current!)
    colors.current!.update(style.backgroundColor, style.color)
  }, [theme, model])

  useLayoutEffect(() => {
    const xterm = terminal.current!
    if (xterm.options.fontFamily === fontFamily && xterm.options.fontSize === fontSize) return
    // xterm remeasures cells on option change; refit so the Host grid follows the new cell size.
    xterm.options.fontFamily = fontFamily
    xterm.options.fontSize = fontSize
    const { state: live, visible: shown } = current.current
    if (shown && live.writable && element.current!.clientWidth && element.current!.clientHeight) {
      fitScreen(xterm, fit.current!, live, model)
    }
  }, [fontFamily, fontSize, model])

  useLayoutEffect(() => {
    const xterm = terminal.current!
    const render = state.render
    if (render === undefined || render.revision <= lastRevision.current) return
    lastRevision.current = render.revision
    if (render.frame.type === 'snapshot') {
      xterm.reset()
      xterm.resize(render.frame.info.cols, render.frame.info.rows)
    }
    xterm.write(render.frame.type === 'snapshot' ? render.frame.screen : render.frame.data, () => { model.acknowledge(render.revision) })
  }, [state.render, model])

  useLayoutEffect(() => {
    const xterm = terminal.current!
    xterm.options.disableStdin = !state.writable
    if (visible && state.writable && element.current?.clientWidth && element.current.clientHeight) {
      fitScreen(xterm, fit.current!, state, model)
    } else if (state.info !== undefined && !state.writable) xterm.resize(state.info.cols, state.info.rows)
  }, [visible, state.writable, state.info?.cols, state.info?.rows, model])
  useEffect(() => {
    terminal.current!.textarea?.setAttribute('aria-label', label)
  }, [label])
  useEffect(() => {
    if (!visible || !active || !state.writable) return
    const doc = element.current!.ownerDocument
    if (doc.activeElement === null || doc.activeElement === doc.body) terminal.current!.focus()
  }, [visible, active, state.writable])
  return <div className={css.screen} ref={element} />
}
/* oxlint-enable typescript/no-non-null-assertion */

/** Built-in terminal stack placed after the user's normalized list. */
const TERMINAL_FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

function terminalFontFamily(list: string): string {
  return list === '' ? TERMINAL_FONT_STACK : `${list}, ${TERMINAL_FONT_STACK}`
}

function fitScreen(xterm: Terminal, fit: FitAddon, state: TerminalViewState, model: Pick<TerminalView, 'resize'>): void {
  const dimensions = fit.proposeDimensions()
  const environment = state.environment
  if (dimensions === undefined || environment === undefined) return
  const cols = Math.min(dimensions.cols, environment.maxCols)
  const rows = Math.min(dimensions.rows, environment.maxRows)
  if (cols < 2 || rows < 1) return
  xterm.resize(cols, rows)
  model.resize(cols, rows)
}
