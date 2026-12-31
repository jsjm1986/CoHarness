/** Validate selected recorded Sessions before building or starting browser scenarios. */
import { existsSync, globSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, posix, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ACP_ROOT, webRecordingInputs, type WebRecordingInput } from './web-recording-inputs.ts'
import { parseSessionLog, resolveReplayScript } from '@deepseek-ai/dsh-llm-replay'
import { assertSessionFixtureVersion, parseSessionFixtureName, sessionFixtureFiles } from '../packages/test-support/session-snapshot/src/session-files.ts'
import { createWebSnapshotPlan } from './web-snapshot-plan.ts'
import { assertProviderEvents } from './web-replay-providers.ts'
import { webGoldenReferences, WEB_TESTS_ROOT } from './web-test-policy.ts'

/** A malformed recorded Session and its parser diagnostic. */
export interface WebFixtureProblem {
  readonly path: string
  readonly message: string
}

/** Selected Session files and every detected admission failure. */
export interface WebFixtureInspection {
  readonly files: readonly string[]
  readonly problems: readonly WebFixtureProblem[]
}

/**
 * Decode every recorded Session owned by the selected browser scenarios.
 * Direct reads pin a file. Role readers select only their newest generation.
 * Each Session is decoded once, including when several scripts share it.
 * Repository-relative local recordings are required even when their golden directory is empty.
 * The replay loader validates explicit script overrides and requires a base for patches.
 * Provider-only readers check those same events even if another scenario reads the recording first.
 * A failed recording suppresses its script checks. A script error cannot invalidate another recording.
 * Personal computer fixture callers require the local seed even with a remote replay.
 * Non-Session JSONL, such as wire-output goldens, remains owned by its scenario.
 * @param root - repository containing the scenario inventory.
 * @param scenarios - validated scenario keys relative to apps/web/tests.
 * @returns inspected Session files and all admission failures, without writes.
 * @throws If a selected helper's local seed cannot be determined from its source.
 */
export function inspectWebFixtures(root: string, scenarios: readonly string[]): WebFixtureInspection {
  const directories = new Set<string>()
  const exact = new Set<string>()
  const providers = new Set<string>()
  const overrides = new Map<string, Set<string>>()
  const paths = new Set<string>()
  const roleFiles = new Set<string>()
  const files: string[] = []
  const problems: WebFixtureProblem[] = []
  const problem = (path: string, error: unknown, target = problems) => target.push({
    path, message: error instanceof Error ? error.message : String(error),
  })
  for (const { scenario, text, directories: direct, seed } of webGoldenReferences(root, scenarios)) {
    for (const directory of direct) directories.add(directory)
    const include = ({ file: input, mode, override, providersOnly }: WebRecordingInput): void => {
      const target = resolve(root, input)
      if (providersOnly) providers.add(target)
      if (override) {
        const scripts = overrides.get(input) ?? new Set<string>()
        scripts.add(override)
        overrides.set(input, scripts)
        if (!existsSync(target)) return // The replay loader decides whether this script needs a base.
      }
      if (mode === 'fixed' || input.startsWith(WEB_TESTS_ROOT) && mode === 'literal') {
        if (exact.has(input)) return
        exact.add(input)
      }
      try {
        if (mode !== 'role' && !existsSync(target)) {
          problems.push({ path: input, message: `missing recorded input referenced by ${scenario}` })
          return
        }
        const folder = posix.dirname(input)
        const requested = mode === 'role' || input.startsWith(ACP_ROOT + '/') || input.startsWith('snapshots/')
          ? parseSessionFixtureName(posix.basename(input)) : undefined
        if (input.startsWith(ACP_ROOT + '/') && (!requested || posix.dirname(folder) !== ACP_ROOT || !/^[\w-]+$/u.test(posix.basename(folder)))) {
          throw new Error('Invalid ACP Session path')
        }
        if (mode === 'role' && requested) {
          const selected = sessionFixtureFiles(readdirSync(dirname(target))).find(file => file.index === requested.index)
          if (!selected) throw new Error(`missing Session fixture role ${requested.index}`)
          roleFiles.add(resolve(dirname(target), selected.name))
        } else if (mode === 'literal' && input.startsWith('snapshots/') && requested) {
          for (const role of sessionFixtureFiles(readdirSync(dirname(target)))) paths.add(resolve(dirname(target), role.name))
        } else {
          paths.add(target)
        }
      } catch (error: unknown) {
        problem(input, error)
      }
    }
    if (seed) include({ file: seed, mode: 'fixed' })
    try {
      for (const recording of webRecordingInputs(scenario, text)) include(recording)
    } catch (error: unknown) {
      problem(WEB_TESTS_ROOT + scenario, error)
    }
  }
  for (const directory of directories) {
    const folder = resolve(root, WEB_TESTS_ROOT, 'snapshots', directory)
    for (const path of globSync('**/*.jsonl', { cwd: folder })) paths.add(resolve(folder, path))
  }
  for (const file of roleFiles) paths.add(file)
  const providerProblems: WebFixtureProblem[] = []
  const bases = new Map<string, ReturnType<typeof parseSessionLog>>()
  for (const path of [...paths].sort()) {
    const name = relative(root, path).replaceAll('\\', '/')
    let source: string
    try {
      source = readFileSync(path, 'utf8')
    } catch (error: unknown) {
      problem(name, error)
      continue
    }
    const first = source.split(/\r?\n/).find(line => line.trim().length > 0)
    const requiresSession = providers.has(path) || /^(?:session(?:\.\d+)?|seed)(?:\.v\d+)?\.jsonl$/.test(basename(path))
    if (first === undefined) {
      if (requiresSession) problems.push({ path: name, message: 'recorded Session is empty' })
      continue
    }
    let header: unknown
    try {
      header = JSON.parse(first) as unknown
    } catch (error: unknown) {
      problems.push({ path: name, message: 'invalid JSONL header: ' + String(error) })
      continue
    }
    if (header === null || typeof header !== 'object' || Array.isArray(header)
      || !('type' in header) || header.type !== 'session') {
      if (requiresSession) problems.push({ path: name, message: 'recorded Session has no Session header' })
      continue
    }
    files.push(name)
    try {
      if (roleFiles.has(path) || name.startsWith('snapshots/') || name.startsWith(ACP_ROOT + '/')
        || requiresSession && /\.v\d+\.jsonl$/u.test(name)) {
        assertSessionFixtureVersion(basename(path), source)
      }
      const events = parseSessionLog(source)
      if (overrides.has(name)) bases.set(name, events)
      if (providers.has(path)) {
        try {
          assertProviderEvents(events)
        } catch (error: unknown) {
          problem(name, error, providerProblems)
        }
      }
    } catch (error: unknown) {
      problem(name, error)
    }
  }
  const invalidRecordings = new Set(problems.map(problem => problem.path))
  problems.push(...providerProblems)
  for (const [file, scripts] of overrides) {
    if (invalidRecordings.has(file)) continue
    for (const script of scripts) {
      try {
        resolveReplayScript({ file: resolve(root, file), overrideFile: resolve(root, script) }, bases.get(file))
      } catch (error: unknown) {
        problem(script, error)
      }
    }
  }
  return { files, problems }
}

function main(): number {
  const { values, tokens } = parseArgs({
    options: {
      root: { type: 'string' },
      focused: { type: 'boolean' },
      scenarios: { type: 'string' },
      groups: { type: 'string' },
    },
    tokens: true,
    strict: true,
  })
  const root = resolve(values.root ?? resolve(import.meta.dirname, '..'))
  const args = tokens.flatMap((token) => {
    if (token.kind !== 'option' || token.name === 'root') return []
    return token.value === undefined ? [token.rawName] : [`--${token.name}=${token.value}`]
  })
  const plan = createWebSnapshotPlan(root, args, process.env)
  const result = inspectWebFixtures(root, plan.scenarios)
  for (const problem of result.problems) console.error(`${problem.path}: ${problem.message}`)
  console.log(`web fixtures: ${result.files.length} Session files, ${result.problems.length} admission failures`)
  return result.problems.length === 0 ? 0 : 1
}

if (import.meta.main) process.exitCode = main()
