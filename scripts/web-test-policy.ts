/**
 * Versioned policy for the tiered web browser verification lane.
 *
 * The JSON file classifies browser-rendered work into business groups; the
 * CI scope classifier maps changed paths to a verification mode through it.
 * Every browser scenario belongs to exactly one group, package directories
 * map to one or more groups, and any path the policy cannot classify falls
 * back to the full browser inventory so a policy gap can never silently skip
 * verification.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { posix, resolve } from 'node:path'
import type { Node } from 'typescript'

/** Reserved package mapping that expands to every business group. */
const ALL_GROUPS = 'all'

/** Repository-relative prefix of the web browser test tree; `scenarios` keys are paths below it. */
export const WEB_TESTS_ROOT = 'apps/web/tests/'

/** Repository-relative Web expectation tree, including replay overrides. */
export const WEB_EXPECTED_ROOT = WEB_TESTS_ROOT + 'expected/'

/**
 * Keep snapshots and Web expectations with identical directory names independent.
 * @param path - Repository-relative path from the changed-file list.
 * @returns The ownership key, or undefined when directory selection does not apply.
 */
export function webGoldenDirectory(path: string): string | undefined {
  if (!path.startsWith(WEB_TESTS_ROOT)) return undefined
  const relative = path.slice(WEB_TESTS_ROOT.length)
  if (relative.startsWith('snapshots/')) return /^snapshots\/([^/]+)\//u.exec(relative)?.[1]
  return /^(expected\/[\w-]+)\/(?:[^/]+\/)*[^/]+\.(?:expected|aria)\.md$/u.exec(relative)?.[1]
}

/** A `snapshots/<directory>` segment in scenario source, capturing the golden directory name. */
const GOLDEN_DIRECTORY_REFERENCE = /(?:^|[^A-Za-z0-9_-])snapshots\/([A-Za-z0-9_.-]+)/g

/** The checked-in policy document. */
export interface WebTestPolicy {
  readonly version: number
  readonly groups: readonly string[]
  /** Browser scenario path relative to {@link WEB_TESTS_ROOT} to its single business group. */
  readonly scenarios: Readonly<Record<string, string>>
  /** Exact repository-relative fixture/config paths to every browser scenario that consumes them. */
  readonly sharedInputs: Readonly<Record<string, readonly string[]>>
  /**
   * Browser-rendered package key (`<group>/<name>`) to one group, several
   * groups, or `all`. An unmapped browser-rendered package falls back to the
   * full inventory in the classifier.
   */
  readonly packages: Readonly<Record<string, string | readonly string[]>>
  /** Path prefixes whose changes require the full browser inventory. */
  readonly fullPrefixes: readonly string[]
  /** Path prefixes feeding the web verification lane itself (runner, policy, configs, gateway runtime). */
  readonly webInfraPrefixes: readonly string[]
  /** Scenarios included in every focused run: stable boot, composition, and session-load smoke. */
  readonly smokeScenarios: readonly string[]
  readonly unknown: 'full'
}

/**
 * Load and validate the checked-in policy document.
 * @param root - Repository root holding `scripts/web-test-policy.json`.
 * @returns The validated policy; throws when the document is absent, malformed,
 *   references an unknown group/scenario, or names a missing shared input or owner.
 */
export function loadWebTestPolicy(root: string): WebTestPolicy {
  const path = resolve(root, 'scripts/web-test-policy.json')
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`web-test-policy: cannot parse ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const policy = validateWebTestPolicy(raw, path)
  for (const [input, owners] of Object.entries(policy.sharedInputs)) {
    if (!statSync(resolve(root, input), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`web-test-policy: shared input ${JSON.stringify(input)} must name an existing regular file.`)
    }
    for (const owner of owners) {
      if (!statSync(resolve(root, WEB_TESTS_ROOT, owner), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`web-test-policy: shared input ${JSON.stringify(input)} references missing scenario ${JSON.stringify(owner)}.`)
      }
    }
  }
  return policy
}

/**
 * Validate a parsed policy document.
 * @param raw - Parsed JSON value.
 * @param source - Path used in error messages.
 * @returns The validated policy.
 */
export function validateWebTestPolicy(raw: unknown, source: string): WebTestPolicy {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`web-test-policy: ${source} must hold a JSON object.`)
  }
  const policy = raw as Record<string, unknown>
  if (policy.version !== 1) {
    throw new Error(`web-test-policy: ${source} version must be 1, got ${JSON.stringify(policy.version)}.`)
  }
  if (policy.unknown !== 'full') {
    throw new Error(`web-test-policy: ${source} unknown must be "full", got ${JSON.stringify(policy.unknown)}.`)
  }
  const groups = requireStringArray(policy.groups, 'groups', source)
  if (groups.length === 0) {
    throw new Error(`web-test-policy: ${source} groups must not be empty.`)
  }
  const known = new Set(groups)
  if (known.size !== groups.length) {
    throw new Error(`web-test-policy: ${source} groups contain duplicates.`)
  }
  const scenarios = requireRecord(policy.scenarios, 'scenarios', source)
  if (Object.keys(scenarios).length === 0) {
    throw new Error(`web-test-policy: ${source} scenarios must not be empty.`)
  }
  for (const [scenario, group] of Object.entries(scenarios)) {
    requireRelativeFile(scenario, 'scenario', source)
    if (!/\.(?:e2e|snapshot)\.ts$/.test(scenario) || scenario.includes('\\')
      || scenario.split('/').some(part => part === '' || part === '.' || part === '..')) {
      throw new Error(`web-test-policy: ${source} scenario ${JSON.stringify(scenario)} must be a relative browser scenario path.`)
    }
    if (!known.has(group)) {
      throw new Error(`web-test-policy: ${source} scenario ${JSON.stringify(scenario)} names unknown group ${JSON.stringify(group)}.`)
    }
  }
  const sharedInputs: Record<string, readonly string[]> = {}
  for (const [input, value] of Object.entries(requireRecord(policy.sharedInputs, 'sharedInputs', source))) {
    requireRelativeFile(input, 'shared input', source)
    const owners = requireStringArray(value, `sharedInputs.${input}`, source)
    if (owners.length === 0 || new Set(owners).size !== owners.length) {
      throw new Error(`web-test-policy: ${source} shared input ${JSON.stringify(input)} needs a non-empty, duplicate-free scenario list.`)
    }
    for (const owner of owners) {
      if (!Object.hasOwn(scenarios, owner)) {
        throw new Error(`web-test-policy: ${source} shared input ${JSON.stringify(input)} names unknown scenario ${JSON.stringify(owner)}.`)
      }
    }
    sharedInputs[input] = owners
  }
  const smoke = requireStringArray(policy.smokeScenarios, 'smokeScenarios', source)
  if (smoke.length === 0 || new Set(smoke).size !== smoke.length) {
    throw new Error(`web-test-policy: ${source} smokeScenarios must be non-empty and contain no duplicates.`)
  }
  for (const scenario of smoke) {
    if (!(scenario in scenarios)) {
      throw new Error(`web-test-policy: ${source} smoke scenario ${JSON.stringify(scenario)} is not in scenarios.`)
    }
  }
  const packages = requireRecord(policy.packages, 'packages', source)
  for (const [pkg, value] of Object.entries(packages)) {
    const names = typeof value === 'string' ? [value] : requireStringArray(value, `packages.${pkg}`, source)
    if (names.length === 0) {
      throw new Error(`web-test-policy: ${source} package ${JSON.stringify(pkg)} maps to an empty group list.`)
    }
    if (typeof value !== 'string' && names.includes(ALL_GROUPS)) {
      throw new Error(`web-test-policy: ${source} package ${JSON.stringify(pkg)} lists "all" inside a group list; write the bare string "all".`)
    }
    for (const name of names) {
      if (name !== ALL_GROUPS && !known.has(name)) {
        throw new Error(`web-test-policy: ${source} package ${JSON.stringify(pkg)} names unknown group ${JSON.stringify(name)}.`)
      }
    }
  }
  return {
    version: 1,
    groups,
    scenarios,
    sharedInputs,
    packages,
    fullPrefixes: requireStringArray(policy.fullPrefixes, 'fullPrefixes', source),
    webInfraPrefixes: requireStringArray(policy.webInfraPrefixes, 'webInfraPrefixes', source),
    smokeScenarios: smoke,
    unknown: 'full',
  }
}

function requireRelativeFile(path: string, field: string, source: string): void {
  if (/^[A-Za-z]:/.test(path) || path.includes('\\') || path.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`web-test-policy: ${source} ${field} ${JSON.stringify(path)} must be a normalized repository-relative file path.`)
  }
}

/**
 * Expand a package mapping to concrete group names.
 * @param value - Group name, group list, or `all`.
 * @param policy - Policy owning the group vocabulary.
 * @returns The concrete groups the package reaches.
 */
export function expandPackageGroups(
  value: string | readonly string[],
  policy: WebTestPolicy,
): readonly string[] {
  if (value === ALL_GROUPS) return policy.groups
  const names = typeof value === 'string' ? [value] : value
  return names
}

/**
 * Resolve the scenario files one focused run must execute.
 * @param policy - Policy owning the scenario membership.
 * @param groups - Selected business groups; must all be known.
 * @returns Scenario paths relative to `WEB_TESTS_ROOT`: the selected groups'
 *   scenarios plus the smoke set, sorted for deterministic ordering.
 */
export function focusedScenarioFiles(
  policy: WebTestPolicy,
  groups: readonly string[],
): readonly string[] {
  const unknown = groups.filter(group => !policy.groups.includes(group))
  if (unknown.length > 0) {
    throw new Error(`web-test-policy: unknown group(s) ${JSON.stringify(unknown)}; known groups: ${JSON.stringify(policy.groups)}.`)
  }
  const selected = new Set(groups)
  return Object.entries(policy.scenarios)
    .filter(([file, group]) => selected.has(group) || policy.smokeScenarios.includes(file))
    .map(([file]) => file)
    .sort()
}

/**
 * Resolve exact scenario owners together with every required smoke scenario.
 * @param policy - Policy owning scenario membership and the smoke set.
 * @param scenarios - Non-empty scenario keys relative to `WEB_TESTS_ROOT`.
 * @returns Known scenario keys, including smoke scenarios, deduplicated and sorted.
 * @throws If the selection is empty or contains an unregistered scenario.
 */
export function exactScenarioFiles(policy: WebTestPolicy, scenarios: readonly string[]): readonly string[] {
  if (scenarios.length === 0) throw new Error('web-test-policy: exact scenario selection must not be empty.')
  const unknown = scenarios.filter(scenario => !Object.hasOwn(policy.scenarios, scenario))
  if (unknown.length > 0) {
    throw new Error(`web-test-policy: unknown scenario(s) ${JSON.stringify(unknown)}.`)
  }
  return [...new Set([...scenarios, ...policy.smokeScenarios])].sort()
}

/**
 * Decide whether installation and replay need the built Admin pages.
 * @param policy - Browser policy with shared Admin input owners.
 * @param scenarios - Expanded selection including the smoke scenarios.
 * @returns Whether at least one selected scenario needs the Admin application.
 */
export function requiresAdminAssets(policy: WebTestPolicy, scenarios: readonly string[]): boolean {
  // The runtime start fixture opens a real Admin user page in its admin-browser phase.
  if (scenarios.some(file => file.startsWith('admin-') || file === 'runtime-start-feedback.e2e.ts')) return true
  return Object.entries(policy.sharedInputs).some(([path, owners]) =>
    path.startsWith('gateway/admin-ui/') && owners.some(file => scenarios.includes(file)))
}

/**
 * Discover every browser scenario file under {@link WEB_TESTS_ROOT}.
 * @param root - Repository root holding `apps/web/tests/`.
 * @returns Scenario paths relative to `WEB_TESTS_ROOT`, matching the
 *   `vitest.web.config.ts` include globs, sorted for deterministic ordering.
 */
export function listWebScenarioFiles(root: string): readonly string[] {
  return readdirSync(resolve(root, WEB_TESTS_ROOT), { encoding: 'utf8', recursive: true })
    .map(entry => entry.replaceAll('\\', '/'))
    .filter(entry => (entry.endsWith('.e2e.ts') || entry.endsWith('.snapshot.ts'))
      && !entry.split('/').includes('snapshots') && statSync(resolve(root, WEB_TESTS_ROOT, entry)).isFile())
    .sort()
}

/**
 * Reject a stale policy before a runner uses it to narrow browser coverage.
 * @param root - Source checkout owning the browser test inventory.
 * @param policy - Validated policy whose scenario keys must match that inventory.
 * @returns Every registered scenario key, sorted in deterministic order.
 * @throws If a registered scenario is missing or a disk scenario is unregistered.
 */
export function verifiedWebScenarioFiles(root: string, policy: WebTestPolicy): readonly string[] {
  const files = listWebScenarioFiles(root)
  const registered = Object.keys(policy.scenarios).sort()
  const onDisk = new Set(files)
  const missing = registered.filter(file => !onDisk.has(file))
  const unregistered = files.filter(file => !Object.hasOwn(policy.scenarios, file))
  if (missing.length > 0 || unregistered.length > 0) {
    throw new Error(`web-test-policy: scenario inventory differs; missing=${JSON.stringify(missing)}, unregistered=${JSON.stringify(unregistered)}.`)
  }
  return registered
}

const PERSONAL_FIXTURE = 'personal-computers-fixture.ts'
const PERSONAL_LAUNCH = 'launchPersonalComputersFixture'

// Most gate commands load the policy without inspecting any TypeScript source.
function typescript(): typeof import('typescript') {
  return createRequire(import.meta.url)('typescript') as typeof import('typescript')
}

// Parse only sources with a potential expectation path. Comments do not own a baseline.
function collectExpectations(file: string, text: string, directories: Set<string>): void {
  if (!/expected(?:\/|['"`])/u.test(text)) return
  const ts = typescript()
  function record(path: string): void {
    if (!path.includes('expected/')) return
    const directory = /^(?:apps\/web\/tests\/)?expected\/([\w-]+)(?:\/|$)/u.exec(posix.normalize(path))?.[1]
    if (directory) directories.add('expected/' + directory)
  }
  function literalPath(node: Node): string | undefined {
    if (ts.isStringLiteralLike(node)) return node.text
    if (!ts.isTemplateExpression(node)) return undefined
    // Interpolation may extend a partial directory name. Only complete segments identify readers.
    const head = node.head.text
    return head.slice(0, head.lastIndexOf('/') + 1)
  }
  function visit(node: Node): void {
    const path = literalPath(node)
    if (path) record(path)
    if (ts.isCallExpression(node)) {
      for (const [index, argument] of node.arguments.entries()) {
        if (!ts.isStringLiteralLike(argument) || !argument.text.includes('expected')) continue
        const next = node.arguments[index + 1]
        const suffix = next && literalPath(next)
        if (suffix) record(posix.join(argument.text, suffix))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest))
}

function launchesPersonalComputers(file: string, text: string): boolean {
  if (!text.includes(PERSONAL_FIXTURE)) return false
  const ts = typescript()
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  const names = new Set<string>()
  const namespaces = new Set<string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const path = statement.moduleSpecifier.text
    const clause = statement.importClause
    if (!path.startsWith('.') || posix.join(posix.dirname(file), path) !== PERSONAL_FIXTURE
      || clause?.phaseModifier === ts.SyntaxKind.TypeKeyword || !clause?.namedBindings) continue
    const bindings = clause.namedBindings
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    else for (const specifier of bindings.elements) {
      if (!specifier.isTypeOnly && (specifier.propertyName ?? specifier.name).text === PERSONAL_LAUNCH) names.add(specifier.name.text)
    }
  }
  const usesLaunch = (node: Node): boolean => {
    if (ts.isCallExpression(node)) {
      const call = node.expression
      if (ts.isIdentifier(call) && names.has(call.text)) return true
      if (ts.isPropertyAccessExpression(call) && ts.isIdentifier(call.expression)
        && namespaces.has(call.expression.text) && call.name.text === PERSONAL_LAUNCH) return true
    }
    return ts.forEachChild(node, usesLaunch) === true
  }
  return usesLaunch(source)
}

/** The fixture reads one module-relative seed before choosing either Host's replay. */
function personalComputerSeed(root: string): string {
  const ts = typescript()
  const path = resolve(root, WEB_TESTS_ROOT, PERSONAL_FIXTURE)
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest)
  const seeds = new Set<string>()
  const visit = (node: Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'readFile') {
      const [file] = node.arguments
      const url = file && ts.isCallExpression(file) && ts.isIdentifier(file.expression) && file.expression.text === 'fileURLToPath'
        ? file.arguments[0] : file
      if (url && ts.isNewExpression(url) && ts.isIdentifier(url.expression) && url.expression.text === 'URL') {
        const [input, base] = url.arguments ?? []
        if (input && ts.isStringLiteralLike(input) && /^\.\/snapshots\/[\w-]+\/seed\.jsonl$/u.test(input.text)
          && base && ts.isPropertyAccessExpression(base) && base.name.text === 'url'
          && ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
          seeds.add(posix.join(WEB_TESTS_ROOT, input.text))
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === PERSONAL_LAUNCH && statement.body) visit(statement.body)
  }
  const [seed] = seeds
  if (seeds.size !== 1 || !seed) throw new Error(`${PERSONAL_FIXTURE}: expected one local seed URL in ${PERSONAL_LAUNCH}`)
  return seed
}

/**
 * Keep direct golden directories separate from the exact file read by a fixture.
 * @param root - Repository containing the Web tests.
 * @param scenarios - Scenario paths relative to the Web tests directory.
 * @returns Each scenario's source, directory references and any indirect local seed.
 * @throws If a selected fixture caller has no unambiguous module-relative seed.
 */
export function* webGoldenReferences(root: string, scenarios: readonly string[]): Generator<{
  scenario: string
  text: string
  directories: Set<string>
  seed: string | undefined
}> {
  let sharedSeed: string | undefined
  for (const scenario of scenarios) {
    const text = readFileSync(resolve(root, WEB_TESTS_ROOT, scenario), 'utf8')
    const directories = new Set<string>()
    for (const match of text.matchAll(GOLDEN_DIRECTORY_REFERENCE)) {
      if (match[1] !== undefined) directories.add(match[1])
    }
    const launches = launchesPersonalComputers(scenario, text)
    if (launches) sharedSeed ??= personalComputerSeed(root)
    yield { scenario, text, directories, seed: launches ? sharedSeed : undefined }
  }
}

/**
 * Attribute each Web golden directory to direct references and personal computer fixture callers.
 * @param root - Repository root holding `apps/web/tests/`.
 * @param paths - Complete changed paths including both rename sides. Omit for the full expectation inventory.
 * @returns Snapshot names and requested `expected/<name>` keys with sorted, unique scenario paths for CI and summaries.
 */
export function scanGoldenOwners(root: string, paths?: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const includeExpectations = paths === undefined || paths.some(path => path.startsWith(WEB_EXPECTED_ROOT))
  const owners = new Map<string, Set<string>>()
  for (const { scenario, text, directories, seed } of webGoldenReferences(root, listWebScenarioFiles(root))) {
    if (seed) directories.add(posix.basename(posix.dirname(seed)))
    if (includeExpectations) collectExpectations(scenario, text, directories)
    for (const directory of directories) {
      let list = owners.get(directory)
      if (list === undefined) {
        list = new Set<string>()
        owners.set(directory, list)
      }
      list.add(scenario)
    }
  }
  return new Map([...owners.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([directory, files]) => [directory, [...files].sort()]))
}

function requireStringArray(value: unknown, field: string, source: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error(`web-test-policy: ${source} ${field} must be a string array, got ${JSON.stringify(value)}.`)
  }
  const entries: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new Error(`web-test-policy: ${source} ${field} must hold only strings, got ${JSON.stringify(entry)}.`)
    }
    entries.push(entry)
  }
  return entries
}

function requireRecord(value: unknown, field: string, source: string): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`web-test-policy: ${source} ${field} must be an object, got ${JSON.stringify(value)}.`)
  }
  return value as Record<string, string>
}
