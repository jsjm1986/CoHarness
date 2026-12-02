/** Profile package operations acquire the managed Runtime slot before entering a real helper. */
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot, initProfile, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import { ResourceAdmissionError, type ResourceLease, type ResourceRequest } from '@deepseek-ai/dsh-resource-budget'
import { expect, it, onTestFinished, vi } from 'vitest'
import PluginManager from '../src/index.ts'

async function fixture(acquire: (request: ResourceRequest) => Promise<ResourceLease>) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-managed-registry-'))
  const cordis = join(root, 'cordis.yml')
  const command = join(root, 'registry.cjs')
  const ran = join(root, 'registry-ran')
  const authorize = vi.fn(async () => {})
  let owner: Context | undefined
  onTestFinished(async () => { await owner?.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  initProfile(root, [])
  await writeFile(command, 'require("node:fs").writeFileSync(process.env.FIXTURE_RAN, ""); console.log("https://registry.example.invalid/")')
  await writeFile(cordis, '- id: manager\n  name: cordis:manager\n  inject: [pluginManagementAuthorization]\n  config:\n    authorization: required\n')
  const profile: ProfileContext = {
    name: 'fixture', dir: root, cwd: root, home: root,
    startedBundles: [], overlays: [], patchPath: join(root, 'cordis.patch.yml'),
    installAnchor: join(root, 'package.json'), telemetryDisabledEnv: undefined,
    packageManager: { command: process.execPath, args: [command], env: { FIXTURE_RAN: ran } },
  }
  const ctx = await boot('test', cordis, [], (ctx) => {
    owner = ctx
    ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    ctx.provide('profileContext', profile)
    ctx.provide('resourceBudgetRequired', true)
    ctx.provide('resourceBudget', { acquire })
    ctx.provide('pluginManagementAuthorization', { authorize })
    ctx.loader.builtins.manager = PluginManager
  })
  return { manager: ctx.get('pluginManager')!, authorize, ran }
}

it('acquires before the real registry helper runs and retains its slot through exit', async () => {
  const entry = Promise.withResolvers<ResourceRequest>()
  const grant = Promise.withResolvers<ResourceLease>()
  const release = vi.fn(async () => {})
  const uncertain = vi.fn(async () => {})
  const { manager, authorize, ran } = await fixture(async (request) => { entry.resolve(request); return grant.promise })
  const registries = manager.registries()
  try {
    expect(await entry.promise).toMatchObject({ kind: 'process', origin: 'infrastructure' })
    expect(authorize).toHaveBeenCalledWith('read')
    expect(existsSync(ran)).toBe(false)
  } finally {
    grant.resolve({ release, uncertain, signal: new AbortController().signal })
  }
  expect((await registries).resolved).toBe('https://registry.example.invalid/')
  expect(existsSync(ran)).toBe(true)
  expect(release).toHaveBeenCalled()
  expect(uncertain).not.toHaveBeenCalled()
})

it('denial of the managed slot prevents registry, inspection and Git package helpers', async () => {
  const denied = new ResourceAdmissionError('refused', 'Fixture has zero slots.')
  const acquire = vi.fn(async () => { throw denied })
  const { manager, ran } = await fixture(acquire)
  expect((await manager.registries()).resolved).toBeNull()
  expect(acquire).toHaveBeenCalledOnce()
  await expect(manager.inspect('fixture-bundle')).rejects.toThrow(denied)
  expect(acquire).toHaveBeenCalledTimes(3)
  await expect(manager.installBundle('github:fixture/no-network')).resolves.toMatchObject({
    application: 'failed', changed: false,
  })
  expect(acquire).toHaveBeenCalledTimes(4)
  expect(existsSync(ran)).toBe(false)
})
