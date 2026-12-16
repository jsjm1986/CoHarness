/** Exercise the provider, policy and framed helper protocol without desktop access. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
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
import type { NativeChannel } from '../src/native-client.ts'

const native = vi.hoisted(() => ({ connect: vi.fn<() => NativeChannel>() }))
vi.mock('../src/shared-native.ts', () => ({ createSharedNativeChannel: native.connect }))
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), platform: () => 'darwin' }))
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
    listWindows: [windowInfo, { ...windowInfo, windowId: '5', isOnScreen: false }],
    getState: { appHandle: 'fresh', windowId: '4', tree: 'Viewer', truncated: false },
    click: { dispatched: true }, releaseHeldInputs: [],
    screenshot: { windowId: '4', mimeType: 'image/png', data: png },
  }
  const request = z.object({ id: z.string(), method: z.string(), params: z.record(z.string(), z.json()) })
  const requests: z.infer<typeof request>[] = []
  native.connect.mockClear().mockImplementation(() => {
    const done = Promise.withResolvers<undefined>()
    const stdout = new PassThrough()
    const stdin = new Writable({ write(chunk, _encoding, callback) {
      const frame = request.parse(JSON.parse(String(chunk)))
      requests.push(frame)
      callback()
      queueMicrotask(() => { stdout.write(JSON.stringify({ id: frame.id, result: data[frame.method] }) + '\n') })
    } })
    return { stdin, stdout, done: done.promise, close: () => { done.resolve(undefined) }, waitForClose: () => done.promise }
  })
  const agent = { id: SessionId('preview') } as Agent
  const signal = new AbortController().signal
  function execute(args: Record<string, unknown>) {
    return executeToolFixture(ctx, { name: 'cua_window', callId: ToolCallId('test'), arguments: args, signal, agent })
  }
  return { ctx, agent, signal, execute, data, requests }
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

it('gives only the confirmed operator a transient frame under a fresh lease and drops the selection on scope changes', async () => {
  const { ctx, execute, agent, signal, requests } = await fixture()
  const scope = { primaryActorUserId: 7, scopeId: 'current' as ExecutionScopeId,
    unverifiedHistory: false, parentSessionId: agent.id, inputs: [] }
  const authority: Pick<ExecutionAuthority, 'capture' | 'captureSession' | 'runCaptured'> = {
    capture: () => ({ ...scope }), captureSession: () => Promise.resolve({ ...scope }),
    runCaptured: (_agent, _scope, work) => work(),
  }
  ctx.provide('executionAuthority', authority as ExecutionAuthority)
  ctx.provide('computerUseAuthorization', {
    run: (call, operation) => operation(call.signal),
    preview: (_agent, lease, operation) => operation(lease),
  })
  await ctx.plugin(provider, { ...options, preview: true })
  const user = { confirmed: true, eligible: true, userId: 7, nodeId: 'n', desktop: 'd', rootSessionId: agent.id,
    occupancy: { available: true, inUse: false, heldByThisSession: false, queued: 0 } }
  const preview = ctx.computerUse.preview
  if (!preview) throw new Error('Missing window preview')
  const result = await execute({ ...target, method: 'getState' })
  expect(result.isError).toBe(false)
  expect(JSON.stringify(result)).not.toContain(png)
  expect(await preview.read(agent, { ...user, userId: 8 }, true, signal)).toBeUndefined()
  expect(await preview.read(agent, { ...user, confirmed: false }, true, signal)).toBeUndefined()
  expect(await preview.read(agent, user, false, signal)).toEqual({ intervalMs: 750 })
  expect(requests.some(row => row.method === 'screenshot')).toBe(false)
  expect(await preview.read(agent, user, true, signal)).toEqual({ intervalMs: 750, png })
  expect(await preview.read(agent, user, true, signal)).toEqual({ intervalMs: 750 })
  scope.scopeId = 'next' as ExecutionScopeId
  expect(await preview.read(agent, user, true, signal)).toBeUndefined()
  expect(requests.filter(row => row.method === 'screenshot')).toHaveLength(1)
})
