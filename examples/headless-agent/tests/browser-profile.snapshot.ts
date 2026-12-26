/** Run the browser tool through the Gateway Runtime transport and capture the model-visible result. */
import { once } from 'node:events'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import GatewayBrowserProfiles from '@deepseek-ai/dsh-browser-profile-gateway'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as BrowserTools from '@deepseek-ai/dsh-tool-browser-profile'
import ToolRuntime, { type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { loadGatewayComposition } from '../../../packages/context/gateway-runtime/tests/fixtures/gateway-admission.fixture.ts'
import { withAuxiliaryModelHarness } from './auxiliary-model-fixture.ts'

const expected = new URL('./snapshots/browser-profile/acquire.expected.json', import.meta.url)
const profileId = '11111111-1111-4111-8111-111111111111'
const leaseId = '22222222-2222-4222-8222-222222222222'

it('shows lease state without exposing connection credentials to the model', async () => {
  const paths: string[] = []
  const gateway = createServer((request, response) => {
    paths.push(request.url ?? '')
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      status: 'acquired', reused: true, engineKind: 'chromium_lite', agentMode: 'cdp',
      lease: { id: leaseId, fencing: 1, controlOwner: 'agent', handoffReason: null },
      cdpHttpEndpoint: 'http://127.0.0.1:8000/cdp/private-ticket',
      cdpWsEndpoint: 'ws://127.0.0.1:8000/cdp/private-ticket/browser',
    }))
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  try {
    const address = gateway.address()
    if (address === null || typeof address === 'string') throw new Error('Missing fixture address')
    const app = await loadGatewayComposition({ gatewayUrl: `http://127.0.0.1:${address.port}` })
    try {
      const { ctx } = app
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(GatewayBrowserProfiles, { timeoutMs: 5_000 })
      const fork = ctx.plugin(BrowserTools)
      await fork.await()
      const name = 'browser_profile_use'
      const tool = ctx.tools.get(name)!
      const id = 'session-ops' as SessionId
      const callId = 'use' as ToolRunContext['callId']
      const args = { profileId }
      const result = await tool.execute(args, {
        name, arguments: args, signal: AbortSignal.timeout(5_000), callId, rootCallId: callId,
        token: Symbol() as ToolRunContext['token'], agent: { id, session: { id, header: {} } } as Agent,
        deferContext: vi.fn(), concludeTurn: vi.fn(),
      })
      expect(paths).toEqual([`/internal/runtime/browser-profiles/${profileId}/lease/acquire`])
      const transcript = { result, rendered: tool.output.render(args, result as never) }
      expect(JSON.stringify(transcript, null, 2) + '\n').toBe(await readFile(expected, 'utf8'))
      await fork.dispose()
      expect(ctx.tools.get(name)).toBeUndefined()
    } finally { await app.dispose() }
  } finally {
    gateway.closeAllConnections()
    await new Promise<void>(resolve => gateway.close(() => { resolve() }))
  }
})

it('keeps transport addresses out of the model request and stored session', () =>
  withAuxiliaryModelHarness(new URL('./fixtures/browser-profile/', import.meta.url),
    { provider: 'browser-profile-fixture', model: 'm' }, async (harness, { cwd }) => {
      const result = await harness.run('Attach the selected profile.', { sessionId: 'browser-profile' })
      const snapshot = JSON.parse(await readFile(expected, 'utf8')) as { rendered: { text: string }[] }
      expect(result.finalResponse).toBe(snapshot.rendered[0]!.text)
      expect(JSON.stringify(result.events)).not.toContain('private-ticket')
      const directory = join(cwd, '.dsh/sessions')
      const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith('.jsonl'))
      expect(files).toHaveLength(1)
      const session = await readFile(join(directory, files[0]!), 'utf8')
      expect(session).toContain('"type":"tool/result"')
      expect(session).toContain(snapshot.rendered[0]!.text)
      expect(session).not.toContain('private-ticket')
    }), 120_000)
