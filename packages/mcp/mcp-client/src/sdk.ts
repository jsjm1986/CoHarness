/**
 * Lazy loader for `@modelcontextprotocol/client` so runtimes with no configured
 * MCP servers do not pay the SDK's module-load CPU and heap cost at startup.
 *
 * @module
 */

import { waitForOperation } from './deadline.ts'

/** Module namespace exported by `@modelcontextprotocol/client`. */
export type McpClientSdk = typeof import('@modelcontextprotocol/client')

/**
 * Load `@modelcontextprotocol/client` on first connection, probe, or tool call.
 * @returns the MCP client SDK module namespace.
 */
export function loadMcpSdk(): Promise<McpClientSdk> {
  return import('@modelcontextprotocol/client')
}

/**
 * Load the real SDK transports and client before opening a connection or probe.
 * @param signal - owner cancellation during module loading.
 * @param timeoutMs - remaining startup or probe budget.
 * @returns the client and transport generation constructors.
 */
export function loadConnectionDependencies(signal?: AbortSignal, timeoutMs?: number): Promise<typeof import('./generation.ts')> {
  return waitForOperation(import('./generation.ts'), signal, timeoutMs)
}
