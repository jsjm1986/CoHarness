/** Release listing against synthetic objects and an in-memory result cache. */
import { expect, it, vi } from 'vitest'
import { PackageFiles } from '../src/files.ts'
import { generate, type GenerateOptions } from '../src/generate.ts'

const state = vi.hoisted(() => ({
  cache: new Map<string, unknown>(), head: 'a'.repeat(40), tags: new Map<string, string>(),
  tree: vi.fn<(id: string) => Promise<PackageFiles>>(), nonCommit: vi.fn(async () => false),
}))
vi.mock('../src/files.ts', async original => ({
  ...await original<typeof import('../src/files.ts')>(),
  readJsonFile: (key: string) => state.cache.get(key),
  writeIfChanged: (key: string, value: string) => state.cache.set(key, JSON.parse(value)),
}))
vi.mock('../src/fetchers.ts', () => ({
  cacheKey: (key: string) => encodeURIComponent(key),
  gitRefs: async () => ({ head: state.head, tags: state.tags }),
  withGitObjects: async (...args: unknown[]) => (args.at(-1) as (objects: object) => Promise<unknown>)({
    fetch: vi.fn(), tree: state.tree, committed: async () => 1790000000, nonCommit: state.nonCommit,
  }),
}))

it('keeps the last complete listing and retries a failed version with unchanged refs', async () => {
  const url = 'https://git.example/team/plugins'
  const options: GenerateOptions = {
    sources: [{ kind: 'git', line: url, url }], cacheDir: 'memory', registry: '', recordRegistry: false,
    title: 'Example', inlineIconBytes: 300, limits: { timeoutMs: 100, maxTarballBytes: 2000 }, concurrency: 1, warn: vi.fn(),
  }
  const tag = 'b'.repeat(40)
  let unavailable = true
  state.tree.mockImplementation(async (id) => {
    if (id === 'c'.repeat(40)) throw new Error('not a commit')
    if (id === tag && unavailable) throw new Error('temporary read error')
    const bytes = Buffer.from(JSON.stringify({
      name: 'dsh-example', version: id === tag ? '1.0.0' : '2.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    return new PackageFiles(new Map([['package.json', { size: bytes.length, read: async () => bytes }]]))
  })
  const previous = await generate(options)
  expect(previous.index.plugins).toHaveLength(1)
  state.tags.set('v1.0.0', tag)
  const failed = await generate(options)
  expect(failed.failures).toHaveLength(1)
  expect(failed.index).toEqual(previous.index)
  unavailable = false
  const recovered = await generate(options)
  expect(recovered.failures).toEqual([])
  expect(recovered.index.plugins[0]?.versions.map(row => row.version)).toEqual(['2.0.0', '1.0.0'])
  state.tags.set('v0.1.0', 'c'.repeat(40))
  state.nonCommit.mockResolvedValue(true)
  const skipped = await generate(options)
  expect(skipped.failures).toEqual([])
  expect(skipped.index).toEqual(recovered.index)
  expect(state.nonCommit).toHaveBeenLastCalledWith('c'.repeat(40))
})
