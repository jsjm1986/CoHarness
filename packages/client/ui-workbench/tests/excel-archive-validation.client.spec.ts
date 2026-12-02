/** OPC preview accepts a part only when its directory and decoded bytes agree. */
import { strToU8, unzipSync, zipSync } from 'fflate'
import { expect, it, vi } from 'vitest'
import { XlsxPreviewArchive } from '../src/client/components/excel/xlsx-archive.ts'

vi.mock('fflate', async (load) => {
  const fflate = await load<typeof import('fflate')>()
  return { ...fflate, unzipSync: vi.fn(fflate.unzipSync) }
})

const part = { name: 'summary.txt', originalSize: 3, size: 5, compression: 8 }
const archive = new Uint8Array(zipSync({ [part.name]: strToU8('abc') }))

it.each([
  { status: 'duplicate directory entry', entries: [part, part] },
  { status: 'undeclared member', entries: [{ ...part, name: 'other.txt' }] },
  { status: 'long member', entries: [{ ...part, originalSize: 2 }] },
  { status: 'short member', entries: [{ ...part, originalSize: 4 }] },
  { status: 'missing member', entries: [part, { ...part, name: 'missing.txt' }] },
])('rejects a $status before handing off the archive', ({ entries }) => {
  vi.mocked(unzipSync).mockImplementationOnce((_bytes, options) => {
    for (const entry of entries) options!.filter!(entry)
    return {}
  })
  expect(() => new XlsxPreviewArchive(archive, 64)).toThrow('invalid')
})
