/** Two authenticated project members using the managed Web profile and a deterministic loopback model. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ends, prompts, results, texts, threadClient } from './project-thread-client.mjs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

const task = 'Update the deployment window'
const report = 'Updated to Friday'
const assignment = target => `Ask ${target} to update the deployment window`

function completion({ messages, tools }) {
  // Ignore title generation and tool results. Only the new input can start a handoff.
  const text = tools?.some(tool => tool.function.name === 'send_thread_message') && messages.at(-1)?.role === 'user'
    ? JSON.stringify(messages.slice(messages.findLastIndex(row => row.role === 'assistant') + 1)) : ''
  // Only an explicit assignment reaches the main chat. Consultations have their own history.
  const target = /Ask (session-[0-9a-f-]+) to update the deployment window/u.exec(text)?.[1]
  const args = text.includes(assignment('“Release check”')) ? { message: task, intent: 'change' }
    : target ? { threadId: 'chat:' + target, message: task, intent: 'change' }
    : text.includes('NEW_TASK') && text.includes(task) ? { threadId: 'reply:', message: report } : undefined
  return args === undefined ? { content: 'Finished' } : { tool_calls: [{
    index: 0, id: randomUUID(), type: 'function', function: { name: 'send_thread_message', arguments: JSON.stringify(args) },
  }] }
}

/**
 * Supply only model output. The Gateway owns the route, catalog, grants and synthetic credential.
 * @param governance - test organization's model service.
 * @param projectId - public id of the project allowed to call the model.
 * @param respond - deterministic tool choices for the selected example.
 * @returns the loopback server owned by the fixture.
 */
export async function startThreadModel(governance, projectId, respond = completion) {
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const output = respond(JSON.parse(raw))
    const id = 'chatcmpl-' + randomUUID()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const [delta, finish] of [[{ role: 'assistant', ...output }, null], [{}, output.tool_calls ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
        model: 'review', choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n')
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const provider = { provider: 'org-review', displayName: 'Review', driver: 'pi-ai', protocol: 'openai-completions',
    baseURL: 'http://127.0.0.1:' + server.address().port + '/v1', authMode: 'api-key' }
  await governance.upsertProvider({ ...provider, status: 'draft', credential: 'local-fixture' })
  await governance.upsertModel({ provider: provider.provider, model: 'review', displayName: 'Review', enabled: true,
    inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheWriteMicrosPerMillion: 0 })
  await governance.upsertProvider({ ...provider, status: 'enabled' })
  await governance.setProjectAccess(projectId, provider.provider, 'review', true)
  return server
}

/**
 * Check both histories after every decision, including refusals and duplicate admission.
 * @param fixture - selected account cookies, project URL, sender id and transcript.
 */
export async function verifyProjectThreads(fixture) {
  const { owner, peer, otherOwner, otherPeer, userId, transcript, makeReadOnly, observeCapacity, peerRuntime } = fixture
  const { call, rpc, settings, enable, create, input, history } = threadClient(fixture)
  async function until(cookie, id, settled) {
    const end = performance.now() + 30_000
    do {
      const events = await history(cookie, id)
      const failure = events.find(event => event.type === 'turn/end' && event.data.reason.kind === 'error')
      assert.equal(failure, undefined, JSON.stringify(failure?.data))
      if (settled(events)) return events
      await delay(100)
    } while (performance.now() < end)
    const events = await history(cookie, id)
    assert.fail('Timed out waiting for a project conversation ' + JSON.stringify({
      turns: ends(events), toolCalls: results(events).length, events: events.slice(-10).map(event => event.type),
      stop: events.filter(event => event.type === 'turn/end').at(-1)?.data.reason,
      last: texts(events).at(-1),
    }))
  }
  const source = await create(owner, 'project')
  async function recipient(cookie, visibility) {
    const id = await create(cookie, visibility)
    await rpc(cookie, 'session.prompt', input(id, 'Ready for review'))
    await until(cookie, id, events => ends(events) === 1)
    return id
  }
  async function handoff(cookie, target, allowed, stop) {
    await observeCapacity()
    const before = await history(owner, source)
    const received = texts(await history(cookie, target))
    const stopped = stop && await peerRuntime(stop)
    if (stopped) assert.equal(stopped.state, 'stopped')
    const request = assignment(stop === 'idle-peer' ? '“Release check”' : target)
    const prompt = input(source, request)
    await rpc(owner, 'session.prompt', prompt)
    if (allowed) await rpc(owner, 'session.prompt', prompt)
    const after = await until(owner, source, events => ends(events) > ends(before))
    assert.equal(results(after).length, results(before).length + 1,
      JSON.stringify(after.slice(-9).map(event => [event.type, event.data.reason?.kind])))
    assert.equal(results(after).at(-1).isError, !allowed)
    if (stopped) {
      // Inspect the assignment before any target read could start its Host.
      const current = await peerRuntime('peer-state')
      assert.equal(current.state, allowed ? 'ready' : 'stopped')
      assert.equal(current.generation, stopped.generation + (allowed ? 1 : 0))
    }
    if (allowed) {
      const receiver = await until(cookie, target, events => results(events).length === 1 && ends(events) === 2)
      assert.deepEqual(texts(receiver), [...received, task])
      assert.equal(prompts(receiver).at(-1).data.source.participant.userId, userId)
      assert.equal(results(receiver)[0].isError, false)
      const sender = await until(owner, source, events => texts(events).length >= texts(before).length + 2)
      assert.deepEqual(texts(sender), [...texts(before), request, report])
    } else {
      if (!stopped) assert.deepEqual(texts(await history(cookie, target)), received)
      assert.deepEqual(texts(after), [...texts(before), request])
    }
  }

  assert.deepEqual(await settings(owner, { action: 'settings' }), { enabled: true, crossWorkspace: false, crossProject: false, collaborators: false, maxRounds: 3, allowExtension: true })
  await handoff(owner, await recipient(owner, 'private'), true)
  transcript.push('Own chats exchange one task and one reply after a repeated submission.')
  const shared = await recipient(peer, 'project')
  await handoff(peer, shared, false)
  await enable(owner, true)
  await handoff(peer, shared, false)
  transcript.push('A second member receives nothing by default or with only the sender opted in.')
  await enable(peer, true)
  await handoff(peer, shared, true)
  transcript.push('Both members opt in. The shared chat records the original actor and replies once.')
  await enable(peer, false)
  await handoff(peer, shared, false)
  await enable(peer, true)
  await handoff(peer, await recipient(peer, 'private'), false)
  transcript.push('Withdrawal blocks the next task. Opting back in keeps private chats out of reach.')
  const release = await recipient(otherOwner, 'project')
  const workspace = await settings(owner, { action: 'configure', field: 'crossWorkspace', value: true })
  assert.equal(workspace.crossWorkspace, true)
  assert.equal(workspace.crossProject, false)
  await handoff(otherOwner, release, false)
  await settings(owner, { action: 'configure', field: 'crossWorkspace', value: false })
  const crossProject = value => settings(owner, { action: 'configure', field: 'crossProject', value })
  await crossProject(true)
  const policy = async cookie => rpc(cookie, 'threadMessages/request', { args: { request: { action: 'settings' } } })
  const { layers } = await policy(otherOwner)
  const configure = (field, value) => settings(otherOwner, { action: 'configure', scope: 'runtime', runtimeId: layers.runtimeId, field, value })
  assert.equal((await configure('maxRounds', 2)).maxRounds, 2)
  assert.equal((await configure('allowExtension', false)).allowExtension, false)
  assert.equal((await policy(owner)).settings.maxRounds, 3)
  await rpc(otherOwner, 'session.rename', { sessionId: release, title: 'Release check' })
  await handoff(otherOwner, release, true, 'idle-peer')
  transcript.push('Only the other-spaces switch admits my chat in a second project. Sending wakes its idle Runtime.')
  await rpc(owner, 'session.rename', { sessionId: source, title: '发布计划' })
  await rpc(otherOwner, 'session.rename', { sessionId: release, title: 'Final review' })
  const titleOf = async (cookie, sessionId, peer) => (await rpc(cookie, 'threadMessages/request',
    { args: { request: { action: 'peerTitle', sessionId, peer } } })).peerTitle
  let releaseAddress
  for (const [cookie, id, title] of [[owner, source, 'Final review'], [otherOwner, release, '发布计划']]) {
    const header = prompts(await history(cookie, id)).at(-1).data.content[0].text
    assert.match(header, /第 1\/2 轮，本轮后剩余 1 轮/u)
    const delivery = JSON.parse(header.split('\n')[1])
    assert.equal(delivery.stopAtLimit, true)
    assert.equal(await titleOf(cookie, id, delivery.source), title)
    if (cookie === owner) releaseAddress = delivery.source
  }
  transcript.push('The Host uses the quoted chat name without a tool address. Each space sees the other chat’s updated name.')
  assert.equal((await configure('maxRounds', null)).maxRounds, 3)
  assert.equal((await configure('allowExtension', null)).allowExtension, true)
  await handoff(otherPeer, await recipient(otherPeer, 'project'), false)
  await crossProject(false)
  assert.equal(await titleOf(owner, source, releaseAddress), undefined)
  await handoff(otherOwner, release, false)
  transcript.push('Cross-project delivery requires opt-in and still excludes another member’s conversations.')
  await crossProject(true)
  await handoff(otherOwner, release, false, 'stop-peer')
  transcript.push('Sending to a manually stopped project leaves its Runtime stopped.')
  await makeReadOnly()
  const before = texts(await history(peer, shared))
  const denied = await call(peer, 'session.prompt', input(shared, assignment(source)))
  assert.equal(denied.error?.code, 'collaboration-forbidden')
  assert.deepEqual(texts(await history(peer, shared)), before)
  transcript.push('A read-only member can read the prior exchange and cannot initiate another one.')
}
