/** Resume a Session whose persisted log stops during a project decision's model step. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fixtureEntries } from './entries.mjs'
const [mode, kind] = process.argv.slice(2)
if (!['src', 'lib'].includes(mode) || !['partial-model', 'unknown-effect', 'unknown-ptc', 'user-stop', 'blocked-first-step'].includes(kind)) throw new Error('Expected mode and recovery scenario')
const entry = fixtureEntries(mode)
const { boot } = await import(entry('boot/app-boot'))
const { LlmAdapter, ToolCallId, createAssistantMessage, createUserMessage } = await import(entry('llm/llm'))
const { defineTool } = await import(entry('core/tools'))
const { provideWorkingDirectoryFixture } = await import(entry('test-support/agent-loop-testkit'))
const persisted = JSON.parse(await readFile(resolve(kind === 'unknown-ptc' ? 'ptc-opening.json' : 'opening.json'), 'utf8'))
const { header, decision } = persisted
const marker = persisted.events.find(event => event.type === 'project-question/continuation')
const firstStep = persisted.events.find(event => event.type === 'step/start' && event.data.turn === marker.data.turn)
const opened = persisted.events.find(event => event.type === 'project-question/opened')
const events = persisted.events.slice(0, (kind === 'unknown-ptc' ? opened.seq : firstStep.seq) + 1)
if (kind === 'unknown-ptc') {
  decision.state = 'received'
  delete decision.adoptedEventSeq
}
const turn = firstStep.data.turn, step = firstStep.data.step, effect = ToolCallId('external-effect')
if (kind === 'user-stop') {
  events.push({ type: 'step/end', seq: events.length, time: firstStep.time, data: { turn, step } })
  events.push({ type: 'turn/end', seq: events.length, time: firstStep.time, data: { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
}
if (kind === 'unknown-effect') {
  const block = { type: 'tool-call', id: effect, name: 'record_delivery', arguments: '{}' }
  const message = createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' }, content: [block] })
  events.push({ type: 'assistant/message', seq: events.length, time: firstStep.time, data: { turn, step, message, stream: [] }, surfaceOp: 'append' })
  events.push({ type: 'tool/call', seq: events.length, time: firstStep.time, data: { turn, step, name: block.name, arguments: block.arguments, callId: effect } })
}
const plugins = [
  ['core/session'], ['core/agent'], ['llm/llm'], ['core/system-prompt'], ['core/tools'], ['core/tool-executor-native'],
  ['session/session-projection'], ['core/agent-loop', { agents: [] }], ['interaction/user-questions'], ['session/session-persistence-gateway'],
  ['interaction/project-questions-gateway', { acceptNewQuestions: false, pollIntervalMs: 300_000, retryIntervalMs: 10 }],
]
const config = resolve('cold.yml')
await writeFile(config, JSON.stringify(plugins.map(([path, config]) => ({ name: entry(path).href, ...(config && { config }) }))))
const ctx = await boot('cold-project-question', config)
provideWorkingDirectoryFixture(ctx)
let handle, loading, calls = 0, effects = 0, entered = 0, queries = 0
let blocked = false
const requests = []
const firstPoll = Promise.withResolvers(), audited = Promise.withResolvers(), finished = Promise.withResolvers()
const save = list => { for (const event of list) { assert.equal(event.seq, events.length); events.push(event) } }
ctx.provide('gatewayRuntime', { identity: { kind: 'project', id: 41, generation: 2 }, organization: 'fixture', current() {}, sessionCreation() {},
  async request(path, init = {}) {
    const url = new URL(path, 'http://fixture')
    const batch = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    switch (url.pathname) {
      case '/internal/runtime/project-questions/pending':
        if (queries === 0) firstPoll.resolve()
        if (++queries === 2) audited.resolve()
        return Response.json({ decisions: [decision] })
      case '/internal/runtime/session/revision': return Response.json({ revision: String(events.length) })
      case '/internal/runtime/session/meta': return Response.json({ header, revision: String(events.length), snapshotVersion: 1, content: null })
      case '/internal/runtime/session/read-event': return Response.json({ header, events: events.slice(Number(url.searchParams.get('seq')), Number(url.searchParams.get('seq')) + 1) })
      case '/internal/runtime/session/read-from': return Response.json({ header, events: events.slice(Number(url.searchParams.get('fromSeq'))), revision: String(events.length) })
      case '/internal/runtime/session/load': return Response.json({ header, events, revision: String(events.length) })
      case '/internal/runtime/session/repair': save(batch.closers); return Response.json({ repaired: true })
      case '/internal/runtime/session/append': save(batch.events); return Response.json({ result: 'inserted' })
      default: throw new Error('Unexpected cold route ' + url.pathname)
    }
  },
})
ctx.provide('executionAuthority', { async enterProjectReply(agent, reply, original, _turn, signal) {
  signal.throwIfAborted()
  assert.equal(original, decision.scopeId)
  assert.deepEqual(agent.session.eventAt(reply.seq).data, decision.reply)
  entered++
} })
if (kind === 'blocked-first-step') ctx.on('agent/pre-step', ({ agent, turn }, next) => {
  if (blocked || ctx.userQuestions.projectWork(agent.session).get(decision.decisionId).continuedTurn !== turn) return next()
  blocked = true
  return Promise.resolve({ kind: 'reject' })
}, { global: true })
ctx.tools.register(defineTool({ name: 'record_delivery', description: 'Record a received fixture delivery.', parameters: {},
  output: { schema: { type: 'boolean' }, render: () => [{ type: 'text', text: 'Recorded' }] },
  async execute() { effects++; return true },
}))
class Model extends LlmAdapter {
  async *stream(input) {
    calls++
    requests.push(input.messages)
    assert.ok(entered > 0)
    assert.equal(input.messages.filter(message => message.source?.projectDecision?.id === decision.decisionId).length, 1)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Monday is confirmed.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
    finished.resolve()
  }
}
ctx.llm.registerAdapter(['fixture'], new Model())
ctx.provide('sessionController', { async resolveAgent(id) {
  assert.equal(id, decision.sessionId)
  loading ??= ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'fixture', model: 'fixture' } })
  handle = await loading
  return { agent: handle.agent }
} })
const deadline = setTimeout(() => { throw new Error('Cold fixture did not settle: ' + JSON.stringify({ queries, calls, entered, events: events.slice(-6) })) }, 15_000)
try {
  await ctx.inject(['projectQuestionsGateway'], () => {})
  await firstPoll.promise
  ctx.emit('project-questions/changed')
  await audited.promise
  if (loading === undefined) throw new Error('No Session was resolved for the pending row: ' + JSON.stringify(decision))
  const agent = (await loading).agent
  const work = () => ctx.userQuestions.projectWork(agent.session).get(decision.decisionId)
  if (kind === 'user-stop') {
    assert.equal(work().resumption, 'paused')
    agent.steer(createUserMessage({ source: { kind: 'project-question-notice', decisionId: decision.decisionId, version: decision.version }, content: [] }))
    await agent.whenIdle()
    assert.equal(entered, 0)
    assert.equal(calls, 0)
    const resume = 'Please continue the project.'
    const source = { kind: 'user', participant: decision.reply.source.participant, gatewayExecutionInput: decision.reply.source.gatewayExecutionInput }
    agent.followup(createUserMessage({ source, content: [{ type: 'text', text: resume }] }))
    await finished.promise
    await agent.whenIdle()
    await ctx.sessions.flush(agent.session)
    assert.equal(entered, 1)
    assert.equal(work().complete, true)
    assert.equal(events.filter(event => event.type === 'user/message' && event.data.source.projectDecision).length, 1)
    assert.ok(requests.length >= 2)
    assert.ok(!JSON.stringify(requests[0]).includes(resume))
    assert.ok(requests.slice(1).some(messages => JSON.stringify(messages).includes(resume)))
    process.stdout.write(JSON.stringify({ stopped: 'by a member', automaticRequests: 0, resumedAfter: 'new project message', adoptedMessages: 1, queuedRequest: 'separate turn' }) + '\n')
  } else if (kind === 'blocked-first-step') {
    await finished.promise
    await agent.whenIdle()
    assert.equal(blocked, true)
    assert.equal(entered, 2)
    assert.equal(work().complete, true)
    process.stdout.write(JSON.stringify({ blocked: 'before the first model request', recheckedScopes: entered, recovered: 'Monday is confirmed.' }) + '\n')
  } else if (kind === 'partial-model') {
    await finished.promise
    await agent.whenIdle()
    assert.equal(entered, 1)
    assert.equal(ctx.userQuestions.projectWork(agent.session).get(decision.decisionId).complete, true)
    process.stdout.write(JSON.stringify({ crash: 'model step in progress', receivedOnce: true, recovered: 'Monday is confirmed.' }) + '\n')
  } else {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'A later ordinary message' }] }))
    await agent.whenIdle()
    assert.equal(entered, 0)
    assert.equal(calls, 0)
    assert.equal(ctx.userQuestions.projectWork(agent.session).get(decision.decisionId).needsReview, true)
    assert.ok(events.some(event => event.type === 'tool/result' && event.data.error?.code === 'TOOL_OUTCOME_UNKNOWN'))
    process.stdout.write(JSON.stringify({ crash: kind === 'unknown-ptc' ? 'interrupted run_code after asking' : 'dispatched tool without receipt', needsReview: true, modelRequests: calls, repeatedEffects: effects }) + '\n')
  }
  assert.equal(effects, 0)
} finally { clearTimeout(deadline); await handle?.dispose(); await ctx.fiber.dispose() }
