/** Run the desktop launcher, preload and main process against a loopback gateway. */
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import { expect, it, onTestFinished, vi } from 'vitest'

async function openLauncher(respond: RequestListener) {
  const shell = join(import.meta.dirname, '../apps/desktop-shell')
  // The standalone npm project can resolve a different module ID from the root workspace.
  const electron = existsSync(join(shell, 'node_modules/electron'))
    ? createRequire(join(shell, 'package.json')).resolve('electron')
    : 'electron'
  const data = mkdtempSync(join(tmpdir(), 'desktop-probe-'))
  const server = createServer(respond)
  onTestFinished(async () => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.doUnmock(electron)
    vi.resetModules()
    server.closeAllConnections()
    await server[Symbol.asyncDispose]()
    rmSync(data, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing local gateway port')
  const origin = `http://127.0.0.1:${address.port}`

  // Only the Electron host is substituted. The launcher reaches the registered IPC handlers through its preload.
  const launcher = Promise.withResolvers<string>()
  const headers = Promise.withResolvers<void>()
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>()
  const bridge = {}
  const adds: unknown[][] = []
  const open = vi.fn<(url: string) => void>()
  vi.stubEnv('DSH_DESKTOP_SHELL_ALLOW_UNPROBED', undefined)
  vi.stubEnv('ELECTRON_OVERRIDE_DIST_PATH', data)
  vi.doMock(electron, () => ({
    app: Object.assign(new EventEmitter(), {
      requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(), getPath: () => data,
      getLocale: () => 'zh-CN', getVersion: () => '1',
    }),
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() })
      loadFile = launcher.resolve
      loadURL = open
    },
    session: { fromPartition: () => new EventEmitter() },
    Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
    contextBridge: { exposeInMainWorld: (key: string, value: unknown) => Object.assign(bridge, { [key]: value }) },
    ipcMain: { handle: handlers.set.bind(handlers) },
    ipcRenderer: {
      on: vi.fn(),
      invoke: (key: string, ...args: unknown[]) => {
        const handle = handlers.get(key)
        assert(handle, `Missing IPC handler for ${key}`)
        if (key === 'shell:add-server') adds.push(args)
        return handle(undefined, ...args)
      },
    },
    net: { fetch: async (url: string, init: RequestInit) => {
      assert.equal(new URL(url).origin, origin)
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
  const edit = (value: string) => {
    input.value = value
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  }
  const idle = () => vi.waitFor(() => { expect(submit.disabled).toBe(false) })
  edit(origin)
  return { data, document, input, submit, anyway, state, edit, idle, origin, adds, open, headers }
}

it('offers explicit confirmation when a gateway sends only part of its identity', async () => {
  const { data, document, submit, anyway, state, headers } = await openLauncher((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.write('{"product":')
  })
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

const missingIdentity: RequestListener = (_request, response) => {
  response.writeHead(404)
  response.end()
}

it.each(['A to B', 'A to B to A'])('discards a late warning after an edit from %s', async (edits) => {
  const { submit, input, edit, origin, idle, state, adds, anyway, data } = await openLauncher(missingIdentity)
  submit.click()
  expect(input.disabled || input.readOnly).toBe(false)
  edit('next.invalid')
  if (edits === 'A to B to A') edit(origin)
  await idle()
  expect(state()).toBe('ready')
  expect(input.value).toBe(edits === 'A to B' ? 'next.invalid' : origin)
  anyway.click()
  expect(adds).toEqual([[origin, false]])
  expect(existsSync(join(data, 'servers.json'))).toBe(false)
})

it('requires a new probe after editing a visible warning, even if the original address returns', async () => {
  const { submit, edit, origin, idle, state, adds, anyway, open } = await openLauncher(missingIdentity)
  submit.click()
  await idle()
  expect(state()).toContain('仍然添加')
  edit('')
  edit(origin)
  expect(state()).toBe('ready')
  anyway.click()
  expect(adds).toEqual([[origin, false]])
  submit.click()
  await idle()
  anyway.click()
  await idle()
  expect(adds).toEqual([[origin, false], [origin, false], [origin, true]])
  expect(open).toHaveBeenCalledExactlyOnceWith(`${origin}/`)
})

it('keeps new input and lists a saved server without opening it after an edit', async () => {
  const { input, submit, edit, idle, document, origin, open, state } = await openLauncher((_request, response) => {
    response.end(JSON.stringify({ product: 'coharness', version: '1', release: null, instanceName: 'Local' }))
  })
  submit.click()
  edit('next.invalid')
  await idle()
  expect(document.querySelector('.server-origin')?.textContent).toBe(origin)
  expect(input.value).toBe('next.invalid')
  expect(open).not.toHaveBeenCalled()
  expect(state()).toBe('ready')
})

it('ignores a second submit while a probe is in flight', async () => {
  const { submit, idle, origin, adds, state } = await openLauncher(missingIdentity)
  submit.click()
  submit.form?.requestSubmit()
  await idle()
  expect(adds).toEqual([[origin, false]])
  expect(state()).toContain('仍然添加')
})
