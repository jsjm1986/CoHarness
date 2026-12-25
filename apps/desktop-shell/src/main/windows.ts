/** Window manager: launcher window, server windows, and per-server window-state persistence. */
import { join } from 'node:path'
import { BrowserWindow, screen, session } from 'electron'
import type { ServerEntry } from './servers.js'
import { partitionForServer } from './servers.js'
import { attachServerGuards, wireDownloadHandling } from './guards.js'
import { readJsonFile, writeJsonFile } from './store.js'

interface WindowState {
  readonly width: number
  readonly height: number
  readonly x?: number
  readonly y?: number
  readonly maximized?: boolean
}

function validateStates(value: unknown): Record<string, WindowState> | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const out: Record<string, WindowState> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (typeof record.width !== 'number' || typeof record.height !== 'number') continue
    out[key] = {
      width: Math.max(400, Math.min(7680, record.width)),
      height: Math.max(300, Math.min(4320, record.height)),
      ...(typeof record.x === 'number' ? { x: record.x } : {}),
      ...(typeof record.y === 'number' ? { y: record.y } : {}),
      ...(record.maximized === true ? { maximized: true } : {}),
    }
  }
  return out
}

/** Keep a restored rectangle on currently attached displays; drop position when fully offscreen. */
function visibleState(state: WindowState): WindowState {
  if (state.x === undefined || state.y === undefined) return state
  const x = state.x
  const y = state.y
  const onScreen = screen.getAllDisplays().some((display) => {
    const area = display.workArea
    return x < area.x + area.width && x + 80 > area.x
      && y < area.y + area.height && y + 80 > area.y
  })
  if (onScreen) return state
  const { x: _x, y: _y, ...rest } = state
  return rest
}

export interface WindowManagerDeps {
  readonly userDataDir: string
  /** Absolute path to the launcher UI index.html. */
  readonly shellUiIndex: string
  /** Absolute path to the compiled launcher preload (CJS). */
  readonly shellPreload: string
}

/**
 * Owns every BrowserWindow the shell creates. Server windows carry no preload
 * at all — the remote page runs with pure browser semantics — while the local
 * launcher UI gets the narrow shell bridge.
 */
export class WindowManager {
  readonly #deps: WindowManagerDeps
  readonly #statesFile: string
  #states: Record<string, WindowState> = {}
  #statesLoaded = false
  #launcher: BrowserWindow | undefined
  readonly #serverWindows = new Map<number, { serverId: string; window: BrowserWindow }>()
  onServerWindowsEmpty: (() => void) | undefined

  constructor(deps: WindowManagerDeps) {
    this.#deps = deps
    this.#statesFile = join(deps.userDataDir, 'window-state.json')
  }

  async #loadStates(): Promise<void> {
    if (this.#statesLoaded) return
    this.#states = await readJsonFile(this.#statesFile, validateStates) ?? {}
    this.#statesLoaded = true
  }

  #saveStates(): void {
    void writeJsonFile(this.#statesFile, this.#states).catch(() => undefined)
  }

  #rememberState(key: string, window: BrowserWindow): void {
    if (window.isDestroyed()) return
    const maximized = window.isMaximized()
    const bounds = maximized ? window.getNormalBounds() : window.getBounds()
    this.#states[key] = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      ...(maximized ? { maximized: true } : {}),
    }
    this.#saveStates()
  }

  /** The single launcher window; focuses the existing one when already open. */
  openLauncher(focusAddForm = false): BrowserWindow {
    if (this.#launcher !== undefined && !this.#launcher.isDestroyed()) {
      if (focusAddForm) this.#launcher.webContents.send('shell:focus-add-form')
      this.#launcher.show()
      this.#launcher.focus()
      return this.#launcher
    }
    const window = new BrowserWindow({
      width: 640,
      height: 560,
      minWidth: 480,
      minHeight: 420,
      title: 'CoHarness',
      backgroundColor: '#060D19',
      show: false,
      webPreferences: {
        preload: this.#deps.shellPreload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    window.once('ready-to-show', () => { window.show() })
    void window.loadFile(this.#deps.shellUiIndex)
    window.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https:') || url.startsWith('http:')) void import('electron').then(({ shell }) => shell.openExternal(url))
      return { action: 'deny' }
    })
    window.on('closed', () => {
      if (this.#launcher === window) this.#launcher = undefined
    })
    this.#launcher = window
    return window
  }

  /** Open (or focus) a window for one server; a target URL path opens an additional window. */
  async openServer(entry: ServerEntry, targetUrl?: string): Promise<BrowserWindow> {
    await this.#loadStates()
    if (targetUrl === undefined) {
      for (const record of this.#serverWindows.values()) {
        if (record.serverId === entry.id && !record.window.isDestroyed()) {
          record.window.show()
          record.window.focus()
          return record.window
        }
      }
    }
    const partition = partitionForServer(entry)
    const serverSession = session.fromPartition(partition)
    const state = visibleState(this.#states[entry.id] ?? { width: 1280, height: 840 })
    const window = new BrowserWindow({
      width: state.width,
      height: state.height,
      ...(state.x !== undefined ? { x: state.x } : {}),
      ...(state.y !== undefined ? { y: state.y } : {}),
      minWidth: 640,
      minHeight: 480,
      title: `CoHarness — ${entry.label}`,
      backgroundColor: '#ffffff',
      show: false,
      webPreferences: {
        partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    if (state.maximized === true) window.maximize()
    window.once('ready-to-show', () => { window.show() })
    this.#serverWindows.set(window.id, { serverId: entry.id, window })
    wireDownloadHandling(serverSession, () => undefined)
    attachServerGuards(window.webContents, entry.origin, {
      openServerWindow: (url) => { void this.openServer(entry, url) },
    })
    window.webContents.on('page-title-updated', (_event, title) => {
      if (!window.isDestroyed()) window.setTitle(`[${entry.label}] ${title}`)
    })
    const persist = (): void => { this.#rememberState(entry.id, window) }
    window.on('resize', persist)
    window.on('move', persist)
    window.on('close', persist)
    window.on('closed', () => {
      this.#serverWindows.delete(window.id)
      if (![...this.#serverWindows.values()].some(record => record.serverId === entry.id)) {
        this.onServerWindowsEmpty?.()
      }
    })
    void window.loadURL(targetUrl ?? `${entry.origin}/`)
    return window
  }

  /** Close every window belonging to one server (removal flow). */
  closeServerWindows(serverId: string): void {
    for (const record of this.#serverWindows.values()) {
      if (record.serverId === serverId && !record.window.isDestroyed()) record.window.destroy()
    }
  }

  /** Count of currently open server windows. */
  get serverWindowCount(): number {
    return this.#serverWindows.size
  }

  /** Whether the launcher is currently open. */
  get launcherOpen(): boolean {
    return this.#launcher !== undefined && !this.#launcher.isDestroyed()
  }
}
