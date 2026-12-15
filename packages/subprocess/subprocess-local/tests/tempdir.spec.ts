/** Platform-specific fallback for private process directories. */
import { mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { privateTemporaryDirectory } from '../src/tempdir.ts'

vi.mock('node:fs', () => ({ mkdtempSync: vi.fn() }))
vi.mock('node:os', () => ({ tmpdir: () => 'configured-temp' }))

it('resolves a relative temporary root before preparing the launch path', () => {
  vi.mocked(mkdtempSync).mockReset().mockImplementation(prefix => prefix + 'sample')
  expect(privateTemporaryDirectory('private-')).toBe(join(resolve('configured-temp'), 'private-sample'))
})

it.each(['win32', 'darwin', 'linux'])('handles an unavailable configured temp directory on %s', (platform) => {
  const failure = new Error('temporary directory unavailable')
  const create = vi.mocked(mkdtempSync).mockReset().mockImplementationOnce(() => { throw failure }).mockReturnValue('created')
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
  try {
    const open = () => privateTemporaryDirectory('private-')
    if (platform === 'win32') {
      expect(open).toThrow(failure)
      expect(create).toHaveBeenCalledTimes(1)
    } else {
      expect(open()).toBe('created')
      expect(create).toHaveBeenNthCalledWith(2, join('/tmp', 'private-'))
    }
    expect(create).toHaveBeenNthCalledWith(1, join(resolve('configured-temp'), 'private-'))
  } finally {
    vi.unstubAllGlobals()
  }
})
