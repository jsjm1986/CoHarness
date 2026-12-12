import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUILT_BIN_SMOKE_SUITES, isUnroutedKeylessSuite, KEYLESS_INTEGRATION_E2E_SUITES } from './keyless-e2e-suites.ts'

const root = resolve(import.meta.dirname, '..')

const PROVIDER_KEY_PATTERN = new RegExp([
  '\\b(?:DEEPSEEK_API_KEY|DEEPSEEK_BASE_URL|EXA_API_KEY|PERPLEXITY_API_KEY|OPENAI_API_KEY',
  'ANTHROPIC_API_KEY|AZURE_OPENAI|TAVILY_API_KEY|BRAVE_API_KEY|SERPER_API_KEY',
  'GOOGLE_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY|FIRECRAWL_API_KEY)\\b',
  'hasDeepSeekKey|runWithKey|requireDeepSeek|describeWithKey|testWithKey',
  'liveE2e|REAL_API|skipWithoutKey|skipIf\\([^)]*KEY|describe\\.skipIf\\([^)]*apiKey|ANTHROPIC|OPENAI',
].join('|'), 'i')
const OPT_IN_OR_SANDBOX_PATTERN = new RegExp([
  '\\b(?:DSH_SSH_TEST_CONFIG|HGW_TEST_DATABASE_URL|DSH_BROWSER_EXECUTABLE',
  'DSH_OAR_E2E|DSH_TRANSLATION_LIVE|DSH_PACKAGED_RUNTIME|processSandboxUsable)\\b',
  '\\b(?:DSH_COMPUTER_USE_|DSH_SPEECH_E2E_)',
].join('|'))
const BUILT_ONLY_PATTERN = /skipIf\(!(?:built|requiredArtifacts|existsSync\()/
const BUILT_ONLY_SUFFIX_PATTERN = /(?:bundle-split|devtools-build|built-runtime)\.e2e\.ts$/
const SANDBOX_SUFFIX_PATTERN = /\/(?:bwrap|landlock|seatbelt|acl|packed-install)\.e2e\.ts$/

function isJustifiedProviderOrOptInE2e(file: string, source: string): boolean {
  if (isUnroutedKeylessSuite(file)) return false
  if (PROVIDER_KEY_PATTERN.test(source)) return true
  if (OPT_IN_OR_SANDBOX_PATTERN.test(source)) return true
  if (SANDBOX_SUFFIX_PATTERN.test(file)) return true
  if (BUILT_ONLY_PATTERN.test(source) || BUILT_ONLY_SUFFIX_PATTERN.test(file)) return true
  return false
}

function listTrackedNonWebE2eFiles(): string[] {
  return execFileSync('git', ['ls-files', '*.e2e.ts'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^(?:packages\/[^/]+\/[^/]+\/tests\/|apps\/cli\/tests\/|examples\/[^/]+\/tests\/)/.test(line))
    .sort()
}

describe('keyless vs credentialed e2e tier separation', () => {
  it('registers existing, unique, non-overlapping keyless e2e suite lists', () => {
    for (const file of [...KEYLESS_INTEGRATION_E2E_SUITES, ...BUILT_BIN_SMOKE_SUITES]) {
      expect(existsSync(resolve(root, file)), `missing suite ${file}`).toBe(true)
    }
    expect(new Set(KEYLESS_INTEGRATION_E2E_SUITES).size).toBe(KEYLESS_INTEGRATION_E2E_SUITES.length)
    expect(new Set(BUILT_BIN_SMOKE_SUITES).size).toBe(BUILT_BIN_SMOKE_SUITES.length)
    expect([...KEYLESS_INTEGRATION_E2E_SUITES]).toEqual([...KEYLESS_INTEGRATION_E2E_SUITES].sort())
    const builtSet = new Set(BUILT_BIN_SMOKE_SUITES)
    expect(KEYLESS_INTEGRATION_E2E_SUITES.filter(file => builtSet.has(file))).toEqual([])
  })

  it('excludes expected-output, keyless integration, and built-bin-smoke suites from vitest.e2e.config.ts', () => {
    const e2eSource = readFileSync(resolve(root, 'vitest.e2e.config.ts'), 'utf8')
    expect(e2eSource).toContain("'**/*.expected.e2e.ts'")
    expect(e2eSource).toContain('...KEYLESS_INTEGRATION_E2E_SUITES')
    expect(e2eSource).toContain('...BUILT_BIN_SMOKE_SUITES')

    const keylessSource = readFileSync(resolve(root, 'vitest.keyless-e2e.config.ts'), 'utf8')
    expect(keylessSource).toContain('...KEYLESS_INTEGRATION_E2E_SUITES')
    expect(keylessSource).toContain('...BUILT_BIN_SMOKE_SUITES')

    const expectedSource = readFileSync(resolve(root, 'vitest.expected.config.ts'), 'utf8')
    expect(expectedSource).toContain("'apps/cli/tests/**/*.expected.e2e.ts'")
    expect(expectedSource).toContain("'packages/ssh/*/tests/*.expected.e2e.ts'")
    expect(expectedSource).toContain("'examples/headless-agent/tests/*.expected.e2e.ts'")

    const expectedFiles = listTrackedNonWebE2eFiles().filter(file => file.endsWith('.expected.e2e.ts'))
    const uncoveredExpected = expectedFiles.filter(file =>
      !/^apps\/cli\/tests\/.*\.expected\.e2e\.ts$/.test(file)
      && !/^packages\/ssh\/[^/]+\/tests\/[^/]+\.expected\.e2e\.ts$/.test(file)
      && !/^examples\/headless-agent\/tests\/[^/]+\.expected\.e2e\.ts$/.test(file),
    )
    expect(uncoveredExpected).toEqual([])
  })

  it('rejects unrouted pure keyless *.e2e.ts files hiding inside vitest.e2e.config.ts', () => {
    const excluded = new Set([...KEYLESS_INTEGRATION_E2E_SUITES, ...BUILT_BIN_SMOKE_SUITES])
    const misplaced = listTrackedNonWebE2eFiles()
      .filter(file => !file.endsWith('.expected.e2e.ts') && !excluded.has(file))
      .filter(file => !isJustifiedProviderOrOptInE2e(file, readFileSync(resolve(root, file), 'utf8')))
    expect(
      misplaced,
      'Register pure keyless integration suites in scripts/keyless-e2e-suites.ts so keyless CI executes them instead of hiding them in provider-proof.',
    ).toEqual([])
  })

  it('rejects an unregistered keyless suite even when its local fixture supplies a dummy key', () => {
    const source = "const env = { DEEPSEEK_API_KEY: 'fixture-no-call' }"
    for (const file of ['apps/cli/tests/profiles/new/keyless-smoke.e2e.ts', 'examples/local/tests/memory-keyless.e2e.ts',
      'packages/core/example/tests/keyless.e2e.ts']) {
      expect(isJustifiedProviderOrOptInE2e(file, source), file).toBe(false)
    }
    expect(isUnroutedKeylessSuite('apps/web/tests/keyless.e2e.ts')).toBe(false)
    expect(isUnroutedKeylessSuite('apps/cli/tests/keyless.expected.e2e.ts')).toBe(false)
  })

  it('proves the classifier rejects a synthetic pure keyless e2e suite', () => {
    const synthetic = [
      "import { describe, expect, it } from 'vitest'",
      "describe('keyless loader test', () => {",
      "  it('boots locally', () => { expect(1 + 1).toBe(2) })",
      '})',
    ].join('\n')
    expect(isJustifiedProviderOrOptInE2e('packages/core/example/tests/local-loader.e2e.ts', synthetic)).toBe(false)
  })
})
