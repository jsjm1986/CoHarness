/** A fresh process owns its umask while exercising both project storage implementations. */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkdirSharedProject, mkdirSharedProjectSync } from '../../src/shared-project-directory.ts'

const root = process.argv[2]
const mode = path => statSync(path).mode & 0o7777
const shared = join(root, 'projects')
mkdirSync(shared)
chmodSync(shared, process.platform === 'linux' ? 0o2770 : 0o770)
for (const [label, create] of [['sync', mkdirSharedProjectSync], ['async', mkdirSharedProject]]) {
  for (const mask of [0o077, 0o007]) {
    process.umask(mask)
    const ancestor = join(root, label + '-ancestor-' + mask)
    const leaf = join(ancestor, 'managed-root')
    await create(leaf, true)
    assert.equal(mode(ancestor) & 0o777, 0o770 & ~mask)
    assert.equal(mode(leaf) & 0o777, 0o770)
    const parent = join(shared, label + mask)
    await create(parent, true)
    const child = join(parent, 'project')
    await create(child, false)
    assert.equal(mode(child), mode(shared))
    chmodSync(child, 0o750)
    await create(child, true)
    assert.equal(mode(child), 0o750)
    await assert.rejects(async () => create(child, false), { code: 'EEXIST' })
    assert.equal(mode(child), 0o750)
    const privateFile = join(root, label + mask)
    writeFileSync(privateFile, '')
    assert.equal(mode(privateFile), 0o666 & ~mask)
    assert.equal(process.umask(), mask)
  }
}
