/** Shared configuration for the managed dictionary and a single server row. */
import z from '@deepseek-ai/schemastery'
import { ReconnectSchema, type ReconnectConfig } from '@deepseek-ai/dsh-mcp-client'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'

/**
 * One managed server entry. Deliberately flat rather than a per-transport
 * union: the manager owns the per-transport field rules, and its
 * write-time refusals name the offending field where a union's shape error
 * would not.
 */
export interface McpManagedServerEntry {
  /** Which transport the instance uses. */
  transport: 'stdio' | 'streamable-http'
  /** stdio: executable used to start the server; `''` while unset. */
  command: string
  /** stdio: arguments passed without shell interpolation. */
  args: string[]
  /** stdio: extra child environment; values may use `${credential:…}` templates. */
  env: Record<string, string>
  /** stdio: working directory for the child process. */
  cwd: string
  /** streamable-http: MCP endpoint URL; `''` while unset. */
  url: string
  /** streamable-http: extra request headers; values may use templates. */
  headers: Record<string, string>
  /** Durable intent: whether the entry asks for a running instance. */
  enabled: boolean
  /** Per-tool-call timeout override in milliseconds; omission uses the mcp-client default. */
  toolCallTimeoutMs?: number
  /** Per-attempt startup budget in milliseconds; the manager schema defaults to 30000. */
  startupTimeoutMs: number
  /** Cleanup budget override in milliseconds; omission uses the mcp-client default. */
  closeTimeoutMs?: number
  /** Reconnect policy; the schema fills the mcp-client defaults. */
  reconnect: ReconnectConfig
  /** Publish all tools at connection time, or let each Agent load them by name. */
  toolLoading: 'eager' | 'on-demand'
}

type Defaulted = 'command' | 'url' | 'args' | 'env' | 'cwd' | 'headers' | 'enabled' | 'reconnect' | 'startupTimeoutMs' | 'toolLoading'

type EntryInput = Omit<McpManagedServerEntry, Defaulted> & Partial<Pick<McpManagedServerEntry, Defaulted>>

/** One server a plugin contributes for its own lifetime; it is enabled while registered. */
export type McpServerRegistration = Omit<EntryInput, 'enabled'>

/** The row and dictionary use the same validated transport defaults. */
export const ServerEntrySchema = z.object({
  transport: z.union(['stdio', 'streamable-http']).required(),
  command: z.string().default(''),
  args: z.array(String).default([]),
  env: z.dict(String).default({}),
  cwd: z.string().default(''),
  url: z.string().default(''),
  headers: z.dict(String).default({}),
  enabled: z.boolean().default(true),
  toolCallTimeoutMs: z.number(),
  startupTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(30_000),
  closeTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS),
  reconnect: ReconnectSchema,
  toolLoading: z.union(['eager', 'on-demand']).default('eager'),
}) as z<EntryInput, McpManagedServerEntry>
