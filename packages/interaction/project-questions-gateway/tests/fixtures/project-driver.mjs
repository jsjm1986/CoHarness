/** Runnable keyless handoff through the Loader, recorded tool, content writer, and AgentLoop. */
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fixtureEntries } from './entries.mjs'
const mode = process.argv[2], refusal = process.argv[3] === 'withdrawn' ? 409 : process.argv[3] === 'revoked' ? 403 : undefined
if (mode !== 'src' && mode !== 'lib') throw new Error('Expected src or lib')
const nested = process.argv[3] === 'ptc', group = process.argv[3] === 'native-group'
const entry = fixtureEntries(mode)
const { boot } = await import(entry('boot/app-boot'))
const { SessionId } = await import(entry('core/session'))
const { LlmAdapter, ToolCallId, createUserMessage } = await import(entry('llm/llm'))
const { provideWorkingDirectoryFixture } = await import(entry('test-support/agent-loop-testkit'))
const options = { acceptNewQuestions: true, pollIntervalMs: 300_000, retryIntervalMs: 5 }
const plugins = [
  ['core/session'], ['core/agent'], ['llm/llm'], ['core/system-prompt'], ['core/tools'],
  ...(nested ? [['core/tool-executor-ptc'], ['fs/fs-local'], ['session/working-directory'], ['subprocess/subprocess-local'], ['sandbox/sandbox-local'],
    ['sandbox/sandbox-policy', { mode: 'workspace-write', workspaceRoot: process.cwd() }], ['ptc-runtime/ptc-runtime-node']] : [['core/tool-executor-native']]),
  ['session/session-projection'], ['core/agent-loop', { agents: [] }], ['interaction/user-questions'],
  ['interaction/tool-ask-user', { mode: 'timed', timeout: 1 }], ['session/session-persistence-gateway'],
  ['interaction/project-questions-gateway', options],
]
const config = resolve('cordis.yml')
await writeFile(config, JSON.stringify(plugins.map(([path, config]) => ({ name: entry(path).href, ...(config && { config }) }))))
const ctx = await boot('project-question-fixture', config)
if (!nested) provideWorkingDirectoryFixture(ctx)
const phases = []
if (nested || group) {
  const { defineTool } = await import(entry('core/tools'))
  ctx.tools.register(defineTool({ name: 'mark_phase', description: 'Record a test counter.', parameters: { phase: { type: 'string', required: true } },
    output: { schema: { type: 'boolean' }, render: () => [{ type: 'text', text: 'Marked' }] },
    async execute({ phase }) { phases.push(phase); return true },
  }))
}
const sessionId = SessionId('shared-business-question'), callId = ToolCallId(nested ? 'program:ptc:2' : 'deadline')
const scope = '00000000-0000-4000-8000-000000000001', witness = '00000000-0000-4000-8000-000000000002'
const participant = { userId: 27, username: 'ada', displayName: 'Ada', role: 'user',
  scope: { kind: 'project', projectId: 41, projectName: 'Launch', mode: 'rw' } }
let decision, entered = false, header
const events = [], requests = [], batches = new Map(), attempts = []
const submitting = Promise.withResolvers(), acknowledge = Promise.withResolvers(), finished = Promise.withResolvers()
let queries = 0, runningQueries = 0, maximumQueries = 0
const firstQuery = Promise.withResolvers(), releaseQuery = Promise.withResolvers()
const controller = { async resolveAgent(id) { assert.equal(id, sessionId); return { agent: ctx.agents.get(id) } } }
const gateway = { identity: { kind: 'project', id: 41, generation: 1 }, organization: 'fixture', current() {}, sessionCreation() {},
  async request(path, init = {}) {
    const url = new URL(path, 'http://fixture')
    if (url.pathname === '/internal/runtime/project-questions/pending') {
      queries++; runningQueries++; maximumQueries = Math.max(maximumQueries, runningQueries)
      try {
        // Freeze the first response before the answer arrives. Only a later read can see it.
        const response = Response.json({ decisions: decision === undefined ? [] : [decision] })
        if (queries === 1) {
          firstQuery.resolve()
          await releaseQuery.promise
        }
        return response
      } finally { runningQueries-- }
    }
    if (url.pathname === '/internal/runtime/session/meta') return header === undefined ? new Response(null, { status: 404 }) : Response.json({ header, revision: String(events.length), snapshotVersion: 1, content: null })
    if (url.pathname === '/internal/runtime/session/revision') return Response.json({ revision: header === undefined ? null : String(events.length) })
    if (url.pathname === '/internal/runtime/session/load') return header === undefined ? new Response(null, { status: 404 }) : Response.json({ header, events, revision: String(events.length) })
    if (url.pathname !== '/internal/runtime/session/append') throw new Error('Unexpected route ' + url.pathname)
    const batch = JSON.parse(init.body)
    assert.equal(batch.sessionId, sessionId)
    const reply = batch.events.find(event => event.type === 'user/message' && event.data.source.projectDecision)
    if (reply) {
      attempts.push(init.body)
      submitting.resolve()
      await acknowledge.promise
      if (refusal !== undefined) {
        decision = { ...decision, state: 'open', reply: undefined }
        return Response.json({ error: refusal === 409 ? 'project-decision/conflict' : 'forbidden' }, { status: refusal })
      }
    }
    if (batches.has(batch.batchId)) {
      assert.equal(init.body, batches.get(batch.batchId))
      return Response.json({ result: 'duplicate' })
    }
    if (batch.header) header = batch.header
    for (const event of batch.events) {
      assert.equal(event.seq, events.length)
      events.push(event)
    }
    batches.set(batch.batchId, init.body)
    if (reply) {
      decision = { ...decision, state: 'adopted', adoptedEventSeq: reply.seq }
      // The writer accepted the exact input, but its first acknowledgement was lost.
      throw new Error('fixture lost the commit acknowledgement')
    }
    return Response.json({ result: 'inserted' })
  },
}
ctx.provide('gatewayRuntime', gateway)
ctx.provide('sessionController', controller)
ctx.provide('executionAuthority', {
  capture(agent) { return { parentSessionId: agent.id, scopeId: scope, inputs: [], unverifiedHistory: false } },
  async enterProjectReply(agent, reply, original, _turn, signal) {
    signal.throwIfAborted()
    assert.equal(agent.session.eventAt(reply.seq), reply)
    assert.deepEqual(events[reply.seq].data, reply.data)
    assert.equal(original, scope)
    entered = true
  },
})
class Model extends LlmAdapter {
  async *stream(request) {
    requests.push(request.messages)
    if (requests.length === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      const args = { questions: [{ id: 'deadline', question: 'When should we ship?' }] }
      const program = `await tools.mark_phase({phase:'before'}); const ask = tools.ask_user_question(${JSON.stringify(args)}); const next = tools.mark_phase({phase:'queued'}); try { await Promise.all([ask, next]) } catch {} return await tools.mark_phase({phase:'after'})`
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: nested ? ToolCallId('program') : callId, name: nested ? 'run_code' : 'ask_user_question',
        arguments: JSON.stringify(nested ? { code: program, description: 'Ask the project and record the next delivery' } : args) } }
      if (group) {
        yield { type: 'block-start', index: 1, blockType: 'tool-call' }
        yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('queued-effect'), name: 'mark_phase',
          arguments: JSON.stringify({ phase: 'queued' }) } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    assert.equal(entered, true)
    if (requests.length === 2) assert.ok(!JSON.stringify(request.messages).includes('A separate request'))
    assert.equal(request.messages.filter(message => message.source?.projectDecision?.id === decision.decisionId).length, 1)
    const text = requests.length === 2 ? 'The team chose Monday.' : 'The separate request was received.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
    if (requests.length === 3) finished.resolve()
  }
}
ctx.llm.registerAdapter(['fixture'], new Model())
const deadline = setTimeout(() => { throw new Error('The fixture did not finish: ' + JSON.stringify({ queries, requests: requests.length, events: events.map(event => event.type) })) }, 20_000)
let handle
try {
  await ctx.inject(['projectQuestionsGateway', 'sessionPersistence'], () => {})
  handle = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() }, agentOptions: { provider: 'fixture', model: 'fixture' } })
  const agent = handle.agent
  const send = text => agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  send('Ask the team to choose the shipping date.')
  await agent.whenIdle()
  await ctx.sessions.flush(agent.session)
  const opening = events.find(event => event.type === 'project-question/opened')
  assert.ok(opening, 'the recorded tool should register the decision')
  const { decisionId, questions } = opening.data
  if (nested) {
    assert.equal(opening.data.callId, callId)
    assert.deepEqual(phases, ['before'])
    assert.ok(events.some(event => event.type === 'tool/ptc-dispatch-start' && event.data.rootCallId === 'program' && event.data.subCallId === callId))
    const result = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === 'program')
    assert.equal(result?.data.message.isError, false)
    assert.ok(JSON.stringify(result.data.message.content).includes(decisionId))
  }
  if (group) {
    assert.deepEqual(phases, [])
    const blocked = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === 'queued-effect')
    assert.equal(blocked?.data.message.isError, true)
  }
  assert.equal(requests.length, 1)
  assert.equal(await ctx.userQuestions.answer(agent, callId, { answers: [] }, new AbortController().signal), false)
  process.stdout.write(JSON.stringify({ question: 'When should we ship?', recorded: true, modelRequests: 1, legacyAnswerAccepted: false }) + '\n')
  send('A separate request')
  await agent.whenIdle()
  assert.equal(requests.length, 1)
  const source = { kind: 'user-question-reply', callId, outcome: 'answered', participant, gatewayExecutionInput: witness, projectDecision: { id: decisionId, version: 2 } }
  const reply = { id: witness, role: 'user', source, content: [{ type: 'text', text: JSON.stringify({ kind: 'answer_to_pending_question',
    tool: 'ask_user_question', callId, questions, answers: [{ id: 'deadline', selected: [], custom: 'Monday' }],
    answeredBy: { userId: 27, displayName: 'Ada' } }) }] }
  await firstQuery.promise
  decision = { decisionId, callId, sessionId, rootSessionId: sessionId, scopeId: scope, state: 'received', version: 2, continuation: 'pending', reply, questions }
  for (let i = 0; i < 10; i++) ctx.emit('project-questions/changed')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(queries, 1)
  assert.equal(runningQueries, 1)
  assert.equal(attempts.length, 0)
  releaseQuery.resolve()
  await submitting.promise
  assert.equal(queries, 2)
  assert.equal(maximumQueries, 1)
  assert.equal(runningQueries, 0)
  const visible = () => agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.projectDecision)
  assert.equal(visible().length, 0)
  assert.equal(entered, false)
  assert.equal(requests.length, 1)
  acknowledge.resolve()
  if (refusal !== undefined) {
    await agent.whenIdle()
    assert.equal(visible().length, 0)
    assert.equal(entered, false)
    send('An additional ordinary request')
    await agent.whenIdle()
    assert.equal(requests.length, 1)
    assert.equal(attempts.length, 1)
    assert.equal(ctx.userQuestions.projectWork(agent.session).get(decisionId).reply, null)
    process.stdout.write(JSON.stringify({ answer: process.argv[3], adoptedMessages: 0, newModelRequests: 0 }) + '\n')
  } else {
    await finished.promise
    await agent.whenIdle()
  await ctx.sessions.flush(agent.session)
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1])
  assert.equal(visible().length, 1)
  assert.equal(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'project-question-notice').length, 0)
  if (nested) await writeFile(resolve('ptc-opening.json'), JSON.stringify({ header, events, decision }))
  if (process.argv[3] === 'record') await writeFile(resolve('opening.json'), JSON.stringify({ header, events, decision }))
  process.stdout.write(JSON.stringify({ answer: 'Monday', answeredBy: 'Ada', committedMessages: 1, repeatedIdenticalBatch: true,
    continuation: 'The team chose Monday.', queuedRequest: 'separate turn' }) + '\n')
  if (nested) {
    assert.deepEqual(phases, ['before'])
    process.stdout.write(JSON.stringify({ tool: 'run_code', completedBindings: phases, queuedBindingRan: false, resumedOriginalProgram: false }) + '\n')
  }
  }
} finally {
  clearTimeout(deadline)
  releaseQuery.resolve()
  acknowledge.resolve()
  try { await handle?.dispose() } finally { await ctx.fiber.dispose() }
}
// A queued duplicate could start only after the writer accepted or refused the reply.
assert.equal(queries, 2)
assert.equal(maximumQueries, 1)
assert.equal(runningQueries, 0)
