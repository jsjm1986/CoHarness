/** Exercise the provider, policy and framed helper protocol without desktop access. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PassThrough, Readable, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ComputerUseRegistry from '@deepseek-ai/dsh-computer-use'
import type { ExecutionAuthority, ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'
import * as provider from '../src/index.ts'
import { WindowsNativeRuntime } from '../src/native-runtime.ts'
import type { NativeChannel } from '../src/native-client.ts'

const native = vi.hoisted(() => ({ platform: 'darwin', encoded: false, connect: vi.fn<() => NativeChannel>() }))
vi.mock('../src/shared-native.ts', () => ({ createSharedNativeChannel: native.connect }))
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => native.platform }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, createReadStream: (...args: Parameters<typeof fs.createReadStream>) =>
    native.encoded ? Readable.from(['encoded text']) : fs.createReadStream(...args) }
})
const pin = 'a'.repeat(64)
const target = { application: 'allowed', windowId: '4' }
const helperPath = import.meta.filename
const options = {
  enabled: true, helperPath, helperSha256: createHash('sha256').update(readFileSync(helperPath)).digest('hex'),
  applications: [{ alias: target.application, selector: 'Approved', identity: pin }],
} satisfies Partial<provider.Config>
const png = 'iVBORw0KGgo='
const windowInfo = { windowId: '4', title: 'Viewer', isOnScreen: true, onCurrentSpace: true, bounds: { width: 200, height: 100 } }

async function fixture() {
  onTestFinished(() => { native.platform = 'darwin'; native.encoded = false })
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(ComputerUseRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  const runtime: Pick<SubprocessRuntime, 'spawn'> = { spawn: () => { throw new Error('No external processes') } }
  ctx.provide('subprocess', runtime as SubprocessRuntime)
  const data: Record<string, unknown> = {
    getApp: { appHandle: 'fresh', running: true, authorization: { id: pin } },
    listWindows: [windowInfo, { ...windowInfo, windowId: '5', title: 'Hidden viewer', isOnScreen: false }],
    getState: { appHandle: 'fresh', windowId: '4', tree: 'Viewer', truncated: false },
    click: { dispatched: true }, scroll: {}, pressKey: {}, typeText: {}, releaseHeldInputs: [],
    screenshot: { windowId: '4', mimeType: 'image/png', data: png },
  }
  const request = z.object({ id: z.string(), method: z.string(), params: z.record(z.string(), z.json()) })
  const requests: z.infer<typeof request>[] = []
  const disconnect = new Set<string>()
  native.connect.mockClear().mockImplementation(() => {
    const done = Promise.withResolvers<undefined>()
    const stdout = new PassThrough()
    const stdin = new Writable({ write(chunk, _encoding, callback) {
      const frame = request.parse(JSON.parse(String(chunk)))
      requests.push(frame)
      callback()
      if (disconnect.has(frame.method)) { queueMicrotask(() => { stdout.end() }); return }
      queueMicrotask(() => { stdout.write(JSON.stringify({ id: frame.id, result: data[frame.method] }) + '\n') })
    } })
    return { stdin, stdout, done: done.promise, close: () => { done.resolve(undefined) }, waitForClose: () => done.promise }
  })
  const agent = { id: SessionId('preview') } as Agent
  const signal = new AbortController().signal
  function execute(args: Record<string, unknown>) {
    return executeToolFixture(ctx, { name: 'cua_window', callId: ToolCallId('test'), arguments: args, signal, agent })
  }
  return { ctx, agent, signal, execute, data, requests, disconnect }
}

it('does not reserve desktop access or connect by default, and checks pins before opening a helper', async () => {
  const { ctx, execute } = await fixture()
  await ctx.plugin(provider)
  expect(ctx.tools.schemas()).toEqual([])
  expect(ctx.computerUse.providerName).toBeUndefined()
  const fiber = ctx.plugin(provider, { ...options, helperSha256: '0'.repeat(64) })
  await fiber
  expect(ctx.computerUse.preview).toBeUndefined()
  expect((await execute({ ...target, method: 'getState' })).isError).toBe(true)
  expect(native.connect).not.toHaveBeenCalled()
  await fiber.dispose()
  expect(ctx.tools.schemas()).toEqual([])
  expect(ctx.computerUse.providerName).toBeUndefined()
})

it('only addresses the selected window, releases input, and refuses changed application and window identities', async () => {
  const { ctx, execute, data, requests } = await fixture()
  await ctx.plugin(provider, options)
  expect((await execute({ ...target, method: 'click', x: 500, y: 200 })).isError).toBe(false)
  expect(requests.map(row => row.method)).toEqual(['getApp', 'listWindows', 'click', 'releaseHeldInputs'])
  expect(requests[2]?.params).toEqual({ appHandle: 'fresh', windowId: '4', x: 100, y: 20 })
  expect((await execute({ ...target, method: 'getState', windowId: '5' })).isError).toBe(true)
  data.getApp = { appHandle: 'new', running: true, authorization: { id: 'b'.repeat(64) } }
  expect((await execute({ ...target, method: 'getState' })).isError).toBe(true)
  expect(requests.at(-1)?.method).toBe('getApp')
  expect((await execute({ ...target, method: 'frame' })).isError).toBe(true)
})

async function previewFixture() {
  const { ctx, execute, agent, signal, requests, data } = await fixture()
  const scope = { primaryActorUserId: 7, scopeId: 'current' as ExecutionScopeId,
    unverifiedHistory: false, parentSessionId: agent.id, inputs: [] }
  const captureSession = vi.fn(async () => ({ ...scope }))
  const authority: Pick<ExecutionAuthority, 'capture' | 'captureSession' | 'runCaptured'> = {
    capture: () => ({ ...scope }), captureSession,
    runCaptured: (_agent, _scope, work) => work(),
  }
  ctx.provide('executionAuthority', authority as ExecutionAuthority)
  ctx.provide('computerUseAuthorization', {
    run: (call, operation) => operation(call.signal),
    preview: (_agent, _viewer, lease, operation) => operation(lease),
  })
  await ctx.plugin(provider, { ...options, preview: true })
  const user = { confirmed: true, eligible: true, userId: 7, nodeId: 'n', desktop: 'd', rootSessionId: agent.id,
    occupancy: { available: true, inUse: false, heldByThisSession: false, queued: 0 }, idleTtlMs: 1_800_000 }
  const preview = ctx.computerUse.preview
  if (!preview) throw new Error('Missing window preview')
  return { agent, signal, requests, execute, scope, user, preview, data, captureSession }
}

it('gives only the confirmed operator a transient frame and drops the selection on scope changes', async () => {
  const { agent, signal, requests, execute, scope, user, preview } = await previewFixture()
  const result = await execute({ ...target, method: 'getState' })
  expect(result.isError).toBe(false)
  expect(JSON.stringify(result)).not.toContain(png)
  expect(await preview.read(agent, { ...user, userId: 8 }, {}, signal)).toBeUndefined()
  expect(await preview.read(agent, { ...user, confirmed: false }, {}, signal)).toBeUndefined()
  expect(await preview.read(agent, user, undefined, signal)).toEqual({ intervalMs: 750 })
  expect(requests.some(row => row.method === 'screenshot')).toBe(false)
  const shown = (await preview.read(agent, user, {}, signal))?.frame
  expect(shown).toMatchObject({ mediaType: 'image/png', data: png, app: target.application })
  expect(shown?.id).toEqual(expect.any(String))
  expect(shown?.capturedAt).toEqual(expect.any(Number))
  expect(await preview.read(agent, user, {}, signal)).toEqual({ intervalMs: 750 })
  scope.scopeId = 'next' as ExecutionScopeId
  expect(await preview.read(agent, user, {}, signal)).toBeUndefined()
  expect(requests.filter(row => row.method === 'screenshot')).toHaveLength(1)
})

it('refuses invalid deployment pins and duplicate aliases before reserving a provider', async () => {
  const { ctx } = await fixture()
  for (const bad of [{ helperPath: 'relative' }, { helperSha256: 'not-a-digest' },
    { applications: [] }, { applications: [...options.applications, ...options.applications] },
    { applications: [{ ...options.applications[0]!, selector: ' ' }] }]) {
    expect(() => { provider.apply(ctx, provider.Config({ ...options, ...bad })) }).toThrow(/Configure/)
  }
  expect(ctx.computerUse.providerName).toBeUndefined()
  expect(native.connect).not.toHaveBeenCalled()
})

it('rejects directories and text streams before launching a window helper', async () => {
  const { ctx, execute } = await fixture()
  const directory = ctx.plugin(provider, { ...options, helperPath: import.meta.dirname })
  await directory
  expect((await execute({ ...target, method: 'getState' })).isError).toBe(true)
  await directory.dispose()
  native.encoded = true
  await ctx.plugin(provider, options)
  expect((await execute({ ...target, method: 'getState' })).isError).toBe(true)
  expect(native.connect).not.toHaveBeenCalled()
})

it('refuses other aliases and unsupported hosts without an external process', async () => {
  const { ctx, execute } = await fixture()
  await ctx.plugin(provider, options)
  expect((await execute({ application: 'other', method: 'listWindows' })).isError).toBe(true)
  native.platform = 'linux'
  expect((await execute({ application: target.application, method: 'listWindows' })).isError).toBe(true)
  expect(native.connect).not.toHaveBeenCalled()
})

it('selects the Windows transport and limits a listing without an agent to visible windows', async () => {
  const { ctx, signal } = await fixture()
  native.platform = 'win32'
  const connect = vi.spyOn(WindowsNativeRuntime.prototype, 'connect').mockImplementation(native.connect)
  onTestFinished(() => { connect.mockRestore() })
  await ctx.plugin(provider, options)
  const result = await executeToolFixture(ctx, { name: 'cua_window', callId: ToolCallId('listing'), signal,
    arguments: { application: target.application, method: 'listWindows' } })
  expect(result.isError).toBe(false)
  expect(JSON.stringify(result)).toContain('Viewer')
  expect(JSON.stringify(result)).not.toContain('Hidden viewer')
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ recentActivityWindowMs: 'off' }))
})

it('routes text, keys and scroll to the requested window and releases inputs after each action', async () => {
  const { ctx, execute, requests } = await fixture()
  await ctx.plugin(provider, options)
  const address = { appHandle: 'fresh', windowId: target.windowId }
  for (const action of [{ method: 'typeText', text: 'sample' }, { method: 'pressKey', key: 'Enter' },
    { method: 'scroll', x: 999, y: 0, deltaLinesY: -2 }]) {
    expect((await execute({ ...target, ...action })).isError).toBe(false)
    expect(requests.at(-1)?.method).toBe('releaseHeldInputs')
  }
  expect(requests.filter(row => row.method === 'typeText' || row.method === 'pressKey' || row.method === 'scroll')
    .map(row => row.params)).toEqual([{ ...address, text: 'sample' }, { ...address, key: 'Enter' },
    { ...address, x: 199, y: 0, deltaLinesX: 0, deltaLinesY: -2 }])
})

it('does not silently acknowledge input after a channel is lost or return a stale observation', async () => {
  const { ctx, execute, disconnect, data } = await fixture()
  await ctx.plugin(provider, options)
  disconnect.add('pressKey')
  expect((await execute({ ...target, method: 'pressKey', key: 'Tab' })).isError).toBe(true)
  data.getState = { appHandle: 'changed', windowId: target.windowId, tree: 'stale', truncated: false }
  const observation = await execute({ ...target, method: 'getState' })
  expect(observation.isError).toBe(true)
  expect(JSON.stringify(observation)).not.toContain('stale')
})

it('only clears the selected operator and refuses a frame for another window', async () => {
  const { agent, signal, execute, user, preview, data } = await previewFixture()
  await execute({ ...target, method: 'getState' })
  preview.clear(agent, 8)
  expect(await preview.read(agent, user, undefined, signal)).toEqual({ intervalMs: 750 })
  data.screenshot = { windowId: '5', mimeType: 'image/png', data: png }
  await expect(preview.read(agent, user, {}, signal)).rejects.toThrow('Invalid window preview')
  preview.clear(agent, user.userId)
  expect(await preview.read(agent, user, undefined, signal)).toBeUndefined()
})

it('rechecks authority at lease admission and again before returning the frame', async () => {
  const { agent, signal, execute, scope, user, preview, captureSession, requests } = await previewFixture()
  const revoked = { ...scope, primaryActorUserId: 8 }
  await execute({ ...target, method: 'getState' })
  captureSession.mockResolvedValueOnce(scope).mockResolvedValueOnce(revoked)
  await expect(preview.read(agent, user, {}, signal)).rejects.toThrow('Window preview expired')
  expect(requests.some(row => row.method === 'screenshot')).toBe(false)
  await execute({ ...target, method: 'getState' })
  captureSession.mockResolvedValueOnce(scope).mockResolvedValueOnce(scope).mockResolvedValueOnce(revoked)
  expect(await preview.read(agent, user, {}, signal)).toBeUndefined()
  expect(requests.filter(row => row.method === 'screenshot')).toHaveLength(1)
})
