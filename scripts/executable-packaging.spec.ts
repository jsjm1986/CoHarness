import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load } from 'js-yaml'
import { expect, it, onTestFinished } from 'vitest'
import { deployLockedPackage } from './executable-packaging.ts'
import { materializeStagedLinks } from './build-exe-for-python-sdk-staging.ts'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-exe-deploy-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const staging = join(root, 'staging')
  await mkdir(source)
  await mkdir(join(staging, 'node_modules'), { recursive: true })
  return { root, source, staging, modules: join(staging, 'node_modules') }
}

const manifest = JSON.stringify({ name: 'carrier', dependencies: { peer: 'workspace:^' } })
const lock = "lockfileVersion: '9.0'\n"

it('requires both the workspace lock and the projected lock before installing', async () => {
  const { root, source: project, staging } = await fixture()
  const commands: string[][] = []
  const run = async (args: string[]): Promise<void> => { commands.push(args) }
  await expect(deployLockedPackage({ root, project, staging, run })).rejects.toThrow('workspace pnpm-lock.yaml')
  expect(commands).toEqual([])
  await writeFile(join(project, 'package.json'), manifest)
  await writeFile(join(root, 'pnpm-lock.yaml'), lock)
  await expect(deployLockedPackage({ root, project, staging, run })).rejects.toThrow('deployment lockfile')
  expect(commands).toEqual([[
    '--filter', 'carrier', 'deploy', '--prod', '--lockfile-only', '--frozen-lockfile',
    '--config.shared-workspace-lockfile=true', '--config.force-legacy-deploy=false',
    '--config.node-linker=hoisted', await realpath(staging),
  ]])
})

it('freezes the isolated install, preserves exact build decisions and removes build-machine paths', async () => {
  const { root, source: project, staging, modules } = await fixture()
  const local = 'packages/native space'
  const native = join(root, local)
  await mkdir(native, { recursive: true })
  const scriptUrl = pathToFileURL(await realpath(native)).href
  const decisions = {
    ['@owned/helper@file:' + local]: true,
    ['denied@file:' + local]: false,
    ['override@file:' + local]: true,
    ['override@' + scriptUrl]: false,
    'registry-helper': false,
  }
  await writeFile(join(root, 'pnpm-lock.yaml'), lock)
  await writeFile(join(project, 'package.json'), manifest)
  const settings = join(staging, 'pnpm-workspace.yaml')
  const projected = join(staging, 'pnpm-lock.yaml')
  const hoists = join(modules, '.modules.yaml')
  const state = join(modules, '.pnpm-workspace-state-v1.json')
  const internalLock = join(modules, '.pnpm', 'lock.yaml')
  await deployLockedPackage({ root, project, staging, run: async (args) => {
    if (args.includes('deploy')) {
      await writeFile(settings, JSON.stringify({ allowBuilds: decisions, packages: [] }))
      await writeFile(projected, lock)
      await writeFile(join(staging, 'package.json'), JSON.stringify({ dependencies: { peer: 'file:///builder/peer' } }))
      return
    }
    expect(args).toEqual(['--dir', await realpath(staging), 'install', '--prod', '--frozen-lockfile', '--config.node-linker=hoisted'])
    expect(load(await readFile(settings, 'utf8'))).toEqual({ packages: [], allowBuilds: {
      ...decisions, ['@owned/helper@' + scriptUrl]: true, ['denied@' + scriptUrl]: false,
    } })
    await mkdir(join(modules, 'peer'))
    await writeFile(join(modules, 'peer/package.json'), '{}')
    await mkdir(join(modules, '.pnpm'))
    await Promise.all([writeFile(hoists, 'hoistedLocations: {}'), writeFile(state, project), writeFile(internalLock, project)])
  } })
  expect(await readFile(join(staging, 'package.json'), 'utf8')).toBe(manifest)
  expect(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8')).toBe(lock)
  for (const path of [settings, projected, state, hoists, internalLock]) await expect(lstat(path)).rejects.toThrow('ENOENT')
})

it('rejects an incomplete installation without repairing it from the developer workspace', async () => {
  const { root, source: project, staging } = await fixture()
  await writeFile(join(root, 'pnpm-lock.yaml'), lock)
  await writeFile(join(project, 'package.json'), manifest)
  await mkdir(join(project, 'node_modules', 'peer'), { recursive: true })
  await writeFile(join(project, 'node_modules/peer/package.json'), '{}')
  await expect(deployLockedPackage({ root, project, staging, run: async (args) => {
    if (args.includes('deploy')) {
      await writeFile(join(staging, 'pnpm-lock.yaml'), lock)
      await writeFile(join(staging, 'pnpm-workspace.yaml'), 'packages: []')
    } else {
      await writeFile(join(staging, 'node_modules/.modules.yaml'), 'hoistedLocations: {}')
    }
  } })).rejects.toThrow('carrier requires missing runtime dependency peer')
  expect(await readFile(join(staging, 'pnpm-lock.yaml'), 'utf8')).toBe(lock)
})

it('materializes a package junction without deleting its source and drops linked command directories', async () => {
  const test = await fixture()
  await mkdir(join(test.source, 'peer'))
  await writeFile(join(test.source, 'peer/index.js'), 'intact')
  await symlink(join(test.source, 'peer'), join(test.modules, 'peer'), 'junction')
  await symlink(join(test.source, 'peer'), join(test.modules, '.bin'), 'junction')
  await materializeStagedLinks(test.staging)
  expect((await lstat(join(test.modules, 'peer'))).isSymbolicLink()).toBe(false)
  expect(await readFile(join(test.modules, 'peer/index.js'), 'utf8')).toBe('intact')
  expect(await readFile(join(test.source, 'peer/index.js'), 'utf8')).toBe('intact')
  await expect(lstat(join(test.modules, '.bin'))).rejects.toThrow('ENOENT')
})
