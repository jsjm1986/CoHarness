/** CoHarness tags require the complete ci.yml push for the tagged master commit. */
import { readFileSync } from 'node:fs'

/** Display names emitted by each master job, including every matrix entry. */
export const masterReleaseJobs = [
  'gateway / windows native specs and proofs',
  'web browser snapshot sweep',
  'web browser snapshot sweep (2/3)',
  'web browser snapshot sweep (3/3)',
  'web admin sweep (firefox)',
  'web admin sweep (webkit)',
  'windows node 24 / coverage (1/2)',
  'windows node 24 / coverage (2/2)',
  'windows node 24 / native complete',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reject unrelated, incomplete or ambiguous GitHub Actions evidence before packaging.
 * @param run - JSON returned by gh run view for the latest matching ci.yml run.
 * @param commit - full SHA of the annotated release tag's target.
 */
export function verifyCoHarnessCi(run: unknown, commit: string): void {
  if (!/^[0-9a-f]{40}$/.test(commit) || !isRecord(run) || run.headSha !== commit
    || run.headBranch !== 'master' || run.event !== 'push') {
    throw new Error('Expected a master push for the tagged commit')
  }
  if (run.status !== 'completed' || run.conclusion !== 'success' || !Array.isArray(run.jobs)) {
    throw new Error('The latest ci.yml run must finish successfully before release')
  }
  const jobs: unknown[] = run.jobs
  if (!jobs.every(isRecord)) throw new Error('Invalid GitHub Actions job record')
  const incomplete = masterReleaseJobs.filter((name) => {
    const [job, duplicate] = jobs.filter(entry => entry.name === name)
    return duplicate !== undefined || job?.status !== 'completed' || job.conclusion !== 'success'
  })
  if (incomplete.length > 0) throw new Error(`Missing or unsuccessful master jobs: ${incomplete.join(', ')}`)
}

if (import.meta.main) {
  verifyCoHarnessCi(JSON.parse(readFileSync(0, 'utf8')), process.argv[2] ?? '')
  console.log(`Verified ${masterReleaseJobs.length} ci.yml jobs for ${process.argv[2]}`)
}
