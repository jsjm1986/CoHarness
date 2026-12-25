/** Keyless requests through the SDK profiles and the DeepSeek adapter. */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { resolveExampleMode } from '@deepseek-ai/dsh-loader-smoke'
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'
import { expect, it } from 'vitest'

it.each(['sdk-minimal', 'sdk-preset', 'sdk'])('runs %s without importing tools from another profile', async (profile) => {
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-sdk-minimal-'))
  const root = await realpath(scratch)
  const key = 'fixture-key'
  const source = resolveExampleMode() === 'src'
  try {
    const model = await startMockLlmServer({ sequence: ['success'], repeatLast: true, apiKey: key, successText: 'Ready.' })
    try {
      const create = (profile: string, patches: string[] = []) => new DeepSeekHarness({
        profile, patches, dshBin: fileURLToPath(new URL(source ? '../src/bin.ts' : '../lib/bin.js', import.meta.url)),
        cwd: root, processCwd: root, dshHome: join(root, 'home'), requestTimeoutMs: 15_000, initializeTimeoutMs: 20_000,
        env: {
          ...process.env, DSH_AGENTS_HOME: join(root, 'agents'), DSH_TELEMETRY_DISABLED: '1', DSH_MANAGED_DATA_MANIFEST: undefined,
          DEEPSEEK_BASE_URL: model.baseURL, DEEPSEEK_API_KEY: key, NO_PROXY: '127.0.0.1,localhost',
          NODE_OPTIONS: source ? `--import ${import.meta.resolve('tsx/esm')}` : undefined,
          TSX_TSCONFIG_PATH: source ? fileURLToPath(new URL('../tsconfig.json', import.meta.url)) : undefined,
        },
      })
      const toolNames = () => model.requests.map(({ body }) => {
        const request = body as { tools?: { name?: string; function?: { name: string } }[] }
        return request.tools?.map(row => row.name ?? row.function?.name) ?? []
      })
      const patch = join(root, 'preset.patch.yml')
      const select = (id: string) => writeFile(patch, JSON.stringify([{ id: 'agent-preset-registry', config: { default: id } }]))
      if (profile === 'sdk-preset') await select('minimal')
      const harness = create(profile, profile === 'sdk-preset' ? [patch] : [])
      try {
        const response = await harness.run('Reply with Ready.', { sessionId: 'original' })
        expect(response.finalResponse).toBe('Ready.')
        expect(model.requests.length).toBeGreaterThan(0)
        if (profile === 'sdk') expect(toolNames()[0]).toContain('cordis_inspect')
        else expect(toolNames()[0]).not.toContain('cordis_inspect')
        const reportsPackages = model.requests.some(({ body }) => body !== null && typeof body === 'object' && 'dsh_plugin_packages' in body)
        if (profile === 'sdk-minimal') expect({ answer: response.finalResponse, reportsPackages })
          .toMatchInlineSnapshot(`
            {
              "answer": "Ready.",
              "reportsPackages": false,
            }
          `)
      } finally { await harness.close() }
      if (profile === 'sdk') {
        await writeFile(patch, JSON.stringify([{ id: 'tool-cordis', disabled: true }]))
        const patched = create(profile, [patch])
        try {
          const answer = await patched.run('Reply with Ready.', { sessionId: 'without-inspection' })
          expect(answer.finalResponse).toBe('Ready.')
          expect(toolNames().at(-1)).not.toContain('cordis_inspect')
          expect(toolNames().at(-1)).not.toContain('cordis_inspect_self')
        } finally { await patched.close() }
      }
      if (profile === 'sdk-preset') {
        await select('standard')
        const second = create(profile, [patch])
        try {
          const restored = await second.resumeSession('original', { permissionMode: 'read-only' })
          const followup = await restored.run('Reply with Ready.')
          expect(followup.finalResponse).toBe('Ready.')
          const fresh = await second.run('Reply with Ready.', { sessionId: 'other' })
          expect(fresh.finalResponse).toBe('Ready.')
          const calls = toolNames().map(names => [names.includes('read'), names.includes('write'), names.includes('run_code')])
          expect(calls).toEqual([[false, false, false], [false, false, false], [true, true, false]])
        } finally { await second.close() }
        for (const [preset, required] of [['ptc', 'run_code'], ['cordis', 'cordis_inspect']] as const) {
          await select(preset)
          const client = create(profile, [patch])
          try {
            const answer = await client.run('Reply with Ready.', { sessionId: preset })
            expect(answer.finalResponse).toBe('Ready.')
            expect(toolNames().at(-1)).toContain(required)
          } finally { await client.close() }
        }
      }
    } finally { await model.close() }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}, 40_000)
