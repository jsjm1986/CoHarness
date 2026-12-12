/** Required release evidence derives from changed consumers, not a report author's selected subset. */
import platforms from '../../python/sdk-runtime/platforms.json' with { type: 'json' }
import { consumerReasons } from '../ci-consumer-relations.ts'
import type { EvidenceEnvironment } from './readiness.ts'

const pythonRuntimeTargets = Object.keys(platforms).map((platform) => {
  const [os, architecture] = platform.split('-')
  return {
    name: `node24-${platform}` as const,
    runnerOS: os === 'win' ? 'windows' : os,
    processPlatform: os === 'win' ? 'win32' : os === 'macos' ? 'darwin' : os,
    architecture,
  }
})

/** One native wheel target named by the release build matrix. */
export type PythonRuntimeTarget = (typeof pythonRuntimeTargets)[number]['name']

/**
 * Match a runtime report to a native build job, including a reusable workflow's parent job prefix.
 * @param target - required build target.
 * @param environment - host and architecture recorded by the gate.
 * @param job - producer or authoritative job name.
 * @returns whether the job and its actual host both match this target.
 */
export function matchesPythonRuntimeTarget(target: string, environment: Record<string, unknown>, job: unknown): boolean {
  const expected = pythonRuntimeTargets.find(item => item.name === target)
  return expected !== undefined && typeof job === 'string' && (job === target || job.endsWith(' / ' + target))
    && environment.execution === 'native' && typeof environment.runnerOS === 'string'
    && environment.runnerOS.toLowerCase() === expected.runnerOS && environment.processPlatform === expected.processPlatform
    && environment.architecture === expected.architecture
}

/** One required executed check and the environment in which it is valid. */
export interface ReleaseCheck {
  readonly mode: string
  readonly check: string
  readonly environment: EvidenceEnvironment
}

/** Match shared npm-pack checks to the workflow that owns this family's tarballs.
 * @param family - Selected release family.
 * @param mode - Evidence mode from the required check.
 * @param workflow - Producer workflow path recorded with the job.
 * @returns Whether the producer is eligible for this release.
 */
export function matchesPackWorkflow(family: string, mode: string, workflow: unknown): boolean {
  if (mode !== 'npm-pack') return true
  return (family === 'vendor' && workflow === '.github/workflows/release-vendor.yml')
    || (family === 'dsh' && workflow === '.github/workflows/release.yml')
}

/** Derive minimum release checks from authoritative candidate inputs.
 * @param paths - local candidate diff, including old and new rename paths.
 * @param family - publication family.
 * @param phase - preflight excludes artifacts still being produced.
 * @returns mandatory checks; manifests may require additional proof but cannot subtract these.
 */
export function requiredReleaseChecks(paths: readonly string[], family: string, phase: 'preflight' | 'publish'): ReleaseCheck[] {
  const result: ReleaseCheck[] = [{ mode: 'ci-linux-primary', check: 'lint', environment: 'source' }]
  const reasons = consumerReasons(paths)
  for (const lane of ['gateway', 'adminUi', 'python'] as const) {
    if (reasons[lane].length > 0 || (lane === 'python' && family === 'python')) {
      const mode = lane === 'adminUi' ? 'admin-ui' : lane === 'python' ? 'python-sdk' : lane
      result.push({ mode, check: mode, environment: 'source' })
      if (lane === 'python') {
        if (pythonRuntimeTargets.length === 0) throw new Error('release readiness: Python runtime has no release platforms')
        for (const target of pythonRuntimeTargets) {
          result.push({ mode: 'python-runtime', check: 'python-runtime', environment: target.name })
        }
      }
    }
  }
  const native = paths.some(path =>
    /^(?:vendor\/|native\/|packages\/(?:sandbox|subprocess|shell)\/|scripts\/build|pnpm-lock\.yaml$)/.test(path))
  if (native) result.push({ mode: 'ci-windows-complete', check: 'build', environment: 'windows-native' })
  if (paths.some(path => /^(?:vendor\/|native\/|packages\/(?:sandbox|shell)\/)/.test(path))) {
    result.push({ mode: 'sandbox-bwrap', check: 'sandbox-bwrap', environment: 'linux-sandbox' },
      { mode: 'sandbox-seatbelt', check: 'sandbox-seatbelt', environment: 'macos-sandbox' })
  }
  if (paths.some(path => /^(?:packages\/(?:llm|core|credentials)\/|plugins\/dsh-model-governance\/)/.test(path))) {
    result.push({ mode: 'real-provider', check: 'real-provider', environment: 'real-provider' })
  }
  if (paths.some(path => /^(?:packages\/llm\/llm-pi-ai\/|plugins\/dsh-model-governance\/)/.test(path))) {
    result.push({ mode: 'real-provider-pi-ai', check: 'real-provider-pi-ai', environment: 'real-provider' })
  }
  if (phase === 'publish') {
    const mode = family === 'python' ? 'python-release' : family === 'native' ? 'native-pack' : 'npm-pack'
    result.push({ mode, check: mode, environment: 'artifact' })
  }
  return result
}
