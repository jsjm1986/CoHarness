/** The external MCP process is replaced by barriers to pin disposal ordering. */
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, rmdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ComputerUse from '@deepseek-ai/dsh-computer-use'
import { ComputerUseProviderName } from '@deepseek-ai/dsh-computer-use/brand'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import type { McpCloseResult, McpConnectionStatusHandle, StdioConfig } from '@deepseek-ai/dsh-mcp-client'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'

const fake = vi.hoisted(() => ({
  start: vi.fn<() => Promise<void>>(),
  close: vi.fn<() => Promise<void>>(),
  closeResult: vi.fn<() => McpCloseResult | undefined>(),
  configurations: [] as StdioConfig[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, mkdir: vi.fn(actual.mkdir), lstat: vi.fn(actual.lstat) }
})

vi.mock('@deepseek-ai/dsh-mcp-client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@deepseek-ai/dsh-mcp-client')>()
  return {
    ...original,
    async apply(ctx: Context, config: StdioConfig) {
      fake.configurations.push(config)
      ctx.effect(() => () => fake.close())
      await fake.start()
    },
    connectionStatusOf(): McpConnectionStatusHandle | undefined {
      const result = fake.closeResult()
      return result === undefined ? undefined : {
        closure: () => result,
        registers: () => false,
        current: () => ({ state: 'closed', result }),
        onChange: () => () => {},
      }
    },
  }
})

import * as Provider from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(async ctx => ctx.fiber.dispose()))
  fake.configurations.length = 0
  vi.resetAllMocks()
})

async function context(): Promise<Context> {
  fake.start.mockResolvedValue(undefined)
  fake.close.mockResolvedValue(undefined)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(ComputerUse)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  return ctx
}

describe('installed Cua Driver ownership', () => {
  it('uses the managed HOME as the Darwin socket namespace without DSH_HOME and refuses a foreign directory', async () => {
    const home = '/Users/' + '工作区'.repeat(12)
    const launch = async (directory: string, runtime?: string) => {
      const ctx = await context()
      ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([{ source: 'process', values: {
        HOME: directory, ...(runtime && { DSH_HOME: runtime }), DSH_GATEWAY_CREDENTIAL_FD: '3',
      } }]))
      await ctx.plugin(Provider, { desktopMode: 'enabled' })
      return fake.configurations.at(-1)!.env.HOME
    }
    const stat = await lstat(import.meta.dirname)
    stat.mode = (stat.mode & ~0o777) | 0o700
    stat.uid = userInfo().uid
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
      expect(await launch('/Users/short')).toBeUndefined()
      vi.mocked(mkdir).mockResolvedValue(undefined)
      vi.mocked(lstat).mockResolvedValue(stat)
      const directory = await launch(home)
      expect(directory).toMatch(/^\/tmp\/dsh-cua-mcp-[-0-9]+-[a-f0-9]{24}$/u)
      expect(mkdir).toHaveBeenCalledWith(directory, { recursive: true, mode: 0o700 })
      expect(lstat).toHaveBeenCalledWith(directory)
      expect(await launch(home, home)).toBe(directory)
      stat.uid += 1
      await expect(launch(home)).rejects.toThrow('private directory')
      expect(fake.start).toHaveBeenCalledTimes(3)
    } finally {
      Object.defineProperty(process, 'platform', platform)
      vi.mocked(mkdir).mockReset()
      vi.mocked(lstat).mockReset()
    }
  })

  it.runIf(process.platform === 'darwin')('shortens only an oversized managed default socket and reuses a private home per Runtime', async ({ onTestFinished }) => {
    const socket = 'Library/Caches/cua-driver/cua-driver.sock'
    const prefix = '/tmp/工作区'
    const fits = prefix + 'x'.repeat(103 - Buffer.byteLength(join(prefix, socket)))
    const launch = async (home: string, runtime: string, args = ['mcp'], marker = '3') => {
      const ctx = await context()
      ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([{ source: 'process', values: {
        HOME: home, DSH_HOME: runtime, DSH_GATEWAY_CREDENTIAL_FD: marker,
      } }]))
      await ctx.plugin(Provider, { desktopMode: 'enabled', args })
      return fake.configurations.at(-1)!.env.HOME
    }
    const runtime = join('/tmp', randomUUID())
    const long = fits + 'x'
    expect(await launch(fits, runtime)).toBeUndefined()
    expect(await launch(long, runtime, ['mcp'], '')).toBeUndefined()
    expect(await launch(long, runtime, ['mcp', '--direct'])).toBeUndefined()
    expect(await launch(long, runtime, ['mcp', '--socket', '/tmp/explicit'])).toBeUndefined()
    const first = await launch(long, runtime)
    if (!first) throw new Error('Expected a private Cua Driver home for the oversized socket path')
    onTestFinished(() => rmdir(first))
    expect(Buffer.byteLength(join(first, socket))).toBeLessThan(104)
    expect((await lstat(first)).mode & 0o777).toBe(0o700)
    expect(await launch(long, runtime)).toBe(first)
    const second = await launch(long, runtime + '-other')
    if (!second) throw new Error('Expected a private Cua Driver home for the other Runtime')
    onTestFinished(() => rmdir(second))
    expect(second).not.toBe(first)
    await chmod(first, 0o755)
    await expect(launch(long, runtime)).rejects.toThrow('private directory')
  })

  it('reserves before initial discovery and rejects a second provider before it starts', async () => {
    const ctx = await context()
    const ready: PromiseWithResolvers<undefined> = Promise.withResolvers()
    fake.start.mockReturnValueOnce(ready.promise)
    const first = ctx.plugin(Provider, { desktopMode: 'enabled' })
    try {
      await vi.waitFor(() => { expect(fake.start).toHaveBeenCalledTimes(1) })
      expect(ctx.computerUse.providerName).toBe('cua-driver-mcp')
      await expect(ctx.plugin(Provider, { desktopMode: 'enabled' })).rejects.toThrow('already registered')
      expect(fake.start).toHaveBeenCalledTimes(1)
      expect(() => ctx.computerUse.register(ComputerUseProviderName('another-driver'))).toThrow('already registered')
    } finally {
      ready.resolve(undefined)
      await first
    }
    expect(fake.configurations[0]).toMatchObject({
      transport: 'stdio', serverName: 'cua-driver-mcp', command: 'cua-driver', args: ['mcp'],
      failOnStartupError: true, toolCallTimeoutMs: 60_000,
      reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30_000, maxAttempts: 10 },
    })
  })

  it('retains the reservation until child teardown completes, then permits reload', async () => {
    const ctx = await context()
    const childClosed: PromiseWithResolvers<undefined> = Promise.withResolvers()
    const first = await ctx.plugin(Provider, { desktopMode: 'enabled' })
    fake.close.mockReturnValueOnce(childClosed.promise)
    const closing = first.dispose()
    try {
      await vi.waitFor(() => { expect(fake.close).toHaveBeenCalledTimes(1) })
      expect(ctx.computerUse.providerName).toBe('cua-driver-mcp')
      await expect(ctx.plugin(Provider, { desktopMode: 'enabled' })).rejects.toThrow('already registered')
    } finally {
      childClosed.resolve(undefined)
      await closing
    }
    expect(ctx.computerUse.providerName).toBeUndefined()
    const replacement = await ctx.plugin(Provider, { desktopMode: 'enabled', command: '/configured/driver', args: ['mcp', '--verbose'], toolCallTimeoutMs: 1234, reconnect: { enabled: false } })
    expect(fake.configurations[1]).toMatchObject({
      command: '/configured/driver', args: ['mcp', '--verbose'], toolCallTimeoutMs: 1234,
      reconnect: { enabled: false },
    })
    await replacement.dispose()
    expect(ctx.computerUse.providerName).toBeUndefined()
  })

  it('rolls back a failed activation only after its child closes', async () => {
    const ctx = await context()
    const childClosed: PromiseWithResolvers<undefined> = Promise.withResolvers()
    fake.start.mockRejectedValueOnce(new Error('driver unavailable'))
    fake.close.mockReturnValueOnce(childClosed.promise)
    const failure = Promise.resolve(ctx.plugin(Provider, { desktopMode: 'enabled' })).then(
      () => { throw new Error('activation unexpectedly succeeded') },
      (error: unknown) => error,
    )
    try {
      await vi.waitFor(() => { expect(fake.close).toHaveBeenCalledTimes(1) })
      expect(ctx.computerUse.providerName).toBe('cua-driver-mcp')
    } finally {
      childClosed.resolve(undefined)
    }
    expect(await failure).toEqual(new Error('driver unavailable'))
    expect(ctx.computerUse.providerName).toBeUndefined()
    await ctx.plugin(Provider, { desktopMode: 'enabled' })
    expect(ctx.computerUse.providerName).toBe('cua-driver-mcp')
  })

  it.each<McpCloseResult>([
    { closeConfirmed: false },
    { closeConfirmed: true, cleanupError: 'process completion could not be recorded' },
  ])('retains ownership when the child settles with incomplete cleanup: %j', async (result) => {
    const ctx = await context()
    const first = await ctx.plugin(Provider, { desktopMode: 'enabled' })
    fake.close.mockImplementationOnce(async () => { fake.closeResult.mockReturnValue(result) })
    await first.dispose()
    expect(fake.close).toHaveBeenCalledOnce()
    expect(ctx.computerUse.providerName).toBe('cua-driver-mcp')
    await expect(ctx.plugin(Provider, { desktopMode: 'enabled' })).rejects.toThrow('already registered')
    expect(fake.start).toHaveBeenCalledOnce()
  })

  it('rejects invalid executable and connection options before acquiring a driver', async () => {
    const ctx = await context()
    for (const config of [{ command: '' }, { command: '  ' }, { toolCallTimeoutMs: 0 }, { reconnect: { maxAttempts: 0 } }]) {
      await expect(ctx.plugin(Provider, config)).rejects.toThrow()
    }
    expect(fake.start).not.toHaveBeenCalled()
    expect(ctx.computerUse.providerName).toBeUndefined()
  })
})
