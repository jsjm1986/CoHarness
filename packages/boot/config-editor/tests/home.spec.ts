/** A real profile directory, root Include, Loader, and ConfigEditor, with probe plugins for rows. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader, { type Entry, type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { initProfile, mountRootInclude, PROFILE_PATCH_FILENAME, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '../src/index.ts'

/** Module name of the probe row plugin: its `Config` rejects a config that sets `invalid`, and its start throws a config's `fail` text. */
const PROBE = 'cordis:probe'

/** The profile patch of a new profile: the header comment above an empty patch list. */
const TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`

type ProbeConfig = Record<string, unknown>

/**
 * Boot a profile whose bundle inserts the given rows.
 * @param options - Bundle rows, and the texts of the profile patch and of the home patch written before boot; an
 * omitted profile patch is {@link TEMPLATE}.
 * @returns The booted context, the profile, the configs the probe plugin started with in start order, and readers
 * for one row and for the profile patch.
 */
async function editorProfile(options: { bundle?: EntryOptions[]; patch?: string; home?: string } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-config-editor-')))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  const dir = join(home, 'profile')
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: PROFILE_PATCH_FILENAME } } }))
  writeFileSync(join(bundle, PROFILE_PATCH_FILENAME), JSON.stringify([{ insert: options.bundle ?? [] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'test', startedBundles: ['test-bundle'], dir, patchPath: join(dir, PROFILE_PATCH_FILENAME),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined,
  }
  writeFileSync(profile.patchPath, options.patch ?? TEMPLATE)
  if (options.home !== undefined) writeFileSync(join(home, PROFILE_PATCH_FILENAME), options.home)
  const starts: ProbeConfig[] = []
  ctx.baseUrl = pathToFileURL(home).href + '/'
  ctx.provide('profileContext', profile)
  await ctx.plugin(Loader)
  ctx.loader.builtins.probe = {
    name: 'probe',
    Config: { '~standard': {
      version: 1,
      vendor: 'dsh-config-editor-tests',
      validate: (value: ProbeConfig) => value.invalid === undefined ? { value } : { issues: [{ message: 'invalid is not a probe field' }] },
    } },
    apply(_ctx: Context, config: ProbeConfig) {
      if (typeof config.fail === 'string') throw new Error(config.fail)
      starts.push(config)
    },
  }
  await ctx.plugin(ConfigEditor)
  await mountRootInclude(ctx, join(dir, 'cordis.yml'), readProfilePatches('test', profile))
  await ctx.loader.await()
  return {
    ctx,
    profile,
    starts,
    row: (id: string): Entry => ctx.configEditor.entries().find(entry => entry.options.id === id)!,
    read: (): string => readFileSync(profile.patchPath, 'utf8'),
  }
}

const bundle = [{ id: 'target', name: PROBE, config: { value: 'builtin' } }]

it('edits the existing home override and resets to the profile value without touching other rows', async () => {
  const patch = '- id: target\n  config: { value: profile }\n'
  const home = '# shared settings\n- id: target\n  config: { value: shared }\n- id: target\n  name: other\n  config: { value: unrelated }\n'
  const { ctx, profile, row, read, starts } = await editorProfile({ bundle, patch, home })
  const file = join(profile.home, PROFILE_PATCH_FILENAME)
  expect(ctx.configEditor.configuration()).toContainEqual(expect.objectContaining({
    inherited: { value: 'profile' }, override: { value: 'shared' },
  }))
  await ctx.configEditor.edit(row('target'), () => ({ value: 'new' }))
  expect(starts.at(-1)).toEqual({ value: 'new' })
  expect(readFileSync(file, 'utf8')).toContain('value: new')
  await ctx.configEditor.edit(row('target'), (_, inherited) => inherited)
  expect(read()).toBe(patch)
  expect(readFileSync(file, 'utf8')).toContain('# shared settings')
  expect(readFileSync(file, 'utf8')).toContain('unrelated')
  expect(starts.at(-1)).toEqual({ value: 'profile' })
})

it('rejects changed command-line overrides before saving and rolls back a failed home activation', async () => {
  const home = '- id: target\n  config: { value: shared }\n'
  const { ctx, profile, row, read, starts } = await editorProfile({ bundle, home })
  const file = join(profile.home, PROFILE_PATCH_FILENAME)
  await expect(ctx.configEditor.edit(row('target'), () => ({ fail: 'activation rejected' }))).rejects.toThrow()
  expect(starts.at(-1)).toEqual({ value: 'shared' })
  const overlay = join(profile.home, 'override.yml')
  writeFileSync(overlay, '- id: target\n  config: { value: external }\n')
  Object.assign(profile, { overlayPaths: [overlay] })
  await expect(ctx.configEditor.edit(row('target'), () => ({ value: 'local' }))).rejects.toThrow('overridden')
  expect(readFileSync(file, 'utf8')).toBe(home)
  expect(read()).toBe(TEMPLATE)
})

it('saves profile-only overrides with schema validation and detects concurrent home edits', async () => {
  const { ctx, row, profile, read } = await editorProfile({ bundle })
  await expect(ctx.configEditor.edit(row('target'), () => ({ invalid: true }))).rejects.toThrow('invalid')
  await ctx.configEditor.edit(row('target'), () => ({ value: 'mine' }))
  expect(read()).toContain('value: mine')
  const file = join(profile.home, PROFILE_PATCH_FILENAME)
  await expect(ctx.configEditor.edit(row('target'), () => {
    writeFileSync(file, '- id: target\n  config: { value: concurrent }\n')
    return { value: 'conflict' }
  })).rejects.toThrow('changed during the edit')
  expect(read()).toContain('value: mine')
})
