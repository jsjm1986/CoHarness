/** Select Web scenarios and their process owners without launching gates or browser workers. */
import { handoffFile } from './web-handoff-postgres.ts'
import {
  exactScenarioFiles, focusedScenarioFiles, loadWebTestPolicy, verifiedWebScenarioFiles, WEB_TESTS_ROOT,
} from './web-test-policy.ts'

const serialFiles = [
  'apps/web/tests/hmr-live.e2e.ts',
  'apps/web/tests/client-plugin-live.e2e.ts',
  'apps/web/tests/cordis-tool-round.e2e.ts',
  // These suites own long-lived browser/session state and need separate Vitest processes.
  'apps/web/tests/agent-preset-selection.e2e.ts',
  'apps/web/tests/composer-model-mobile.e2e.ts',
  'apps/web/tests/live-interactions.e2e.ts',
  'apps/web/tests/lossless-history-wire.e2e.ts',
  'apps/web/tests/queue-actions.e2e.ts',
  'apps/web/tests/workflow-run.e2e.ts',
  // Keep other browser workers off the runner while sampling wall-clock latency.
  'apps/web/tests/personal-runtime-latency.e2e.ts',
  // Only this process receives the handoff database and produces its own result.
  handoffFile,
]

interface ParsedArgs {
  focused: boolean
  groups?: string
  scenarios?: string
  shard?: string
}

/** One validated slice (`index`/`total`, 1-based) of the full web snapshot inventory. */
export interface WebSnapshotShard {
  readonly index: number
  readonly total: number
}

/** The validated browser inventory and its existing process ownership. */
export interface WebSnapshotPlan {
  readonly mode: 'full' | 'groups' | 'scenarios'
  readonly groups: readonly string[]
  /** Selected policy keys, including every smoke scenario in a focused run. */
  readonly scenarios: readonly string[]
  /** Repository-relative entries, executed in separate processes before the pool. */
  readonly serial: readonly string[]
  /** Repository-relative entries sharing the bounded Vitest pool. */
  readonly pool: readonly string[]
  readonly workers: number
  /** Optional full-inventory shard assignment when sharded across CI runners. */
  readonly shard?: WebSnapshotShard
}

function parseShardSpec(raw: string): WebSnapshotShard {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw)
  if (match === null) {
    throw new Error(`run-web-snapshots: shard must be <index>/<total> with positive integers, got ${JSON.stringify(raw)}.`)
  }
  const index = Number.parseInt(match[1] ?? '', 10)
  const total = Number.parseInt(match[2] ?? '', 10)
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 2 || index < 1 || index > total) {
    throw new Error(`run-web-snapshots: shard requires 1 <= index <= total and total >= 2, got ${JSON.stringify(raw)}.`)
  }
  return { index, total }
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { focused: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--focused') parsed.focused = true
    else if (arg === '--print-plan' || arg === '--') continue
    else {
      const field = arg === '--groups' || arg?.startsWith('--groups=') ? 'groups'
        : arg === '--scenarios' || arg?.startsWith('--scenarios=') ? 'scenarios'
          : arg === '--shard' || arg?.startsWith('--shard=') ? 'shard' : undefined
      if (field === undefined) {
        throw new Error(`run-web-snapshots: unknown argument ${JSON.stringify(arg)}; expected --focused, --groups <list>, --scenarios <JSON>, --shard <index/total>, or --print-plan.`)
      }
      if (parsed[field] !== undefined) throw new Error(`run-web-snapshots: --${field} must be supplied once.`)
      const inline = arg?.startsWith(`--${field}=`) === true
      const value = inline ? arg.slice(field.length + 3) : argv[++index]
      if (value === undefined || value === '' || value.startsWith('--')) {
        const expected = field === 'groups' ? 'a comma-separated group list'
          : field === 'scenarios' ? 'a JSON scenario array' : 'an <index>/<total> shard specification'
        throw new Error(`run-web-snapshots: --${field} requires ${expected}.`)
      }
      parsed[field] = value
    }
  }
  return parsed
}

function selectedScenarios(raw: string): readonly string[] {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    throw new Error('run-web-snapshots: scenarios must be a JSON array of registered scenario keys.', { cause: error })
  }
  if (!Array.isArray(value) || value.length === 0 || !value.every((entry): entry is string => typeof entry === 'string' && entry.length > 0)) {
    throw new Error('run-web-snapshots: scenarios must be a non-empty JSON string array.')
  }
  if (new Set(value).size !== value.length) throw new Error('run-web-snapshots: scenario selection contains duplicates.')
  return value
}

/**
 * Validate selection before spawning any browser process.
 * @param root - Source checkout whose policy and scenario files must agree.
 * @param argv - CLI arguments; explicit selection overrides the same selection environment variable.
 * @param environment - Group, exact-scenario and worker settings; defaults to the current process.
 * @returns One plan shared by execution and `--print-plan` inspection.
 * @throws If full mode is narrowed, selection kinds conflict, a smoke is omitted, or a referenced entry is absent.
 */
export function createWebSnapshotPlan(
  root: string,
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): WebSnapshotPlan {
  const parsed = parseArgs(argv)
  const groupInput = parsed.groups ?? (environment.DSH_WEB_GROUPS || undefined)
  const scenarioInput = parsed.scenarios ?? (environment.DSH_WEB_SCENARIOS || undefined)
  const shardInput = parsed.shard ?? (environment.DSH_WEB_SHARD || undefined)
  if (!parsed.focused && (groupInput !== undefined || scenarioInput !== undefined)) {
    throw new Error('run-web-snapshots: groups and scenarios require --focused; the full inventory cannot be narrowed.')
  }
  if (shardInput !== undefined && (parsed.focused || groupInput !== undefined || scenarioInput !== undefined)) {
    throw new Error('run-web-snapshots: shard cannot be combined with focused selection.')
  }
  const shard = shardInput === undefined ? undefined : parseShardSpec(shardInput)
  if (groupInput !== undefined && scenarioInput !== undefined) {
    throw new Error('run-web-snapshots: groups and scenarios are mutually exclusive, including environment selections.')
  }
  if (parsed.focused && groupInput === undefined && scenarioInput === undefined) {
    throw new Error('run-web-snapshots: focused mode requires --groups, --scenarios, DSH_WEB_GROUPS, or DSH_WEB_SCENARIOS.')
  }
  let workers = 1
  const workerRaw = environment.DSH_WEB_SNAPSHOT_WORKERS
  if (workerRaw !== undefined && workerRaw !== '') {
    workers = Number.parseInt(workerRaw, 10)
    if (!Number.isSafeInteger(workers) || workers < 1 || String(workers) !== workerRaw) {
      throw new Error(`DSH_WEB_SNAPSHOT_WORKERS must be a positive integer, got ${JSON.stringify(workerRaw)}.`)
    }
  }
  const policy = loadWebTestPolicy(root)
  const inventory = verifiedWebScenarioFiles(root, policy)
  const missingSerial = serialFiles.filter(file => !inventory.includes(file.slice(WEB_TESTS_ROOT.length)))
  if (missingSerial.length > 0) {
    throw new Error(`run-web-snapshots: serial owners are missing from the scenario inventory: ${JSON.stringify(missingSerial)}.`)
  }
  let scenarios = inventory
  let groups: readonly string[] = []
  let mode: WebSnapshotPlan['mode'] = 'full'
  if (scenarioInput !== undefined) {
    const requested = selectedScenarios(scenarioInput)
    scenarios = exactScenarioFiles(policy, requested)
    const missingSmoke = policy.smokeScenarios.filter(file => !requested.includes(file))
    if (missingSmoke.length > 0) {
      throw new Error(`run-web-snapshots: exact selection omits required smoke scenarios ${JSON.stringify(missingSmoke)}.`)
    }
    mode = 'scenarios'
  } else if (groupInput !== undefined) {
    groups = groupInput.split(',').map(group => group.trim()).filter(Boolean)
    if (groups.length === 0) throw new Error('run-web-snapshots: group selection is empty.')
    scenarios = focusedScenarioFiles(policy, groups)
    mode = 'groups'
  }
  const files = scenarios.map(file => `${WEB_TESTS_ROOT}${file}`)
  let serial = serialFiles.filter(file => files.includes(file))
  let pool = files.filter(file => !serialFiles.includes(file))
  if (shard !== undefined) {
    // Round-robin over the ordered serial and pool lists spreads alphabetical
    // test families evenly across runners while keeping index 0 (hmr-live) on shard 1.
    serial = serial.filter((_, idx) => idx % shard.total === shard.index - 1)
    pool = pool.filter((_, idx) => idx % shard.total === shard.index - 1)
    scenarios = [...serial, ...pool].map(file => file.slice(WEB_TESTS_ROOT.length)).sort()
    return { mode, groups, scenarios, serial, pool, workers, shard }
  }
  return { mode, groups, scenarios, serial, pool, workers }
}
