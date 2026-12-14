/** Publication order with an in-memory icon inventory and an index writer. */
import { afterEach, expect, it, vi } from 'vitest'
import { main } from '../src/cli.ts'

const io = vi.hoisted(() => ({ write: vi.fn(), remove: vi.fn() }))
vi.mock('node:fs', () => ({
  existsSync: () => true, readFileSync: () => 'sample', readdirSync: () => ['0123456789abcdef.png'],
  lstatSync: () => ({ isFile: () => true }), rmSync: io.remove,
}))
vi.mock('../src/files.ts', () => ({ writeIfChanged: io.write }))
vi.mock('../src/generate.ts', () => ({
  generate: async () => ({ icons: new Map([['icons/1111111111111111.png', 'cached']]), index: { plugins: [] }, failures: [] }),
}))
vi.mock('../src/sources.ts', () => ({ parseSources: () => [] }))

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks() })

it.each([true, false])('retires old icons only after the index is confirmed, success %s', async (success) => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  io.write.mockImplementationOnce(() => true).mockImplementationOnce(() => {
    expect(io.remove).not.toHaveBeenCalled()
    if (!success) throw new Error('index unavailable')
    return true
  })
  expect(await main(['--input', 'list', '--output', 'index.json', '--title', 'Sample'])).toBe(success ? 0 : 2)
  expect(io.write).toHaveBeenCalledTimes(2)
  expect(io.remove).toHaveBeenCalledTimes(success ? 1 : 0)
})
