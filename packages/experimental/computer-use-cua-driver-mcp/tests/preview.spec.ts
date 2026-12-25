/** Operator preview over a real stdio driver; the fixture never captures the host desktop. */
import { mkdir, mkdtemp, readFile, rm, unlink, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ComputerUse, { type ComputerUseAuthorization, type DesktopActivity, type DesktopConfirmation } from '@deepseek-ai/dsh-computer-use'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as Provider from '../src/index.ts'

const driver = fileURLToPath(new URL('./fixtures/driver.mjs', import.meta.url))

async function fixture(preview = true, rooted = true, overrides: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-cua-preview-'))
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose(); await rm(directory, { recursive: true, force: true }) })
  const root = { id: SessionId('root') } as Agent, child = { id: SessionId('child') } as Agent
  const signal = new AbortController().signal
  let activity: DesktopActivity | undefined = { phase: 'held' }
  const scope = { primaryActorUserId: 7 as number | undefined, unverifiedHistory: false }
  const view = vi.fn()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(ComputerUse)
  ctx.provide('agents', { list: () => [root], get: (id: SessionId) => id === root.id ? root : id === child.id ? child : undefined } as never)
  ctx.provide('executionAuthority', { capture: () => ({ ...scope }) })
  ctx.provide('computerUseAuthorization', {
    run: (call, operation) => operation(call.signal), ...(rooted ? { root: () => root } : {}), activity: () => activity,
    preview: async (agent, viewer, lease, operation) => { view(agent, viewer); return activity?.phase === 'held' ? operation(lease) : undefined },
  } satisfies ComputerUseAuthorization)
  const announced: string[] = []
  ctx.on('computer-use/activity', (id) => { announced.push(id) })
  await ctx.plugin(Provider, { desktopMode: 'enabled', command: process.execPath, args: [driver, directory], preview, ...overrides })
  const call = (name: string, args: Record<string, unknown> = {}) => executeToolFixture(ctx,
    { name: 'mcp__cua-driver-mcp__' + name, callId: ToolCallId('call'), arguments: args, signal, agent: child })
  const user = { userId: 7, eligible: true, confirmed: true } as DesktopConfirmation
  const captures = async () => (await readFile(join(directory, 'driver.ndjson'), 'utf8')).split('\n').filter(line => line.includes('"event":"call"')).length
  return { ctx, root, child, signal, scope, view, announced, call, user, captures, directory,
    setActivity: (next: DesktopActivity | undefined) => { activity = next } }
}

it('shows the operator each window the Agent observed without another driver capture', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  expect(await preview.read(f.child, f.user, undefined, f.signal)).toEqual({})
  expect(await preview.read(f.child, f.user, {}, f.signal)).toEqual({})
  expect((await f.call('get_window_state', { window_id: 1 })).isError).toBe(false)
  expect(f.announced).toEqual(['root'])
  expect(await preview.read(f.root, f.user, undefined, f.signal)).toEqual({})
  const first = (await preview.read(f.root, f.user, {}, f.signal))?.frame
  expect(first).toMatchObject({ mediaType: 'image/webp', app: 'Viewer', title: 'Report' })
  expect(first?.capturedAt).toEqual(expect.any(Number))
  expect(Buffer.from(first!.data, 'base64').subarray(8, 12).toString()).toBe('WEBP')
  expect(await preview.read(f.root, f.user, { after: first!.id }, f.signal)).toEqual({})
  expect(f.view).toHaveBeenCalledExactlyOnceWith(f.root, 7)
  await f.call('get_window_state', { window_id: 1 })
  const second = (await preview.read(f.root, f.user, { after: first!.id }, f.signal))?.frame
  expect(second!.id).not.toBe(first!.id)
  expect(await f.captures()).toBe(2)
})

it('shows a picture without window names when the driver reports none', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  await f.call('get_window_state', { window_id: 3 })
  expect(Object.keys((await preview.read(f.root, f.user, {}, f.signal))!.frame!).sort()).toEqual(['capturedAt', 'data', 'id', 'mediaType'])
})

it('shows the operator a screenshot the driver wrote to a file instead of returning inline', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  const file = join(f.directory, 'shot.png')
  expect((await f.call('get_window_state', { window_id: 1, screenshot_out_file: file })).isError).toBe(false)
  expect(f.announced).toEqual(['root'])
  const frame = (await preview.read(f.root, f.user, {}, f.signal))?.frame
  expect(frame).toMatchObject({ mediaType: 'image/webp', app: 'Viewer', title: 'Report' })
  expect(Buffer.from(frame!.data, 'base64').subarray(8, 12).toString()).toBe('WEBP')
  expect(await f.captures()).toBe(1)
})

it('ignores a driver result without a picture', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  expect((await f.call('get_window_state', { window_id: 4 })).isError).toBe(false)
  expect(f.announced).toEqual([])
  expect(await preview.read(f.child, f.user, {}, f.signal)).toEqual({})
})

it('keys the picture to the caller itself without a root resolver', async () => {
  const f = await fixture(true, false), preview = f.ctx.computerUse.preview!
  await f.call('get_window_state', { window_id: 1 })
  expect(f.announced).toEqual(['child'])
  expect((await preview.read(f.child, f.user, {}, f.signal))?.frame).toBeDefined()
})

it('withholds the picture from other accounts and lapsed applications', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  await f.call('get_window_state', { window_id: 1 })
  for (const user of [{ ...f.user, userId: 8 }, { ...f.user, confirmed: false }, { ...f.user, eligible: false }]) {
    expect(await preview.read(f.root, user, {}, f.signal)).toBeUndefined()
  }
  preview.clear(f.root, 8)
  expect((await preview.read(f.root, f.user, {}, f.signal))?.frame).toBeDefined()
  preview.clear(f.root, 7)
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
})

it('forgets the picture when the conversation releases the desktop', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  await f.call('get_window_state', { window_id: 1 })
  f.setActivity(undefined)
  f.ctx.emit('computer-use/activity', f.root.id)
  f.setActivity({ phase: 'held' })
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
  f.ctx.emit('computer-use/activity', SessionId('unrelated'))
})

it('degrades a capture file removed after the driver returned it', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  const file = join(f.directory, 'shot.png')
  await f.call('get_window_state', { window_id: 1, screenshot_out_file: file })
  expect(f.announced).toEqual(['root'])
  await unlink(file)
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
})

it('degrades a capture path replaced by a directory after the driver returned it', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  const file = join(f.directory, 'shot.png')
  await f.call('get_window_state', { window_id: 1, screenshot_out_file: file })
  await unlink(file)
  await mkdir(file)
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
})

it('degrades a capture file beyond the byte budget', async () => {
  const f = await fixture(true, true, { previewMaxFileBytes: 8 }), preview = f.ctx.computerUse.preview!
  const file = join(f.directory, 'shot.png')
  await f.call('get_window_state', { window_id: 1, screenshot_out_file: file })
  expect(f.announced).toEqual(['root'])
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
})

it('degrades a capture file rewritten after the driver returned it', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  const file = join(f.directory, 'shot.png')
  await f.call('get_window_state', { window_id: 1, screenshot_out_file: file })
  expect(f.announced).toEqual(['root'])
  const later = new Date(Date.now() + 60_000)
  await utimes(file, later, later)
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
})

it('shows a capture whose file time is ahead of the host clock and rejects a rewrite with an older time', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  const file = join(f.directory, 'ahead.png')
  await f.call('get_window_state', { window_id: 5, screenshot_out_file: file })
  expect((await preview.read(f.root, f.user, {}, f.signal))?.frame).toBeDefined()
  await f.call('get_window_state', { window_id: 1, screenshot_out_file: join(f.directory, 'older.png') })
  const earlier = new Date(Date.now() - 60_000)
  await utimes(join(f.directory, 'older.png'), earlier, earlier)
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
})

it('shows no picture for a capture that is already missing when the driver returns it', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  const file = join(f.directory, 'missing.png')
  await f.call('get_window_state', { window_id: 6, screenshot_out_file: file })
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
})

it('degrades the file read when the operator request is already aborted', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  const file = join(f.directory, 'shot.png')
  await f.call('get_window_state', { window_id: 1, screenshot_out_file: file })
  const controller = new AbortController()
  controller.abort()
  expect(await preview.read(f.root, f.user, {}, controller.signal)).toEqual({})
})

it('ignores full-display captures, unverified operators and undecodable pictures', async () => {
  const f = await fixture(), preview = f.ctx.computerUse.preview!
  await f.call('get_desktop_state')
  f.scope.unverifiedHistory = true
  await f.call('get_window_state', { window_id: 1 })
  f.scope.unverifiedHistory = false
  f.scope.primaryActorUserId = undefined
  await f.call('get_window_state', { window_id: 1 })
  expect(f.announced).toEqual([])
  f.scope.primaryActorUserId = 7
  await f.call('get_window_state', { window_id: 2 })
  expect(await preview.read(f.root, f.user, {}, f.signal)).toEqual({})
})

it('offers no preview unless the deployment enables it', async () => {
  const f = await fixture(false)
  await f.call('get_window_state', { window_id: 1 })
  expect(f.ctx.computerUse.preview).toBeUndefined()
  expect(f.announced).toEqual([])
})
