// Cross-instance and writer-lock behavior: two providers on one document are
// the in-process equivalent of two dsh processes sharing a harness home —
// neither knows the other's cache, so only the read-modify-write cycle under
// the `<file>.lock` sibling keeps both namespaces alive on disk.
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { chmod, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { parse } from 'yaml'
import { FileSettingsProvider } from '../src/index.ts'

const AlphaSchema: z<{ value: number }> = z.object({ value: z.number().default(0) })
const BetaSchema: z<{ value: number }> = z.object({ value: z.number().default(0) })

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-settings-lock-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function boot(config: ConstructorParameters<typeof FileSettingsProvider>[1]): Promise<Context> {
  const ctx = new Context()
  const fiber = ctx.plugin(FileSettingsProvider, config)
  cleanups.push(async () => { await fiber.dispose() })
  await fiber
  return ctx
}

describe('cross-instance writes', () => {
  it('keeps both namespaces when two providers write the same document concurrently', async () => {
    const dir = await tempDir()
    const path = join(dir, 'settings.yaml')
    const first = await boot({ path, watch: false })
    const second = await boot({ path, watch: false })
    const alpha = first.settings.register(settingsNamespace('alpha'), AlphaSchema)
    const beta = second.settings.register(settingsNamespace('beta'), BetaSchema)
    const rounds = [1, 2, 3, 4, 5]
    await Promise.all([
      (async () => { for (const value of rounds) await alpha.update({ value }) })(),
      (async () => { for (const value of rounds) await beta.update({ value }) })(),
    ])
    const text = await readFile(path, 'utf8')
    expect(text).toContain('alpha:')
    expect(text).toContain('beta:')
    // A third instance resolves both final values from the shared document.
    const third = await boot({ path, watch: false })
    expect(third.settings.register(settingsNamespace('alpha'), AlphaSchema).get()).toEqual({ value: 5 })
    expect(third.settings.register(settingsNamespace('beta'), BetaSchema).get()).toEqual({ value: 5 })
  })
})

describe.each(['yaml', 'json'])('shared %s settings document', (format) => {
  const ns = settingsNamespace('shared-section')
  const schema = z.object({ label: z.string(), limit: z.number() })

  async function shared() {
    const dir = await tempDir()
    const path = join(dir, `settings.${format}`)
    const first = await boot({ path, watch: false })
    const second = await boot({ path, watch: false })
    second.settings.register(ns, schema)
    return { path, first, second }
  }

  it('merges and mutates the latest shared section while replace resets it', async () => {
    const { path, first, second } = await shared()
    first.settings.register(ns, schema)
    await Promise.all([
      first.settings.update(ns, { label: 'first' }),
      second.settings.update(ns, { limit: 4 }),
    ])
    expect(parse(await readFile(path, 'utf8'))).toEqual({ [ns]: { label: 'first', limit: 4 } })

    await first.settings.update(ns, { label: 'edited' })
    await second.settings.mutate(ns, [{ op: 'set', path: ['limit'], value: 8 }])
    expect(second.settings.get(ns)).toEqual({ label: 'edited', limit: 8 })
    await first.settings.replace(ns, { label: 'reset' })
    expect(parse(await readFile(path, 'utf8'))).toEqual({ [ns]: { label: 'reset' } })
  })

  it('checks the requested revision against the shared document before writing', async () => {
    const { path, first, second } = await shared()
    first.settings.register(ns, schema)
    const expected = first.settings.describe()[0]?.revision
    expect(expected).toBe(0)
    await second.settings.update(ns, { label: 'current' })

    await expect(first.settings.replace(ns, { label: 'stale' }, expected)).rejects.toMatchObject({
      code: 'SETTINGS_CONFLICT',
      expected: 0,
      actual: 1,
    })
    expect(parse(await readFile(path, 'utf8'))).toEqual({ [ns]: { label: 'current' } })
    await expect(first.settings.update(ns, { limit: 2 }, 1)).resolves.toBeUndefined()
  })

  it('authorizes against recent edits and refuses an outdated authorized candidate', async () => {
    const { path, first, second } = await shared()
    const entered = Promise.withResolvers<unknown>()
    const letAuthorizationFinish = Promise.withResolvers<undefined>()
    first.settings.register(ns, schema, {
      authorizeWrite: async (value) => {
        entered.resolve(value)
        await letAuthorizationFinish.promise
      },
    })
    await second.settings.update(ns, { label: 'before approval' })
    const writing = first.settings.update(ns, { limit: 3 })
    const rejected = expect(writing).rejects.toMatchObject({ code: 'SETTINGS_CONFLICT' })
    try {
      await expect(entered.promise).resolves.toEqual({ label: 'before approval', limit: 3 })
      await second.settings.update(ns, { label: 'during approval' })
    } finally {
      letAuthorizationFinish.resolve(undefined)
    }
    await rejected
    expect(parse(await readFile(path, 'utf8'))).toEqual({ [ns]: { label: 'during approval' } })
  })
})

it('removes a user field named toString in YAML and preserves its sibling', async () => {
  const dir = await tempDir()
  const path = join(dir, 'settings.yaml')
  const ns = settingsNamespace('own-labels')
  await writeFile(path, 'own-labels:\n  labels:\n    toString: custom label\n    title: current title\n')
  const ctx = await boot({ path, watch: false })
  ctx.settings.register(ns, z.object({ labels: z.dict(z.string()) }))
  await ctx.settings.mutate(ns, [{ op: 'unset', path: ['labels', 'toString'] }])
  expect(parse(await readFile(path, 'utf8'))).toEqual({ [ns]: { labels: { title: 'current title' } } })
})

describe('writer lock', () => {
  it('waits for a busy writer lock instead of failing', async () => {
    const dir = await tempDir()
    const path = join(dir, 'settings.yaml')
    const ctx = await boot({ path, watch: false })
    const scope = ctx.settings.register(settingsNamespace('alpha'), AlphaSchema)
    await writeFile(`${path}.lock`, 'holder\n')
    const release = setTimeout(() => { void rm(`${path}.lock`, { force: true }) }, 120)
    cleanups.push(async () => { clearTimeout(release) })
    await scope.update({ value: 7 })
    expect(await readFile(path, 'utf8')).toContain('value: 7')
  })

  it('does not steal an old writer lock', async () => {
    const dir = await tempDir()
    const path = join(dir, 'settings.yaml')
    await writeFile(path, 'alpha:\n  value: 4\n')
    const ctx = await boot({ path, watch: false })
    const scope = ctx.settings.register(settingsNamespace('alpha'), AlphaSchema)
    const lockPath = `${path}.lock`
    await writeFile(lockPath, 'slow-holder\n')
    const past = (Date.now() - 60_000) / 1000
    await utimes(lockPath, past, past)

    await expect(scope.update({ value: 9 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(path, 'utf8')).toContain('value: 4')
    expect(await readFile(lockPath, 'utf8')).toBe('slow-holder\n')
  }, 10_000)

  it.skipIf(process.platform === 'win32')('surfaces a non-contention lock failure as the write error', async () => {
    const dir = await tempDir()
    const path = join(dir, 'settings.yaml')
    const ctx = await boot({ path, watch: false })
    const scope = ctx.settings.register(settingsNamespace('alpha'), AlphaSchema)
    await chmod(dir, 0o500)
    cleanups.push(() => chmod(dir, 0o700))
    await expect(scope.update({ value: 1 })).rejects.toThrow(/EACCES|permission/)
  })
})
