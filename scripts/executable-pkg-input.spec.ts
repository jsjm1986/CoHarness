import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { withIsolatedPkgInput } from './executable-packaging.ts'

async function fixture() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'dsh-pkg-input-test-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const staging = join(root, 'checkout', 'python', 'node')
  const temporary = join(root, 'artifacts with spaces')
  const entry = 'bootstrap.cjs'
  await mkdir(temporary)
  for (const [base, name] of [[join(root, 'checkout'), 'checkout-only'], [staging, 'production-only']] as const) {
    const directory = join(base, 'node_modules', name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'index.js'), 'module.exports = true\n')
  }
  await writeFile(join(staging, entry), "require('production-only')\n")
  return { staging, temporary, entry }
}

it('resolves only deployed packages during the executable dependency walk', async () => {
  const { staging, temporary, entry } = await fixture()
  expect(createRequire(join(staging, entry)).resolve('checkout-only')).toContain('checkout-only')
  await withIsolatedPkgInput(staging, temporary, async (input) => {
    const fromCarrier = createRequire(join(input, entry))
    expect(await readFile(fromCarrier.resolve('production-only'), 'utf8')).toContain('module.exports = true')
    expect(() => fromCarrier.resolve('checkout-only')).toThrow('Cannot find module')
  })
  expect(await readdir(temporary)).toEqual([])
  expect(await readFile(join(staging, entry), 'utf8')).toContain('production-only')
})

it('releases the temporary input when packaging fails', async () => {
  const { staging, temporary } = await fixture()
  await expect(withIsolatedPkgInput(staging, temporary, async () => {
    throw new Error('pkg failed')
  })).rejects.toThrow('pkg failed')
  expect(await readdir(temporary)).toEqual([])
})

it('rejects a temporary directory that would expose installed packages to the walker', async () => {
  const { staging, temporary } = await fixture()
  await mkdir(join(temporary, 'node_modules'))
  await expect(withIsolatedPkgInput(staging, temporary, () => Promise.resolve()))
    .rejects.toThrow(join(temporary, 'node_modules'))
  expect(await readdir(temporary)).toEqual(['node_modules'])
})

it('checks physical ancestor packages through a temporary directory link', async () => {
  const { staging, temporary } = await fixture()
  const descendant = join(staging, 'build scratch')
  const alias = join(temporary, 'linked scratch')
  await mkdir(descendant)
  await symlink(descendant, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const inheritedModules = join(await realpath(staging), 'node_modules')
  await expect(withIsolatedPkgInput(staging, alias, () => Promise.resolve()))
    .rejects.toThrow(inheritedModules)
  expect(await readdir(descendant)).toEqual([])
})
