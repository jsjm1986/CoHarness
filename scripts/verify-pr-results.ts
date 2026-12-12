/** Require the current candidate's selected CI jobs to complete successfully. */
import { appendFileSync } from 'node:fs'

const scopeJobs = {
  compatMode: 'node-compat',
  pythonMode: 'python-sdk',
  windowsMode: 'windows',
  gatewayMode: 'gateway',
  adminUiMode: 'gateway-admin-ui',
  androidMode: 'android-build',
} as const

const proofJobs = {
  releasePack: 'release-pack',
  vendorPack: 'vendor-pack',
  nativePack: 'native-pack',
  sandbox: 'sandbox-proof',
  provider: 'provider-proof',
  piAi: 'pi-ai-proof',
  nativeWindows: 'windows-native',
} as const

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

/**
 * Derive required result names from the plan already used by the producer jobs.
 * @param input - versioned scope and proof plan emitted by the current PR scope job.
 * @param commit - full commit identity of this workflow run.
 * @returns each required job once; malformed or different-commit plans fail.
 */
export function requiredPrJobs(input: unknown, commit: string): string[] {
  const plan = record(input, 'validation plan')
  if (plan.version !== 1 || !/^[a-f0-9]{40}$/.test(commit) || plan.commit !== commit) {
    throw new Error('validation plan version or candidate commit does not match this run')
  }
  const scope = record(plan.scope, 'validation scope')
  const proofs = record(plan.proofs, 'validation proofs')
  if (typeof scope.runExpensive !== 'boolean') throw new Error('runExpensive must be boolean')
  if (typeof scope.coverageMode !== 'string' || !['skip', 'scoped', 'full'].includes(scope.coverageMode)
    || typeof scope.snapshotMode !== 'string' || !['skip', 'scoped', 'focused', 'full'].includes(scope.snapshotMode)) {
    throw new Error('invalid coverage or snapshot mode')
  }
  // `node-24-coverage` and `node-24-consumers` follow `runExpensive`. Browser
  // verification (`web-verification`) can run `focused` or `full` Playwright
  // scenarios when Node lanes are skipped (for Admin UI or browser-only diffs),
  // whereas `scoped` snapshots rely on `node-24-consumers`.
  const standaloneBrowserSnapshot = !scope.runExpensive
    && (scope.snapshotMode === 'focused' || scope.snapshotMode === 'full')
  if (scope.runExpensive !== (scope.coverageMode !== 'skip')
    || (scope.runExpensive ? scope.snapshotMode === 'skip' : scope.snapshotMode !== 'skip' && !standaloneBrowserSnapshot)) {
    throw new Error('runtime modes contradict runExpensive')
  }
  for (const field of ['webGroups', 'webScenarios']) {
    if (!Array.isArray(scope[field]) || !scope[field].every(value => typeof value === 'string' && value.length > 0)) {
      throw new Error(`invalid ${field}`)
    }
  }
  const groups = scope.webGroups as string[]
  const scenarios = scope.webScenarios as string[]
  if (scope.snapshotMode === 'focused' ? (groups.length === 0) === (scenarios.length === 0)
    : groups.length !== 0 || scenarios.length !== 0) {
    throw new Error('browser selection contradicts snapshot mode')
  }
  const jobs = new Set(['pr-scope', 'node-24', 'node-24-bench', 'web-verification'])
  if (scope.runExpensive) {
    jobs.add('node-24-coverage')
    jobs.add('node-24-consumers')
  }
  for (const [field, job] of Object.entries(scopeJobs)) {
    const selected = scope[field]
    if (selected !== 'skip' && selected !== 'full') throw new Error(`invalid ${field}`)
    if (selected === 'full') jobs.add(job)
  }
  if (scope.pythonMode === 'full') jobs.add('python-runtime')
  for (const [field, job] of Object.entries(proofJobs)) {
    if (typeof proofs[field] !== 'boolean') throw new Error(`invalid proof selection: ${field}`)
    if (proofs[field]) jobs.add(job)
  }
  // The Windows gateway lane triggers on either the gateway input or the
  // native-Windows proof; the required set mirrors its job condition exactly.
  if (scope.gatewayMode === 'full' || proofs.nativeWindows === true) jobs.add('gateway-windows')
  if (proofs.nativeWindows === true) jobs.add('windows-native-coverage')
  return [...jobs].sort()
}

class IncompleteChecks extends Error {}

/**
 * Reject missing, skipped, cancelled, or failed results for any selected proof.
 * @param input - the producer plan, including candidate identity.
 * @param outcomes - GitHub's current-run `needs` object.
 * @param commit - full commit identity of this workflow run.
 * @returns required result names after every selected job succeeds.
 */
export function verifyPrResults(input: unknown, outcomes: unknown, commit: string): string[] {
  return checkResults(requiredPrJobs(input, commit), outcomes, commit)
}

function checkResults(jobs: string[], outcomes: unknown, commit: string): string[] {
  const needs = record(outcomes, 'CI results')
  const failures: string[] = []
  const incomplete: string[] = []
  for (const job of jobs) {
    const item = needs[job]
    const result = item !== null && typeof item === 'object' && 'result' in item ? item.result : 'missing'
    if (result === 'success') continue
    if (result === 'failure') failures.push(job)
    else {
      const status = result === 'cancelled' || result === 'skipped' || result === 'missing' ? result : 'invalid'
      incomplete.push(`- ${job}: ${status}`)
    }
  }
  if (failures.length + incomplete.length > 0) {
    const sections = [
      `## Required checks for ${commit}\n\n${jobs.length - failures.length - incomplete.length} of ${jobs.length} passed.`,
    ]
    if (failures.length) sections.push('### Failed jobs\n\n' + failures.map(job => `- ${job}: failure`).join('\n'))
    if (failures.includes('provider-proof')) {
      sections.push('Check the first failed step in **provider-proof / e2e**. The DeepSeek verdict reports that same job.')
    }
    if (incomplete.length) sections.push('### Skipped, cancelled or missing results\n\n' + incomplete.join('\n'))
    sections.push('Run `pnpm run pr:preflight --base <base-ref>` to see the selected checks and why they apply.')
    throw new IncompleteChecks(sections.join('\n\n'))
  }
  return jobs
}

function verdict(): string {
  const plan = JSON.parse(process.env.DSH_PR_VALIDATION_PLAN ?? '') as unknown
  const outcomes = JSON.parse(process.env.DSH_CI_RESULTS ?? '') as unknown
  const commit = process.env.GITHUB_SHA ?? ''
  if (process.argv[2] === '--before-deepseek') {
    const selected = requiredPrJobs(plan, commit)
    if (!selected.includes(proofJobs.provider)) throw new Error('DeepSeek is outside this plan')
    const other = selected.filter(job => job !== proofJobs.provider)
    checkResults(other, outcomes, commit)
    return `All ${other.length} prerequisites passed for ${commit}. DeepSeek verification can start.`
  }
  const jobs = verifyPrResults(plan, outcomes, commit)
  const unsupported = record(record(plan, 'validation plan').proofs, 'validation proofs').unsupportedProofs
  const scopeNote = unsupported === undefined ? ''
    : `\nOutside the supported acceptance scope (unverified):\n\n\`\`\`json\n${JSON.stringify(unsupported, null, 2)}\n\`\`\`\n`
  return `All ${jobs.length} required jobs passed for ${process.env.GITHUB_SHA}.\n\n${jobs.map(job => `- ${job}`).join('\n')}\n${scopeNote}`
}

if (import.meta.main) {
  const report = process.env.GITHUB_STEP_SUMMARY
  let summary: string
  try {
    summary = verdict()
    console.log(summary)
  } catch (error) {
    // Only validated job names and known result states may enter the failed-run summary.
    summary = error instanceof IncompleteChecks
      ? error.message
      : 'Cannot verify this commit. Inspect PR scope / lane selection and the validation plan.'
    console.error(summary)
    process.exitCode = 1
  }
  if (report) appendFileSync(report, summary + '\n')
}
