/** Run the desktop launcher, preload and main process against a stalled loopback gateway. */
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import { expect, it, onTestFinished, vi } from 'vitest'

it('offers explicit confirmation when a gateway sends only part of its identity', async () => {
  const shell = join(import.meta.dirname, '../apps/desktop-shell')
  // The standalone npm project can resolve a different module ID from the root workspace.
  const electron = existsSync(join(shell, 'node_modules/electron'))
    ? createRequire(join(shell, 'package.json')).resolve('electron')
    : 'electron'
  const data = mkdtempSync(join(tmpdir(), 'desktop-probe-'))
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.write('{"product":')
  })
  onTestFinished(async () => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.doUnmock(electron)
    server.closeAllConnections()
    await server[Symbol.asyncDispose]()
    rmSync(data, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing local gateway port')

  // Only the Electron host is substituted. The launcher reaches the registered IPC handlers through its preload.
  const launcher = Promise.withResolvers<string>()
  const headers = Promise.withResolvers<void>()
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
  const bridge = {}
  vi.stubEnv('DSH_DESKTOP_SHELL_ALLOW_UNPROBED', undefined)
  vi.stubEnv('ELECTRON_OVERRIDE_DIST_PATH', data)
  vi.doMock(electron, () => ({
    app: Object.assign(new EventEmitter(), {
      requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(), getPath: () => data,
      getLocale: () => 'zh-CN', getVersion: () => '1',
    }),
    BrowserWindow: class extends EventEmitter {
      webContents = { setWindowOpenHandler: vi.fn() }
      loadFile = launcher.resolve
    },
    Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
    contextBridge: { exposeInMainWorld: (key: string, value: unknown) => Object.assign(bridge, { [key]: value }) },
    ipcMain: { handle: handlers.set.bind(handlers) },
    ipcRenderer: {
      on: vi.fn(),
      invoke: (key: string, ...args: unknown[]) => {
        const handle = handlers.get(key)
        assert(handle, `Missing IPC handler for ${key}`)
        return handle(undefined, ...args)
      },
    },
    net: { fetch: async (url: string, init: RequestInit) => {
      const response = await fetch(url, init)
      headers.resolve()
      return response
    } },
  }))
  await import(join(shell, 'src/main/index.ts'))
  await import(join(shell, 'src/preload/shell.ts'))
  const html = await launcher.promise
  const dom = new JSDOM(readFileSync(html, 'utf8'), { runScripts: 'outside-only' })
  onTestFinished(() => { dom.window.close() })
  Object.assign(dom.window, bridge)
  runInContext(readFileSync(join(dirname(html), 'shell.js'), 'utf8'), dom.getInternalVMContext())
  const { document } = dom.window
  const submit = document.querySelector<HTMLButtonElement>('#add-button')
  const anyway = document.querySelector<HTMLButtonElement>('#add-anyway-button')
  const input = document.querySelector<HTMLInputElement>('#server-input')
  const message = document.getElementById('form-message')
  const row = document.getElementById('unverified-row')
  assert(submit && anyway && input && message && row)
  const state = () => [message.textContent, submit.disabled ? 'pending' : 'ready', row.hidden ? '' : anyway.textContent]
    .filter(Boolean).join(' | ')
  input.value = `http://127.0.0.1:${address.port}`
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  submit.click()
  await headers.promise
  const pending = state()
  await vi.advanceTimersByTimeAsync(8000)
  expect([pending, state()]).toMatchInlineSnapshot(`
    [
      "正在验证服务器… | pending",
      "无法连接该服务器（请检查地址和网络）。如果地址无误，你仍然可以添加后稍后使用。 | ready | 仍然添加",
    ]
  `)
  expect(anyway.disabled).toBe(false)
  expect(document.querySelectorAll('.server-row')).toHaveLength(0)
  expect(existsSync(join(data, 'servers.json'))).toBe(false)
}, 10000)
