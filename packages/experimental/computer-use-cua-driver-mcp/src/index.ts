/**
 * Exclusive computer use through an installed Cua Driver MCP executable.
 * The MCP client owns discovery, execution, image admission, and reconnection.
 * @module
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ComputerUseProviderName } from '@deepseek-ai/dsh-computer-use/brand'
import { launchedByGateway, launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { inspectDesktopEnvironment } from '@deepseek-ai/dsh-native-command'
import type {} from '@deepseek-ai/dsh-computer-use'
import { ObservedWindows } from './preview.ts'
import type {} from '@deepseek-ai/dsh-system-prompt'

/** Cordis plugin identity for the installed Cua Driver provider. */
export const name = 'experimental-computer-use-cua-driver-mcp'

/** The shared reservation and tool registry must exist before connection. */
export const inject = ['computerUse', 'tools']

/** Installed executable and MCP connection overrides. */
export interface Config {
  /** Auto detects a host desktop; enabled also supports an explicitly configured remote command wrapper. */
  desktopMode: 'auto' | 'enabled' | 'disabled'
  /** Executable path or PATH command; defaults to `cua-driver`. */
  command: string
  /** Arguments passed without a shell; defaults to `['mcp']`. */
  args: string[]
  /** Per-call timeout in milliseconds; omission uses the MCP client's default. */
  toolCallTimeoutMs?: number
  /** Reconnection overrides; defaults to the MCP client's policy. */
  reconnect: McpClient.ReconnectConfig
  /** Offer the operator the window screenshots that the Agent observes; requires a managed desktop policy. */
  preview: boolean
  /** Maximum width and height of a preview picture in pixels. */
  previewMaxEdgePx: number
  /** Inclusive byte cap on a driver-reported capture file read back for a preview. */
  previewMaxFileBytes: number
}

/** Validate executable options; the MCP client resolves connection defaults. */
export const Config: z<Partial<Config>, Config> = z.object({
  desktopMode: z.union(['auto', 'enabled', 'disabled']).default('auto')
    .description('Auto detects a graphical session. Disable for servers without desktop use; enable explicitly for a configured desktop or remote command wrapper.'),
  command: z.string().pattern(/[^\s]/u).default('cua-driver'),
  args: z.array(String).default(['mcp']),
  toolCallTimeoutMs: z.number().min(1),
  reconnect: z.object({
    enabled: z.boolean(),
    initialDelayMs: z.number().min(1),
    maxDelayMs: z.number().min(1),
    maxAttempts: z.number().min(1).step(1),
  }),
  preview: z.boolean().default(false),
  previewMaxEdgePx: z.number().min(64).max(4096).step(1).default(1280),
  previewMaxFileBytes: z.number().min(1).step(1).default(64 * 1024 * 1024),
})

// Darwin reserves 104 bytes for sun_path including the terminator. Discovery,
// serving and reconnects must all reach the same per-Runtime daemon.
async function driverEnvironment(ctx: Context, args: string[]): Promise<Record<string, string>> {
  if (process.platform !== 'darwin' || args.length !== 1 || args[0] !== 'mcp') return {}
  const launch = launchEnvironmentOf(ctx)
  const home = launch.getFrom('HOME', ['process'])?.value
  if (!home || !launchedByGateway(launch) || Buffer.byteLength(join(home, 'Library/Caches/cua-driver/cua-driver.sock')) < 104) return {}
  const runtime = launch.getFrom('DSH_HOME', ['process'])?.value || home
  const key = createHash('sha256').update(runtime).digest('hex').slice(0, 24)
  const uid = userInfo().uid
  const directory = `/tmp/dsh-cua-mcp-${uid}-${key}`
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const stat = await lstat(directory)
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) {
    throw new Error('Cua Driver requires a private directory owned by the current user.')
  }
  return { HOME: directory }
}

/**
 * Reserve computer use and activate the installed Cua Driver's MCP tools.
 * Initial connection or discovery failure rejects activation and rolls back.
 * Disposal releases the reservation after confirmed MCP cleanup. An incomplete
 * cleanup retains the reservation for the lifetime of the Host.
 * @param ctx - context providing computer use and the tool registry.
 * @param config - validated executable options and optional connection overrides.
 * @returns initial MCP tool-discovery completion.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const lifetime = new AbortController()
  ctx.on('internal/plugin', (fiber) => { if (fiber === ctx.fiber && fiber.uid === null) lifetime.abort() }, { global: true })
  const environment = config.desktopMode === 'auto' ? await inspectDesktopEnvironment() : undefined
  lifetime.signal.throwIfAborted()
  const unavailable = config.desktopMode === 'disabled' ? 'disabled'
    : environment?.state === 'not-detected' ? 'headless' : undefined
  if (unavailable !== undefined) {
    ctx.computerUse.register(ComputerUseProviderName('cua-driver-mcp'), { unavailableReason: unavailable })
    ctx.inject(['systemPrompt'], (inner) => {
      inner.systemPrompt.section({
        name: 'computer-use:cua-driver-mcp', order: inner.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'),
        text: unavailable === 'headless'
          ? 'This server has no detected graphical desktop. Local Cua Driver Computer Use is unavailable. Do not attempt local desktop actions. File, terminal and separately configured headless-browser tools remain independent. An administrator can configure a desktop or a remote driver command.'
          : 'Cua Driver Computer Use is disabled in this provider configuration. Do not attempt desktop actions. File, terminal and separately configured headless-browser tools remain independent.',
      })
    })
    return
  }
  const env = await driverEnvironment(ctx, config.args)
  lifetime.signal.throwIfAborted()
  const observed = config.preview ? new ObservedWindows(ctx, config.previewMaxEdgePx, config.previewMaxFileBytes) : undefined
  ctx.on('mcp/tool-call', async (serverName, invocation, next) => {
    if (serverName !== 'cua-driver-mcp') return next()
    const result = await ctx.computerUse.run({ ...invocation.execution, signal: invocation.signal }, async (signal) => {
      const previous = invocation.signal
      invocation.signal = signal
      try { return await next() } finally { invocation.signal = previous }
    })
    observed?.observe(invocation.execution.agent, invocation.tool, result)
    return result
  })
  const connection = McpClient.Config({
    command: config.command,
    args: config.args,
    env,
    ...config.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: config.toolCallTimeoutMs },
    reconnect: config.reconnect,
    transport: 'stdio',
    serverName: 'cua-driver-mcp',
    failOnStartupError: true,
  })
  let child!: Fiber
  ctx.effect(function* () {
    yield ctx.computerUse.register(ComputerUseProviderName('cua-driver-mcp'), observed === undefined ? {} : { preview: observed })
    child = ctx.plugin(McpClient, connection)
    yield () => {
      // Cordis disposal settles even when the MCP client retains a process range.
      const closure = McpClient.connectionStatusOf(child)?.closure()
      if (closure !== undefined && (!closure.closeConfirmed || closure.cleanupError !== undefined)) {
        throw new Error('Cua Driver MCP cleanup is incomplete. Confirm the driver has exited before restarting the Host.',
          { cause: closure.cleanupError })
      }
    }
    yield child.dispose
  }, 'computer-use-cua-driver-mcp.connection')
  await child.await()
}
