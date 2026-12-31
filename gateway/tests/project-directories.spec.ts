import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { testConfig } from './test-config.ts'
import { validateProjectRuntimePath } from '../src/instances.ts'
import {
  assertProjectImportPathAllowed,
  listProjectDirectories,
} from '../src/project-directories.ts'

function localFixture() {
  const root = mkdtempSync(join(tmpdir(), 'hgw-directories-'))
  const browse = join(root, 'browse')
  const gatewayData = join(root, 'gateway-data')
  const usersRoot = join(root, 'users')
  const projectRuntimesRoot = join(root, 'project-runtimes')
  const projectsRoot = join(root, 'projects', 'admin')
  const userProjectsRoot = join(root, 'projects', 'user-projects')
  const gatewayDir = join(root, 'gateway-code')
  const dshRepoRoot = join(root, 'release-code')
  mkdirSync(browse, { recursive: true })
  for (const path of [usersRoot, projectRuntimesRoot, projectsRoot, userProjectsRoot, gatewayDir, dshRepoRoot]) {
    mkdirSync(path, { recursive: true })
  }
  const cfg = testConfig(root, {
    HGW_USERS_ROOT: usersRoot,
    HGW_STATE_ROOT: gatewayData,
    HGW_PROJECT_RUNTIMES_ROOT: projectRuntimesRoot,
    HGW_PROJECTS_ROOT: projectsRoot,
    HGW_USER_PROJECTS_ROOT: userProjectsRoot,
    HGW_GATEWAY_DIR: gatewayDir,
    HGW_DSH_REPO_ROOT: dshRepoRoot,
    HGW_GUARD_PATCH: 'off',
    HGW_MODEL_GOVERNANCE_PACKAGE: join(root, 'model-governance'),
  })
  return { root, browse, cfg, usersRoot }
}

function stewardDirectories() {
  const root = mkdtempSync(join(tmpdir(), 'hgw-steward-paths-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const imports = join(root, 'imports')
  const parent = join(imports, 'team')
  const source = join(parent, 'checkout')
  const child = join(source, 'gateway')
  const sibling = join(parent, 'checkout-copy')
  const alias = join(parent, 'alias')
  mkdirSync(child, { recursive: true })
  mkdirSync(sibling)
  symlinkSync(source, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const env = {
    HGW_STEWARD: 'on', HGW_STEWARD_ROOT: join(root, 'steward'),
    HGW_PROJECT_PATH_ROOTS: imports, HGW_DSH_REPO_ROOT: join(root, 'release'),
  }
  return { root, imports, parent, source, child, sibling, alias, env }
}

describe('explicit project reservations', () => {
  it.each(['on', 'off'])('reserves the source without Git or a read grant with Steward %s', enabled => {
    const { root, parent, source, child, alias, sibling, env } = stewardDirectories()
    const cfg = testConfig(root, {
      ...env, HGW_STEWARD: enabled, HGW_PROJECT_RESERVED_ROOTS: JSON.stringify([alias]),
    })
    expect(cfg.steward.sourcePath).toBe('')
    expect(cfg.steward.readRoots).toEqual([])
    const listing = listProjectDirectories(cfg, parent)
    expect(listing.selectable).toBe(false)
    expect(listing.entries.map(entry => entry.path)).toEqual([realpathSync(sibling)])
    for (const path of [source, child, alias]) {
      expect(() => listProjectDirectories(cfg, path)).toThrow('project-directory-path-reserved')
    }
    for (const path of [parent, source, child]) {
      expect(() => assertProjectImportPathAllowed(cfg, realpathSync(path))).toThrow('project-path-reserved')
    }
    expect(listProjectDirectories(cfg, sibling).selectable).toBe(true)
    expect(validateProjectRuntimePath(cfg, source)).toBe(realpathSync(source))
  })

  it('matches the host directory spelling without merging distinct case-sensitive projects', () => {
    const { root, parent, source, env } = stewardDirectories()
    const variant = join(parent, 'CHECKOUT')
    const sameDirectory = existsSync(variant)
    if (!sameDirectory) mkdirSync(variant)
    for (const settings of [{ HGW_STEWARD_SOURCE: source }, { HGW_PROJECT_RESERVED_ROOTS: JSON.stringify([source]) }]) {
      const cfg = testConfig(root, { ...env, ...settings })
      const submit = () => assertProjectImportPathAllowed(cfg, realpathSync(variant))
      if (sameDirectory) {
        expect(() => listProjectDirectories(cfg, variant)).toThrow('project-directory-path-reserved')
        expect(submit).toThrow('project-path-reserved')
      } else {
        expect(listProjectDirectories(cfg, variant).selectable).toBe(true)
        expect(submit).not.toThrow()
      }
    }
  })

  it('reserves the union of the Git source and explicit roots without widening the Steward exception', () => {
    const { root, source, sibling, env } = stewardDirectories()
    const cfg = testConfig(root, {
      ...env, HGW_STEWARD_SOURCE: source, HGW_PROJECT_RESERVED_ROOTS: JSON.stringify([sibling]),
    })
    mkdirSync(cfg.steward.workspacePath, { recursive: true })
    const assigned = { assignedSteward: true }
    for (const path of [source, sibling, cfg.steward.root]) {
      expect(() => assertProjectImportPathAllowed(cfg, realpathSync(path), assigned)).toThrow('project-path-reserved')
    }
    const workspace = realpathSync(cfg.steward.workspacePath)
    expect(() => assertProjectImportPathAllowed(cfg, workspace)).toThrow('project-path-reserved')
    expect(() => assertProjectImportPathAllowed(cfg, workspace, assigned)).not.toThrow()
    expect(cfg.steward.sourcePath).toBe(source)
  })

  it('rejects overlapping allocation roots and whole systemd browse roots, including aliases', () => {
    const { root, source, alias, child, env } = stewardDirectories()
    const settings = { ...env, HGW_PROJECT_RESERVED_ROOTS: JSON.stringify([alias]) }
    for (const key of ['HGW_PROJECTS_ROOT', 'HGW_USER_PROJECTS_ROOT', 'HGW_STEWARD_ROOT']) {
      for (const path of [source, child, join(source, 'uncreated')]) {
        expect(() => testConfig(root, { ...settings, [key]: path })).toThrow('HGW_PROJECT_RESERVED_ROOTS[0]')
      }
    }
    const systemd = { ...settings, HGW_LAUNCHER: 'systemd' }
    for (const path of [source, child]) {
      expect(() => testConfig(root, { ...systemd, HGW_PROJECT_PATH_ROOTS: [join(root, 'other'), path].join(',') }))
        .toThrow('HGW_PROJECT_RESERVED_ROOTS[0]')
    }
  })

  it('refuses a Steward workspace that resolves inside a reservation before directory preparation', () => {
    const { root, source, env } = stewardDirectories()
    mkdirSync(env.HGW_STEWARD_ROOT)
    const workspace = join(env.HGW_STEWARD_ROOT, 'workspace')
    symlinkSync(source, workspace, process.platform === 'win32' ? 'junction' : 'dir')
    for (const path of [workspace, join(workspace, 'uncreated')]) {
      expect(() => testConfig(root, {
        ...env, HGW_STEWARD_WORKSPACE: path, HGW_PROJECT_RESERVED_ROOTS: JSON.stringify([source]),
      })).toThrow('HGW_PROJECT_RESERVED_ROOTS[0]')
    }
  })

  it('retains the navigation-only systemd root list and outside-root errors for Git-only sources', () => {
    const { root, imports, env } = stewardDirectories()
    const settings = { ...env, HGW_LAUNCHER: 'systemd' }
    mkdirSync(env.HGW_STEWARD_ROOT)
    const cfg = testConfig(root, { ...settings, HGW_STEWARD_SOURCE: imports })
    expect(listProjectDirectories(cfg, undefined).entries.map(entry => entry.path)).toContain(realpathSync(imports))
    expect(() => listProjectDirectories(cfg, imports)).toThrow('project-directory-path-reserved')
    const loop = join(root, 'loop')
    symlinkSync(loop, loop, process.platform === 'win32' ? 'junction' : 'dir')
    const broken = testConfig(root, { ...settings, HGW_STEWARD_SOURCE: loop })
    expect(() => assertProjectImportPathAllowed(broken, realpathSync(root))).toThrow('project-path-outside-root')
  })

  // POSIX mode bits cannot revoke access for root or Windows callers.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('fails closed if a reservation loses access', () => {
    const { root, source, sibling, env } = stewardDirectories()
    const settings = { ...env, HGW_PROJECT_RESERVED_ROOTS: JSON.stringify([source]) }
    const cfg = testConfig(root, settings)
    chmodSync(source, 0)
    try {
      expect(() => testConfig(root, settings)).toThrow('HGW_PROJECT_RESERVED_ROOTS[0]')
      expect(() => listProjectDirectories(cfg, sibling)).toThrow('project-directory-path-inaccessible')
      expect(() => assertProjectImportPathAllowed(cfg, realpathSync(sibling))).toThrow('project-path-inaccessible')
    } finally { chmodSync(source, 0o700) }
    expect(listProjectDirectories(cfg, sibling).selectable).toBe(true)
  })

  it('rechecks explicit roots for systemd navigation, imports and launches after an alias changes', () => {
    const { root, source, imports, sibling, alias, env } = stewardDirectories()
    const cfg = testConfig(root, {
      ...env, HGW_LAUNCHER: 'systemd', HGW_STEWARD_SOURCE: source,
      HGW_PROJECT_RESERVED_ROOTS: JSON.stringify([source, alias, source]),
    })
    mkdirSync(cfg.steward.workspacePath, { recursive: true })
    expect(listProjectDirectories(cfg, undefined).entries.map(entry => entry.path)).toContain(realpathSync(imports))
    expect(() => validateProjectRuntimePath(cfg, source)).toThrow('project-path-reserved')
    expect(validateProjectRuntimePath(cfg, sibling)).toBe(realpathSync(sibling))
    const unavailable = () => {
      expect(() => listProjectDirectories(cfg, undefined)).toThrow('project-directory-path-inaccessible')
      expect(() => listProjectDirectories(cfg, sibling)).toThrow('project-directory-path-inaccessible')
      expect(() => assertProjectImportPathAllowed(cfg, realpathSync(sibling))).toThrow('project-path-inaccessible')
      expect(() => validateProjectRuntimePath(cfg, sibling)).toThrow('project-path-inaccessible')
    }
    unlinkSync(alias)
    unavailable()
    symlinkSync(sibling, alias, process.platform === 'win32' ? 'junction' : 'dir')
    unavailable()
  })
})

describe('administrator project directory browser', () => {
  it.each(['on', 'off'])('reserves the Git source for imports with Steward %s', enabled => {
    const { root, parent, source, child, sibling, alias, env } = stewardDirectories()
    const cfg = testConfig(root, { ...env, HGW_STEWARD: enabled, HGW_STEWARD_SOURCE: source })
    const listing = listProjectDirectories(cfg, parent)
    expect(listing.selectable).toBe(false)
    expect(listing.entries.map(entry => entry.path)).toEqual([realpathSync(sibling)])
    expect(listProjectDirectories(cfg, sibling).selectable).toBe(true)
    expect(() => assertProjectImportPathAllowed(cfg, realpathSync(parent))).toThrow('project-path-reserved')
    for (const path of [source, child, alias]) {
      expect(() => listProjectDirectories(cfg, path)).toThrow('project-directory-path-reserved')
      expect(() => assertProjectImportPathAllowed(cfg, realpathSync(path))).toThrow('project-path-reserved')
    }
  })

  it('keeps an ordinary directory selectable with or without a Steward read grant', () => {
    const { root, source, parent, env } = stewardDirectories()
    for (const settings of [env, { ...env, HGW_STEWARD_READ_ROOTS: JSON.stringify([source]) }]) {
      const cfg = testConfig(root, settings)
      expect(listProjectDirectories(cfg, parent).selectable).toBe(true)
      expect(listProjectDirectories(cfg, source).selectable).toBe(true)
      expect(() => assertProjectImportPathAllowed(cfg, realpathSync(source))).not.toThrow()
    }
  })

  it('rechecks the Steward source on systemd launches while retaining local checkout projects', () => {
    const { root, imports, source, sibling, alias, env } = stewardDirectories()
    const settings = { ...env, HGW_STEWARD_SOURCE: source }
    const local = testConfig(root, settings)
    const systemd = testConfig(root, { ...settings, HGW_LAUNCHER: 'systemd' })
    mkdirSync(systemd.steward.workspacePath, { recursive: true })
    const roots = listProjectDirectories(systemd, undefined)
    expect(roots.entries.map(entry => entry.path)).toContain(realpathSync(imports))
    expect(validateProjectRuntimePath(local, source)).toBe(realpathSync(source))
    expect(() => validateProjectRuntimePath(systemd, source)).toThrow('project-path-reserved')
    for (const cfg of [local, systemd]) {
      expect(validateProjectRuntimePath(cfg, sibling)).toBe(realpathSync(sibling))
      expect(() => validateProjectRuntimePath(cfg, alias)).toThrow('project-runtime-path-changed')
    }
  })

  it('revalidates user-managed runtime directories using their stored creation source', () => {
    const { root, cfg, browse } = localFixture()
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    cfg.launcher = 'systemd'
    cfg.projectPathRoots = [realpathSync(join(cfg.userProjectsRoot, '..'))]
    const project = join(cfg.userProjectsRoot, 'collaboration')
    mkdirSync(project)
    expect(validateProjectRuntimePath(cfg, project, 'user')).toBe(realpathSync(project))
    expect(() => validateProjectRuntimePath(cfg, project, 'admin')).toThrow('project-path-reserved')
    expect(() => validateProjectRuntimePath(cfg, cfg.userProjectsRoot, 'user')).toThrow('project-path-reserved')
    expect(() => validateProjectRuntimePath(cfg, browse, 'user')).toThrow('project-path-outside-root')
    const replaced = join(cfg.userProjectsRoot, 'redirected')
    symlinkSync(project, replaced)
    expect(() => validateProjectRuntimePath(cfg, replaced, 'user')).toThrow('project-runtime-path-changed')
  })

  it('lists one local host level, marks hidden folders, and omits files and reserved targets', () => {
    const { browse, cfg, usersRoot } = localFixture()
    mkdirSync(join(browse, 'Alpha'))
    mkdirSync(join(browse, 'Beta2'))
    mkdirSync(join(browse, 'Beta10'))
    mkdirSync(join(browse, '.hidden'))
    writeFileSync(join(browse, 'notes.txt'), 'not a directory')
    symlinkSync(usersRoot, join(browse, 'gateway-users'))
    symlinkSync('loop', join(browse, 'loop'))

    const listing = listProjectDirectories(cfg, browse)
    const canonicalBrowse = realpathSync(browse)

    expect(listing).toMatchObject({
      path: canonicalBrowse,
      scope: 'filesystem',
      selectable: true,
      truncated: false,
    })
    expect(listing.entries.filter(entry => !entry.hidden).map(entry => entry.name))
      .toEqual(['Alpha', 'Beta2', 'Beta10'])
    expect(listing.entries).toContainEqual({
      name: '.hidden', path: realpathSync(join(browse, '.hidden')), hidden: true,
    })
    expect(listing.entries.some(entry => entry.name === 'notes.txt')).toBe(false)
    expect(listing.entries.some(entry => entry.name === 'gateway-users')).toBe(false)
    expect(listing.entries.some(entry => entry.name === 'loop')).toBe(false)
    expect(listing.crumbs.at(-1)).toEqual({ name: 'browse', path: canonicalBrowse })
  })

  it('omits registered projects and bounds the response to 1,000 directories', () => {
    const { browse, cfg } = localFixture()
    const registered = join(browse, 'registered')
    mkdirSync(registered)
    for (let index = 0; index < 1_001; index += 1) {
      mkdirSync(join(browse, `folder-${String(index).padStart(4, '0')}`))
    }

    const listing = listProjectDirectories(cfg, browse, [registered])

    expect(listing.entries).toHaveLength(1_000)
    expect(listing.entries.some(entry => entry.path === registered)).toBe(false)
    expect(listing.truncated).toBe(true)
  })

  it('uses a virtual root for systemd and rejects symlinks that escape configured roots', () => {
    const root = mkdtempSync(join(tmpdir(), 'hgw-systemd-directories-'))
    const firstRoot = join(root, 'first')
    const secondRoot = join(root, 'second')
    const outside = join(root, 'outside')
    const team = join(firstRoot, 'team')
    for (const path of [firstRoot, secondRoot, outside, team]) mkdirSync(path, { recursive: true })
    symlinkSync(outside, join(firstRoot, 'escape'))
    const cfg = testConfig(root, {
      HGW_LAUNCHER: 'systemd',
      HGW_PROJECT_PATH_ROOTS: `${firstRoot},${secondRoot}`,
      HGW_PROJECTS_ROOT: join(firstRoot, 'admin'),
      HGW_USER_PROJECTS_ROOT: join(firstRoot, 'user-projects'),
      HGW_USERS_ROOT: join(root, 'users'),
      HGW_PROJECT_RUNTIMES_ROOT: join(root, 'project-runtimes'),
      HGW_GATEWAY_DIR: join(root, 'gateway'),
      HGW_DSH_REPO_ROOT: join(root, 'release'),
      HGW_GUARD_PATCH: 'off',
      HGW_MODEL_GOVERNANCE_PACKAGE: join(root, 'model-governance'),
    })

    expect(listProjectDirectories(cfg, undefined)).toMatchObject({
      path: null,
      scope: 'configured-roots',
      selectable: false,
      entries: [
        { name: 'first', path: realpathSync(firstRoot), hidden: false },
        { name: 'second', path: realpathSync(secondRoot), hidden: false },
      ],
    })
    const rootListing = listProjectDirectories(cfg, firstRoot)
    expect(rootListing.selectable).toBe(false)
    expect(rootListing.entries).toContainEqual({ name: 'team', path: realpathSync(team), hidden: false })
    expect(rootListing.entries.some(entry => entry.name === 'escape')).toBe(false)
    expect(listProjectDirectories(cfg, team).selectable).toBe(true)
    expect(() => listProjectDirectories(cfg, outside)).toThrow('project-directory-path-outside-root')
    expect(() => assertProjectImportPathAllowed(cfg, realpathSync(outside))).toThrow('project-path-outside-root')
  })

  it('bounds the systemd virtual root listing', () => {
    const root = mkdtempSync(join(tmpdir(), 'hgw-systemd-root-limit-'))
    const roots = Array.from({ length: 1_001 }, (_, index) => join(root, `root-${String(index).padStart(4, '0')}`))
    for (const path of roots) mkdirSync(path)
    const cfg = testConfig(root, {
      HGW_LAUNCHER: 'systemd',
      HGW_PROJECT_PATH_ROOTS: roots[0],
      HGW_PROJECTS_ROOT: join(roots[0]!, 'admin'),
      HGW_USER_PROJECTS_ROOT: join(roots[0]!, 'user-projects'),
      HGW_USERS_ROOT: join(root, 'users'),
      HGW_PROJECT_RUNTIMES_ROOT: join(root, 'project-runtimes'),
      HGW_GATEWAY_DIR: join(root, 'gateway'),
      HGW_DSH_REPO_ROOT: join(root, 'release'),
      HGW_GUARD_PATCH: 'off',
      HGW_MODEL_GOVERNANCE_PACKAGE: join(root, 'model-governance'),
    })
    cfg.projectPathRoots = roots

    const listing = listProjectDirectories(cfg, undefined)

    expect(listing.entries).toHaveLength(1_000)
    expect(listing.entries.at(-1)?.name).toBe('root-0999')
    expect(listing.truncated).toBe(true)
  })

  it('returns stable diagnostics for invalid and reserved browser paths', () => {
    const { root, browse, cfg, usersRoot } = localFixture()
    const file = join(root, 'file')
    writeFileSync(file, 'not a directory')

    expect(() => listProjectDirectories(cfg, 'relative')).toThrow('project-directory-path-not-absolute')
    expect(() => listProjectDirectories(cfg, join(root, 'missing'))).toThrow('project-directory-path-not-found')
    expect(() => listProjectDirectories(cfg, file)).toThrow('project-directory-path-not-directory')
    expect(() => listProjectDirectories(cfg, usersRoot)).toThrow('project-directory-path-reserved')
    expect(() => assertProjectImportPathAllowed(cfg, realpathSync(browse))).not.toThrow()
    expect(() => assertProjectImportPathAllowed(cfg, realpathSync(usersRoot))).toThrow('project-path-reserved')
  })

  it('protects isolated state, backups, and maintenance paths when their parent is browsable', () => {
    const { root, browse, cfg } = localFixture()
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    cfg.stateRoot = join(browse, 'state')
    cfg.backupDir = join(browse, 'backup')
    cfg.tunnelStateDir = join(browse, 'tunnel')
    cfg.steward.root = join(browse, 'maintenance')
    cfg.steward.workspacePath = join(cfg.steward.root, 'workspace')
    const regular = join(browse, 'project')
    for (const path of [cfg.stateRoot, cfg.backupDir, cfg.tunnelStateDir, cfg.steward.root]) {
      mkdirSync(join(path, 'data'), { recursive: true })
      expect(() => assertProjectImportPathAllowed(cfg, realpathSync(path))).toThrow('project-path-reserved')
      expect(() => assertProjectImportPathAllowed(cfg, realpathSync(join(path, 'data')))).toThrow('project-path-reserved')
    }
    mkdirSync(regular)
    mkdirSync(cfg.steward.workspacePath)
    expect(listProjectDirectories(cfg, browse).entries.map(entry => entry.name)).toEqual(['project'])
    expect(() => assertProjectImportPathAllowed(cfg, realpathSync(browse))).toThrow('project-path-reserved')
    cfg.launcher = 'systemd'
    cfg.projectPathRoots = [realpathSync(browse)]
    expect(validateProjectRuntimePath(cfg, cfg.steward.workspacePath, 'admin', 'steward')).toBe(realpathSync(cfg.steward.workspacePath))
    expect(() => validateProjectRuntimePath(cfg, cfg.steward.workspacePath)).toThrow('project-path-reserved')
    expect(() => validateProjectRuntimePath(cfg, join(cfg.steward.root, 'data'), 'admin', 'steward')).toThrow('project-path-reserved')
  })

  it('admits a user project beneath the state directory and still protects a dedicated backup location there', () => {
    const { root, cfg } = localFixture()
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    cfg.userProjectsRoot = join(cfg.stateRoot, 'user-projects')
    cfg.backupDir = join(cfg.userProjectsRoot, 'backup')
    const regular = join(cfg.userProjectsRoot, 'project')
    mkdirSync(regular, { recursive: true })
    mkdirSync(cfg.backupDir)
    expect(() => assertProjectImportPathAllowed(cfg, realpathSync(regular), { allowUserProjectsRoot: true })).not.toThrow()
    expect(() => assertProjectImportPathAllowed(cfg, realpathSync(cfg.backupDir), { allowUserProjectsRoot: true })).toThrow('project-path-reserved')
  })
})
