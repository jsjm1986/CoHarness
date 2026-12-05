/** Keyless SDK-minimal requests through the complete application and DeepSeek adapter. */
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { resolveExampleMode } from '@deepseek-ai/dsh-loader-smoke'
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'
import { expect, it } from 'vitest'

it('sends an SDK-minimal turn without the plugin package inventory', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-sdk-minimal-'))
  const root = await realpath(scratch)
  const key = 'fixture-key'
  const source = resolveExampleMode() === 'src'
  try {
    const model = await startMockLlmServer({ sequence: ['success'], repeatLast: true, apiKey: key, successText: 'Ready.' })
    try {
      const harness = new DeepSeekHarness({
        profile: 'sdk-minimal', dshBin: fileURLToPath(new URL(source ? '../src/bin.ts' : '../lib/bin.js', import.meta.url)),
        cwd: root, processCwd: root, dshHome: join(root, 'home'), requestTimeoutMs: 15_000, initializeTimeoutMs: 20_000,
        env: {
          ...process.env, DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1', DSH_MANAGED_DATA_MANIFEST: undefined,
          DEEPSEEK_BASE_URL: model.baseURL, DEEPSEEK_API_KEY: key, NO_PROXY: '127.0.0.1,localhost',
          NODE_OPTIONS: source ? `--import ${import.meta.resolve('tsx/esm')}` : undefined,
          TSX_TSCONFIG_PATH: source ? fileURLToPath(new URL('../tsconfig.json', import.meta.url)) : undefined,
        },
      })
      try {
        const response = await harness.run('Reply with Ready.')
        expect(model.requests.length).toBeGreaterThan(0)
        const reportsPackages = model.requests.some(({ body }) => body !== null && typeof body === 'object' && 'dsh_plugin_packages' in body)
        expect({ answer: response.finalResponse, reportsPackages })
          .toMatchInlineSnapshot(`
            {
              "answer": "Ready.",
              "reportsPackages": false,
            }
          `)
      } finally { await harness.close() }
    } finally { await model.close() }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 40_000)
