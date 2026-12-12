/** Exercise EOF ordering with the real ACP and JSON-RPC demo entry points. */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { expect, it } from 'vitest'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const acp = 'acp-demo/src/bin.ts'
const rpc = 'jsonrpc-demo/src/bin.ts'
const packaged = 'jsonrpc-demo/src/packaged-bin.ts'

// Waiting for EOF in apply forces it to precede boot completion. The late case
// only starts reading once Node has finished the bin's top-level work.
const transport = `
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'

export async function apply(ctx, config) {
  ctx.effect(() => () => appendFile('events', 'disposed\\n'))
  process.stdin.once('end', () => appendFileSync('events', 'end\\n'))
  if (config.phase === 'late') {
    process.once('beforeExit', () => process.stdin.resume())
    return
  }
  const end = once(process.stdin, 'end')
  process.stdin.resume()
  await end
  if (config.phase === 'failed') throw new Error('fixture startup failed')
}
`

it.each([
  [acp, 'early'], [rpc, 'early'], [packaged, 'early'],
  [acp, 'late'], [rpc, 'late'],
  [acp, 'failed'], [rpc, 'failed'],
  [acp, 'caller-owned'],
] as const)('%s handles %s stdin EOF', async (entry, phase) => {
  const snapshot = entry === acp && phase !== 'caller-owned'
  const { stdout, stderr } = await runLoaderSmoke({
    label: `${entry} ${phase}`,
    tempDirPrefix: 'dsh-stdio-startup-',
    binScript: join(repo, 'packages/examples', entry),
    configPath: 'cordis.yml',
    binArgs: entry === acp ? ['--config', 'cordis.yml'] : ['cordis.yml'],
    tsconfigPath: join(repo, 'tsconfig.json'),
    extendEnv: false,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DSH_SNAPSHOT: snapshot ? 'replay' : undefined },
    expectedExitCode: phase === 'failed' ? 1 : 0,
    async prepare(cwd) {
      const id = entry === acp ? 'acp' : 'sdk-jsonrpc-server'
      await writeFile(join(cwd, 'transport.mjs'), transport)
      await writeFile(join(cwd, snapshot ? 'cordis.snapshot.yml' : 'cordis.yml'),
        `- id: ${id}\n  name: ./transport.mjs\n  config: { phase: ${phase} }\n`)
    },
    async inspect(cwd) {
      const events = await readFile(join(cwd, 'events'), 'utf8')
      expect(events).toBe(phase === 'caller-owned' ? 'end\n' : 'end\ndisposed\n')
    },
  })
  expect(stdout).toBe('')
  if (phase === 'failed') expect(stderr).toContain('fixture startup failed')
}, LOADER_SMOKE_TEST_TIMEOUT_MS)
