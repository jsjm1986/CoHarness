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
    if (paths.length === 1) {
      response.end(JSON.stringify({ status: 'queued', requestedControl: 'agent', position: 1, aheadCount: 0, queueId: 'original' }))
      return
    }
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
      await ctx.plugin(GatewayBrowserProfiles, { timeoutMs: 5_000, waitIntervalMs: 250 })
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
      const endpoint = `/internal/runtime/browser-profiles/${profileId}/lease/acquire`
      expect(paths).toEqual([endpoint, endpoint])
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
      const result = await harness.run('Open the public schedule without an account, then open a draft tab and a settings window in the saved profile. List tabs, return to the draft, close settings, then check the page and release after I return control.', { sessionId: 'browser-profile' })
      const snapshot = JSON.parse(await readFile(expected, 'utf8')) as { rendered: { text: string }[] }
      const page = await readFile(new URL('./snapshots/browser-profile/page.expected.txt', import.meta.url), 'utf8')
      const tabs = await readFile(new URL('./snapshots/browser-profile/tabs.expected.txt', import.meta.url), 'utf8')
      const guest = await readFile(new URL('./snapshots/browser-profile/public.expected.txt', import.meta.url), 'utf8')
      const returned = await readFile(new URL('./snapshots/browser-profile/returned.expected.txt', import.meta.url), 'utf8')
      expect(result.finalResponse).toBe(guest + snapshot.rendered[0]!.text + '\n' + page + tabs + returned.trimEnd())
      expect(JSON.stringify(result.events)).not.toContain('private-ticket')
      const directory = join(cwd, '.dsh/sessions')
      const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith('.jsonl'))
      expect(files).toHaveLength(1)
      const session = await readFile(join(directory, files[0]!), 'utf8')
      const routing = await readFile(new URL('./snapshots/browser-profile/routing.expected.txt', import.meta.url), 'utf8')
      expect(session.split('\n').some(line => line.includes('"type":"system/message"') && line.includes(routing.trimEnd()))).toBe(true)
      expect(session).toContain('"type":"tool/result"')
      expect(session).toContain(JSON.stringify(snapshot.rendered[0]!.text))
      expect(session.split('\n').filter(line => line.includes('"type":"user/message"') && line.includes('"kind":"browser-return"'))).toHaveLength(1)
      expect(session.split('\n').filter(line => line.includes('"type":"turn/start"'))).toHaveLength(1)
      expect(session).toContain('Review batch')
      expect(session).toContain('Public schedule')
      expect(session).not.toContain('private-ticket')
    }), 120_000)

it('reports the named browser and its existing manual wait without disclosing the ticket', () =>
  withAuxiliaryModelHarness(new URL('./fixtures/browser-profile/', import.meta.url),
    { provider: 'browser-profile-fixture', model: 'm' }, async (harness) => {
      const result = await harness.run('Use browser profile “Dispatch QA” and check the existing manual wait.')
      const queue = await readFile(new URL('./snapshots/browser-profile/manual-queue.expected.txt', import.meta.url), 'utf8')
      expect(result.finalResponse).toBe(queue.trimEnd())
      expect(JSON.stringify(result.events)).not.toContain('private-ticket')
    }), 120_000)

it('opens a named profile for a public URL when the model omits the profile ID and acquisition call', () =>
  withAuxiliaryModelHarness(new URL('./fixtures/browser-profile/', import.meta.url),
    { provider: 'browser-profile-fixture', model: 'm' }, async (harness) => {
      const result = await harness.run('Use browser profile “Dispatch QA” to open https://example.org/ and then release it.')
      const named = await readFile(new URL('./snapshots/browser-profile/named.expected.txt', import.meta.url), 'utf8')
      expect(result.finalResponse).toBe(named.trimEnd())
      expect(JSON.stringify(result.events)).not.toContain('private-ticket')
    }), 120_000)

it('opens and releases the confirmed browser after a partial name in the same turn', () =>
  withAuxiliaryModelHarness(new URL('./fixtures/browser-profile/', import.meta.url),
    { provider: 'browser-profile-fixture', model: 'm' }, async (harness) => {
      const result = await harness.run('Use browser profile “Dispatch” to open https://example.org/. Ask which one, then release it.')
      const confirmed = await readFile(new URL('./snapshots/browser-profile/confirmed.expected.txt', import.meta.url), 'utf8')
      expect(result.finalResponse).toBe(confirmed.trimEnd())
      expect(JSON.stringify(result.events)).not.toContain('private-ticket')
    }), 120_000)
