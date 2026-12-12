#!/usr/bin/env node
/**
 * Boot an ACP stdio server from `cordis.yml`; usage is
 * `dsh-acp-demo [--config path]`, defaulting to `./cordis.yml`. Shared env
 * loading, Loader guards, snapshot config selection, and settled-tree boot live
 * in dsh-app-boot. Replay skips `.env` and selects sibling
 * `cordis.snapshot.yml` so a stray key cannot trigger a model call. Snapshot
 * runs flush after successful boot even when stdin ended during startup.
 * Otherwise the calling automation owns process lifetime. Stdout is reserved
 * for JSON-RPC, so diagnostics go only to stderr.
 * @module @deepseek-ai/dsh-acp-demo/bin
 */

import { parseArgs } from 'node:util'
import { boot, installFailLoud, loadLayeredEnv, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'

const NAME = 'dsh-acp-demo'

/* v8 ignore start -- thin self-executing composition over the unit-tested
   dsh-app-boot helpers; exercised end-to-end by the snapshot suite and the
   built-bin smoke */
installFailLoud(NAME)
const snapshotMode = process.env['DSH_SNAPSHOT']
const environment = snapshotMode === 'replay' ? undefined : loadLayeredEnv(NAME)
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { config: { type: 'string', short: 'c' } },
  strict: true,
})
const ctx = await boot(NAME, resolveConfigPath(values.config ?? './cordis.yml', snapshotMode), undefined, (ctx) => {
  if (environment !== undefined) ctx.provide('launchEnvironment', environment)
})
if (snapshotMode !== undefined) {
  const disposeAndExit = async (): Promise<void> => {
    await ctx.fiber.dispose()
    process.exit(0)
  }
  if (process.stdin.readableEnded) await disposeAndExit()
  else process.stdin.once('end', () => { void disposeAndExit() })
}
/* v8 ignore stop */
