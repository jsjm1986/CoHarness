/** CoHarness desktop shell entry: single instance, server registry, IPC, and lifecycle. */
import { join } from 'node:path'
import { app, ipcMain, net, session } from 'electron'
import type { ProbeFetch } from '../shared/probe-contract.js'
import { evaluateServerAdd } from './add-server.js'
import { ServerRegistry, partitionForServer } from './servers.js'
import { WindowManager } from './windows.js'
import { installMenu } from './menu.js'

/** Dev-only escape hatch: skip the instance probe for staging gateways that predate the
 *  identity endpoint. Never set this in packaged builds; the probe is what stops typos
 *  and non-CoHarness addresses from becoming confusing half-broken windows. */
const ALLOW_UNPROBED = process.env.DSH_DESKTOP_SHELL_ALLOW_UNPROBED === '1'

interface AddServerSuccess {
  readonly ok: true
  readonly entry: {
    readonly id: string
    readonly origin: string
    readonly label: string
    readonly secure: boolean
  }
  readonly existing: boolean
}

type AddServerResult = AddServerSuccess | {
  readonly ok: false
  readonly error: 'invalid-url'
} | {
  /** The probe could not confirm a CoHarness instance. Adding is still possible
   *  through an explicit user confirmation (allowUnverified), because every
   *  gateway deployed before the identity endpoint fails this probe and the
   *  shell must stay usable against them. The window guards are the actual
   *  security boundary; verification is a confidence signal, not a gate. */
  readonly ok: false
  readonly error: 'unverified'
  readonly reason: 'network' | 'http-status' | 'invalid-body' | 'not-coharness'
  readonly detail?: string
  readonly status?: number
}

async function main(): Promise<void> {
  const gotLock = app.requestSingleInstanceLock()
  if (!gotLock) {
    app.quit()
    return
  }

  const userData = app.getPath('userData')
  const registry = new ServerRegistry(userData)
  const windows = new WindowManager({
    userDataDir: userData,
    shellUiIndex: join(import.meta.dirname, '..', '..', 'shell', 'index.html'),
    shellPreload: join(import.meta.dirname, '..', 'preload', 'shell.cjs'),
  })

  const probeFetch: ProbeFetch = (url, init) => net.fetch(url, init) as unknown as ReturnType<ProbeFetch>

  ipcMain.handle('shell:get-state', async () => {
    const servers = await registry.list()
    return {
      locale: app.getLocale(),
      version: app.getVersion(),
      servers,
    }
  })

  ipcMain.handle('shell:add-server', async (_event, request: unknown, allowUnverified?: unknown): Promise<AddServerResult> => {
    if (typeof request !== 'string') return { ok: false, error: 'invalid-url' }
    const evaluation = await evaluateServerAdd(request, probeFetch, allowUnverified === true, !ALLOW_UNPROBED)
    if (evaluation.kind === 'invalid') return { ok: false, error: 'invalid-url' }
    if (evaluation.kind === 'unverified') {
      const failure = { ok: false as const, error: 'unverified' as const, reason: evaluation.reason }
      if (evaluation.detail !== undefined) return { ...failure, detail: evaluation.detail }
      if (evaluation.status !== undefined) return { ...failure, status: evaluation.status }
      return failure
    }
    const { entry, existing } = await registry.add({ origin: evaluation.origin, label: evaluation.label, secure: evaluation.secure })
    return {
      ok: true,
      entry: { id: entry.id, origin: entry.origin, label: entry.label, secure: entry.secure },
      existing,
    }
  })

  ipcMain.handle('shell:open-server', async (_event, id: unknown) => {
    if (typeof id !== 'string') return { ok: false }
    const entry = await registry.find(id)
    if (entry === undefined) return { ok: false }
    await registry.touch(entry.id)
    await windows.openServer(entry)
    return { ok: true }
  })

  ipcMain.handle('shell:remove-server', async (_event, id: unknown) => {
    if (typeof id !== 'string') return { ok: false }
    const entry = await registry.find(id)
    if (entry === undefined) return { ok: false }
    windows.closeServerWindows(entry.id)
    const partition = partitionForServer(entry)
    const serverSession = session.fromPartition(partition)
    await serverSession.clearStorageData()
    await serverSession.clearCache()
    await registry.remove(entry.id)
    return { ok: true }
  })

  app.on('second-instance', (_event, argv) => {
    const serverArg = argv.find(value => value.startsWith('--server='))?.slice('--server='.length)
    void (async () => {
      if (serverArg !== undefined) {
        const servers = await registry.list()
        const match = servers.find(entry => entry.id === serverArg || entry.origin === serverArg)
        if (match !== undefined) {
          await registry.touch(match.id)
          await windows.openServer(match)
          return
        }
      }
      windows.openLauncher(false)
    })()
  })

  app.on('activate', () => {
    if (windows.serverWindowCount === 0 && !windows.launcherOpen) windows.openLauncher(false)
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  await app.whenReady()
  const isZh = app.getLocale().toLowerCase().startsWith('zh')
  installMenu({ isZh, openLauncher: focusAdd => windows.openLauncher(focusAdd) })

  const servers = await registry.list()
  if (servers.length === 0) {
    windows.openLauncher(false)
  } else {
    const recent = await registry.mostRecent()
    const entry = recent ?? servers[0]
    if (!entry) return
    await registry.touch(entry.id)
    await windows.openServer(entry)
  }
}

app.name = 'CoHarness'
void main()
