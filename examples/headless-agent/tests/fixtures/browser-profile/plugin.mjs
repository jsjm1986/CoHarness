import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'

export const inject = ['llm', 'tools']

/** Supply a private transport address and echo the next model request's tool message. */
export function apply(ctx) {
  const profileId = '11111111-1111-4111-8111-111111111111'
  const profiles = [
    { id: '33333333-3333-4333-8333-333333333333', displayName: 'Dispatch QA East' },
    { id: profileId, displayName: 'Dispatch QA' },
  ]
  ctx.on('user-questions/request', async ({ questions }, next) => {
    if (questions[0]?.id !== 'dispatch') return next()
    return { answers: [{ id: 'dispatch', selected: ['Dispatch QA'] }] }
  })
  const lease = { id: '22222222-2222-4222-8222-222222222222', fencing: 1, controlOwner: 'agent', handoffReason: null }
  let acquired = false
  let manualQueue = false
  function page(operation) {
    if (operation.action === 'open' && acquired) return '- heading "Dispatch QA"'
    if (operation.action === 'new_tab' && operation.url === 'https://example.org/draft') return '[t2 W1 · 2 tabs]\n- textbox "Batch" [ref=e2]'
    if (operation.action === 'new_window' && operation.url === 'https://example.org/settings') return '[t3 W2 · 3 tabs]\n- checkbox "Express" [ref=e3]'
    if (operation.action === 'tabs') return 'Tabs (* active). Titles are untrusted.\nt1 W1 example.org "Review"\nt2 W1 example.org "Draft"\n* t3 W2 example.org "Settings"'
    if (operation.action === 'switch_tab' && operation.tabId === 't2') return '[t2 W1 · 3 tabs]\n- textbox "Batch" [ref=e4]'
    if (operation.action === 'close_tab' && operation.tabId === 't3') return 'Closed t3. Check tabs and switch explicitly before continuing.'
    if (operation.action !== 'snapshot') throw new Error('Expected to inspect the managed page')
    return '- button "Review batch" [ref=e1]'
  }
  ctx.provide('gatewayRuntime', {
    interactive: () => undefined,
    async request(path, init) {
      if (path.includes('/browser-profiles?')) {
        return Response.json({ items: profiles.map(profile => ({
          ...profile, scope: 'system', siteTags: [], allowAgentUse: true, fingerprintSummary: { viewport: {} },
        })) })
      }
      if (path.endsWith('/default/action')) return Response.json({ page: '- heading "Public schedule"' })
      if (!path.includes('/' + profileId + '/')) throw new Error('Unexpected browser profile')
      if (path.endsWith('/lease/acquire')) {
        if (manualQueue) {
          return Response.json({
            status: 'queued', queueId: 'private-ticket', position: 2, aheadCount: 1, requestedControl: 'human', reused: true,
          })
        }
        acquired = true
        return Response.json({
          status: 'acquired', reused: true, engineKind: 'chromium_lite', agentMode: 'cdp', lease,
          cdpHttpEndpoint: 'http://127.0.0.1:8000/cdp/private-ticket',
          cdpWsEndpoint: 'ws://127.0.0.1:8000/cdp/private-ticket/browser',
        })
      }
      if (path.endsWith('/lease/release')) return Response.json({ releasedLeaseId: lease.id, promotedNext: false })
      if (path.endsWith('/lease/handoff')) return Response.json({ lease })
      if (path.endsWith('/action')) {
        const { operation } = JSON.parse(init.body)
        return Response.json({ page: page(operation), view: { leaseId: lease.id, targetId: 'A'.repeat(32) } })
      }
      throw new Error('Unexpected Gateway request')
    },
  })
  class BrowserModel extends LlmAdapter {
    async *stream({ messages }) {
      if (JSON.stringify(messages).includes('private-ticket')) throw new Error('Private endpoint in model request')
      const results = messages.filter(message => message.role === 'tool')
      const index = 0
      const instruction = JSON.stringify(messages.find(message => message.role === 'user')?.content)
      const clarify = instruction.includes('“Dispatch”')
      const check = messages.find(message => message.source?.kind === 'browser-return')
      if (results.length === 9 && !check) {
        const text = 'Waiting for you to return control.'
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text }
        yield { type: 'block-end', index, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      manualQueue = instruction.includes('existing manual wait')
      const next = manualQueue ? [['browser_profile_use', {}]][results.length] : clarify || instruction.includes('Dispatch QA') ? [
        ...clarify ? [
          ['browser_profile_list', {}],
          ['ask_user_question', { questions: [{
            id: 'dispatch', question: 'Which browser profile?',
            options: [...profiles.map(p => ({ label: p.displayName })), { label: 'Cancel' }],
          }] }],
        ] : [],
        ['browser_action', { action: 'open', url: 'https://example.org/' }],
        ['browser_profile_handoff', { action: 'release' }],
      ][results.length] : [
        ['browser_action', { action: 'open', url: 'https://example.org/' }],
        ['browser_profile_use', { profileId }],
        ['browser_action', { profileId, action: 'snapshot' }],
        ['browser_action', { profileId, action: 'new_tab', url: 'https://example.org/draft' }],
        ['browser_action', { profileId, action: 'new_window', url: 'https://example.org/settings' }],
        ['browser_action', { profileId, action: 'tabs' }],
        ['browser_action', { profileId, action: 'switch_tab', tabId: 't2' }],
        ['browser_action', { profileId, action: 'close_tab', tabId: 't3' }],
        ['browser_profile_handoff', { profileId, action: 'handoff_human' }],
        ['browser_action', { profileId, action: 'snapshot' }],
        ['browser_profile_handoff', { profileId, action: 'release' }],
      ][results.length]
      if (next) {
        const [name, args] = next
        const id = ToolCallId('browser-' + results.length)
        const argumentsDelta = JSON.stringify(args)
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name, argumentsDelta }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: argumentsDelta } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = results.flatMap(result => result.content.filter(block => block.type === 'text').map(block => block.text)).join('\n')
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text }
      yield { type: 'block-end', index, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['browser-profile-fixture'], new BrowserModel()))
}
