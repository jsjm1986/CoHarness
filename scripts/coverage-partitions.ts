/** Coordinate single-worker Vitest coverage partitions and one merged report. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { join, relative, sep } from 'node:path'
import type { TestUserConfig } from 'vitest/config'
import { withFileLock } from '../packages/util/atomic-write/src/index.ts'
import { coverageExemptHeavySuites } from './coverage-exempt.ts'
import { pnpmInvocation } from './pnpm-invocation.ts'

/** Environment variable selecting the number of instrumented coverage processes. */
export const COVERAGE_PARTITIONS_ENV = 'DSH_COVERAGE_PARTITIONS'

/** Environment variable selecting one multi-runner shard (`<index>/<total>`) of the partition set. */
export const COVERAGE_SHARD_ENV = 'DSH_COVERAGE_SHARD'

/** Environment variable switching the coordinator into pre-generated blob merge-only mode. */
export const COVERAGE_MERGE_ONLY_ENV = 'DSH_COVERAGE_MERGE_ONLY'

/** Environment variable naming the artifact directory used to export or import shard blobs. */
export const COVERAGE_ARTIFACTS_DIR_ENV = 'DSH_COVERAGE_ARTIFACTS_DIR'

/** One validated multi-runner shard (`index`/`total`, 1-based) of the coverage partition set. */
export interface CoverageShard {
  readonly index: number
  readonly total: number
}

/** Internal marker that suppresses reports and thresholds inside a partition process. */
export const COVERAGE_PARTITION_MODE_ENV = 'DSH_COVERAGE_PARTITION_MODE'

/** Environment variable overriding instrumented test, polling, and hook timeouts. */
export const COVERAGE_TEST_TIMEOUT_ENV = 'DSH_COVERAGE_TEST_TIMEOUT_MS'

/**
 * Reporter that canonicalizes a partition's coverage locations before its blob
 * is serialized (see scripts/coverage-canonical-locations.ts). Root-relative in
 * POSIX spelling because every child runs with the repository root as its
 * working directory on every platform.
 */
const CANONICAL_LOCATIONS_REPORTER = './scripts/coverage-canonical-locations.ts'

/** One child command owned by the coverage coordinator. */
export interface CoverageCommand {
  /** Diagnostic identity. */
  label: string
  /** Executable launched without a platform shell. */
  command: string
  /** Arguments passed to the executable. */
  args: string[]
  /** Environment additions for the child. */
  env: Record<string, string | undefined>
  /** Working directory for the child. */
  cwd: string
  /** Blob the partition must produce; absent for the merge command. */
  blobPath?: string
}

/** Observable child-process completion. */
export interface CoverageCommandResult {
  /** Numeric process status, or `null` when a signal ended the child. */
  exitCode: number | null
  /** Terminating signal, or `null` after an ordinary exit. */
  signalCode: NodeJS.Signals | null
  /** Spawn failure recorded independently from process completion. */
  error?: string
  /** Bounded combined stdout/stderr tail repeated when the command fails. */
  outputTail?: string
}

/** Execute one coordinator command with inherited output. */
export type CoverageCommandRunner = (command: CoverageCommand) => Promise<CoverageCommandResult>

/** Construction inputs for {@link CoveragePartitionCoordinator}. */
export interface CoveragePartitionCoordinatorOptions {
  /** Repository root that owns coverage output. */
  root: string
  /** Number of concurrent single-worker Vitest processes. */
  partitions: number
  /** pnpm JavaScript or executable entrypoint from `npm_execpath`. */
  pnpmEntrypoint: string
  /** Additional arguments shared by every partition. */
  vitestArgs?: string[]
  /** Child executor, injectable for scheduler tests. */
  runCommand?: CoverageCommandRunner
  /** Instrumented inventory; collected from the workspace when absent or empty. */
  files?: readonly string[]
  /** Recorded durations paired with `files`; read from persistence when absent. */
  weights?: ReadonlyMap<string, number>
  /** Project ownership paired with `files`; collected from `vitest list` when absent. */
  projectOf?: ReadonlyMap<string, string>
  /** Optional multi-runner shard running only its assigned partition slice without merging. */
  shard?: CoverageShard
  /** Merge pre-generated shard blobs from `artifactsDir` and enforce complete inventory coverage. */
  mergeOnly?: boolean
  /** Directory receiving shard blobs/reports/manifests in shard mode or providing them in merge-only mode. */
  artifactsDir?: string
}

/**
 * Parse an optional multi-runner coverage shard (`<index>/<total>`) and ensure
 * it divides the total partition count evenly.
 * @param raw - Environment value such as `1/2`, or empty/undefined when unsharded.
 * @param partitions - Total number of partitions across all shards.
 * @returns Parsed shard specification, or undefined when unset.
 */
export function parseCoverageShard(raw: string | undefined, partitions: number): CoverageShard | undefined {
  if (raw === undefined || raw === '') return undefined
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw)
  if (match === null) {
    throw new Error(`${COVERAGE_SHARD_ENV} must be <index>/<total> with positive integers, got ${JSON.stringify(raw)}.`)
  }
  const index = Number.parseInt(match[1] ?? '', 10)
  const total = Number.parseInt(match[2] ?? '', 10)
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 2 || index < 1 || index > total) {
    throw new Error(`${COVERAGE_SHARD_ENV} requires 1 <= index <= total and total >= 2, got ${JSON.stringify(raw)}.`)
  }
  if (partitions % total !== 0) {
    throw new Error(`${COVERAGE_SHARD_ENV}=${raw} does not divide ${COVERAGE_PARTITIONS_ENV}=${String(partitions)} evenly.`)
  }
  return { index, total }
}

/**
 * Compute a shard's contiguous range of 1-based partition numbers.
 * @param partitions - Total number of partitions.
 * @param shard - One shard (`index`/`total`).
 * @returns Sorted 1-based partition indices owned by the shard.
 */
export function assignedPartitionIndices(partitions: number, shard: CoverageShard): number[] {
  if (partitions % shard.total !== 0) {
    throw new Error(`coverage shard ${shard.index}/${shard.total} does not divide ${String(partitions)} partitions evenly.`)
  }
  const perShard = partitions / shard.total
  const first = (shard.index - 1) * perShard + 1
  return Array.from({ length: perShard }, (_, offset) => first + offset)
}

const FLAT_ARTIFACT_SUBDIRS = new Set(['blobs', 'manifests', 'reports'])
const SHARD_ATTEMPT_DIR_PATTERN = /^([a-z0-9][a-z0-9-]*-shard)-(0|[1-9]\d*)-([1-9]\d*)$/

/**
 * Resolve the artifact root directories to merge from `artifactsDir`.
 * Accepts either one flat directory holding `blobs/` and `manifests/` (local or
 * pre-merged runs) or attempt-scoped CI shard subdirectories named
 * `<prefix>-shard-<index>-<attempt>`, selecting the highest numeric run attempt
 * for each shard index so `gh run rerun --failed` combines retried shards with
 * shards that already passed on an earlier attempt without mixing stale attempts.
 * @param artifactsDir - Directory containing flat shard outputs or per-attempt shard subdirectories.
 * @returns Artifact root directories ordered by shard index whose manifests and blobs should be merged.
 */
export async function resolveCoverageArtifactRoots(artifactsDir: string): Promise<string[]> {
  const entries = await readdir(artifactsDir, { withFileTypes: true })
  if (entries.length === 0) {
    throw new Error(`coverage partitions: artifact directory ${artifactsDir} is empty.`)
  }
  const hasFlatSubdir = entries.some(entry => entry.isDirectory() && FLAT_ARTIFACT_SUBDIRS.has(entry.name))
  if (hasFlatSubdir) {
    const unexpected = entries
      .filter(entry => !entry.isDirectory() || !FLAT_ARTIFACT_SUBDIRS.has(entry.name))
      .map(entry => entry.name)
      .sort()
    if (unexpected.length > 0) {
      throw new Error(
        `coverage partitions: flat artifact directory ${artifactsDir} contains unexpected entries: ${unexpected.join(', ')}.`,
      )
    }
    return [artifactsDir]
  }

  let prefix: string | undefined
  const latestByShard = new Map<number, { attempt: number; path: string }>()
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      throw new Error(
        `coverage partitions: unexpected file ${entry.name} in sharded artifact directory ${artifactsDir}.`,
      )
    }
    const match = SHARD_ATTEMPT_DIR_PATTERN.exec(entry.name)
    if (match === null) {
      throw new Error(
        `coverage partitions: unexpected subdirectory ${entry.name} in ${artifactsDir}; `
        + 'expected <prefix>-shard-<index>-<attempt>.',
      )
    }
    const entryPrefix = match[1] ?? ''
    const shardIndex = Number.parseInt(match[2] ?? '', 10)
    const attempt = Number.parseInt(match[3] ?? '', 10)
    if (prefix === undefined) prefix = entryPrefix
    else if (prefix !== entryPrefix) {
      throw new Error(
        `coverage partitions: mixed shard artifact prefixes in ${artifactsDir}: ${prefix} vs ${entryPrefix}.`,
      )
    }
    const existing = latestByShard.get(shardIndex)
    if (existing === undefined || attempt > existing.attempt) {
      latestByShard.set(shardIndex, { attempt, path: join(artifactsDir, entry.name) })
    }
  }
  return [...latestByShard.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, selected]) => selected.path)
}

/** Parse an optional coverage partition count. */
export function parseCoveragePartitionCount(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 2 || String(parsed) !== raw) {
    throw new Error(`${COVERAGE_PARTITIONS_ENV} must be an integer greater than 1, got ${JSON.stringify(raw)}.`)
  }
  return parsed
}

/**
 * Resolve the paired Vitest timeout arguments used by coverage partitions.
 * `--hookTimeout` travels with the test budget because setup and teardown pay
 * the same host contention the raised test budget accounts for: fixtures that
 * await child exit or retry Windows handle release spend that cost in
 * `afterEach`, where Vitest's separate 10 s default would otherwise fail a
 * suite whose cases all passed.
 * @param raw - the configured millisecond budget, or undefined to keep Vitest's defaults.
 * @returns the budget in milliseconds, or undefined when unset.
 * @throws when the value is set and is not a positive integer.
 */
function parseCoverageTestTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== raw) {
    throw new Error(`${COVERAGE_TEST_TIMEOUT_ENV} must be a positive integer, got ${JSON.stringify(raw)}.`)
  }
  return parsed
}

/** The Vitest `test` options one lane budget sets in each inline project. */
export type CoverageTestTimeoutOptions = Pick<TestUserConfig, 'testTimeout' | 'hookTimeout' | 'expect'>

/**
 * Resolve the Vitest test options that apply one lane budget to the per-test,
 * hook, and `expect.poll` defaults together. The hook budget travels with the
 * test budget because setup and teardown pay the same host contention the
 * raised test budget accounts for: fixtures that await child exit or retry
 * Windows handle release spend that cost in `afterEach`, where Vitest's
 * separate 10 s default would otherwise fail a suite whose cases all passed.
 * The root `vitest.config.ts` spreads these into each inline project, so the
 * budget governs every Vitest run of that config in an environment carrying
 * the variable, whichever gate or script starts it. The config, not a CLI
 * flag, is the only route into inline projects: Vitest forwards a fixed list
 * of CLI overrides into projects, and `--hookTimeout` and
 * `--expect.poll.timeout` are not on it (only `--testTimeout` is). Explicit
 * `describe`, case, and fixture timeouts remain authoritative.
 * @param raw - the configured millisecond budget, or undefined to keep Vitest's defaults.
 * @returns the options to spread into a project's `test` block, empty when unset.
 */
export function coverageTestTimeoutOptions(raw: string | undefined): CoverageTestTimeoutOptions {
  const timeout = parseCoverageTestTimeout(raw)
  if (timeout === undefined) return {}
  return { testTimeout: timeout, hookTimeout: timeout, expect: { poll: { timeout } } }
}

/** Remove pnpm's package-script separator before forwarding Vitest arguments. */
export function forwardedCoverageArgs(args: readonly string[]): string[] {
  return [...args.slice(args[0] === '--' ? 1 : 0)]
}

/**
 * Weight assigned to a file with no recorded duration. One millisecond keeps
 * the LPT assignment purely duration-driven once history exists, while a
 * first run (no cache at all) degrades to an even file-count split.
 */
const UNKNOWN_FILE_WEIGHT = 1

/**
 * Coordinator-maintained duration history. CI removes `node_modules/.vite`
 * on every checkout, so Vitest's own cache never survives there; this
 * gitignored file at the repository root carries recorded durations across
 * runs on a persistent checkout (self-hosted runners).
 */
export const COVERAGE_TIMINGS_FILE = '.coverage-times.json'

/** Stable runner resource class supplied by CI when recording scheduling weights. */
export const COVERAGE_TIMING_PROFILE_ENV = 'DSH_COVERAGE_TIMING_PROFILE'

const TIMING_CACHE_VERSION = 1
const TIMING_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const TIMING_POLICY_INPUTS = [
  'package.json', 'pnpm-lock.yaml', 'vitest.config.ts', 'vitest.shared.ts',
  'scripts/coverage-policy.ts', 'scripts/coverage-exempt.ts', 'scripts/coverage-partitions.ts',
] as const

/** Identity of the toolchain and resource class that produced scheduling weights. */
function timingIdentity(root: string): string {
  const inputs = createHash('sha256')
  for (const file of TIMING_POLICY_INPUTS) {
    const path = join(root, file)
    const contents = existsSync(path) ? readFileSync(path) : Buffer.alloc(0)
    inputs.update(`${file.length}:${file}:${contents.length}:`).update(contents)
  }
  return JSON.stringify({
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    runnerOS: process.env.RUNNER_OS ?? process.platform,
    profile: process.env[COVERAGE_TIMING_PROFILE_ENV] ?? `cpu-${availableParallelism()}`,
    partitions: process.env[COVERAGE_PARTITIONS_ENV] ?? 'unspecified',
    policy: inputs.digest('hex'),
  })
}

/** Resolve the cache namespace without making cached durations an acceptance result.
 * @param root - repository whose toolchain and coverage policy own the timings.
 * @returns environment-specific key prefix; callers may append the run identity for immutable caches.
 */
export function coverageTimingCacheKey(root: string): string {
  return `coverage-times-v${TIMING_CACHE_VERSION}-${createHash('sha256').update(timingIdentity(root)).digest('hex')}`
}

/** A duration key may schedule only a repository-relative test path. */
function validTimingPath(path: string): boolean {
  return !path.startsWith('/') && !path.includes('\\') && !path.includes(':')
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
    && /\.spec\.(?:ts|tsx)$/.test(path)
}

/**
 * The instrumented inventory: every file plus the Vitest project it belongs
 * to (`thread-safe` or `process-bound`). Preserving the per-project split
 * matters because the projects are mutually exclusive: a file's own project
 * must run it exactly once, so a partition config cannot hand the whole
 * partition list to every project.
 */
export interface InstrumentedInventory {
  files: string[]
  /** Project name per file; the pool prefix of the `vitest list` line. */
  projectOf: Map<string, string>
}

/**
 * Parse Vitest's JSON file inventory, excluding uninstrumented heavy suites.
 * @param output - JSON written by `vitest list --filesOnly --json=<file>`.
 * @param root - repository root used to make file paths relative.
 * @returns sorted test files and their owning Vitest projects.
 * @throws when a record is malformed or a file has multiple project assignments.
 */
export function parseFileInventory(output: string, root: string): InstrumentedInventory {
  const entries: unknown = JSON.parse(output)
  if (!Array.isArray(entries)) throw new Error('coverage inventory must be a JSON array')
  const files = new Set<string>()
  const projectOf = new Map<string, string>()
  for (const value of entries) {
    const entry: unknown = value
    if (entry === null || typeof entry !== 'object' || !('file' in entry) || typeof entry.file !== 'string'
      || !('projectName' in entry) || (entry.projectName !== 'thread-safe' && entry.projectName !== 'process-bound')) {
      throw new Error('coverage inventory requires a file and its thread-safe or process-bound project')
    }
    const file = relative(root, entry.file).split(sep).join('/')
    if (files.has(file)) throw new Error(`coverage inventory lists ${file} more than once`)
    files.add(file)
    projectOf.set(file, entry.projectName)
  }
  for (const suite of coverageExemptHeavySuites) {
    for (const file of globSync(suite.exclude, { cwd: root })) {
      // globSync returns platform separators on Windows; the parsed inventory
      // and Vitest include patterns both use forward slashes.
      const normalized = file.split('\\').join('/')
      files.delete(normalized)
      projectOf.delete(normalized)
    }
  }
  return { files: [...files].sort(), projectOf }
}

/**
 * Collect the instrumented coverage inventory from a `vitest list --filesOnly`
 * run: no test collection and no worker pool, just the file list. Caller
 * filters (positional args after `--`) narrow the list before the exempt
 * heavy suites are removed here because `vitest list` does not apply the
 * `COVERAGE_EXEMPT_ENV` exclusion.
 */
async function collectInstrumentedFiles(
  root: string,
  pnpmEntrypoint: string,
  inventoryPath: string,
  filters: readonly string[] = [],
): Promise<InstrumentedInventory> {
  const invocation = pnpmInvocation(['exec', 'vitest', 'list', '--filesOnly', `--json=${inventoryPath}`, ...filters], { npm_execpath: pnpmEntrypoint })
  await runListCommand(invocation.command, invocation.args, root)
  return parseFileInventory(await readFile(inventoryPath, 'utf8'), root)
}

/** Wait for `vitest list` to write its JSON file, or throw with exit code and stderr. */
function runListCommand(command: string, args: string[], root: string): Promise<void> {
  return new Promise((resolveList, rejectList) => {
    const child = spawn(command, args, { cwd: root, env: process.env, stdio: ['ignore', 'ignore', 'pipe'] })
    let errorOutput = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { errorOutput += chunk })
    child.once('error', (error: Error) => { rejectList(error) })
    child.once('close', (code) => {
      if (code === 0) resolveList()
      else rejectList(new Error(`vitest list exited with ${String(code ?? 'signal')}${errorOutput === '' ? '' : `: ${errorOutput.trim().slice(0, 300)}`}`))
    })
  })
}

/**
 * Read successful instrumented-run durations when their environment and policy
 * still apply. Vitest's ordinary result cache has neither this identity nor a
 * complete coverage verdict, so its failed or uninstrumented timings are not used.
 */
export function readFileDurations(root: string): Map<string, number> {
  return readPersistedDurations(root)
}

/** Read the coordinator's persisted duration map; empty when absent or corrupt. */
function readPersistedDurations(root: string): Map<string, number> {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(join(root, COVERAGE_TIMINGS_FILE), 'utf8')) as unknown
  } catch {
    return new Map()
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return new Map()
  const record = raw as Record<string, unknown>
  if (record.version !== TIMING_CACHE_VERSION || record.identity !== timingIdentity(root)
    || typeof record.recordedAt !== 'number' || !Number.isFinite(record.recordedAt)
    || record.recordedAt > Date.now() || Date.now() - record.recordedAt > TIMING_CACHE_MAX_AGE_MS
    || record.durations === null || typeof record.durations !== 'object' || Array.isArray(record.durations)) return new Map()
  const durations = new Map<string, number>()
  for (const [file, duration] of Object.entries(record.durations)) {
    if (!validTimingPath(file) || typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) return new Map()
    durations.set(file, duration)
  }
  return durations
}

/**
 * Merge new durations into the persisted file and rewrite it. A fresh run's
 * measurements overwrite earlier ones, so the history tracks the latest
 * checkout's behavior; entries whose file no longer exists in the current
 * inventory are dropped, so deleted or renamed specs never linger with stale
 * weights.
 */
export function writeFileDurations(
  root: string,
  durations: ReadonlyMap<string, number>,
  currentFiles?: readonly string[],
): void {
  if (durations.size === 0) return
  const merged = new Map(readPersistedDurations(root))
  for (const [file, duration] of durations) {
    if (validTimingPath(file) && Number.isFinite(duration) && duration >= 0) merged.set(file, duration)
  }
  if (currentFiles !== undefined) {
    const present = new Set(currentFiles)
    for (const file of [...merged.keys()]) {
      if (!present.has(file)) merged.delete(file)
    }
  }
  writeFileSync(join(root, COVERAGE_TIMINGS_FILE), `${JSON.stringify({
    version: TIMING_CACHE_VERSION,
    identity: timingIdentity(root),
    recordedAt: Date.now(),
    durations: Object.fromEntries([...merged].sort(([left], [right]) => left.localeCompare(right))),
  }, null, 1)}\n`, 'utf8')
}

/**
 * Extract per-file durations from Vitest JSON reporter outputs (one per
 * partition). Each `testResults` entry names an absolute spec path and carries
 * `startTime`/`endTime`; the difference is the file's recorded duration.
 */
export function collectPartitionDurations(reportFiles: readonly string[], root: string): Map<string, number> {
  const durations = new Map<string, number>()
  for (const file of reportFiles) {
    let report: { testResults?: Array<{ name?: unknown; startTime?: number; endTime?: number }> }
    try {
      report = JSON.parse(readFileSync(file, 'utf8')) as { testResults?: Array<{ name?: unknown; startTime?: number; endTime?: number }> }
    } catch {
      continue
    }
    for (const result of report.testResults ?? []) {
      if (typeof result.name !== 'string' || typeof result.startTime !== 'number' || typeof result.endTime !== 'number') continue
      const relativePath = relative(root, result.name).split(sep).join('/')
      durations.set(relativePath, Math.max(0, result.endTime - result.startTime))
    }
  }
  return durations
}

/**
 * Assign files to partitions by longest-processing-time: heavier files are
 * seeded first into the currently lightest partition, so recorded durations
 * (and the import/environment cost that scales with a partition's file set)
 * spread instead of piling into whichever shard the hash lands them in. A
 * min-heap over the buckets keeps each placement at O(log partitions).
 * @returns one file list per partition, every partition non-empty.
 */
export function assignWeightedPartitions(
  files: readonly string[],
  weights: ReadonlyMap<string, number>,
  partitions: number,
): string[][] {
  if (files.length === 0) return Array.from({ length: partitions }, () => [])
  const weighted = files
    .map(file => ({ file, weight: weights.get(file) ?? UNKNOWN_FILE_WEIGHT }))
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file))
  const buckets = Array.from({ length: partitions }, () => ({ sum: 0, files: [] as string[] }))
  // Min-heap of bucket indices ordered by (sum, file count); equal sums pick
  // the leaner bucket so a duration-sparse inventory still balances file count.
  const heap = buckets.map((_, index) => index)
  for (const { file, weight } of weighted) {
    const top = heap[0]
    if (top === undefined) throw new Error('coverage partitions: partition heap index is out of bounds.')
    const bucket = buckets[top]
    if (bucket === undefined) throw new Error('coverage partitions: partition bucket is missing.')
    bucket.sum += weight
    bucket.files.push(file)
    siftDown(buckets, heap, 0)
  }
  return buckets.map(bucket => bucket.files)
}

/** Restore the min-heap property after the root bucket grew heavier. */
function siftDown(
  buckets: Array<{ sum: number; files: string[] }>,
  heap: number[],
  index: number,
): void {
  const size = heap.length
  for (;;) {
    const left = 2 * index + 1
    const right = 2 * index + 2
    let smallest = index
    let smallestBucket = bucketAt(buckets, heap, index)
    const leftBucket = left < size ? bucketAt(buckets, heap, left) : undefined
    const rightBucket = right < size ? bucketAt(buckets, heap, right) : undefined
    if (leftBucket !== undefined && smallestBucket !== undefined && bucketLess(leftBucket, smallestBucket)) {
      smallest = left
      smallestBucket = leftBucket
    }
    if (rightBucket !== undefined && smallestBucket !== undefined && bucketLess(rightBucket, smallestBucket)) {
      smallest = right
    }
    if (smallest === index) return
    const moved = heap[index]
    const replacement = heap[smallest]
    if (moved === undefined || replacement === undefined) return
    heap[index] = replacement
    heap[smallest] = moved
    index = smallest
  }
}

/** Read the bucket at a heap position, or undefined when the index is absent. */
function bucketAt(
  buckets: Array<{ sum: number; files: string[] }>,
  heap: number[],
  index: number,
): { sum: number; files: string[] } | undefined {
  const bucketIndex = heap[index]
  return bucketIndex === undefined ? undefined : buckets[bucketIndex]
}

/** Order buckets by total weight, then by file count, then by nothing (stable). */
function bucketLess(
  left: { sum: number; files: string[] } | undefined,
  right: { sum: number; files: string[] } | undefined,
): boolean {
  if (left === undefined || right === undefined) return left !== undefined
  if (left.sum !== right.sum) return left.sum < right.sum
  return left.files.length < right.files.length
}

/** Sum of a partition's file weights; unknown weights count as one. */
function partitionWeight(files: readonly string[], weights: ReadonlyMap<string, number>): number {
  return files.reduce((sum, file) => sum + (weights.get(file) ?? UNKNOWN_FILE_WEIGHT), 0)
}

/**
 * Source of one partition's temporary Vitest config: the workspace config
 * with `test.include` narrowed to the partition's file list, per project.
 * The config sits under `coverage/.partitioned/`, so the workspace config is
 * two directories up, and the partition processes run with cwd at the
 * repository root (Vite resolves the relative include patterns against it).
 * Each project keeps only the files that belong to it: the projects are
 * mutually exclusive, so handing the whole partition list to every project
 * would run plain files twice (once per project).
 */
function partitionConfigSource(
  files: readonly string[],
  projectOf: ReadonlyMap<string, string>,
): string {
  const threadSafe = JSON.stringify(files.filter(file => projectOf.get(file) !== 'process-bound').map(file => file.split('\\').join('/')))
  const processBound = JSON.stringify(files.filter(file => projectOf.get(file) === 'process-bound').map(file => file.split('\\').join('/')))
  return [
    "import base from '../../vitest.config.ts'",
    'export default {',
    '  ...base,',
    '  test: {',
    '    ...base.test,',
    '    projects: (base.test.projects ?? []).map(project => ({',
    '      ...project,',
    '      test: {',
    '        ...project.test,',
    '        include: project.test.name === \'process-bound\' ? ' + processBound + ' : ' + threadSafe + ',',
    '      },',
    '    })),',
    '  },',
    '}',
    '',
  ].join('\n')
}

/** Run instrumented partitions, validate their blobs, and merge once. */
export class CoveragePartitionCoordinator {
  private readonly root: string
  private readonly partitions: number
  private readonly pnpmEntrypoint: string
  private readonly vitestArgs: string[]
  private readonly runCommand: CoverageCommandRunner
  private readonly files: readonly string[]
  private readonly weights: ReadonlyMap<string, number> | undefined
  private projectOf = new Map<string, string>()
  private readonly temporaryRoot: string
  private readonly blobsRoot: string
  private readonly shard: CoverageShard | undefined
  private readonly mergeOnly: boolean
  private readonly artifactsDir: string | undefined

  /** Create a coordinator from validated process-independent inputs. */
  public constructor(options: CoveragePartitionCoordinatorOptions) {
    if (!Number.isSafeInteger(options.partitions) || options.partitions < 2) {
      throw new Error(`coverage partitions must be an integer greater than 1, got ${String(options.partitions)}.`)
    }
    if (options.shard !== undefined && options.mergeOnly === true) {
      throw new Error('coverage partitions: shard and mergeOnly cannot be enabled together.')
    }
    if ((options.shard !== undefined || options.mergeOnly === true) && (options.artifactsDir === undefined || options.artifactsDir === '')) {
      throw new Error(`coverage partitions: ${COVERAGE_ARTIFACTS_DIR_ENV} is required for shard and merge-only modes.`)
    }
    if (options.shard !== undefined && options.partitions % options.shard.total !== 0) {
      throw new Error(`coverage partitions: shard ${options.shard.index}/${options.shard.total} does not divide ${String(options.partitions)} partitions evenly.`)
    }
    this.root = options.root
    this.partitions = options.partitions
    this.pnpmEntrypoint = options.pnpmEntrypoint
    this.vitestArgs = options.vitestArgs ?? []
    this.runCommand = options.runCommand ?? runCoverageCommand
    this.files = options.files ?? []
    this.weights = options.weights
    this.projectOf = new Map(options.projectOf ?? [])
    this.temporaryRoot = join(this.root, 'coverage', '.partitioned')
    this.blobsRoot = join(this.temporaryRoot, 'blobs')
    this.shard = options.shard
    this.mergeOnly = options.mergeOnly === true
    this.artifactsDir = options.artifactsDir === undefined ? undefined : join(this.root, options.artifactsDir)
    if (this.artifactsDir !== undefined) {
      const coverageRoot = join(this.root, 'coverage')
      const rel = relative(coverageRoot, this.artifactsDir)
      if (rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))) {
        throw new Error(`coverage partitions: ${COVERAGE_ARTIFACTS_DIR_ENV} must not reside inside coverage/ (removed before each run).`)
      }
    }
  }

  /**
   * Run every partition before one merged threshold check, or execute one
   * shard / merge-only phase when distributed across runners.
   * @returns zero only when every executed partition and (outside shard mode) the merge command succeed.
   */
  public async run(): Promise<number> {
    const output = join(this.root, 'coverage')
    return withFileLock(output, () => this.runExclusive(output), { waitMs: 0 })
  }

  /** Keep ownership through cleanup so only one coordinator can replace a checkout's reports. */
  private async runExclusive(output: string): Promise<number> {
    await removeOwnedTree(output)
    await mkdir(this.blobsRoot, { recursive: true })

    try {
      if (this.mergeOnly) return await this.runMergeOnly()
      const assignments = await this.assignFiles()
      this.assertNonEmptyAssignments(assignments)
      const ownedIndices = this.shard === undefined
        ? assignments.map((_, index) => index + 1)
        : assignedPartitionIndices(this.partitions, this.shard)
      const configPaths = await this.writePartitionConfigs(assignments, ownedIndices)
      const commands = ownedIndices.map((partitionNumber, idx) => this.partitionCommand(partitionNumber, configPaths[idx] ?? ''))
      const results = await Promise.all(commands.map(async (command) => {
        console.log(`coverage-partitions: start ${command.label}`)
        const result = await this.runCommand(command)
        if (commandFailed(result)) {
          console.error(`coverage-partitions: FAIL ${command.label} (${commandFailureReason(result)})`)
          if (result.outputTail !== undefined && result.outputTail !== '') {
            console.error(`coverage-partitions: output tail for ${command.label}:\n${result.outputTail}`)
          }
        }
        return result
      }))
      await this.assertCompleteBlobSet(commands)
      if (this.shard !== undefined) {
        await this.exportShardArtifacts(ownedIndices, assignments)
        return results.some(commandFailed) ? 1 : 0
      }

      const mergeCommand = this.mergeCommand()
      console.log(`coverage-partitions: start ${mergeCommand.label}`)
      const mergeResult = await this.runCommand(mergeCommand)
      const failed = results.some(commandFailed) || commandFailed(mergeResult)
      // Partial or failed executions are not comparable timing samples.
      const completeInventory = this.vitestArgs.every(argument =>
        /^--(?:testTimeout|expect\.poll\.timeout|hookTimeout)=\d+$/.test(argument))
      if (!failed && completeInventory) this.persistDurations(this.partitions)
      return failed ? 1 : 0
    } finally {
      await removeOwnedTree(this.temporaryRoot)
    }
  }

  /** Export a shard's blobs, duration reports, and exact file manifests for the merge runner. */
  private async exportShardArtifacts(ownedIndices: readonly number[], assignments: readonly (readonly string[])[]): Promise<void> {
    const dir = this.requireArtifactsDir()
    const blobsDir = join(dir, 'blobs')
    const reportsDir = join(dir, 'reports')
    const manifestsDir = join(dir, 'manifests')
    await mkdir(blobsDir, { recursive: true })
    await mkdir(reportsDir, { recursive: true })
    await mkdir(manifestsDir, { recursive: true })
    for (const partitionNumber of ownedIndices) {
      await copyFile(join(this.blobsRoot, `partition-${partitionNumber}.json`), join(blobsDir, `partition-${partitionNumber}.json`))
      const reportSource = join(this.temporaryRoot, `partition-${partitionNumber}.report.json`)
      if (existsSync(reportSource)) {
        await copyFile(reportSource, join(reportsDir, `partition-${partitionNumber}.report.json`))
      }
      const files = [...(assignments[partitionNumber - 1] ?? [])].sort()
      await writeFile(join(manifestsDir, `partition-${partitionNumber}.files.json`), `${JSON.stringify(files, null, 2)}\n`, 'utf8')
    }
  }

  /**
   * Verify that pre-generated shard manifests form an exact disjoint partition
   * of the current repository inventory, then merge all blobs with full
   * per-file V8 threshold enforcement.
   */
  private async runMergeOnly(): Promise<number> {
    const dir = this.requireArtifactsDir()
    const artifactRoots = await resolveCoverageArtifactRoots(dir)
    console.log(`coverage-partitions: merging artifacts from ${artifactRoots.map(root => this.relativePath(root)).join(', ')}`)
    const expectedFiles = await this.collectAuthoritativeFiles()
    const seen = new Set<string>()
    const duplicates: string[] = []
    const ownerByPartition = new Map<number, string>()
    for (let partitionNumber = 1; partitionNumber <= this.partitions; partitionNumber++) {
      const manifestName = `partition-${partitionNumber}.files.json`
      const manifestOwners = artifactRoots.filter(root => existsSync(join(root, 'manifests', manifestName)))
      if (manifestOwners.length === 0) {
        throw new Error(
          `coverage partitions: missing shard manifest ${manifestName} in ${artifactRoots.map(root => this.relativePath(root)).join(', ')}.`,
        )
      }
      if (manifestOwners.length > 1) {
        throw new Error(
          `coverage partitions: duplicate shard manifest ${manifestName} across ${manifestOwners.map(root => this.relativePath(root)).join(', ')}.`,
        )
      }
      const ownerRoot = manifestOwners[0]
      if (ownerRoot === undefined) {
        throw new Error(`coverage partitions: missing owner root for ${manifestName}.`)
      }
      ownerByPartition.set(partitionNumber, ownerRoot)
      const manifestPath = join(ownerRoot, 'manifests', manifestName)
      const raw: unknown = JSON.parse(await readFile(manifestPath, 'utf8'))
      if (!Array.isArray(raw) || raw.length === 0 || !raw.every((entry): entry is string => typeof entry === 'string')) {
        throw new Error(`coverage partitions: invalid shard manifest ${manifestPath}.`)
      }
      for (const file of raw) {
        if (seen.has(file)) duplicates.push(file)
        else seen.add(file)
      }
    }
    const missing = expectedFiles.filter(file => !seen.has(file))
    const unexpected = [...seen].filter(file => !expectedFiles.includes(file))
    if (duplicates.length > 0 || missing.length > 0 || unexpected.length > 0) {
      throw new Error(
        'coverage partitions: shard manifests do not match the current inventory '
        + `(duplicates=${duplicates.length}, missing=${missing.length}, unexpected=${unexpected.length}).`,
      )
    }

    const expectedBlobs: CoverageCommand[] = []
    const reportFiles: string[] = []
    for (let partitionNumber = 1; partitionNumber <= this.partitions; partitionNumber++) {
      const ownerRoot = ownerByPartition.get(partitionNumber)
      if (ownerRoot === undefined) {
        throw new Error(`coverage partitions: missing shard owner for partition ${partitionNumber}.`)
      }
      const blobName = `partition-${partitionNumber}.json`
      const blobOwners = artifactRoots.filter(root => existsSync(join(root, 'blobs', blobName)))
      if (blobOwners.length !== 1 || blobOwners[0] !== ownerRoot) {
        throw new Error(
          `coverage partitions: shard blob ${blobName} must exist uniquely in ${this.relativePath(ownerRoot)}, `
          + `found in ${JSON.stringify(blobOwners.map(root => this.relativePath(root)))}.`,
        )
      }
      const source = join(ownerRoot, 'blobs', blobName)
      const dest = join(this.blobsRoot, blobName)
      await copyFile(source, dest)
      expectedBlobs.push({ label: `partition ${partitionNumber}/${this.partitions}`, command: '', args: [], env: {}, cwd: this.root, blobPath: dest })
      reportFiles.push(join(ownerRoot, 'reports', `partition-${partitionNumber}.report.json`))
    }
    await this.assertCompleteBlobSet(expectedBlobs)

    const mergeCommand = this.mergeCommand()
    console.log(`coverage-partitions: start ${mergeCommand.label}`)
    const mergeResult = await this.runCommand(mergeCommand)
    if (commandFailed(mergeResult)) return 1

    const durations = collectPartitionDurations(reportFiles, this.root)
    if (durations.size > 0) writeFileDurations(this.root, durations, expectedFiles)
    return 0
  }

  private requireArtifactsDir(): string {
    if (this.artifactsDir === undefined) {
      throw new Error(`coverage partitions: ${COVERAGE_ARTIFACTS_DIR_ENV} is required for shard and merge-only modes.`)
    }
    return this.artifactsDir
  }

  private async collectAuthoritativeFiles(): Promise<string[]> {
    if (this.files.length > 0) return [...this.files].sort()
    const separator = this.vitestArgs.indexOf('--')
    const filters = separator >= 0 ? this.vitestArgs.slice(separator + 1) : []
    const inventory = await collectInstrumentedFiles(this.root, this.pnpmEntrypoint, join(this.temporaryRoot, 'inventory.json'), filters)
    this.projectOf = inventory.projectOf
    return inventory.files
  }

  /**
   * Refuse an empty partition: Vitest treats a config with no matching files
   * as "run everything", so an empty bucket would silently execute the whole
   * suite once per empty partition.
   */
  private assertNonEmptyAssignments(assignments: readonly (readonly string[])[]): void {
    const empty = assignments.findIndex(files => files.length === 0)
    if (empty >= 0) {
      throw new Error(
        `coverage partitions: partition ${empty + 1}/${this.partitions} has no files; `
        + 'the instrumented inventory is empty or smaller than the partition count.',
      )
    }
  }

  /** Persist measured per-file durations so the next run can weight by them. */
  private persistDurations(partitionCount: number): void {
    const reportFiles = Array.from(
      { length: partitionCount },
      (_, index) => join(this.temporaryRoot, `partition-${index + 1}.report.json`),
    )
    const currentFiles = this.projectOf.size > 0 ? [...this.projectOf.keys()] : undefined
    writeFileDurations(this.root, collectPartitionDurations(reportFiles, this.root), currentFiles)
  }

  /**
   * Fix shard ownership from the sorted inventory before using local timing
   * weights. Within each shard, schedule heavier partitions first.
   */
  private async assignFiles(): Promise<string[][]> {
    let files: readonly string[]
    let weights: ReadonlyMap<string, number>
    if (this.files.length > 0) {
      files = this.files
      weights = this.weights ?? new Map()
    } else {
      // Positional filters live after the `--` separator; options and their
      // values (`--testTimeout 5000`) must never be mistaken for filters.
      const separator = this.vitestArgs.indexOf('--')
      const filters = separator >= 0 ? this.vitestArgs.slice(separator + 1) : []
      const inventory = await collectInstrumentedFiles(this.root, this.pnpmEntrypoint, join(this.temporaryRoot, 'inventory.json'), filters)
      files = inventory.files
      this.projectOf = inventory.projectOf
      weights = readFileDurations(this.root)
    }
    const shardCount = this.shard?.total ?? 1
    let filesByShard = [files]
    if (shardCount > 1) {
      const ordered = [...files].sort()
      filesByShard = Array.from({ length: shardCount }, (_, shardIndex) =>
        ordered.filter((_, fileIndex) => fileIndex % shardCount === shardIndex))
    }
    return filesByShard.flatMap((group) => {
      const buckets = assignWeightedPartitions(group, weights, this.partitions / shardCount)
      return buckets.sort((left, right) => partitionWeight(right, weights) - partitionWeight(left, weights))
    })
  }

  /**
   * Write one temporary Vitest config per partition whose `include` (top level
   * and per project) is the partition's file list. Passing files on the
   * command line exceeded the Windows CreateProcess limit once a partition
   * held a few hundred paths, so each partition instead points Vitest at a
   * short `--config` path.
   */
  private async writePartitionConfigs(
    assignments: readonly (readonly string[])[],
    ownedIndices: readonly number[],
  ): Promise<string[]> {
    return await Promise.all(ownedIndices.map(async (partitionNumber) => {
      const files = assignments[partitionNumber - 1] ?? []
      const configPath = join(this.temporaryRoot, `vitest-partition-${partitionNumber}.config.ts`)
      await writeFile(configPath, partitionConfigSource(files, this.projectOf), 'utf8')
      return configPath
    }))
  }

  private partitionCommand(index: number, configPath: string): CoverageCommand {
    const blobPath = join(this.blobsRoot, `partition-${index}.json`)
    const reportsDirectory = join(this.temporaryRoot, `coverage-${index}`)
    const jsonReportPath = join(this.temporaryRoot, `partition-${index}.report.json`)
    const invocation = pnpmInvocation([
      'exec',
      'vitest',
      'run',
      '--coverage',
      '--coverage.reportOnFailure',
      '--maxWorkers=1',
      `--config=${this.relativePath(configPath)}`,
      '--reporter=default',
      '--reporter=blob',
      '--reporter=json',
      `--reporter=${CANONICAL_LOCATIONS_REPORTER}`,
      `--outputFile.blob=${this.relativePath(blobPath)}`,
      `--outputFile.json=${this.relativePath(jsonReportPath)}`,
      `--coverage.reportsDirectory=${this.relativePath(reportsDirectory)}`,
      ...this.vitestArgs,
    ], { npm_execpath: this.pnpmEntrypoint })
    return {
      label: `partition ${index}/${this.partitions}`,
      ...invocation,
      env: {
        [COVERAGE_PARTITIONS_ENV]: undefined,
        [COVERAGE_PARTITION_MODE_ENV]: '1',
      },
      cwd: this.root,
      blobPath,
    }
  }

  private mergeCommand(): CoverageCommand {
    const invocation = pnpmInvocation([
      'exec',
      'vitest',
      `--merge-reports=${this.relativePath(this.blobsRoot)}`,
      '--coverage',
    ], { npm_execpath: this.pnpmEntrypoint })
    return {
      label: 'merged coverage report',
      ...invocation,
      env: {
        [COVERAGE_PARTITIONS_ENV]: undefined,
        [COVERAGE_PARTITION_MODE_ENV]: undefined,
      },
      cwd: this.root,
    }
  }

  private relativePath(path: string): string {
    return relative(this.root, path).split(sep).join('/')
  }

  private async assertCompleteBlobSet(commands: CoverageCommand[]): Promise<void> {
    const expected = commands.map((command) => {
      if (command.blobPath === undefined) throw new Error(`${command.label} has no blob path.`)
      return this.relativePath(command.blobPath)
    }).sort()
    const actual = (await readdir(this.blobsRoot))
      .map(name => this.relativePath(join(this.blobsRoot, name)))
      .sort()
    if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
      throw new Error(`coverage partitions produced ${JSON.stringify(actual)}; expected ${JSON.stringify(expected)}.`)
    }
  }
}

/** Spawn one pnpm-backed command without a platform shell. */
function runCoverageCommand(command: CoverageCommand): Promise<CoverageCommandResult> {
  return new Promise((resolveCommand) => {
    let outputTail = ''
    const env = { ...process.env }
    for (const [name, value] of Object.entries(command.env)) {
      if (value === undefined) Reflect.deleteProperty(env, name)
      else env[name] = value
    }
    const child = spawn(command.command, command.args, {
      cwd: command.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      process.stdout.write(chunk)
      outputTail = appendOutputTail(outputTail, chunk)
    })
    child.stderr.on('data', (chunk: string) => {
      process.stderr.write(chunk)
      outputTail = appendOutputTail(outputTail, chunk)
    })
    child.once('error', (error: Error) => {
      resolveCommand({ exitCode: null, signalCode: null, error: error.message, outputTail })
    })
    child.once('close', (exitCode, signalCode) => {
      resolveCommand({ exitCode, signalCode, outputTail })
    })
  })
}

function appendOutputTail(previous: string, chunk: string): string {
  const combined = previous + chunk
  return combined.length <= 65_536 ? combined : combined.slice(-65_536)
}

function commandFailed(result: CoverageCommandResult): boolean {
  return result.exitCode !== 0 || result.signalCode !== null || result.error !== undefined
}

function commandFailureReason(result: CoverageCommandResult): string {
  const facts = [
    result.error,
    result.exitCode === null ? undefined : `exit ${result.exitCode}`,
    result.signalCode === null ? undefined : `signal ${result.signalCode}`,
  ].filter((fact): fact is string => fact !== undefined)
  return facts.join(', ') || 'no exit code or signal'
}

async function removeOwnedTree(path: string): Promise<void> {
  const metadata = await lstat(path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (metadata === undefined) return
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    await unlink(path)
    return
  }
  await rm(path, { recursive: true, force: true })
}
