import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'

import { parseSessionFixtureName, sessionFixtureFiles } from '../packages/test-support/session-snapshot/src/session-files.ts'
import { ACP_ROOT, webRecordingInputs } from './web-recording-inputs.ts'
import { consumerReasons, verifyConsumerReferences } from './ci-consumer-relations.ts'
import { classifyCiPrProofs } from './ci-pr-proofs.ts'
import scopePolicy from './ci-scope-policy.json' with { type: 'json' }
import {
  exactScenarioFiles, expandPackageGroups, focusedScenarioFiles, loadWebTestPolicy, requiresAdminAssets, scanGoldenOwners,
  verifiedWebScenarioFiles, webGoldenDirectory, WEB_EXPECTED_ROOT, WEB_TESTS_ROOT, type WebTestPolicy,
} from './web-test-policy.ts'

/** The expensive pull-request CI lanes that a scope decision controls. */
export interface CiPrScope {
  readonly runExpensive: boolean
  readonly reason: 'action-only' | 'docs-only' | 'scoped' | 'python-only' | 'consumer-only' | 'full'
  readonly changedSourceFiles: readonly string[]
  readonly changedPackageFiles: readonly string[]
  readonly changedDocsOnly: boolean
  readonly coverageMode: 'skip' | 'scoped' | 'full'
  /**
   * Snapshot lane selection. `skip` runs nothing; `scoped` keeps the keyless
   * ACP/CLI snapshots with no browser work; `focused` adds the web browser
   * verification of {@link webGroups} or {@link webScenarios}; `full` adds the complete browser
   * inventory. The keyless consumer aggregate is identical under `scoped`,
   * `focused`, and `full` — only the dedicated web verification lane differs.
   */
  readonly snapshotMode: 'skip' | 'scoped' | 'focused' | 'full'
  /** Business groups for a focused component change; empty for exact scenario selection. */
  readonly webGroups: readonly string[]
  /** Exact scenario keys including all smoke scenarios; mutually exclusive with `webGroups`. */
  readonly webScenarios: readonly string[]
  /** Node runtime-compatibility smokes across the supported Node majors. */
  readonly compatMode: 'skip' | 'full'
  /** The Python SDK suite and the release-shaped runtime wheel. */
  readonly pythonMode: 'skip' | 'full'
  /** The Wine blocking gate and the native Windows gate inventory. */
  readonly windowsMode: 'skip' | 'full'
  /** The independent cloud Gateway project and its ACL/runtime API tests. */
  readonly gatewayMode: 'skip' | 'full'
  /** The independent Gateway administration UI project. */
  readonly adminUiMode: 'skip' | 'full'
  /** The Android shell debug build, lint, and unit-test lane; the emulator bridge stays manual-only. */
  readonly androidMode: 'skip' | 'full'
  /** Explicit consumer rules used to explain added lanes. */
  readonly consumerReasons: ReturnType<typeof consumerReasons>
}

/** The web browser verification tier for one changed path set. */
export interface WebVerificationPlan {
  readonly mode: 'skip' | 'focused' | 'full'
  /** Selected business groups; empty when a focused run names exact scenarios. */
  readonly groups: readonly string[]
  /** Exact scenario keys plus smoke scenarios; empty for group selection, skip, and full. */
  readonly scenarios: readonly string[]
}

const MAX_SCOPED_PACKAGES = 4

const FULL_WEB_VERIFICATION: WebVerificationPlan = { mode: 'full', groups: [], scenarios: [] }
const SKIP_WEB_VERIFICATION: WebVerificationPlan = { mode: 'skip', groups: [], scenarios: [] }

interface CiScopePolicy {
  readonly version: number
  readonly inertPrefixes: readonly string[]
  readonly fullRuntimePrefixes: readonly string[]
  readonly fullRuntimePackagePrefixes: readonly string[]
  readonly scopedPackageGroups: readonly string[]
  readonly modelInputPrefixes: readonly string[]
  readonly modelInputSuffixes: readonly string[]
  readonly gatewayPrefixes: readonly string[]
  readonly adminUiPrefix: string
}

const policy = scopePolicy as CiScopePolicy
if (policy.version !== 1) throw new Error(`ci-pr-scope: unsupported policy version ${String(policy.version)}`)

function scopedPackage(path: string): string | undefined {
  const match = /^packages\/([^/]+\/[^/]+)\/(?:src|tests)\//.exec(path)
  return match?.[1]
}

function isScopedPath(path: string): boolean {
  return /^packages\/[^/]+\/[^/]+\/(?:src|tests)\/[^*?{}\[\]]+\.(?:ts|tsx)$/.test(path)
}

/**
 * Browser-only scenario or committed web golden under `apps/web/tests/` that
 * `vitest.config.ts` (`test:coverage`, `windows-complete`, `node-compat`)
 * never discovers or executes. Excludes `.spec.{ts,tsx}` and shared `.ts`
 * helpers that unit specs can import.
 */
function isWebBrowserScenarioOrGoldenPath(
  path: string,
  webPolicy: WebTestPolicy,
  goldenOwners: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (!path.startsWith(WEB_TESTS_ROOT)) return false
  const relative = path.slice(WEB_TESTS_ROOT.length)
  if (relative.startsWith('snapshots/')) return true
  if (path.startsWith(WEB_EXPECTED_ROOT)) return Array.isArray(routeWebTestPath(path, webPolicy, goldenOwners))
  return Object.hasOwn(webPolicy.scenarios, relative)
}

/** Lockfile and build configuration, which every lane's inputs depend on. */
const DEPENDENCY_PATH = /(^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|tsconfig[^/]*\.json)$/

/**
 * Documentation records and agent notes, which no lane's inputs depend on.
 * Web expectations, snapshot trees and files named `*.expected.md` hold test data:
 * their `.md` extension must not read as documentation, or a golden-only diff
 * would skip every lane.
 */
function isInertPath(path: string): boolean {
  if (path.startsWith(WEB_EXPECTED_ROOT)) return false
  if (/(?:^|\/)snapshots\//.test(path) || /\.expected\.(?:md|jsonl?|txt|html)$/.test(path)) return false
  return policy.inertPrefixes.some(prefix => path.startsWith(prefix))
    || path.endsWith('.md')
    || path.endsWith('.mdx')
    || path.endsWith('.i18n.yaml')
}

/** Runtime seams whose changes can alter generated contracts, durable history, model requests, authorization, or process confinement. */
function isFullRuntimePath(path: string): boolean {
  return policy.fullRuntimePrefixes.some(prefix => path.startsWith(prefix))
    || policy.fullRuntimePackagePrefixes.some(prefix => path.startsWith(prefix))
}

function isKnownScopedPackagePath(path: string): boolean {
  const match = /^packages\/([^/]+)\//.exec(path)
  const group = match?.[1]
  return group !== undefined && policy.scopedPackageGroups.includes(group)
}

/** Model-visible files are inputs even when they are stored as Markdown. */
function isModelInputPath(path: string): boolean {
  return policy.modelInputPrefixes.some(prefix => path.startsWith(prefix))
    || policy.modelInputSuffixes.some(suffix => path.endsWith(suffix))
}

/** Ordinary explanatory documents do not widen a related runtime change. */
function isInertProsePath(path: string): boolean {
  return isInertPath(path) && !isModelInputPath(path) && /\.(?:md|mdx|i18n\.yaml)$/.test(path)
}

/**
 * Select runtime paths and package keys for CI and local coverage planning.
 * @param paths - Repository-relative changed paths, including accompanying prose.
 * @returns Runtime inputs and distinct source or test packages in first-seen order.
 */
export function coverageInputs(paths: readonly string[]) {
  const runtimePaths = paths.filter(path => !isInertProsePath(path))
  const packages = [...new Set(runtimePaths.map(scopedPackage).filter((value): value is string => value !== undefined))]
  return { runtimePaths, packages }
}

function isGatewayPath(path: string): boolean {
  // The Admin app lives under gateway/ but is an independent npm project with
  // its own lane; a page-only edit there does not reach the Gateway runtime.
  return !path.startsWith(policy.adminUiPrefix)
    && policy.gatewayPrefixes.some(prefix => path.startsWith(prefix))
}

function isAdminUiPath(path: string): boolean {
  return path.startsWith(policy.adminUiPrefix)
}

function isAndroidPath(path: string): boolean {
  return path.startsWith('apps/android-shell/')
}

function isAndroidNodeUnreachablePath(path: string): boolean {
  // apps/android-shell/package.json carries @capacitor/android, which Node
  // bridge fixtures read; native Android sources, Gradle, and assets stay
  // strictly inside the Android shell build lane.
  return isAndroidPath(path) && !DEPENDENCY_PATH.test(path)
}

/**
 * Paths that provably stay outside the browser lane's input domain: inert
 * documentation, the listed host-side trees, and root-level tooling
 * configuration. Anything else unrecognized falls through to the full
 * inventory.
 */
function isWebIrrelevantPath(path: string): boolean {
  if (isInertPath(path)
    || path.startsWith('python/')
    || path.startsWith('native/')
    || path.startsWith('examples/')
    || path.startsWith('apps/cli/')
    || path.startsWith('apps/android-shell/')
    || path.startsWith('.github/')
    || path.startsWith('scripts/')) {
    return true
  }
  if (!path.includes('/')) {
    // Root lane and tooling configs (vitest, knip, oxlint, jscpd) cannot alter
    // browser-rendered output; the web ones are matched by the policy's
    // webInfraPrefixes before this runs.
    if (/^[a-z0-9.-]+\.config\.ts$/.test(path)) return true
    if (/\.(?:json|yaml|yml|toml|mjs|cjs)$/.test(path) || path.startsWith('.')) return true
    return false
  }
  return false
}

/**
 * Route one path under {@link WEB_TESTS_ROOT}: a scenario key to itself, a
 * golden file to every scenario that references its directory,
 * inert documentation to nothing, and every other file to the full inventory.
 * @param path - Repository-relative path inside the web test tree.
 * @param policy - The checked-in web test policy.
 * @param goldenOwners - Golden directory to referencing scenario keys, from {@link scanGoldenOwners}.
 * @returns The owning scenario keys, or the `full`/`inert` disposition.
 */
function routeWebTestPath(
  path: string,
  policy: WebTestPolicy,
  goldenOwners: ReadonlyMap<string, readonly string[]>,
): readonly string[] | 'full' | 'inert' {
  const relative = path.slice(WEB_TESTS_ROOT.length)
  const scenarioGroup = policy.scenarios[relative]
  if (scenarioGroup !== undefined) return [relative]
  const directory = webGoldenDirectory(path)
  if (directory !== undefined) {
    const owners = goldenOwners.get(directory)
    if (owners === undefined || owners.length === 0) return 'full'
    for (const owner of owners) {
      const group = policy.scenarios[owner]
      if (group === undefined) return 'full'
    }
    return owners
  }
  return isInertProsePath(path) ? 'inert' : 'full'
}

/**
 * Classify the changed paths for the dedicated web browser verification lane.
 *
 * Full triggers are proved reachability: a policy full prefix (the web app
 * source, public, and stress trees; client runtime, connection, Loader, api,
 * extensions, Typert, the apiproxy fetch carrier), a dependency or
 * build-config edit, a web-lane infrastructure file, a test file no scenario
 * table entry owns, or a golden directory no scenario references. A scenario
 * file and a committed golden select their exact owners plus smoke scenarios
 * when every non-documentation path is a scenario or golden. Browser-rendered packages
 * resolve through the policy's package mapping; an unmapped browser-rendered
 * package falls back to the full inventory. Paths outside every known
 * category also fall back to full.
 *
 * @param paths - Repository-relative paths changed by the pull request.
 * @param clientPackages - Keys of browser-rendered packages, from {@link clientSurfacePackages}.
 * @param policy - The checked-in web test policy.
 * @param goldenOwners - Golden directory to referencing scenario keys, from {@link scanGoldenOwners}.
 * @returns The verification tier and, under `focused`, either groups or exact scenario keys.
 */
export function classifyWebVerification(
  paths: readonly string[],
  clientPackages: ReadonlySet<string>,
  policy: WebTestPolicy,
  goldenOwners: ReadonlyMap<string, readonly string[]>,
): WebVerificationPlan {
  if (paths.length === 0) return FULL_WEB_VERIFICATION
  const groups = new Set<string>()
  const scenarios = new Set<string>()
  let exactOnly = true
  for (const path of paths) {
    const owners = Object.hasOwn(policy.sharedInputs, path) ? policy.sharedInputs[path] : undefined
    if (owners === undefined && isInertProsePath(path)) continue
    if (policy.fullPrefixes.some(prefix => path.startsWith(prefix))) return FULL_WEB_VERIFICATION
    if (DEPENDENCY_PATH.test(path)) return FULL_WEB_VERIFICATION
    if (policy.webInfraPrefixes.some(prefix => path.startsWith(prefix))
      && !(isAdminUiPath(path) && owners !== undefined)) return FULL_WEB_VERIFICATION
    if (owners !== undefined) {
      for (const owner of owners) {
        const group = policy.scenarios[owner]
        if (group === undefined) throw new Error(`web-test-policy: shared input ${JSON.stringify(path)} references unknown scenario ${JSON.stringify(owner)}.`)
        groups.add(group)
        scenarios.add(owner)
      }
      continue
    }
    if (path.startsWith(WEB_TESTS_ROOT)) {
      const route = routeWebTestPath(path, policy, goldenOwners)
      if (route === 'inert') continue
      if (route === 'full') return FULL_WEB_VERIFICATION
      for (const scenario of route) {
        const group = policy.scenarios[scenario]
        if (group === undefined) return FULL_WEB_VERIFICATION
        groups.add(group)
        scenarios.add(scenario)
      }
      continue
    }
    if (isInertProsePath(path)) continue
    exactOnly = false
    const pkg = scopedPackage(path)
    if (pkg !== undefined) {
      const mapping = policy.packages[pkg]
      if (!clientPackages.has(pkg) && mapping === undefined) continue
      if (mapping === undefined) return FULL_WEB_VERIFICATION
      for (const group of expandPackageGroups(mapping, policy)) groups.add(group)
      continue
    }
    if (isWebIrrelevantPath(path)) continue
    return FULL_WEB_VERIFICATION
  }
  if (groups.size === 0) return SKIP_WEB_VERIFICATION
  return exactOnly
    ? { mode: 'focused', groups: [], scenarios: exactScenarioFiles(policy, [...scenarios]) }
    : { mode: 'focused', groups: [...groups].sort(), scenarios: [] }
}

/**
 * Collect the `<group>/<name>` keys of every package whose source can change
 * browser-rendered output.
 *
 * Two markers are needed, because neither covers the whole surface on its own.
 * Everything under `packages/client/` is browser-rendered, including the shared
 * primitives that other client packages bundle without publishing a `./client`
 * entry of their own. Outside that directory the `./client` export is the
 * marker, and it is not optional: 16 browser-rendered packages live under other
 * groups, so the directory layout alone would miss them.
 *
 * @param root - Repository root holding the `packages/` workspace.
 * @returns The set of browser-rendered package keys.
 */
export function clientSurfacePackages(root: string): ReadonlySet<string> {
  const packages = new Set<string>()
  for (const group of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    const groupRoot = join(root, 'packages', group.name)
    for (const entry of readdirSync(groupRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      let manifest: { exports?: Record<string, unknown> }
      try {
        manifest = JSON.parse(readFileSync(join(groupRoot, entry.name, 'package.json'), 'utf8')) as typeof manifest
      } catch {
        continue
      }
      if (group.name === 'client' || (manifest.exports !== undefined && Object.hasOwn(manifest.exports, './client'))) {
        packages.add(`${group.name}/${entry.name}`)
      }
    }
  }
  return packages
}

/** A changed child can also invalidate the directory's role numbering before the parent is opened. */
function affectsRole(root: string, file: string, path: string): boolean {
  const folder = posix.dirname(file)
  if (folder !== posix.dirname(path)) return false
  const role = parseSessionFixtureName(posix.basename(file))
  const changed = parseSessionFixtureName(posix.basename(path))
  if (!role || !changed) return false
  if (role.index === changed.index) return true
  const names = readdirSync(resolve(root, folder))
  try {
    sessionFixtureFiles(names)
  } catch {
    // Preflight must report invalid role inventories to every reader of this directory.
    return true
  }
  return false
}

/**
 * Add readers of the changed generations to the historical file triggers.
 * @param root - Source checkout with the policy, scenarios and recording directories.
 * @param paths - Repository-relative changed files, including deleted generations.
 * @returns The checked policy with all affected recording readers for this diff.
 */
export function loadWebRecordingPolicy(root: string, paths: readonly string[]): WebTestPolicy {
  const policy = loadWebTestPolicy(root)
  // Unknown repository corpus files already require a full run. Never narrow that fallback.
  const changed = paths.filter(path => path.endsWith('.jsonl') && (path.startsWith(ACP_ROOT + '/')
    || path.startsWith('snapshots/') && Object.hasOwn(policy.sharedInputs, path)))
  if (!changed.length) return policy
  const sharedInputs = { ...policy.sharedInputs }
  for (const scenario of Object.keys(policy.scenarios)) {
    const text = readFileSync(resolve(root, WEB_TESTS_ROOT, scenario), 'utf8')
    if (!text.includes(ACP_ROOT) && !text.includes('snapshots/web/')) continue
    for (const { file, mode } of webRecordingInputs(scenario, text)) {
      for (const path of changed) {
        if (file !== path && (mode !== 'role' || !affectsRole(root, file, path))) continue
        sharedInputs[path] = [...new Set([...(sharedInputs[path] ?? []), scenario])]
      }
    }
  }
  return { ...policy, sharedInputs }
}

/**
 * Classify a pull-request diff for the CI lane selector.
 *
 * Lanes are selected by negative gating: a lane is skipped only when every
 * changed path is provably outside that lane's input domain, so an unrecognized
 * path falls through to the full inventory rather than silently skipping a lane.
 *
 * @param paths - Repository-relative paths changed by the pull request.
 * @param _diff - Zero-context diff retained by the frozen comparison interface; candidate selection uses changed paths.
 * @param clientPackages - Keys of browser-rendered packages, from {@link clientSurfacePackages}.
 * @param policy - The checked-in web test policy; defaults to loading it from the repository.
 * @param goldenOwners - Golden directory to referencing scenario keys; defaults to scanning the repository.
 * @returns Which coverage, snapshot, web, compatibility, Python, and Windows lanes should run.
 */
export function classifyCiPrScope(
  paths: readonly string[],
  _diff: string,
  clientPackages: ReadonlySet<string> = new Set(),
  policy: WebTestPolicy = loadWebRecordingPolicy(resolve(import.meta.dirname, '..'), paths),
  goldenOwners: ReadonlyMap<string, readonly string[]> = scanGoldenOwners(resolve(import.meta.dirname, '..'), paths),
): CiPrScope {
  const changedSourceFiles = paths.filter(path => /^packages\/[^/]+\/[^/]+\/src\//.test(path))
  const changedPackageFiles = paths.filter(path => path.endsWith('/package.json') || path === 'package.json' || path === 'pnpm-lock.yaml')
  const sharedWebInput = paths.some(path => Object.hasOwn(policy.sharedInputs, path))
  const inertOnly = !sharedWebInput && paths.length > 0 && paths.every(isInertPath)
  const { runtimePaths, packages } = coverageInputs(paths)
  const fullRuntime = runtimePaths.some(isFullRuntimePath)
  const modelInput = paths.some(isModelInputPath)
  const reasons = consumerReasons(paths.filter(path => !isInertPath(path) || isModelInputPath(path)))
  const gatewayReachable = reasons.gateway.length > 0 || paths.some(path => !isInertPath(path) && isGatewayPath(path))
  const adminUiReachable = reasons.adminUi.length > 0 || paths.some(path => !isInertPath(path) && isAdminUiPath(path))
  const androidReachable = reasons.android.length > 0 || paths.some(path => !isInertPath(path) && isAndroidPath(path))
  const common = {
    androidMode: androidReachable ? 'full' as const : 'skip' as const,
    consumerReasons: reasons,
    changedSourceFiles,
    changedPackageFiles,
    changedDocsOnly: inertOnly && !modelInput,
    gatewayMode: gatewayReachable ? 'full' as const : 'skip' as const,
    adminUiMode: adminUiReachable ? 'full' as const : 'skip' as const,
  }
  const webPlan = classifyWebVerification(paths, clientPackages, policy, goldenOwners)
  // The Node lanes run the whole runtime suite. Only documentation and the Python
  // SDK are provably outside their input domain; `scripts/**` is deliberately not
  // exempt, because it holds the gate runner every lane invokes and the fixture
  // generator the snapshot lane consumes.
  const adminBrowserInput = paths.some(path => isAdminUiPath(path) && Object.hasOwn(policy.sharedInputs, path))
  const isBrowserInput = (path: string) => isWebBrowserScenarioOrGoldenPath(path, policy, goldenOwners)
  const webBrowserTestInput = paths.some(isBrowserInput)
  const onlyAdminSharedInputs = paths.every(path => !Object.hasOwn(policy.sharedInputs, path) || isAdminUiPath(path))
  const nodeLanesUnreachable = !modelInput && (!sharedWebInput || onlyAdminSharedInputs) && paths.length > 0
    && paths.every(path => isInertPath(path) || path.startsWith('python/') || path.startsWith(scopePolicy.adminUiPrefix)
      || isAndroidNodeUnreachablePath(path)
      || isBrowserInput(path))
  // The runtime wheel executes the TypeScript loop and Session protocol too.
  const pythonLanesReachable = reasons.python.length > 0 || paths.some(path => path.startsWith('python/') || DEPENDENCY_PATH.test(path))
  const snapshotModeFromWeb: Record<WebVerificationPlan['mode'], CiPrScope['snapshotMode']> = {
    skip: 'scoped',
    focused: 'focused',
    full: 'full',
  }

  if (paths.length === 0) return {
    runExpensive: true,
    reason: 'full',
    changedSourceFiles,
    changedPackageFiles,
    changedDocsOnly: false,
    coverageMode: 'full',
    snapshotMode: 'full',
    webGroups: [],
    webScenarios: [],
    compatMode: 'full',
    pythonMode: 'full',
    windowsMode: 'full',
    gatewayMode: 'full',
    adminUiMode: 'full',
    androidMode: 'full',
    consumerReasons: { python: ['unknown-or-empty-diff'], gateway: ['unknown-or-empty-diff'], adminUi: ['unknown-or-empty-diff'], android: ['unknown-or-empty-diff'] },
  }

  if (inertOnly && !modelInput) return {
    ...common,
    runExpensive: false,
    reason: 'docs-only',
    coverageMode: 'skip',
    snapshotMode: 'skip',
    webGroups: [],
    webScenarios: [],
    compatMode: 'skip',
    pythonMode: 'skip',
    windowsMode: 'skip',
  }

  const scoped = !fullRuntime
    && !modelInput
    && runtimePaths.every(path =>
      (isScopedPath(path) && isKnownScopedPackagePath(path))
      || isBrowserInput(path))
    && packages.length > 0
    && packages.length <= MAX_SCOPED_PACKAGES
  if (scoped) return {
    ...common,
    runExpensive: true,
    reason: 'scoped',
    coverageMode: 'scoped',
    // The keyless consumer aggregate drops the browser snapshot in every
    // snapshot mode; focused and full tiers run it in the dedicated
    // web-verification lane instead.
    snapshotMode: snapshotModeFromWeb[webPlan.mode],
    webGroups: webPlan.groups,
    webScenarios: webPlan.scenarios,
    compatMode: 'full',
    pythonMode: pythonLanesReachable ? 'full' : 'skip',
    windowsMode: 'full',
  }

  const unreachableReason = paths.every(path => isInertPath(path) || path.startsWith('python/')) ? 'python-only' : 'consumer-only'
  const skipWeb = nodeLanesUnreachable && !adminBrowserInput && !webBrowserTestInput
  return {
    ...common,
    runExpensive: !nodeLanesUnreachable,
    reason: nodeLanesUnreachable ? unreachableReason : 'full',
    coverageMode: nodeLanesUnreachable ? 'skip' : 'full',
    // A change with no browser-rendered input keeps the keyless ACP/CLI snapshots
    // but not the Playwright inventory, which would have nothing new to render.
    snapshotMode: skipWeb ? 'skip' : snapshotModeFromWeb[webPlan.mode],
    webGroups: skipWeb ? [] : webPlan.groups,
    webScenarios: skipWeb ? [] : webPlan.scenarios,
    // The Node compatibility smokes exercise the Node runtime against the
    // TypeScript build; a Python-only change has no Node input to break them.
    compatMode: nodeLanesUnreachable ? 'skip' : 'full',
    pythonMode: pythonLanesReachable ? 'full' : 'skip',
    windowsMode: nodeLanesUnreachable ? 'skip' : 'full',
  }
}

/** Authoritative scope selection plan for the active candidate policy. */
export interface CiPrScopePlans {
  readonly policy: 'candidate'
  readonly executionSource: 'candidate'
  readonly candidate: CiPrScope
  readonly execution: CiPrScope
  /** Install Admin dependencies for full runs or selected scenarios that open the Admin application. */
  readonly webAdminBuild: boolean
}

/**
 * Resolve the authoritative PR scope selection from the current checked-in policy.
 * @param paths - Complete changed paths, including both sides of renames.
 * @param diff - Zero-context patch used for the action-pin decision.
 * @param root - Candidate source checkout root.
 * @param environment - `DSH_CI_SCOPE_POLICY` may be omitted or `candidate`; any other value fails loud.
 * @returns The validated candidate selection used directly as the execution plan.
 * @throws If the current policy or a referenced current entry is invalid, or `DSH_CI_SCOPE_POLICY` is unsupported.
 */
export function resolveCiPrScopePlans(
  paths: readonly string[],
  diff: string,
  root = resolve(import.meta.dirname, '..'),
  environment: NodeJS.ProcessEnv = process.env,
): CiPrScopePlans {
  const policy = environment.DSH_CI_SCOPE_POLICY ?? 'candidate'
  if (policy !== 'candidate') {
    throw new Error('ci-pr-scope: DSH_CI_SCOPE_POLICY must be omitted or candidate; the temporary shadow baseline has been retired')
  }
  verifyConsumerReferences(root)
  const webPolicy = loadWebRecordingPolicy(root, paths)
  verifiedWebScenarioFiles(root, webPolicy)
  const clients = clientSurfacePackages(root)
  const owners = scanGoldenOwners(root, paths)
  const candidate = classifyCiPrScope(paths, diff, clients, webPolicy, owners)
  return {
    policy,
    executionSource: 'candidate',
    candidate,
    execution: candidate,
    webAdminBuild: candidate.snapshotMode === 'full' || (candidate.snapshotMode === 'focused'
      && requiresAdminAssets(webPolicy, candidate.webScenarios.length > 0
        ? candidate.webScenarios : focusedScenarioFiles(webPolicy, candidate.webGroups))),
  }
}

/**
 * Build an optional step-summary reminder when PR CI skips Node lanes and runs
 * only the Chromium browser subset, so authors remember to dispatch `web-sweep`
 * before merging cross-engine (WebKit/Firefox) or 18-viewport changes.
 * @param result - the executed PR scope decision.
 * @returns markdown reminder line, or `undefined` when not applicable.
 */
export function prScopeWebSweepNotice(result: Pick<CiPrScope, 'runExpensive' | 'snapshotMode'>): string | undefined {
  if (result.runExpensive || (result.snapshotMode !== 'focused' && result.snapshotMode !== 'full')) return undefined
  return 'PR CI skips unrelated Node lanes and runs Chromium focused verification only; if this change affects WebKit, Firefox, or full 18-viewport Admin/Gateway layouts, dispatch `gh workflow run ci.yml --ref <branch> -f suite=web-sweep` before merging.\n'
}

function main(): void {
  const base = process.argv[2]
  if (base === undefined || base === '') throw new Error('ci-pr-scope: expected a base commit')
  const range = `${base}...HEAD`
  const paths = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', range], { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean)
  const diff = execFileSync('git', ['diff', '--unified=0', range], { encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 })
  const plans = resolveCiPrScopePlans(paths, diff, process.cwd())
  const result = plans.execution
  const proofs = classifyCiPrProofs(paths, process.cwd(), {
    untrustedActor: process.env.DSH_CI_UNTRUSTED_ACTOR === 'true',
  })
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const baseline = execFileSync('git', ['rev-parse', `${base}^{commit}`], { encoding: 'utf8' }).trim()
  const { runtimePaths, packages } = coverageInputs(paths)
  mkdirSync('.artifacts/gates', { recursive: true })
  writeFileSync(`.artifacts/gates/selection-${commit}.json`, JSON.stringify({
    version: 1, kind: 'selection', phase: plans.policy, commit, baseline, paths, runtimePaths,
    ...plans, executed: result, proofs,
    optionalConsumers: { android: { policy: 'diff-scoped', suite: 'android-audit', affectedRules: plans.candidate.consumerReasons.android } },
  }, null, 2) + '\n')
  console.error(`ci-pr-scope: decision=${plans.executionSource}`)
  if (result.snapshotMode === 'focused') {
    console.error(result.webScenarios.length > 0
      ? `ci-pr-scope: focused web verification for scenarios ${JSON.stringify(result.webScenarios)}`
      : `ci-pr-scope: focused web verification for groups ${JSON.stringify(result.webGroups)}`)
  } else if (result.snapshotMode === 'full') {
    console.error('ci-pr-scope: keeping the full web browser inventory')
  }
  const sweepNotice = prScopeWebSweepNotice(result)
  if (sweepNotice !== undefined && process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${sweepNotice}\n`)
  }
  const scopedPackages = result.coverageMode === 'scoped' ? packages : []
  // Job outputs are capped at 1 MiB, so outputs and the plan carry only the
  // routing fields downstream jobs read; per-path reasons stay in the
  // uploaded selection artifact.
  const { reasons: _reasons, providerAcceptance: _acceptance, unsupportedProofs, ...proofFlags } = proofs
  const cappedUnsupportedProofs = unsupportedProofs.map(proof => ({
    ...proof,
    reasons: proof.reasons.length > 25
      ? [...proof.reasons.slice(0, 25), `…${proof.reasons.length - 25} more in the selection artifact`]
      : proof.reasons,
  }))
  process.stdout.write(`${[
    `run_expensive=${String(result.runExpensive)}`,
    `reason=${result.reason}`,
    `changed_source_files=${JSON.stringify(result.changedSourceFiles)}`,
    `changed_package_files=${JSON.stringify(result.changedPackageFiles)}`,
    `changed_docs_only=${String(result.changedDocsOnly)}`,
    `coverage_mode=${result.coverageMode}`,
    `snapshot_mode=${result.snapshotMode}`,
    `web_groups=${result.webGroups.join(',')}`,
    `web_scenarios=${JSON.stringify(result.webScenarios)}`,
    `web_admin_build=${String(plans.webAdminBuild)}`,
    `compat_mode=${result.compatMode}`,
    `python_mode=${result.pythonMode}`,
    `windows_mode=${result.windowsMode}`,
    `gateway_mode=${result.gatewayMode}`,
    `admin_ui_mode=${result.adminUiMode}`,
    `android_mode=${result.androidMode}`,
    `scoped_packages=${JSON.stringify(scopedPackages)}`,
    `proof_release_pack=${String(proofs.releasePack)}`,
    `proof_vendor_pack=${String(proofs.vendorPack)}`,
    `proof_native_pack=${String(proofs.nativePack)}`,
    `proof_sandbox=${String(proofs.sandbox)}`,
    `proof_provider=${String(proofs.provider)}`,
    `proof_pi_ai=${String(proofs.piAi)}`,
    `proof_native_windows=${String(proofs.nativeWindows)}`,
    `proofs=${JSON.stringify(proofFlags)}`,
    `validation_plan=${JSON.stringify({
      version: 1, commit,
      proofs: { ...proofFlags, unsupportedProofs: cappedUnsupportedProofs },
      scope: {
        runExpensive: result.runExpensive,
        coverageMode: result.coverageMode,
        snapshotMode: result.snapshotMode,
        webGroups: result.webGroups,
        webScenarios: result.webScenarios,
        compatMode: result.compatMode,
        pythonMode: result.pythonMode,
        windowsMode: result.windowsMode,
        gatewayMode: result.gatewayMode,
        adminUiMode: result.adminUiMode,
        androidMode: result.androidMode,
      },
    })}`,
  ].join('\n')}\n`)
}

if (import.meta.main) main()
