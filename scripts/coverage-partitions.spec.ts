import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  COVERAGE_ARTIFACTS_DIR_ENV,
  COVERAGE_PARTITION_MODE_ENV,
  COVERAGE_PARTITIONS_ENV,
  COVERAGE_SHARD_ENV,
  COVERAGE_TEST_TIMEOUT_ENV,
  COVERAGE_TIMING_PROFILE_ENV,
  COVERAGE_TIMINGS_FILE,
  CoveragePartitionCoordinator,
  assignedPartitionIndices,
  assignWeightedPartitions,
  collectPartitionDurations,
  coverageTestTimeoutOptions,
  coverageTimingCacheKey,
  forwardedCoverageArgs,
  parseCoveragePartitionCount,
  parseCoverageShard,
  parseFileInventory,
  readFileDurations,
  resolveCoverageArtifactRoots,
  writeFileDurations,
  type CoverageCommand,
  type CoverageCommandResult,
  type CoveragePartitionCoordinatorOptions,
} from './coverage-partitions.ts'
import {
  END_OF_LINE_COLUMN,
  canonicalizeEndOfLineColumns,
} from './coverage-canonical-locations.ts'

const passed: CoverageCommandResult = { exitCode: 0, signalCode: null }

/** Every temporary root created by this file, removed after each test. */
const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function writeBlob(command: CoverageCommand): Promise<void> {
  if (command.blobPath === undefined) return
  await mkdir(dirname(command.blobPath), { recursive: true })
  await writeFile(command.blobPath, '{}')
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-coverage-partitions-'))
  roots.push(root)
  return root
}

/** Write a Vitest results cache under a temporary root. */
async function writeVitestCache(root: string, entries: Array<[string, { duration: number }]>): Promise<void> {
  const cacheDir = join(root, 'node_modules/.vite/vitest/cache-hash')
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, 'results.json'), JSON.stringify({ version: '4.1.8', results: entries }))
}

/** Run the coordinator and capture every partition config's source. */
async function runCoordinatorReadingConfigs(
  root: string,
  options: Omit<CoveragePartitionCoordinatorOptions, 'root' | 'pnpmEntrypoint' | 'runCommand'>,
): Promise<Map<string, string>> {
  const configContents = new Map<string, string>()
  const runCommand = vi.fn(async (command: CoverageCommand) => {
    const configArgument = command.args.find(argument => argument.startsWith('--config='))
    if (configArgument !== undefined) {
      configContents.set(command.label, await readFile(join(root, configArgument.slice('--config='.length)), 'utf8'))
    }
    await writeBlob(command)
    return passed
  })
  const coordinator = new CoveragePartitionCoordinator({
    root,
    pnpmEntrypoint: '/pnpm.cjs',
    runCommand,
    ...options,
  })
  await expect(coordinator.run()).resolves.toBe(0)
  return configContents
}

function successfulCommandRecorder(commands: CoverageCommand[]) {
  return vi.fn(async (command: CoverageCommand) => {
    commands.push(command)
    await writeBlob(command)
    return passed
  })
}

describe('coverage partition count', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['2', 2],
    ['3', 3],
  ])('parses %j as %j', (raw, expected) => {
    expect(parseCoveragePartitionCount(raw)).toBe(expected)
  })

  it.each(['0', '1', '2.5', '02', 'many'])('rejects %j', (raw) => {
    expect(() => parseCoveragePartitionCount(raw))
      .toThrow(`${COVERAGE_PARTITIONS_ENV} must be an integer greater than 1`)
  })
})

describe('coverage partition timeout', () => {
  it('applies one configured timeout to tests, polling, and hooks', () => {
    expect(coverageTestTimeoutOptions('30000')).toEqual({
      testTimeout: 30000,
      hookTimeout: 30000,
      expect: { poll: { timeout: 30000 } },
    })
  })

  it('keeps Vitest defaults when the timeout is absent', () => {
    expect(coverageTestTimeoutOptions(undefined)).toEqual({})
  })

  it('rejects invalid timeout input', () => {
    expect(() => coverageTestTimeoutOptions('0'))
      .toThrow(`${COVERAGE_TEST_TIMEOUT_ENV} must be a positive integer`)
  })
})

describe('coverage forwarded arguments', () => {
  it('removes one package-script separator', () => {
    expect(forwardedCoverageArgs(['--', 'scripts/example.spec.ts'])).toEqual(['scripts/example.spec.ts'])
  })

  it('preserves direct arguments and a subsequent Vitest separator', () => {
    expect(forwardedCoverageArgs(['--testNamePattern=example'])).toEqual(['--testNamePattern=example'])
    expect(forwardedCoverageArgs(['--', '--', 'example'])).toEqual(['--', 'example'])
  })
})

describe('weighted partition assignment', () => {
  it('seeds the heaviest files into different partitions', () => {
    const weights = new Map<string, number>([
      ['packages/a/tests/heavy-1.spec.ts', 100],
      ['packages/a/tests/heavy-2.spec.ts', 90],
      ['packages/a/tests/heavy-3.spec.ts', 80],
      ['packages/a/tests/light.spec.ts', 1],
    ])
    const buckets = assignWeightedPartitions([...weights.keys()], weights, 3)
    expect(buckets).toHaveLength(3)
    for (const bucket of buckets) {
      expect(bucket).not.toHaveLength(0)
      expect(bucket.filter(file => file.includes('heavy'))).toHaveLength(1)
    }
  })

  it('balances total weight across partitions', () => {
    const files = Array.from({ length: 20 }, (_, index) => `packages/a/tests/file-${index}.spec.ts`)
    const weights = new Map(files.map((file, index) => [file, (index % 7) + 1]))
    const buckets = assignWeightedPartitions(files, weights, 4)
    const sums = buckets.map(bucket => bucket.reduce((sum, file) => sum + (weights.get(file) ?? 0), 0))
    const spread = Math.max(...sums) - Math.min(...sums)
    expect(spread).toBeLessThanOrEqual(7)
  })

  it('steers assignment by weight, not by file count', () => {
    // Weight-aware LPT balances three buckets to 1500 each. A file-count-only
    // rule pairs the heaviest file with the fourth (1700), so the assertion
    // only passes when recorded weights steer the assignment.
    const weights = new Map<string, number>([
      ['a.spec.ts', 1000],
      ['b.spec.ts', 900],
      ['c.spec.ts', 800],
      ['d.spec.ts', 700],
      ['e.spec.ts', 600],
      ['f.spec.ts', 500],
    ])
    const buckets = assignWeightedPartitions([...weights.keys()], weights, 3)
    const sums = buckets.map(bucket => bucket.reduce((sum, file) => sum + (weights.get(file) ?? 0), 0))
    expect(Math.max(...sums)).toBeLessThanOrEqual(1550)
  })

  it('leaves trailing empty buckets when files are scarce', () => {
    const files = ['a.spec.ts', 'b.spec.ts']
    const buckets = assignWeightedPartitions(files, new Map(), 4)
    expect(buckets.map(bucket => bucket.length).sort()).toEqual([0, 0, 1, 1])
  })

  it('returns one empty bucket per partition for an empty inventory', () => {
    expect(assignWeightedPartitions([], new Map(), 3)).toEqual([[], [], []])
  })

  it('assigns unknown-weight files evenly', () => {
    const files = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts', 'd.spec.ts']
    const buckets = assignWeightedPartitions(files, new Map(), 2)
    expect(buckets.map(bucket => bucket.length).sort()).toEqual([2, 2])
  })

  it('keeps every real inventory file exactly once regardless of cached names and weights', () => {
    const files = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts', 'new.spec.ts']
    const weights = new Map([['a.spec.ts', 10_000], ['b.spec.ts', 0], ['deleted.spec.ts', 99_000]])
    const buckets = assignWeightedPartitions(files, weights, 3)
    expect(buckets.flat().sort()).toEqual([...files].sort())
    expect(new Set(buckets.flat()).size).toBe(files.length)
  })
})

describe('coverage file inventory', () => {
  it('rejects ambiguous ownership before a file can execute in two projects', async () => {
    const root = await temporaryRoot()
    const file = join(root, 'a.spec.ts')
    expect(() => parseFileInventory(JSON.stringify([
      { file, projectName: 'thread-safe' }, { file, projectName: 'process-bound' },
    ]), root)).toThrow('more than once')
  })

  it.each(['[', '{}', '[null]', '[{}]', '[{"file":42}]', '[{"file":"a.spec.ts","projectName":"unknown"}]'])('rejects malformed inventories instead of dropping entries: %s', async (output) => {
    const root = await temporaryRoot()
    expect(() => parseFileInventory(output, root)).toThrow()
  })

  it('keeps JSON file paths and project ownership while dropping exempt suites', async () => {
    const root = await temporaryRoot()
    const exemptDir = join(root, 'packages/typert/generator/tests')
    await mkdir(exemptDir, { recursive: true })
    await writeFile(join(exemptDir, 'transform-corpus.spec.ts'), '')
    const output = JSON.stringify([
      { projectName: 'thread-safe', file: join(root, 'packages/a/tests/a.spec.ts') },
      { projectName: 'process-bound', file: join(root, 'packages/b/tests/with spaces.spec.ts') },
      { projectName: 'thread-safe', file: join(exemptDir, 'transform-corpus.spec.ts') },
    ])
    const inventory = parseFileInventory(output, root)
    expect(inventory.files).toEqual([
      'packages/a/tests/a.spec.ts',
      'packages/b/tests/with spaces.spec.ts',
    ])
    expect(inventory.projectOf.get('packages/a/tests/a.spec.ts')).toBe('thread-safe')
    expect(inventory.projectOf.get('packages/b/tests/with spaces.spec.ts')).toBe('process-bound')
  })

  it('removes only the exempt Typert generator suite from instrumented files and project assignments', async () => {
    const root = await temporaryRoot()
    const exemptFiles = ['packages/typert/generator/tests/type-model.spec.ts']
    const retainedFiles = [
      'packages/api/gateway/tests/rpc.spec.ts',
      'packages/typert/future/tests/nested/client.spec.tsx',
      'packages/typert/loader/tests/loader.spec.ts',
      'packages/typert/protocol/tests/protocol.spec.ts',
      'packages/typert/registry/tests/typert.spec.ts',
    ]
    for (const file of [...exemptFiles, ...retainedFiles]) {
      await mkdir(dirname(join(root, file)), { recursive: true })
      await writeFile(join(root, file), '')
    }
    const inventory = parseFileInventory(
      JSON.stringify([...exemptFiles, ...retainedFiles].map(file => ({ projectName: 'thread-safe', file: join(root, file) }))),
      root,
    )
    expect(inventory.files).toEqual(retainedFiles)
    expect([...inventory.projectOf]).toEqual(retainedFiles.map(file => [file, 'thread-safe']))
  })

  it('does not use unversioned Vitest timings without a successful coverage verdict', async () => {
    const root = await temporaryRoot()
    await writeVitestCache(root, [
      ['thread-safe:packages/a/tests/x.spec.ts', { duration: 10 }],
      ['process-bound:packages/a/tests/x.spec.ts', { duration: 30 }],
      ['thread-safe:packages/a/tests/y.spec.ts', { duration: 5 }],
    ])
    const durations = readFileDurations(root)
    expect(durations.size).toBe(0)
  })

  it('prefers the persisted duration file over the vitest cache', async () => {
    const root = await temporaryRoot()
    await writeVitestCache(root, [['thread-safe:packages/a/tests/x.spec.ts', { duration: 100 }]])
    writeFileDurations(root, new Map([['packages/a/tests/x.spec.ts', 42]]))
    expect(readFileDurations(root).get('packages/a/tests/x.spec.ts')).toBe(42)
  })

  it('merges new durations into the persisted file', async () => {
    const root = await temporaryRoot()
    writeFileDurations(root, new Map([['packages/a/tests/x.spec.ts', 42]]))
    writeFileDurations(root, new Map([
      ['packages/a/tests/x.spec.ts', 55],
      ['packages/a/tests/y.spec.ts', 7],
    ]))
    const durations = readFileDurations(root)
    expect(durations.get('packages/a/tests/x.spec.ts')).toBe(55)
    expect(durations.get('packages/a/tests/y.spec.ts')).toBe(7)
  })

  it('names a cache by environment and policy while preserving fresh same-environment weights', async () => {
    const root = await temporaryRoot()
    vi.stubEnv(COVERAGE_TIMING_PROFILE_ENV, 'hosted-linux-2-workers')
    const firstKey = coverageTimingCacheKey(root)
    writeFileDurations(root, new Map([['a.spec.ts', 42], ['deleted.spec.ts', 9]]))
    const saved = JSON.parse(await readFile(join(root, COVERAGE_TIMINGS_FILE), 'utf8')) as { version: number; identity: string }
    expect(saved.version).toBe(1)
    expect(JSON.parse(saved.identity)).toMatchObject({ node: process.version, platform: process.platform, arch: process.arch })
    expect(readFileDurations(root).get('a.spec.ts')).toBe(42)
    writeFileDurations(root, new Map([['new.spec.ts', 2]]), ['a.spec.ts', 'new.spec.ts'])
    expect([...readFileDurations(root)]).toEqual([['a.spec.ts', 42], ['new.spec.ts', 2]])

    vi.stubEnv(COVERAGE_TIMING_PROFILE_ENV, 'different-resource-class')
    expect(coverageTimingCacheKey(root)).not.toBe(firstKey)
    expect(readFileDurations(root).size).toBe(0)
    vi.stubEnv(COVERAGE_TIMING_PROFILE_ENV, 'hosted-linux-2-workers')
    await writeFile(join(root, 'pnpm-lock.yaml'), 'changed dependency toolchain')
    expect(coverageTimingCacheKey(root)).not.toBe(firstKey)
    expect(readFileDurations(root).size).toBe(0)
  })

  it.each(['corrupt', 'legacy', 'expired', 'future', 'negative', 'traversal'] as const)(
    'treats %s persisted data as a cold miss without reviving the unversioned fallback', async (kind) => {
      const root = await temporaryRoot()
      await writeVitestCache(root, [['thread-safe:a.spec.ts', { duration: 999 }]])
      writeFileDurations(root, new Map([['a.spec.ts', 42]]))
      const path = join(root, COVERAGE_TIMINGS_FILE)
      const saved = JSON.parse(await readFile(path, 'utf8')) as { recordedAt: number; durations: Record<string, number> }
      if (kind === 'expired') saved.recordedAt = Date.now() - 15 * 24 * 60 * 60 * 1000
      if (kind === 'future') saved.recordedAt = Date.now() + 60_000
      if (kind === 'negative') saved.durations['a.spec.ts'] = -1
      if (kind === 'traversal') saved.durations['../outside.spec.ts'] = 1
      await writeFile(path, kind === 'corrupt' ? '{' : kind === 'legacy' ? '{"a.spec.ts":42}' : JSON.stringify(saved))
      expect(readFileDurations(root).size).toBe(0)
      writeFileDurations(root, new Map([['a.spec.ts', 7]]))
      expect([...readFileDurations(root)]).toEqual([['a.spec.ts', 7]])
    },
  )

  it('extracts per-file durations from partition json reports', async () => {
    const root = await temporaryRoot()
    const report = join(root, 'partition-1.report.json')
    await writeFile(report, JSON.stringify({
      testResults: [
        { name: join(root, 'packages/a/tests/x.spec.ts'), startTime: 1000, endTime: 1500 },
        { name: 'not-a-spec', startTime: 1, endTime: 2 },
      ],
    }))
    const durations = collectPartitionDurations([report], root)
    expect(durations.get('packages/a/tests/x.spec.ts')).toBe(500)
  })
})

/**
 * One source statement as two Vite environments spell it: the ssr map ends the
 * declaration at its identifier, the jsdom/client map at the nested call, and
 * both stop at their own line's end.
 */
const CRASH_LOOP = { start: { line: 36, column: 2 }, end: { line: 54, column: Infinity } }

/** File path the canonicalization fixtures share. */
const CANONICALIZED_FILE = 'packages/util/home-paths/src/index.ts'

/** Istanbul statement location in the fixture's own terms. */
interface StatementLocation {
  start: { line: number; column: number }
  end: { line: number; column: number }
}

/** Statement hits and locations read back from a merged istanbul map. */
interface MergedStatements {
  s: Record<string, number>
  statementMap: Record<string, StatementLocation>
}

/** The istanbul entry points the merge assertions use. */
interface CoverageLibrary {
  createCoverageMap: (data: unknown) => {
    merge: (data: unknown) => void
    fileCoverageFor: (file: string) => MergedStatements
  }
}

/**
 * istanbul-lib-coverage is the merge implementation the partition blobs feed.
 * It arrives as a dependency of the declared istanbul-lib-report devDependency,
 * so this spec resolves it through that owner instead of declaring its own copy.
 */
const coverageLibrary = createRequire(
  createRequire(import.meta.url).resolve('istanbul-lib-report'),
)('istanbul-lib-coverage') as CoverageLibrary

/** One file's statement coverage, shaped as a partition blob carries it. */
function statementRecord(statements: StatementLocation[], hits: number[]): Record<string, unknown> {
  return {
    [CANONICALIZED_FILE]: {
      path: CANONICALIZED_FILE,
      statementMap: Object.fromEntries(statements.map((location, index) => [index, location])),
      s: Object.fromEntries(hits.map((hit, index) => [index, hit])),
      fnMap: {},
      f: {},
      branchMap: {},
      b: {},
    },
  }
}

/**
 * Merge partition records the way the coordinator's merge command does. The
 * blob serializer's JSON hop turns a non-finite end column into `null`, which
 * is what strips istanbul of the range containment it reconciles records with.
 * Canonicalization runs on the `CoverageMap` the reporter hook receives, whose
 * `data` holds the raw per-file records merged here.
 */
function mergePartitionRecords(
  records: Array<Record<string, unknown>>,
  canonicalize: boolean,
): MergedStatements {
  const map = coverageLibrary.createCoverageMap({})
  for (const record of records) {
    if (canonicalize) canonicalizeEndOfLineColumns({ data: record })
    map.merge(JSON.parse(JSON.stringify(record)) as unknown)
  }
  return map.fileCoverageFor(CANONICALIZED_FILE)
}

/** Start positions of the statements the merged map still reports as unhit. */
function uncoveredStarts(coverage: MergedStatements): Array<{ line: number; column: number }> {
  return Object.entries(coverage.s)
    .filter(([, hits]) => hits === 0)
    .map(([index]) => coverage.statementMap[index])
    .filter((location): location is StatementLocation => location !== undefined)
    .map(location => location.start)
}

describe('coverage location canonicalization', () => {
  // index.ts:48 as the ssr environment spells it (at `parent`) and as the
  // client environment spells it (at `dirname(current)`); the loop holding
  // both spellings ran in each, and only the client record never took the
  // catch branch that owns the statement.
  const ssrRecord = statementRecord(
    [CRASH_LOOP, { start: { line: 48, column: 12 }, end: { line: 48, column: Infinity } }],
    [3, 2],
  )
  const clientRecord = statementRecord(
    [CRASH_LOOP, { start: { line: 48, column: 21 }, end: { line: 48, column: Infinity } }],
    [5, 0],
  )

  it('drops the phantom statement a client-only spelling leaves after the blob merge', () => {
    // 33 statements, 32 covered: the ssr spelling is hit while the client
    // spelling of the same source statement stays unhit, so a file whose every
    // statement ran fails the per-file 100% gate.
    expect(uncoveredStarts(mergePartitionRecords([ssrRecord, clientRecord], false)))
      .toEqual([{ line: 48, column: 21 }])

    expect(uncoveredStarts(mergePartitionRecords([ssrRecord, clientRecord], true))).toEqual([])
  })

  it('canonicalizes line-end columns in statement, function, and branch locations', () => {
    const lineEnd = (line: number): StatementLocation => ({
      start: { line, column: 4 },
      end: { line, column: Infinity },
    })
    const record = {
      [CANONICALIZED_FILE]: {
        path: CANONICALIZED_FILE,
        statementMap: { 0: lineEnd(10), 1: { start: { line: 11, column: 4 }, end: { line: 11, column: 9 } } },
        s: { 0: 1, 1: 1 },
        fnMap: { 0: { name: 'probe', decl: lineEnd(10), loc: lineEnd(10) } },
        f: { 0: 1 },
        branchMap: { 0: { type: 'if', loc: lineEnd(12), locations: [lineEnd(12), lineEnd(13)] } },
        b: { 0: [1, 1] },
      },
    }

    canonicalizeEndOfLineColumns({ data: record })

    const file = record[CANONICALIZED_FILE]
    expect(file.statementMap[0]?.end.column).toBe(END_OF_LINE_COLUMN)
    expect(file.statementMap[1]?.end.column).toBe(9)
    expect(file.fnMap[0]?.decl.end.column).toBe(END_OF_LINE_COLUMN)
    expect(file.fnMap[0]?.loc.end.column).toBe(END_OF_LINE_COLUMN)
    expect(file.branchMap[0]?.loc.end.column).toBe(END_OF_LINE_COLUMN)
    expect(file.branchMap[0]?.locations[0]?.end.column).toBe(END_OF_LINE_COLUMN)
    expect(file.branchMap[0]?.locations[1]?.end.column).toBe(END_OF_LINE_COLUMN)
  })

  it('rejects a payload that carries no istanbul coverage data', () => {
    // Vitest types the reporter hook as `unknown`, so a payload without the
    // istanbul `data` record must fail the partition loudly rather than leave
    // every location uncanonicalized.
    expect(() => {
      canonicalizeEndOfLineColumns(undefined)
    }).toThrow(/not an istanbul CoverageMap/)
    expect(() => {
      canonicalizeEndOfLineColumns({})
    }).toThrow(/not an istanbul CoverageMap/)
  })
})

describe('coverage partition coordinator', () => {
  const weightedFiles = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts']
  const weightedDurations = new Map([
    ['a.spec.ts', 100],
    ['b.spec.ts', 50],
    ['c.spec.ts', 10],
  ])
  const weightedProjects = new Map([
    ['a.spec.ts', 'thread-safe'],
    ['b.spec.ts', 'process-bound'],
    ['c.spec.ts', 'process-bound'],
  ])
  it.each(['none', 'partition', 'merge', 'filtered'] as const)('updates weights only after complete acceptance: run=%s', async (failure) => {
    const root = await temporaryRoot()
    writeFileDurations(root, new Map([['a.spec.ts', 99]]))
    const runCommand = vi.fn(async (command: CoverageCommand) => {
      await writeBlob(command)
      const jsonArgument = command.args.find(argument => argument.startsWith('--outputFile.json='))
      if (jsonArgument !== undefined) {
        await writeFile(join(root, jsonArgument.slice('--outputFile.json='.length)), JSON.stringify({
          testResults: [{ name: join(root, 'a.spec.ts'), startTime: 10, endTime: 20 }],
        }))
      }
      const fails = failure === 'partition' && command.label === 'partition 1/2'
        || failure === 'merge' && command.label === 'merged coverage report'
      return fails ? { exitCode: 1, signalCode: null } : passed
    })
    const coordinator = new CoveragePartitionCoordinator({
      root, partitions: 2, pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'], runCommand,
      vitestArgs: failure === 'filtered' ? ['--testNamePattern=selected-case'] : [],
    })
    await expect(coordinator.run()).resolves.toBe(failure === 'none' || failure === 'filtered' ? 0 : 1)
    expect(readFileDurations(root).get('a.spec.ts')).toBe(failure === 'none' ? 10 : 99)
  })

  it('keeps a competing run from removing live blobs and releases ownership after merge', async () => {
    const root = await temporaryRoot()
    const options = { root, partitions: 2, files: ['a.spec.ts', 'b.spec.ts'], pnpmEntrypoint: '/pnpm.cjs' }
    const other = new CoveragePartitionCoordinator({ ...options, runCommand: successfulCommandRecorder([]) })
    const run = new CoveragePartitionCoordinator({
      ...options,
      async runCommand(command) {
        await writeBlob(command)
        if (command.label === 'partition 1/2') {
          await expect(other.run()).rejects.toThrow('writer lock')
          if (!command.blobPath) throw new Error('Expected a partition blob')
          expect(await readFile(command.blobPath, 'utf8')).toBe('{}')
        }
        return passed
      },
    })
    await expect(run.run()).resolves.toBe(0)
    await expect(other.run()).resolves.toBe(0)
  })

  it('passes the canonicalizing reporter to every partition', async () => {
    const root = await temporaryRoot()
    const commands: CoverageCommand[] = []
    const runCommand = successfulCommandRecorder(commands)
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).resolves.toBe(0)

    // The coordinator passes a root-relative argument and runs every child with
    // the repository root as its working directory, so the argument must name
    // the reporter that sits beside this spec. Whether that reporter runs
    // before the blob write is Vitest's reporter ordering, not a command the
    // coordinator builds.
    const specDirectory = dirname(fileURLToPath(import.meta.url))
    const reporterPath = join(specDirectory, 'coverage-canonical-locations.ts')
    for (const command of commands.slice(0, 2)) {
      const argument = command.args.find(candidate => candidate.startsWith('--reporter=') && candidate.endsWith('coverage-canonical-locations.ts'))
      if (argument === undefined) throw new Error(`${command.label} does not wire the coverage canonicalizer`)
      expect(resolve(specDirectory, '..', argument.slice('--reporter='.length))).toBe(reporterPath)
    }
  })

  it('runs every single-worker partition before one merged threshold check', async () => {
    const root = await temporaryRoot()
    const commands: CoverageCommand[] = []
    const partitionConfigs: string[] = []
    const runCommand = vi.fn(async (command: CoverageCommand) => {
      commands.push(command)
      const configArgument = command.args.find(argument => argument.startsWith('--config='))
      if (configArgument !== undefined) {
        partitionConfigs.push(await readFile(join(root, configArgument.slice('--config='.length)), 'utf8'))
      }
      await writeBlob(command)
      return passed
    })
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 3,
      pnpmEntrypoint: '/pnpm.cjs',
      vitestArgs: ['--testTimeout=30000'],
      files: ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).resolves.toBe(0)

    expect(commands.map(command => command.label)).toEqual([
      'partition 1/3',
      'partition 2/3',
      'partition 3/3',
      'merged coverage report',
    ])
    for (const command of commands.slice(0, 3)) {
      expect(command.command).toBe(process.execPath)
      expect(command.args[0]).toBe('/pnpm.cjs')
      expect(command.args).toEqual(expect.arrayContaining([
        '--coverage',
        '--coverage.reportOnFailure',
        '--maxWorkers=1',
        '--reporter=default',
        '--reporter=blob',
        '--reporter=json',
        '--testTimeout=30000',
      ]))
      expect(command.args).not.toContain('--shard=1/3')
      expect(command.args.some(argument => argument.startsWith('--config='))).toBe(true)
      expect(command.env).toEqual({
        [COVERAGE_PARTITIONS_ENV]: undefined,
        [COVERAGE_PARTITION_MODE_ENV]: '1',
      })
    }
    // The partition file list travels in a temporary config, not on the
    // command line (which exceeds the Windows CreateProcess limit).
    expect(partitionConfigs).toHaveLength(3)
    const allConfigs = partitionConfigs.join('\n')
    expect(allConfigs).toContain('a.spec.ts')
    expect(allConfigs).toContain('b.spec.ts')
    expect(allConfigs).toContain('c.spec.ts')
    for (const source of partitionConfigs) {
      expect(source).toContain("from '../../vitest.config.ts'")
    }
    const mergeCommand = commands[3]
    if (mergeCommand === undefined) throw new Error('coverage merge command was not observed')
    expect(mergeCommand.args).toContain('--coverage')
    expect(mergeCommand.args.some(argument => argument.startsWith('--merge-reports='))).toBe(true)
    expect(mergeCommand.env).toEqual({
      [COVERAGE_PARTITIONS_ENV]: undefined,
      [COVERAGE_PARTITION_MODE_ENV]: undefined,
    })
  })

  it('rejects an empty partition assignment before spawning any command', async () => {
    const root = await temporaryRoot()
    const runCommand = vi.fn()
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 3,
      pnpmEntrypoint: '/pnpm.cjs',
      // One file for three partitions leaves two buckets empty; an empty
      // bucket would make Vitest run the whole suite.
      files: ['a.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).rejects.toThrow('partition 2/3 has no files')
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('starts the heaviest partition first for fail-fast', async () => {
    const root = await temporaryRoot()
    const configContents = await runCoordinatorReadingConfigs(root, {
      partitions: 2,
      files: weightedFiles,
      weights: weightedDurations,
    })
    // LPT: p1=[a] sum 100, p2=[b,c] sum 60; sorted heaviest-first makes
    // partition 1/2 the heavy one, so its config names a.spec.ts.
    expect(configContents.get('partition 1/2')).toContain('a.spec.ts')
    expect(configContents.get('partition 1/2')).not.toContain('b.spec.ts')
  })

  it('gives each project only its own files in the partition config', async () => {
    const root = await temporaryRoot()
    const configContents = await runCoordinatorReadingConfigs(root, {
      partitions: 2,
      files: weightedFiles,
      weights: weightedDurations,
      projectOf: weightedProjects,
    })
    const allConfigs = [...configContents.values()].join('\n')
    // The process-bound project must not receive the thread-safe file and
    // vice versa, or plain files would run twice.
    expect(allConfigs).toContain("include: project.test.name === 'process-bound' ?")
    expect(allConfigs).not.toContain('"a.spec.ts","b.spec.ts","c.spec.ts"')
  })

  it('runs a native pnpm entrypoint directly', async () => {
    const root = await temporaryRoot()
    const commands: CoverageCommand[] = []
    const runCommand = successfulCommandRecorder(commands)
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/tools/pnpm',
      files: ['a.spec.ts', 'b.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).resolves.toBe(0)
    expect(commands).toHaveLength(3)
    for (const command of commands) {
      expect(command.command).toBe('/tools/pnpm')
      expect(command.args[0]).toBe('exec')
    }
  })

  it('merges normal test failures and returns their failed status', async () => {
    const root = await temporaryRoot()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const runCommand = vi.fn(async (command: CoverageCommand) => {
      await writeBlob(command)
      return command.label === 'partition 2/2'
        ? { exitCode: 1, signalCode: null, outputTail: 'specific Vitest failure' }
        : passed
    })
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).resolves.toBe(1)
    expect(reported).toHaveBeenCalledWith('coverage-partitions: FAIL partition 2/2 (exit 1)')
    expect(reported).toHaveBeenCalledWith(
      'coverage-partitions: output tail for partition 2/2:\nspecific Vitest failure',
    )
    expect(runCommand).toHaveBeenCalledTimes(3)
  })

  it('rejects a missing partition blob before merge', async () => {
    const root = await temporaryRoot()
    const runCommand = vi.fn(async (command: CoverageCommand) => {
      if (command.label !== 'partition 2/2') await writeBlob(command)
      return passed
    })
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).rejects.toThrow('coverage partitions produced')
    expect(runCommand).toHaveBeenCalledTimes(2)
  })

  it('reports signal termination before missing-blob validation', async () => {
    const root = await temporaryRoot()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const runCommand = vi.fn(async (command: CoverageCommand) => {
      if (command.label === 'partition 1/2') await writeBlob(command)
      return command.label === 'partition 2/2'
        ? { exitCode: null, signalCode: 'SIGTERM' as const }
        : passed
    })
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).rejects.toThrow('coverage partitions produced')
    expect(reported).toHaveBeenCalledWith('coverage-partitions: FAIL partition 2/2 (signal SIGTERM)')
  })

  it('waits for every partition after one spawn failure', async () => {
    const root = await temporaryRoot()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let secondFinished = false
    const runCommand = vi.fn(async (command: CoverageCommand) => {
      await writeBlob(command)
      if (command.label === 'partition 1/2') {
        return { exitCode: null, signalCode: null, error: 'spawn unavailable' }
      }
      if (command.label === 'partition 2/2') secondFinished = true
      return passed
    })
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).resolves.toBe(1)
    expect(reported).toHaveBeenCalledWith('coverage-partitions: FAIL partition 1/2 (spawn unavailable)')
    expect(secondFinished).toBe(true)
    expect(runCommand).toHaveBeenCalledTimes(3)
  })

  it('unlinks a link-shaped coverage path without touching its target', async () => {
    const root = await temporaryRoot()
    const target = await temporaryRoot()
    const marker = join(target, 'marker.txt')
    await writeFile(marker, 'owned elsewhere')
    await symlink(target, join(root, 'coverage'), process.platform === 'win32' ? 'junction' : 'dir')
    const runCommand = vi.fn(async (command: CoverageCommand) => {
      await writeBlob(command)
      return passed
    })
    const coordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      runCommand,
    })

    await expect(coordinator.run()).resolves.toBe(0)
    await expect(access(marker)).resolves.toBeUndefined()
  })

  it('merges complete coverage when shards start with different timing histories', async () => {
    expect(parseCoverageShard(undefined, 4)).toBeUndefined()
    expect(parseCoverageShard('1/2', 4)).toEqual({ index: 1, total: 2 })
    expect(() => parseCoverageShard('0/2', 4)).toThrow(COVERAGE_SHARD_ENV)
    expect(() => parseCoverageShard('3/2', 4)).toThrow(COVERAGE_SHARD_ENV)
    expect(() => parseCoverageShard('1/3', 4)).toThrow('does not divide')
    expect(assignedPartitionIndices(4, { index: 1, total: 2 })).toEqual([1, 2])
    expect(assignedPartitionIndices(4, { index: 2, total: 2 })).toEqual([3, 4])
    expect(assignedPartitionIndices(8, { index: 1, total: 2 })).toEqual([1, 2, 3, 4])
    expect(assignedPartitionIndices(8, { index: 2, total: 2 })).toEqual([5, 6, 7, 8])

    const root = await temporaryRoot()
    const files = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts', 'd.spec.ts', 'e.spec.ts', 'f.spec.ts', 'g.spec.ts', 'h.spec.ts']
    const artifactsDir = '.artifacts/coverage-shards'
    const shardCommands: CoverageCommand[] = []
    for (const index of [1, 2]) {
      const shardRun = vi.fn(async (command: CoverageCommand) => {
        shardCommands.push(command)
        await writeBlob(command)
        return passed
      })
      const coordinator = new CoveragePartitionCoordinator({
        root,
        partitions: 4,
        pnpmEntrypoint: '/pnpm.cjs',
        files,
        weights: index === 1 ? new Map() : new Map([['b.spec.ts', 150], ['c.spec.ts', 1000], ['e.spec.ts', 400]]),
        shard: { index, total: 2 },
        artifactsDir,
        runCommand: shardRun,
      })
      await expect(coordinator.run()).resolves.toBe(0)
      // Shard mode runs only its 2 assigned partitions and never invokes merge.
      expect(shardRun).toHaveBeenCalledTimes(2)
    }
    expect(shardCommands.map(cmd => cmd.label).sort()).toEqual([
      'partition 1/4', 'partition 2/4', 'partition 3/4', 'partition 4/4',
    ])

    const mergeCommands: CoverageCommand[] = []
    const mergeCoordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 4,
      pnpmEntrypoint: '/pnpm.cjs',
      files,
      mergeOnly: true,
      artifactsDir,
      runCommand: successfulCommandRecorder(mergeCommands),
    })
    await expect(mergeCoordinator.run()).resolves.toBe(0)
    expect(mergeCommands.map(cmd => cmd.label)).toEqual(['merged coverage report'])

    // Missing or mismatched inventory files fail loudly before merging.
    const driftCoordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 4,
      pnpmEntrypoint: '/pnpm.cjs',
      files: [...files, 'outside.spec.ts'],
      mergeOnly: true,
      artifactsDir,
      runCommand: vi.fn(async () => passed),
    })
    await expect(driftCoordinator.run()).rejects.toThrow('missing=1')

    expect(() => new CoveragePartitionCoordinator({
      root,
      partitions: 4,
      pnpmEntrypoint: '/pnpm.cjs',
      shard: { index: 1, total: 2 },
      mergeOnly: true,
      artifactsDir,
    })).toThrow('cannot be enabled together')

    expect(() => new CoveragePartitionCoordinator({
      root,
      partitions: 4,
      pnpmEntrypoint: '/pnpm.cjs',
      mergeOnly: true,
      artifactsDir: 'coverage/inside',
    })).toThrow(COVERAGE_ARTIFACTS_DIR_ENV)
  })

  it('selects the latest run attempt per shard across failed-job reruns and ignores stale attempts', async () => {
    const root = await temporaryRoot()
    const files = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts', 'd.spec.ts']
    const artifactsDir = '.artifacts/coverage-shards'

    const writeShardRun = async (
      shardIndex: number,
      shardSubdir: string,
      marker: string,
      durationMs: number,
    ): Promise<void> => {
      const shardRun = vi.fn(async (command: CoverageCommand) => {
        if (command.blobPath !== undefined) {
          await mkdir(dirname(command.blobPath), { recursive: true })
          await writeFile(command.blobPath, JSON.stringify({ marker }))
        }
        const jsonArg = command.args.find(argument => argument.startsWith('--outputFile.json='))
        if (jsonArg !== undefined) {
          const reportPath = join(root, jsonArg.slice('--outputFile.json='.length))
          const configArg = command.args.find(argument => argument.startsWith('--config='))
          const configText = configArg === undefined ? '' : await readFile(join(root, configArg.slice('--config='.length)), 'utf8')
          const matchedFile = files.find(file => configText.includes(`"${file}"`)) ?? files[0]!
          await writeFile(reportPath, JSON.stringify({
            testResults: [{ name: join(root, matchedFile), startTime: 100, endTime: 100 + durationMs }],
          }))
        }
        return passed
      })
      const coordinator = new CoveragePartitionCoordinator({
        root,
        partitions: 4,
        pnpmEntrypoint: '/pnpm.cjs',
        files,
        shard: { index: shardIndex, total: 2 },
        artifactsDir: join(artifactsDir, shardSubdir),
        runCommand: shardRun,
      })
      await expect(coordinator.run()).resolves.toBe(0)
    }

    // Attempt 1 produced stale shard 0 + passing shard 1; attempt 2 re-ran
    // shard 0 only (`gh run rerun --failed`), and attempt 10 beats attempt 2
    // numerically rather than lexicographically.
    await writeShardRun(1, 'windows-coverage-shard-0-1', 'stale-shard0-attempt1', 999)
    await writeShardRun(2, 'windows-coverage-shard-1-1', 'fresh-shard1-attempt1', 250)
    await writeShardRun(1, 'windows-coverage-shard-0-2', 'stale-shard0-attempt2', 888)
    await writeShardRun(1, 'windows-coverage-shard-0-10', 'fresh-shard0-attempt10', 120)

    const selected = await resolveCoverageArtifactRoots(join(root, artifactsDir))
    expect(selected).toEqual([
      join(root, artifactsDir, 'windows-coverage-shard-0-10'),
      join(root, artifactsDir, 'windows-coverage-shard-1-1'),
    ])

    const observedBlobs = new Map<string, string>()
    const mergeCoordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 4,
      pnpmEntrypoint: '/pnpm.cjs',
      files,
      mergeOnly: true,
      artifactsDir,
      runCommand: vi.fn(async (command: CoverageCommand) => {
        const mergeArg = command.args.find(argument => argument.startsWith('--merge-reports='))
        if (mergeArg !== undefined) {
          const blobsDir = join(root, mergeArg.slice('--merge-reports='.length))
          for (const partition of [1, 2, 3, 4]) {
            observedBlobs.set(
              `partition-${partition}.json`,
              await readFile(join(blobsDir, `partition-${partition}.json`), 'utf8'),
            )
          }
        }
        return passed
      }),
    })
    await expect(mergeCoordinator.run()).resolves.toBe(0)
    // Each shard contributes the partition range from its latest attempt.
    expect(observedBlobs.get('partition-1.json')).toBe('{"marker":"fresh-shard0-attempt10"}')
    expect(observedBlobs.get('partition-2.json')).toBe('{"marker":"fresh-shard0-attempt10"}')
    expect(observedBlobs.get('partition-3.json')).toBe('{"marker":"fresh-shard1-attempt1"}')
    expect(observedBlobs.get('partition-4.json')).toBe('{"marker":"fresh-shard1-attempt1"}')
    // Timing persistence reflects the selected attempts (120 ms and 250 ms), never stale 999/888 ms.
    const recordedDurations = [...readFileDurations(root).values()]
    expect(recordedDurations).toContain(120)
    expect(recordedDurations).toContain(250)
    expect(recordedDurations).not.toContain(999)
    expect(recordedDurations).not.toContain(888)
  })

  it('rejects empty, malformed, mixed-prefix, missing-manifest, and mismatched-blob artifact layouts', async () => {
    const root = await temporaryRoot()
    const emptyDir = join(root, 'empty')
    await mkdir(emptyDir, { recursive: true })
    await expect(resolveCoverageArtifactRoots(emptyDir)).rejects.toThrow('is empty')

    const mixedFlatDir = join(root, 'mixed-flat')
    await mkdir(join(mixedFlatDir, 'blobs'), { recursive: true })
    await mkdir(join(mixedFlatDir, 'windows-coverage-shard-0-1'), { recursive: true })
    await expect(resolveCoverageArtifactRoots(mixedFlatDir)).rejects.toThrow('unexpected entries')

    const strayFileDir = join(root, 'stray-file')
    await mkdir(join(strayFileDir, 'windows-coverage-shard-0-1'), { recursive: true })
    await writeFile(join(strayFileDir, 'notes.txt'), 'stray')
    await expect(resolveCoverageArtifactRoots(strayFileDir)).rejects.toThrow('unexpected file')

    const badSubdirDir = join(root, 'bad-subdir')
    await mkdir(join(badSubdirDir, 'random-dir'), { recursive: true })
    await expect(resolveCoverageArtifactRoots(badSubdirDir)).rejects.toThrow('unexpected subdirectory')

    const mixedPrefixDir = join(root, 'mixed-prefix')
    await mkdir(join(mixedPrefixDir, 'windows-coverage-shard-0-1'), { recursive: true })
    await mkdir(join(mixedPrefixDir, 'linux-coverage-shard-1-1'), { recursive: true })
    await expect(resolveCoverageArtifactRoots(mixedPrefixDir)).rejects.toThrow('mixed shard artifact prefixes')

    // Missing shard 1 fails with a clear missing-manifest error instead of ENOENT.
    const partialDir = 'partial-shards'
    await mkdir(join(root, partialDir, 'windows-coverage-shard-0-2', 'manifests'), { recursive: true })
    await mkdir(join(root, partialDir, 'windows-coverage-shard-0-2', 'blobs'), { recursive: true })
    await writeFile(join(root, partialDir, 'windows-coverage-shard-0-2', 'manifests', 'partition-1.files.json'), '["a.spec.ts"]\n')
    await writeFile(join(root, partialDir, 'windows-coverage-shard-0-2', 'blobs', 'partition-1.json'), '{}')
    const partialCoordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      mergeOnly: true,
      artifactsDir: partialDir,
      runCommand: vi.fn(async () => passed),
    })
    await expect(partialCoordinator.run()).rejects.toThrow('missing shard manifest partition-2.files.json')

    // Duplicate manifest ownership across two selected shards fails loudly.
    const dupDir = 'duplicate-shards'
    for (const shard of ['windows-coverage-shard-0-1', 'windows-coverage-shard-1-1']) {
      await mkdir(join(root, dupDir, shard, 'manifests'), { recursive: true })
      await mkdir(join(root, dupDir, shard, 'blobs'), { recursive: true })
      await writeFile(join(root, dupDir, shard, 'manifests', 'partition-1.files.json'), '["a.spec.ts"]\n')
      await writeFile(join(root, dupDir, shard, 'blobs', 'partition-1.json'), '{}')
    }
    const dupCoordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      mergeOnly: true,
      artifactsDir: dupDir,
      runCommand: vi.fn(async () => passed),
    })
    await expect(dupCoordinator.run()).rejects.toThrow('duplicate shard manifest partition-1.files.json')

    // Manifest owned by shard 0 paired with blob in shard 1 fails loudly.
    const crossBlobDir = 'cross-blob-shards'
    await mkdir(join(root, crossBlobDir, 'windows-coverage-shard-0-1', 'manifests'), { recursive: true })
    await mkdir(join(root, crossBlobDir, 'windows-coverage-shard-0-1', 'blobs'), { recursive: true })
    await mkdir(join(root, crossBlobDir, 'windows-coverage-shard-1-1', 'manifests'), { recursive: true })
    await mkdir(join(root, crossBlobDir, 'windows-coverage-shard-1-1', 'blobs'), { recursive: true })
    await writeFile(join(root, crossBlobDir, 'windows-coverage-shard-0-1', 'manifests', 'partition-1.files.json'), '["a.spec.ts"]\n')
    await writeFile(join(root, crossBlobDir, 'windows-coverage-shard-1-1', 'manifests', 'partition-2.files.json'), '["b.spec.ts"]\n')
    // Put partition-1 blob in shard 1 instead of shard 0!
    await writeFile(join(root, crossBlobDir, 'windows-coverage-shard-1-1', 'blobs', 'partition-1.json'), '{}')
    await writeFile(join(root, crossBlobDir, 'windows-coverage-shard-1-1', 'blobs', 'partition-2.json'), '{}')
    const crossBlobCoordinator = new CoveragePartitionCoordinator({
      root,
      partitions: 2,
      pnpmEntrypoint: '/pnpm.cjs',
      files: ['a.spec.ts', 'b.spec.ts'],
      mergeOnly: true,
      artifactsDir: crossBlobDir,
      runCommand: vi.fn(async () => passed),
    })
    await expect(crossBlobCoordinator.run()).rejects.toThrow('shard blob partition-1.json must exist uniquely')
  })
})
