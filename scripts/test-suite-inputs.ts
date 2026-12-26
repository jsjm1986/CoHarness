/** Runtime selectors shared with the static test inventory. */
export const websiteSpecs = 'website/tests/**/*.spec.ts'

/** Admin uses Vitest's default discovery relative to its own Vite project. */
export const adminTestRoot = 'gateway/admin-ui/'

/** Replay suites whose locations or filenames fall outside the ordinary source layout. */
export const replaySuites = {
  corpus: 'scripts/session-snapshot-corpus.corpus.ts',
  sdk: 'snapshots/sdk/**/*.snapshot.ts',
  acp: 'snapshots/acp/**/*.snapshot.ts',
  session: 'snapshots/session/**/*.snapshot.ts',
} as const

/**
 * Select changes that affect skip inspection or suite ownership.
 * @param path - repository-relative change path.
 * @returns whether local mechanical preflight needs the same check as static CI.
 */
export function affectsTestHonesty(path: string): boolean {
  const name = path.replaceAll('\\', '/')
  return name === replaySuites.corpus
    || name === adminTestRoot + 'vite.config.ts'
    || /\.(?:spec|test|e2e|snapshot)\.[cm]?tsx?$/.test(name)
    || /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(name)
    || /(?:^|\/)vitest(?:\.[^/]+)?\.config\.ts$/.test(name)
    || name === 'scripts/ts-project.ts'
    || name === 'scripts/test-suite-inputs.ts' || name === 'scripts/verify-test-honesty.ts'
}
