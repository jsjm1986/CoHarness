/**
 * Authoritative membership lists for keyless `*.e2e.ts` suites that run in
 * keyless CI (`node-24-consumers`) rather than waiting for credentialed
 * real-provider runs (`vitest.e2e.config.ts`).
 */

/**
 * Pure keyless Loader, process, and protocol integration suites.
 * These suites require no provider credentials and execute under
 * `pnpm run test:e2e:keyless` (`vitest.keyless-e2e.config.ts --project integration`).
 */
export const KEYLESS_INTEGRATION_E2E_SUITES: readonly string[] = [
  'apps/cli/tests/profiles/headless/tests/cordis-inspection.e2e.ts',
  'apps/cli/tests/profiles/headless/tests/pi-ai-conversation-updates.e2e.ts',
  'apps/cli/tests/profiles/web/tests/web-agent-shutdown.e2e.ts',
  'examples/acp-agent/tests/cleanup.e2e.ts',
  'examples/headless-agent/tests/keyless-smoke.e2e.ts',
  'examples/headless-agent/tests/memory-keyless.e2e.ts',
  'examples/jsonrpc-agent/tests/keyless-smoke.e2e.ts',
  'packages/context/time-context/tests/time-context.e2e.ts',
  'packages/examples/acp-demo/tests/load-path.e2e.ts',
  'packages/experimental/browser-use-runtime/tests/mcp-cleanup.e2e.ts',
  'packages/experimental/inspector/tests/debugger.e2e.ts',
  'packages/experimental/ptc-runtime-python/tests/protocol-mirror.e2e.ts',
  'packages/experimental/subagent-oar/tests/environment.e2e.ts',
  'packages/experimental/subagent-oar/tests/loader-composition.e2e.ts',
  'packages/experimental/subagent-oar/tests/startup-cleanup.e2e.ts',
  'packages/experimental/timeline/tests/persistence-process.e2e.ts',
  'packages/goal/goal/tests/goal.e2e.ts',
  'packages/lsp/lsp-stdio/tests/typescript-server.e2e.ts',
  'packages/mcp/mcp-client/tests/mcp-client.e2e.ts',
  'packages/session-query/session-query-sqlite/tests/load-path.e2e.ts',
  'packages/session/session-checkpoint-policy/tests/crash-recovery.e2e.ts',
  'packages/session/session-persistence-jsonl/tests/lease.two-process.e2e.ts',
  'packages/session/session-persistence-jsonl/tests/teardown-loader.e2e.ts',
  'packages/session/session-projection-cache/tests/cache-loader.e2e.ts',
  'packages/session/session-telemetry-otel/tests/loader-composition.e2e.ts',
  'packages/ssh/ssh/tests/resource-admission.e2e.ts',
  'packages/subagent/subagent-acp/tests/loader-composition.e2e.ts',
  'packages/subagent/subagent-dsh-sdk/tests/loader-composition.e2e.ts',
]

/**
 * Keyless built-artifact smoke suites executed by the `built-bin-smoke` gate
 * (`vitest.keyless-e2e.config.ts --project built-smoke`) with `DSH_EXAMPLE_MODE=lib`.
 */
export const BUILT_BIN_SMOKE_SUITES: readonly string[] = [
  'apps/cli/tests/headless-shutdown.e2e.ts',
  'apps/cli/tests/profiles/headless/tests/keyless-smoke.e2e.ts',
  'apps/cli/tests/profiles/sdk/keyless-smoke.e2e.ts',
  'apps/cli/tests/built-bin.e2e.ts',
  'apps/cli/tests/profiles/web/tests/web-default-isolation.expected.e2e.ts',
  'apps/cli/tests/profiles/web/tests/steward-rescue.expected.e2e.ts',
  'packages/host/directory-picker-native/tests/built-worker.e2e.ts',
  'packages/sdk/server/tests/built-scope-carrier.e2e.ts',
  'packages/deliverables/tool-present/tests/built-errors.e2e.ts',
  'packages/subprocess/subprocess-local/tests/spawn-runner-built.e2e.ts',
  'packages/subagent/subagent-codex/tests/loader-composition.e2e.ts',
  'packages/subagent/subagent-claude-code/tests/loader-composition.e2e.ts',
  'packages/api/remotes/tests/built-lib.e2e.ts',
  'packages/experimental/agent-team/tests/built-lib.e2e.ts',
  'packages/workflow/workflow-ptc/tests/built-runtime.e2e.ts',
  'packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts',
  'packages/session/session-persistence-jsonl/tests/built-migration-worker.e2e.ts',
  'packages/lsp/lsp-stdio/tests/built-lib.e2e.ts',
]

const keylessSuites = new Set([...KEYLESS_INTEGRATION_E2E_SUITES, ...BUILT_BIN_SMOKE_SUITES])

/**
 * @param path - repository-relative path with forward slashes.
 * @returns whether the keyless consumer job owns this exact test file.
 */
export function isRegisteredKeylessSuite(path: string): boolean {
  return keylessSuites.has(path)
}

/**
 * @param path - repository-relative path with forward slashes.
 * @returns whether a suite named keyless would otherwise run only with provider credentials.
 */
export function isUnroutedKeylessSuite(path: string): boolean {
  return /^(?:packages\/[^/]+\/[^/]+|apps\/cli|examples\/[^/]+)\/tests\//.test(path)
    && path.endsWith('.e2e.ts') && !path.endsWith('.expected.e2e.ts')
    && /(?:^|[./_-])keyless[._-]/i.test(path) && !isRegisteredKeylessSuite(path)
}
