/** The runnable project handoff keeps an ordinary input separate and waits for the content receipt. */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

it('resolves its published locales and keeps the Gateway wire decoder private', async () => {
  const resolve = createRequire(import.meta.url).resolve
  const pkg = '@deepseek-ai/dsh-project-questions-gateway'
  const manifest: unknown = JSON.parse(await readFile(resolve(`${pkg}/package.json`), 'utf8'))
  expect(manifest).toHaveProperty('name', pkg)
  for (const language of ['en', 'zh']) {
    const locale: unknown = JSON.parse(await readFile(resolve(`${pkg}/locale/${language}.json`), 'utf8'))
    expect(locale).toHaveProperty('meta.title', expect.any(String))
  }
  expect(() => resolve(`${pkg}/src/wire.ts`)).toThrow(expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }))
})

it('continues once from a signed project answer after the Gateway loses its first acknowledgement', async () => {
  const mode = process.env.DSH_EXAMPLE_MODE ?? 'src'
  if (mode !== 'src' && mode !== 'lib') throw new Error('DSH_EXAMPLE_MODE must be src or lib')
  const directory = await mkdtemp(join(tmpdir(), 'project-question-loader-'))
  try {
    const run = (file: string, args: string[]) => promisify(execFile)(process.execPath, [
      ...(mode === 'src' ? ['--import', import.meta.resolve('tsx/esm')] : []),
      fileURLToPath(new URL('./fixtures/' + file, import.meta.url)), mode, ...args,
    ], { cwd: directory, timeout: 30_000, killSignal: 'SIGKILL', env: {
      ...process.env, DSH_HOME: join(directory, '.dsh'), DSH_AGENTS_HOME: join(directory, '.agents'),
      NODE_OPTIONS: undefined, NODE_PATH: undefined, DSH_GATEWAY_CREDENTIAL_FD: undefined,
      DSH_GATEWAY_CREDENTIAL_FILE: undefined, DSH_MANAGED_DATA_MANIFEST: undefined,
      TSX_TSCONFIG_PATH: mode === 'src' ? fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url)) : undefined,
    } })
    const result = await run('project-driver.mjs', ['record'])
    expect(result.stdout).toBe(await readFile(new URL('./expected/project-handoff.jsonl', import.meta.url), 'utf8'))
    const attempts = []
    for (const stage of ['partial-model', 'unknown-effect', 'user-stop', 'blocked-first-step']) attempts.push((await run('cold-driver.mjs', [stage])).stdout)
    expect(attempts.join('')).toBe(await readFile(new URL('./expected/cold-handoff.jsonl', import.meta.url), 'utf8'))
    const nativeGroup = await run('project-driver.mjs', ['native-group'])
    expect(nativeGroup.stdout).toBe(result.stdout)
    const ptc = await run('project-driver.mjs', ['ptc'])
    const interruptedPtc = await run('cold-driver.mjs', ['unknown-ptc'])
    expect(ptc.stdout + interruptedPtc.stdout).toBe(await readFile(new URL('./expected/ptc-handoff.jsonl', import.meta.url), 'utf8'))
    for (const reason of ['withdrawn', 'revoked']) {
      const refused = await run('project-driver.mjs', [reason])
      expect(refused.stdout.trim().split('\n').at(-1)).toBe(JSON.stringify({ answer: reason, adoptedMessages: 0, newModelRequests: 0 }))
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
}, 100_000)
