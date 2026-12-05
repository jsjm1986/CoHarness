import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { LinuxRuntimeDirectory, readLinuxRuntimeFile, removeLinuxRuntimeEntry, replaceLinuxRuntimeFile } from '../src/linux-runtime-directory.ts'
import { writeRuntimeGrantsFile } from '../src/apply-grants.ts'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-linux-profile-')))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'runtime')
  const other = join(root, 'other')
  mkdirSync(home)
  mkdirSync(other)
  return { root, home, other }
}

describe.skipIf(process.platform !== 'linux')('privileged Runtime profile files', () => {
  it('replaces a managed file with a private inode while preserving the file previously linked to it', () => {
    const { home, other } = fixture()
    const original = join(other, 'config')
    writeFileSync(original, 'retained', { mode: 0o640 })
    const owner = statSync(home)
    const previous = statSync(original)
    linkSync(original, join(home, '.env'))
    const directory = LinuxRuntimeDirectory.open(home)
    try {
      expect(() => readLinuxRuntimeFile(directory, '.env')).toThrow('regular file with one link')
      replaceLinuxRuntimeFile(directory, '.env', 'default', 0o600, owner)
      expect(readLinuxRuntimeFile(directory, '.env')).toBe('default')
      expect(readLinuxRuntimeFile(directory, 'absent')).toBeUndefined()
    } finally {
      directory.close()
    }
    expect(readFileSync(original, 'utf8')).toBe('retained')
    expect(statSync(original)).toMatchObject({ ino: previous.ino, mode: previous.mode, uid: previous.uid })
    const replacement = statSync(join(home, '.env'))
    expect(replacement).toMatchObject({ uid: owner.uid, gid: owner.gid, nlink: 1 })
    expect(replacement.mode & 0o777).toBe(0o600)
  })

  it('keeps cleanup within the retained tree after its former name is reassigned', () => {
    const { root, home, other } = fixture()
    const retained = join(root, 'retained')
    for (const path of [home, other]) {
      mkdirSync(join(path, 'old-package'))
      writeFileSync(join(path, 'old-package', 'content'), path)
    }
    symlinkSync(other, join(home, 'old-package', 'related'), 'dir')
    const directory = LinuxRuntimeDirectory.open(home)
    try {
      renameSync(home, retained)
      symlinkSync(other, home, 'dir')
      removeLinuxRuntimeEntry(directory, 'old-package')
      expect(() => directory.assertCurrent(home)).toThrow('changed during preparation')
    } finally {
      directory.close()
    }
    expect(readdirSync(retained)).toEqual([])
    expect(readFileSync(join(other, 'old-package', 'content'), 'utf8')).toBe(other)
    expect(() => LinuxRuntimeDirectory.open(join(home, 'old-package'))).toThrow()
  })

  it('publishes the directory grant projection under the prepared Runtime account', () => {
    const { root, home } = fixture()
    const owner = statSync(home)
    const published = writeRuntimeGrantsFile(home, [], root, { systemd: true })
    expect(published).toBe(join(home, 'directory-grants.json'))
    expect(readFileSync(published, 'utf8')).toBe('[]')
    expect(statSync(published)).toMatchObject({ uid: owner.uid, gid: owner.gid, nlink: 1 })
    expect(statSync(published).mode & 0o777).toBe(0o600)
  })
})
