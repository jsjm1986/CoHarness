import { GatewayInputError } from './input-error.ts'
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import type { GatewayConfig } from './config.ts'

const MAX_DIRECTORY_ENTRIES = 1_000
// On macOS only native realpath returns the stored spelling for a case-insensitive alias.
const directoryRealpath = process.platform === 'darwin' ? realpathSync.native : realpathSync
const OMITTED_DIRECTORY_ENTRY_ERRORS = new Set([
  'EACCES',
  'ELOOP',
  'ENOENT',
  'ENOTDIR',
  'EPERM',
  'ESTALE',
])
const PROJECT_PATH_POLICY_ERRORS = new Set([
  'project-path-outside-root',
  'project-path-reserved',
])

/** One navigable directory returned by the administrator host browser. */
export interface ProjectDirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

/** One breadcrumb in the administrator host directory browser. */
export interface ProjectDirectoryCrumb {
  name: string
  path: string | null
}

/** One bounded directory listing visible only through the administrator API. */
export interface ProjectDirectoryListing {
  path: string | null
  scope: 'filesystem' | 'configured-roots'
  crumbs: ProjectDirectoryCrumb[]
  entries: ProjectDirectoryEntry[]
  selectable: boolean
  truncated: boolean
}

function isCodedError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof (error as { code: unknown }).code === 'string'
}

function containedBy(root: string, candidate: string): boolean {
  const nested = relative(root, candidate)
  return nested === '' || (!nested.startsWith(`..${sep}`) && nested !== '..' && !isAbsolute(nested))
}

function pathsOverlap(left: string, right: string): boolean {
  return containedBy(left, right) || containedBy(right, left)
}

function canonicalIfPresent(path: string): string {
  const absolute = resolve(path)
  try {
    return directoryRealpath(absolute)
  } catch (error) {
    if (isCodedError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return absolute
    throw error
  }
}

// Managed directories may not exist at startup. Resolve aliases in the existing prefix.
function allocationLocation(path: string): string {
  const absolute = resolve(path)
  let prefix = absolute
  for (;;) {
    try {
      return resolve(directoryRealpath(prefix), relative(prefix, absolute))
    } catch (error) {
      if (!isCodedError(error) || error.code !== 'ENOENT' || prefix === dirname(prefix)) throw error
      prefix = dirname(prefix)
    }
  }
}

function reservationTarget(path: string): string {
  const target = directoryRealpath(path)
  if (target === parse(target).root || !statSync(target).isDirectory()) throw new Error('Invalid reservation target')
  accessSync(target, constants.R_OK | constants.X_OK)
  return target
}

/**
 * Keep each declared alias so that changing one cannot silently remove a reservation.
 * @param paths - absolute paths from HGW_PROJECT_RESERVED_ROOTS, in declaration order.
 * @param source - implicit Git checkout exclusion, or empty to omit it.
 * @param allocatedRoots - Steward and managed project locations that must remain usable.
 * @param browseRoots - systemd navigation roots, each of which must remain browsable.
 * @returns declarations and their pinned targets, with lazy resolution for a Git-only source.
 */
export function resolveProjectReservations(
  paths: readonly string[], source: string, allocatedRoots: readonly string[], browseRoots: readonly string[],
): ReadonlyMap<string, string | undefined> {
  const reservations = new Map<string, string | undefined>()
  if (source !== '') reservations.set(source, undefined)
  if (paths.length === 0) return reservations
  const allocated = allocatedRoots.map(allocationLocation)
  const browsable = browseRoots.map(allocationLocation)
  for (const [index, path] of paths.entries()) {
    const key = `HGW_PROJECT_RESERVED_ROOTS[${index}]`
    let target: string
    try {
      target = reservationTarget(path)
    } catch (error) {
      throw new Error(`${key} must resolve to an accessible directory below the filesystem root`, { cause: error })
    }
    if (allocated.some(root => pathsOverlap(root, target)) || allocatedRoots.some(root => pathsOverlap(root, path))) {
      throw new Error(`${key} overlaps a Steward or managed project root`)
    }
    if (browsable.some(root => containedBy(target, root)) || browseRoots.some(root => containedBy(path, root))) {
      throw new Error(`${key} covers an entire HGW_PROJECT_PATH_ROOTS directory`)
    }
    reservations.set(path, target)
  }
  return reservations
}

function reservedPaths(cfg: GatewayConfig, operation: 'import' | 'browse' | 'virtual-root'): string[] {
  const unavailable = operation === 'import' ? 'project-path-inaccessible' : 'project-directory-path-inaccessible'
  const roots = new Set<string>()
  for (const [path, expected] of cfg.projectReservedRoots) {
    if (expected === undefined) {
      // The navigation-only systemd root list does not require the optional Git checkout.
      if (operation !== 'virtual-root') roots.add(canonicalIfPresent(path))
      continue
    }
    let current: string
    try {
      current = reservationTarget(path)
    } catch (error) {
      throw new GatewayInputError(unavailable, { cause: error })
    }
    if (current !== expected) throw new GatewayInputError(unavailable)
    roots.add(current)
  }
  return [...roots]
}

function rethrowDirectoryFailure(error: unknown): never {
  if (isCodedError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
    throw new GatewayInputError('project-directory-path-not-found', { cause: error })
  }
  if (isCodedError(error) && (error.code === 'EACCES' || error.code === 'EPERM')) {
    throw new GatewayInputError('project-directory-path-inaccessible', { cause: error })
  }
  throw error
}

function resolveBrowsableDirectory(path: string): string {
  if (!isAbsolute(path)) throw new GatewayInputError('project-directory-path-not-absolute')
  let canonical: string
  try {
    canonical = directoryRealpath(path)
  } catch (error) {
    rethrowDirectoryFailure(error)
  }
  try {
    if (!statSync(canonical).isDirectory()) throw new GatewayInputError('project-directory-path-not-directory')
  } catch (error) {
    if (error instanceof Error && error.message === 'project-directory-path-not-directory') throw error
    rethrowDirectoryFailure(error)
  }
  return canonical
}

function configuredRoots(cfg: GatewayConfig): string[] {
  return cfg.projectPathRoots.map(canonicalIfPresent)
}

function blockedDirectoryRoots(cfg: GatewayConfig, reservations: readonly string[], allowances?: {
  userProjects?: boolean; stateParent?: string | undefined; steward?: boolean
}): string[] {
  const stateRoots = [cfg.stateRoot, dirname(cfg.organizationModelCredentialKeyFile), dirname(cfg.webhookSecretKeyFile)]
    .map(canonicalIfPresent)
    .filter(path => path !== allowances?.stateParent)
  const roots = [
    cfg.usersRoot,
    cfg.backupDir,
    cfg.tunnelStateDir,
    cfg.projectRuntimesRoot,
    allowances?.userProjects === true ? undefined : cfg.userProjectsRoot,
    cfg.principalKeyDir,
    cfg.runtimeCredentialDir,
    cfg.bootstrapAdminPasswordFile,
    cfg.tunnelCredentialKeyFile,
    cfg.organizationModelCredentialKeyFile,
    cfg.webhookSecretKeyFile,
    cfg.databaseUrlFile,
    cfg.nodeConfigFile,
    cfg.managedDataApprovalFile,
    cfg.projectNameKeyFile,
    cfg.nodeContent?.databaseUrlFile,
    cfg.nodeContent?.dataDirectory,
    cfg.gatewayDir,
    cfg.dshRepoRoot,
    allowances?.steward === true ? undefined : cfg.steward.root,
    cfg.steward.readerDatabaseUrlFile,
    cfg.steward.toolsPackage,
    cfg.desktopId === undefined ? undefined : cfg.desktopDriverPackage,
    cfg.verificationPackage,
    cfg.modelGovernancePackage,
    cfg.guardPatch === '' ? undefined : dirname(cfg.guardPatch),
    cfg.defaultEnvFile === '' ? undefined : dirname(cfg.defaultEnvFile),
  ].filter((path): path is string => path !== undefined)
  return [...new Set([...stateRoots, ...roots.map(canonicalIfPresent), ...reservations])]
}

function blockedForBrowsing(canonical: string, blockedRoots: readonly string[]): boolean {
  return blockedRoots.some(blocked => containedBy(blocked, canonical))
}

function selectableImportPath(
  cfg: GatewayConfig,
  canonical: string,
  blockedPaths: readonly string[],
  reservations: readonly string[],
): boolean {
  try {
    checkImportPath(cfg, canonical, {}, reservations)
  } catch (error) {
    if (error instanceof Error && PROJECT_PATH_POLICY_ERRORS.has(error.message)) return false
    throw error
  }
  return blockedPaths.every(blocked => !pathsOverlap(canonical, blocked))
}

function omittedDirectoryEntryFailure(error: unknown): boolean {
  return isCodedError(error) && OMITTED_DIRECTORY_ENTRY_ERRORS.has(error.code)
}

function localCrumbs(path: string): ProjectDirectoryCrumb[] {
  const root = parse(path).root
  const crumbs: ProjectDirectoryCrumb[] = [{ name: root, path: root }]
  const nested = relative(root, path)
  if (nested === '') return crumbs
  let current = root
  for (const part of nested.split(sep)) {
    current = join(current, part)
    crumbs.push({ name: part, path: current })
  }
  return crumbs
}

function configuredCrumbs(path: string, root: string): ProjectDirectoryCrumb[] {
  const crumbs: ProjectDirectoryCrumb[] = [
    { name: '可用目录', path: null },
    { name: root, path: root },
  ]
  const nested = relative(root, path)
  if (nested === '') return crumbs
  let current = root
  for (const part of nested.split(sep)) {
    current = join(current, part)
    crumbs.push({ name: part, path: current })
  }
  return crumbs
}

function readEntries(
  current: string,
  configuredRoot: string | undefined,
  blockedRoots: readonly string[],
): { entries: ProjectDirectoryEntry[]; truncated: boolean } {
  let names: string[]
  try {
    names = readdirSync(current, { withFileTypes: true }).map(entry => entry.name)
  } catch (error) {
    rethrowDirectoryFailure(error)
  }
  names.sort((left, right) => left.localeCompare(right, 'zh-CN', { numeric: true, sensitivity: 'base' }))

  const entries: ProjectDirectoryEntry[] = []
  const seen = new Set<string>()
  let truncated = false
  for (const name of names) {
    const candidate = join(current, name)
    let canonical: string
    try {
      canonical = directoryRealpath(candidate)
      if (!statSync(canonical).isDirectory()) continue
    } catch (error) {
      if (omittedDirectoryEntryFailure(error)) continue
      throw error
    }
    if (canonical === current || containedBy(canonical, current)) continue
    if (configuredRoot !== undefined && !containedBy(configuredRoot, canonical)) continue
    if (blockedForBrowsing(canonical, blockedRoots) || seen.has(canonical)) continue
    seen.add(canonical)
    if (entries.length === MAX_DIRECTORY_ENTRIES) {
      truncated = true
      break
    }
    entries.push({ name, path: canonical, hidden: name.startsWith('.') })
  }
  return { entries, truncated }
}

interface ImportOptions {
  allowUserProjectsRoot?: boolean
  assignedSteward?: boolean
}

/**
 * Reject project paths overlapping Gateway data or configured project reservations.
 * @param cfg - Gateway filesystem and launcher configuration
 * @param canonical - existing canonical directory selected for the project
 * @param options - allow an assigned managed user project or the exact provisioned Steward workspace.
 */
export function assertProjectImportPathAllowed(
  cfg: GatewayConfig,
  canonical: string,
  options: ImportOptions = {},
): void {
  // Import callers can supply a path canonicalized by Node's JavaScript realpath.
  checkImportPath(cfg, process.platform === 'darwin' ? canonicalIfPresent(canonical) : canonical, options)
}

function checkImportPath(
  cfg: GatewayConfig, canonical: string, options: ImportOptions, reservations?: readonly string[],
): void {
  if (cfg.launcher === 'systemd' && !configuredRoots(cfg).some(root => {
    return canonical !== root && containedBy(root, canonical)
  })) {
    throw new GatewayInputError('project-path-outside-root')
  }

  const projectsRoot = canonicalIfPresent(cfg.projectsRoot)
  if (containedBy(canonical, projectsRoot)) throw new GatewayInputError('project-path-reserved')

  const userProjectsRoot = canonicalIfPresent(cfg.userProjectsRoot)
  const userRootAllowed = options.allowUserProjectsRoot === true
    && canonical !== userProjectsRoot
    && containedBy(userProjectsRoot, canonical)
  if (!userRootAllowed && pathsOverlap(canonical, userProjectsRoot)) {
    throw new GatewayInputError('project-path-reserved')
  }

  const stateRoot = canonicalIfPresent(cfg.stateRoot)
  const assignedSteward = options.assignedSteward === true
    && canonical === canonicalIfPresent(cfg.steward.workspacePath)
  const blocked = blockedDirectoryRoots(cfg, reservations ?? reservedPaths(cfg, 'import'), {
    userProjects: userRootAllowed,
    stateParent: userRootAllowed && containedBy(stateRoot, userProjectsRoot) ? stateRoot : undefined,
    steward: assignedSteward,
  })
  for (const reserved of blocked) {
    if (pathsOverlap(canonical, reserved)) throw new GatewayInputError('project-path-reserved')
  }
}

/**
 * List one host-directory level for the administrator project creation dialog.
 * @param cfg - Gateway filesystem and launcher configuration
 * @param requestedPath - absolute directory path, or omitted for the scope root
 * @param blockedPaths - canonical user homes and registered project directories omitted from navigation
 * @returns bounded, sorted directory entries and breadcrumb state
 */
export function listProjectDirectories(
  cfg: GatewayConfig,
  requestedPath: string | undefined,
  blockedPaths: readonly string[] = [],
): ProjectDirectoryListing {
  const scope = cfg.launcher === 'systemd' ? 'configured-roots' : 'filesystem'
  const roots = [...new Set(configuredRoots(cfg))]
  const virtualRoot = scope === 'configured-roots' && requestedPath === undefined
  const reservations = reservedPaths(cfg, virtualRoot ? 'virtual-root' : 'browse')
  if (virtualRoot) {
    const entries = roots.filter(root => !blockedForBrowsing(root, reservations)).map(root => ({
      name: basename(root) || root,
      path: resolveBrowsableDirectory(root),
      hidden: basename(root).startsWith('.'),
    })).sort((left, right) => left.path.localeCompare(right.path))
    return {
      path: null,
      scope,
      crumbs: [{ name: '可用目录', path: null }],
      entries: entries.slice(0, MAX_DIRECTORY_ENTRIES),
      selectable: false,
      truncated: entries.length > MAX_DIRECTORY_ENTRIES,
    }
  }

  const canonicalBlockedPaths = [...new Set(blockedPaths.map(canonicalIfPresent))]
  const browsingBlockedRoots = [
    ...new Set([...blockedDirectoryRoots(cfg, reservations), ...canonicalBlockedPaths]),
  ]
  const current = resolveBrowsableDirectory(requestedPath ?? parse(resolve('/')).root)
  const configuredRoot = scope === 'configured-roots'
    ? roots.find(root => containedBy(root, current))
    : undefined
  if (scope === 'configured-roots' && configuredRoot === undefined) {
    throw new GatewayInputError('project-directory-path-outside-root')
  }
  if (blockedForBrowsing(current, browsingBlockedRoots)) {
    throw new GatewayInputError('project-directory-path-reserved')
  }
  const { entries, truncated } = readEntries(current, configuredRoot, browsingBlockedRoots)
  return {
    path: current,
    scope,
    crumbs: configuredRoot === undefined ? localCrumbs(current) : configuredCrumbs(current, configuredRoot),
    entries,
    selectable: current !== configuredRoot && selectableImportPath(cfg, current, canonicalBlockedPaths, reservations),
    truncated,
  }
}
