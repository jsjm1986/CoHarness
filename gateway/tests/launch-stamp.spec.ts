import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testConfig } from './test-config.ts'
import { computeLaunchStamps, policyPatchText } from '../src/launch-stamp.ts'
import { readReleaseRuntimeDigest, verifyReleaseRuntimeDigest, writeReleaseRuntimeDigest } from '../src/runtime-dependency-fingerprint.ts'
import { INSTANCE_PROFILE } from '../src/instances.ts'
import type { GatewayConfig } from '../src/config.ts'

const supervisor = vi.hoisted(() => ({ resolver: undefined as Buffer | undefined }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, readFileSync(path: Parameters<typeof fs.readFileSync>[0], options: Parameters<typeof fs.readFileSync>[1]) {
    if (supervisor.resolver && typeof path === 'string' && path.endsWith('windows-system-executable.ts')) return supervisor.resolver
    return fs.readFileSync(path, options)
  } }
})

const roots: string[] = []
const dep = (root: string): string => join(root, 'apps', 'cli', 'node_modules', '@fixture', 'runtime')
const fixture = (): { root: string; cfg: GatewayConfig } => {
  const root = mkdtempSync(join(tmpdir(), 'hgw-stamp-'))
  roots.push(root)
  // The guard and governance packages launch stamping digests.
  for (const name of ['dsh-directory-guard', 'dsh-model-governance', 'dsh-steward-tools']) {
    const dir = join(root, 'plugins', name)
    mkdirSync(join(dir, 'lib'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}` }))
    writeFileSync(join(dir, 'lib', 'index.js'), `export const plugin = '${name}'\n`)
    writeFileSync(join(dir, 'cordis.patch.yml'), `- insert: []\n`)
  }
  writeFileSync(join(root, 'plugins', 'dsh-directory-guard', 'cordis.admin.patch.yml'), '- id: permission\n')
  mkdirSync(join(root, 'apps', 'cli', 'lib'), { recursive: true })
  writeFileSync(join(root, 'apps', 'cli', 'lib', 'bin.js'), 'void 0\n')
  writeFileSync(join(root, 'apps', 'cli', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh', files: ['lib'], dependencies: { '@fixture/runtime': '1.0.0' },
  }))
  mkdirSync(join(dep(root), 'lib'), { recursive: true })
  writeFileSync(join(dep(root), 'package.json'), JSON.stringify({ name: '@fixture/runtime', exports: './lib/index.js', files: ['lib'] }))
  writeFileSync(join(dep(root), 'lib', 'index.js'), 'export const value = 1\n')
  const cfg = testConfig(root, {
    HGW_DSH_REPO_ROOT: root,
    HGW_STEWARD_TOOLS_PACKAGE: join(root, 'plugins', 'dsh-steward-tools'),
  })
  cfg.dshCommand = [process.execPath, join(root, 'apps', 'cli', 'lib', 'bin.js'), 'web', '--no-open', '--port', '{port}']
  return { root, cfg }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('computeLaunchStamps', () => {
  it('keeps personal stamps and refuses project adoption without an installed systemd supervisor', () => {
    const { cfg } = fixture()
    cfg.launcher = 'systemd'
    cfg.systemdProjectSupervisor = '/nonexistent-dsh-project-supervisor'
    const current = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    expect(current.stampFor({ admin: false, kind: 'user', steward: false })).toMatch(/^[a-f0-9]{64}$/u)
    expect(() => current.stampFor({ admin: false, kind: 'project', steward: false })).toThrow(/ENOENT/u)
    expect(() => current.stampFor({ admin: true, kind: 'project', steward: true })).toThrow(/ENOENT/u)
  })

  it('mints a deterministic set for the same build and different sets for different roles', () => {
    const { cfg } = fixture()
    const first = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    const second = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    expect(first.stamps).toEqual(second.stamps)
    const member = first.stampFor({ admin: false, kind: 'user', steward: false })
    const admin = first.stampFor({ admin: true, kind: 'user', steward: false })
    const steward = first.stampFor({ admin: false, kind: 'project', steward: true })
    expect(member).not.toBe(admin)
    expect(member).not.toBe(steward)
    expect(first.stamps.has(member)).toBe(true)
    expect(first.stamps.has(admin)).toBe(true)
    expect(first.stamps.has(steward)).toBe(true)
    expect(first.stamps.has('foreign-stamp')).toBe(false)
  })

  it('changes every stamp when a resolved runtime dependency changes', () => {
    const { root, cfg } = fixture()
    const before = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    writeFileSync(join(dep(root), 'lib', 'index.js'), 'export const value = 2\n')
    const after = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    for (const stamp of before.stamps) expect(after.stamps.has(stamp)).toBe(false)
  })

  it('retires local generations on a supervisor system executable resolver update', () => {
    const { cfg } = fixture()
    cfg.launcher = 'local'
    const before = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    try {
      supervisor.resolver = Buffer.from('export const version = 2\n')
      const after = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
      for (const stamp of before.stamps) expect(after.stamps.has(stamp)).toBe(false)
    } finally { supervisor.resolver = undefined }
  })

  it.each([[['--enable-source-maps']], [['--conditions', 'development', '--no-warnings']], [['--']], [['--diagnostic-dir', tmpdir()]]])(
    'retires an external entry updated in place after Node options %j', options => {
      const { root, cfg } = fixture()
      const script = join(root, 'custom.mjs')
      cfg.dshCommand = [process.execPath, ...options, script, 'web', '--no-open']
      writeFileSync(script, 'void 1\n')
      const before = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
      writeFileSync(script, 'void 2\n')
      const after = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
      for (const stamp of before.stamps) expect(after.stamps.has(stamp)).toBe(false)
    })

  it('keeps application output paths literal while fingerprinting Node preloads and the entry', () => {
    const { root, cfg } = fixture()
    const preload = join(root, 'preload.mjs')
    const entry = join(root, 'custom.mjs')
    const output = join(root, 'ready.json')
    writeFileSync(preload, 'void 0\n')
    writeFileSync(entry, 'void 1\n')
    cfg.dshCommand = [process.execPath, '--import', preload, '--conditions', 'development', entry, output, '--no-open']
    const stamps = () => computeLaunchStamps(cfg, '', INSTANCE_PROFILE).stamps
    const before = stamps()
    writeFileSync(output, '{"ready":true}\n')
    expect(stamps()).toEqual(before)
    writeFileSync(output, '{"ready":false}\n')
    expect(stamps()).toEqual(before)
    cfg.dshCommand.push('--require', output)
    const changedArguments = stamps()
    expect(changedArguments).not.toEqual(before)
    writeFileSync(output, '{}\n')
    expect(stamps()).toEqual(changedArguments)
    writeFileSync(preload, 'void 2\n')
    const changedPreload = stamps()
    expect(changedPreload).not.toEqual(changedArguments)
    writeFileSync(entry, 'void 3\n')
    expect(stamps()).not.toEqual(changedPreload)
  })

  it('replaces the launch identities of both Runtime kinds after a package-source policy change', () => {
    const { cfg } = fixture()
    const before = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    const after = computeLaunchStamps({ ...cfg, pluginInstallSources: 'registry:mirror.example.org' }, '', INSTANCE_PROFILE)
    expect(after.stamps.size).toBe(before.stamps.size)
    for (const stamp of before.stamps) expect(after.stamps.has(stamp)).toBe(false)
  })

  it('changes every stamp when Gateway port, organization slug, or node identity changes', () => {
    const { cfg } = fixture()
    const base = computeLaunchStamps(cfg, '', INSTANCE_PROFILE, 'node-a')
    for (const next of [
      computeLaunchStamps({ ...cfg, port: cfg.port + 1 }, '', INSTANCE_PROFILE, 'node-a'),
      computeLaunchStamps({ ...cfg, organizationSlug: `${cfg.organizationSlug}-other` }, '', INSTANCE_PROFILE, 'node-a'),
      computeLaunchStamps(cfg, '', INSTANCE_PROFILE, 'node-b'),
    ]) {
      expect(next.stamps.size).toBe(base.stamps.size)
      for (const stamp of base.stamps) expect(next.stamps.has(stamp)).toBe(false)
    }
  })

  it('keeps launch identity after documentation, declarations and unrelated workspaces change', () => {
    const { root, cfg } = fixture()
    const before = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    writeFileSync(join(root, 'apps', 'cli', 'README.md'), '# changed documentation\n')
    writeFileSync(join(dep(root), 'lib', 'index.d.ts'), 'export declare const value: number\n')
    mkdirSync(join(root, 'packages', 'unrelated', 'lib'), { recursive: true })
    writeFileSync(join(root, 'packages', 'unrelated', 'lib', 'index.js'), 'void 1\n')
    writeFileSync(join(root, 'pnpm-lock.yaml'), '# unrelated dependency changed\n')
    expect(computeLaunchStamps(cfg, '', INSTANCE_PROFILE).stamps).toEqual(before.stamps)
  })

  it('captures source entry changes when the managed CLI launches from source', () => {
    const { root, cfg } = fixture()
    const entry = join(root, 'apps', 'cli', 'src', 'bin.ts')
    mkdirSync(join(dep(root), 'src'), { recursive: true })
    mkdirSync(join(root, 'apps', 'cli', 'src'), { recursive: true })
    writeFileSync(entry, 'void 0\n')
    cfg.dshCommand[1] = entry
    const before = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    writeFileSync(join(dep(root), 'src', 'index.ts'), 'export const value = 3\n')
    expect(computeLaunchStamps(cfg, '', INSTANCE_PROFILE).stamps).not.toEqual(before.stamps)
  })

  it('refuses to mint a release stamp for a dependency linked into another release', () => {
    const { root, cfg } = fixture()
    const web = join(root, 'apps', 'web')
    mkdirSync(web)
    writeFileSync(join(web, 'package.json'), '{}')
    const release = { ...cfg, releaseRoot: root }
    expect(computeLaunchStamps(release, '', INSTANCE_PROFILE).stamps.size).toBeGreaterThan(0)
    const foreign = mkdtempSync(join(tmpdir(), 'hgw-stamp-foreign-'))
    roots.push(foreign)
    cpSync(dep(root), foreign, { recursive: true })
    rmSync(dep(root), { recursive: true })
    symlinkSync(foreign, dep(root), 'junction')
    expect(() => computeLaunchStamps(release, '', INSTANCE_PROFILE)).toThrow('Runtime dependency resolves outside the release')
  })

  it('verifies the recorded fingerprint against the staged Runtime files and their resolved dependency bytes', () => {
    const { root, cfg } = fixture()
    const web = join(root, 'apps', 'web')
    mkdirSync(web)
    writeFileSync(join(web, 'package.json'), '{}')
    mkdirSync(join(root, 'gateway', 'lib'), { recursive: true })
    writeReleaseRuntimeDigest(root)
    expect(readReleaseRuntimeDigest(root)).toMatch(/^[a-f0-9]{64}$/u)
    expect(() => verifyReleaseRuntimeDigest(root)).not.toThrow()
    expect(computeLaunchStamps({ ...cfg, releaseRoot: root }, '', INSTANCE_PROFILE).stamps.size).toBeGreaterThan(0)
    writeFileSync(join(root, 'apps', 'cli', 'README.md'), '# new documentation\n')
    expect(() => verifyReleaseRuntimeDigest(root)).not.toThrow()
    writeFileSync(join(dep(root), 'lib', 'index.js'), 'export const value = 4\n')
    expect(() => verifyReleaseRuntimeDigest(root)).toThrow('Release Runtime dependencies differ from the built fingerprint')
  })

  it('mints the same set for identical content at a different path', () => {
    const { root, cfg } = fixture()
    const moved = mkdtempSync(join(tmpdir(), 'hgw-stamp-moved-'))
    roots.push(moved)
    cpSync(root, moved, { recursive: true })
    const first = computeLaunchStamps(cfg, '', INSTANCE_PROFILE)
    const second = computeLaunchStamps({ ...cfg, dshRepoRoot: moved,
      dshCommand: cfg.dshCommand.map(argument => argument.replace(root, moved)) }, '', INSTANCE_PROFILE)
    expect(second.stamps).toEqual(first.stamps)
  })

  it('fails the whole set when the governance package is unreadable', () => {
    const { cfg } = fixture()
    const broken = { ...cfg, modelGovernancePackage: join(cfg.modelGovernancePackage, 'missing') }
    expect(() => computeLaunchStamps(broken, '', INSTANCE_PROFILE)).toThrow('model-governance package is incomplete')
  })
})

describe('policyPatchText', () => {
  it('only adds dedicated verification to opted-in non-steward project runtimes', () => {
    const { cfg, root } = fixture()
    const variant = { kind: 'project' as const, admin: false, steward: false }
    expect(policyPatchText(cfg, variant)).not.toContain('tool-verify-host')
    expect(policyPatchText(cfg, variant)).not.toContain('cua-window')
    const project = testConfig(root, { HGW_DSH_REPO_ROOT: root, HGW_VERIFICATION_HOSTS: 'on' })
    expect(policyPatchText(project, variant)).toContain('verificationHosts: true')
    expect(policyPatchText(cfg, variant)).not.toContain('verificationHosts: true')
    expect(policyPatchText({ ...project, desktopId: 'desk' }, variant)).toContain('desktop: "desk"\n    verificationHosts: true')
    expect(policyPatchText(project, variant)).toContain("name: '@deepseek-ai/dsh-experimental-tool-verify-host'")
    expect(policyPatchText(project, { ...variant, kind: 'user' })).not.toContain('tool-verify-host')
    expect(policyPatchText(project, { ...variant, steward: true })).not.toContain('tool-verify-host')
    expect(() => testConfig(root, { HGW_VERIFICATION_HOSTS: 'maybe' })).toThrow(/HGW_VERIFICATION_HOSTS/)
  })

  it('pins the optional native driver separately, requires a managed desktop and does not default to preview', () => {
    const { root } = fixture()
    const env = {
      HGW_DSH_REPO_ROOT: root,
      HGW_CUA_WINDOW: JSON.stringify({ helperPath: join(root, 'desktop-helper'), helperSha256: 'a'.repeat(64),
        applications: [{ alias: 'demo', selector: 'Demo', identity: 'b'.repeat(64) }] }),
    }
    expect(() => testConfig(root, env)).toThrow(/HGW_DESKTOP_ID/)
    const configured = { ...env, HGW_DESKTOP_ID: 'display' }
    expect(() => testConfig(root, { ...configured, HGW_DESKTOP_DRIVER_COMMAND: 'old' })).toThrow(/exclusive/)
    expect(() => testConfig(root, { ...configured, HGW_CUA_WINDOW: '{}' })).toThrow(/HGW_CUA_WINDOW/)
    const cfg = testConfig(root, configured)
    const patch = policyPatchText(cfg, { kind: 'project', admin: false, steward: false })
    expect(cfg.desktopDriverPackage).toBe(join(root, 'packages/experimental/cua-window'))
    expect(patch).toContain('@deepseek-ai/dsh-experimental-cua-window')
    expect(patch).not.toContain('cua-driver-mcp')
    expect(patch).toContain('"preview":false')
  })

  it('passes the idle release and an explicitly enabled preview to the MCP desktop driver', () => {
    const { root } = fixture()
    const variant = { kind: 'project' as const, admin: false, steward: false }
    const env = { HGW_DSH_REPO_ROOT: root, HGW_DESKTOP_ID: 'display' }
    const patch = policyPatchText(testConfig(root, env), variant)
    expect(patch).toContain('    desktop: "display"\n    desktopIdleMs: 1800000')
    expect(patch).not.toContain('preview:')
    const enabled = policyPatchText(testConfig(root, { ...env, HGW_DESKTOP_PREVIEW: 'on', HGW_DESKTOP_IDLE_TTL_MS: '60000' }), variant)
    expect(enabled).toContain('desktopIdleMs: 60000')
    expect(enabled).toContain('      config:\n        preview: true')
    expect(() => testConfig(root, { ...env, HGW_DESKTOP_PREVIEW: 'yes' })).toThrow(/HGW_DESKTOP_PREVIEW/)
    expect(() => testConfig(root, { ...env, HGW_DESKTOP_IDLE_TTL_MS: '0' })).toThrow(/HGW_DESKTOP_IDLE_TTL_MS/)
  })

  it('projects the first-page limit through the managed Connection plugin', () => {
    const { cfg } = fixture()
    const variant = { admin: false, kind: 'user', steward: false } as const
    expect(policyPatchText(cfg, variant)).not.toContain('preparedHistoryMessages:')
    expect(policyPatchText({ ...cfg, runtimePreparedHistoryMessages: 2 }, variant))
      .toContain('    preparedHistoryMessages: 2\n    recovery:')
  })
  it('disables only VNC and its stream without exposing private state or changing desktop metadata', () => {
    const { cfg } = fixture()
    const variant = { admin: false, kind: 'user', steward: false } as const
    const enabled = policyPatchText(cfg, variant)
    const disabled = policyPatchText({ ...cfg, remoteDesktopEnabled: false }, variant)
    expect(enabled).toContain(`grantsFile: ${JSON.stringify(join(cfg.remoteDesktopDir, 'grants.jsonl'))}`)
    expect(enabled).not.toContain('- id: remote-desktop-vnc\n  disabled: true')
    expect(disabled).toContain('- id: remote-desktop-vnc\n  disabled: true\n- id: remote-desktop-stream\n  disabled: true')
    expect(disabled).not.toContain(cfg.remoteDesktopDir)
    expect(disabled).not.toContain('- id: remote-desktop-controller')
    expect(disabled).toContain("name: '@deepseek-ai/dsh-gateway-execution/desktop-availability'")
    const enabledStamp = computeLaunchStamps(cfg, '', INSTANCE_PROFILE).stampFor(variant)
    expect(computeLaunchStamps({ ...cfg, remoteDesktopEnabled: true }, '', INSTANCE_PROFILE).stampFor(variant)).toBe(enabledStamp)
    expect(computeLaunchStamps({ ...cfg, remoteDesktopEnabled: false }, '', INSTANCE_PROFILE).stampFor(variant)).not.toBe(enabledStamp)
  })

  it('embeds the administrator guard patch only for admin variants', () => {
    const { cfg } = fixture()
    const member = policyPatchText(cfg, { admin: false, kind: 'user', steward: false })
    const admin = policyPatchText(cfg, { admin: true, kind: 'user', steward: false })
    expect(member).not.toContain('id: permission')
    expect(admin).toContain('id: permission')
  })

  it('keeps recovery mounted in standard projects when new handoff registration is paused', () => {
    const { cfg } = fixture()
    const variant = { admin: false, kind: 'project', steward: false } as const
    const name = '@deepseek-ai/dsh-project-questions-gateway'
    expect(policyPatchText(cfg, variant)).toContain('acceptNewQuestions: true')
    const paused = policyPatchText({ ...cfg, projectQuestionsEnabled: false }, variant)
    expect(paused).toContain(name)
    expect(paused).toContain('acceptNewQuestions: false')
    expect(policyPatchText(cfg, { ...variant, kind: 'user' })).not.toContain(name)
    expect(policyPatchText(cfg, { ...variant, steward: true })).not.toContain(name)
    expect(() => testConfig(cfg.stateRoot, { HGW_PROJECT_QUESTIONS: 'maybe' })).toThrow('HGW_PROJECT_QUESTIONS')
  })

  it('embeds the steward tools patch only for steward variants', () => {
    const { cfg } = fixture()
    const standard = policyPatchText(cfg, { admin: false, kind: 'project', steward: false })
    const steward = policyPatchText(cfg, { admin: false, kind: 'project', steward: true })
    expect(standard).not.toContain("name: '@deepseek-ai/dsh-steward-tools'")
    expect(standard).toContain('collaboration-gateway')
    expect(steward).toContain('collaboration-gateway')
  })
})
