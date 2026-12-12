import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { removeBootstrapAdminPassword, writeBootstrapAdminPassword } from '../src/bootstrap-admin.ts'
import * as privateFile from '../src/node-private-file.ts'

vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>()
  return { ...fs, writeFile: vi.fn(fs.writeFile) }
})

describe('bootstrap administrator password delivery', () => {
  it('keeps a partial write out of the delivery path and allows a fresh retry', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-bootstrap-write-'))
    const path = join(root, 'bootstrap-password')
    const fault = Object.assign(new Error('fixture interrupted write'), { code: 'EIO' })
    try {
      const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
      let visibleDuringWrite = false
      vi.mocked(writeFile).mockImplementationOnce(async (target, _content, options) => {
        await fs.writeFile(target, 'part', options)
        visibleDuringWrite = (await readdir(root)).includes('bootstrap-password')
        throw fault
      })
      await expect(writeBootstrapAdminPassword(path, 'fixture-initial')).rejects.toMatchObject({ cause: fault })
      expect(visibleDuringWrite).toBe(false)
      expect(await readdir(root)).toEqual([])
      await writeBootstrapAdminPassword(path, 'fixture-complete')
      expect(await readFile(path, 'utf8')).toBe('fixture-complete\n')
      expect(await readdir(root)).toEqual(['bootstrap-password'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not publish the delivery file when permission setup fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-bootstrap-permissions-'))
    const path = join(root, 'bootstrap-password')
    const fault = new Error('fixture permission setup failed')
    const protect = vi.spyOn(privateFile, 'tightenPrivateFileAcl').mockRejectedValueOnce(fault)
    try {
      await expect(writeBootstrapAdminPassword(path, 'fixture-initial')).rejects.toMatchObject({ cause: fault })
      expect(protect).not.toHaveBeenCalledWith(path)
      expect(await readdir(root)).toEqual([])
    } finally {
      protect.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('publishes exactly one complete file when two initializations overlap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-bootstrap-publish-'))
    const path = join(root, 'bootstrap-password')
    try {
      const values = ['fixture-first', 'fixture-second']
      const results = await Promise.allSettled(values.map(value => writeBootstrapAdminPassword(path, value)))
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.find(result => result.status === 'rejected')?.reason).toMatchObject({ cause: { code: 'EEXIST' } })
      expect(await readFile(path, 'utf8')).toBe(`${values[results.findIndex(result => result.status === 'fulfilled')]}\n`)
      expect(await readdir(root)).toEqual(['bootstrap-password'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('writes one owner-only file and refuses overwrite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-bootstrap-'))
    const path = join(root, 'nested', 'bootstrap-password')
    try {
      await writeBootstrapAdminPassword(path, 'generated-secret')
      expect(await readFile(path, 'utf8')).toBe('generated-secret\n')
      expect((await stat(path)).mode & 0o777).toBe(0o600)
      await expect(writeBootstrapAdminPassword(path, 'replacement')).rejects.toThrow(/already exists/)
      await removeBootstrapAdminPassword(path)
      await expect(removeBootstrapAdminPassword(path)).resolves.toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects an invalid destination or empty password', async () => {
    await expect(writeBootstrapAdminPassword('relative/password', 'secret')).rejects.toThrow(/invalid/)
    await expect(writeBootstrapAdminPassword('/tmp/password', '')).rejects.toThrow(/invalid/)
  })
})
