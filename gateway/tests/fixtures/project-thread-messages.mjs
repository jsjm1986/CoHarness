/** Two authenticated project members using the managed Web profile and a deterministic loopback model. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

const task = 'Verify the deployment window'
const report = 'Approved for Friday'

function completion({ messages, tools }) {
  // Ignore title generation and tool results. Only the new input can start a handoff.
  const text = tools?.some(tool => tool.function.name === 'send_message') && messages.at(-1)?.role === 'user'
    ? JSON.stringify(messages.slice(messages.findLastIndex(row => row.role === 'assistant') + 1)) : ''
  const target = /CHECK (session-[0-9a-f-]+)/u.exec(text)?.[1]
  const args = target ? { agent: 'chat:' + target, message: task }
    : text.includes('NEW_TASK') && text.includes(task) ? { agent: 'reply:', message: report } : undefined
  return args === undefined ? { content: 'Finished' } : { tool_calls: [{
    index: 0, id: randomUUID(), type: 'function', function: { name: 'send_message', arguments: JSON.stringify(args) },
  }] }
}

/**
 * Supply only model output. The Gateway owns the route, catalog, grants and synthetic credential.
 * @param governance - test organization's model service.
 * @param projectId - public id of the project allowed to call the model.
 * @returns the loopback server owned by the fixture.
 */
export async function startThreadModel(governance, projectId) {
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const output = completion(JSON.parse(raw))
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

const ends = events => events.filter(event => event.type === 'turn/end').length
const results = events => events.filter(event => event.type === 'tool/result').map(event => event.data.message)
const prompts = events => events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
const texts = events => prompts(events).map(event => event.data.content.at(-1).text)

/**
 * Check both histories after every decision, including refusals and duplicate admission.
 * @param fixture - selected account cookies, project URL, sender id and transcript.
 */
export async function verifyProjectThreads({ owner, peer, otherOwner, otherPeer, other, userId, runtimeUrl, transcript, makeReadOnly, observeCapacity }) {
  async function call(cookie, method, payload) {
    const url = runtimeUrl('/api/' + method, cookie === otherOwner || cookie === otherPeer ? other : undefined)
    const response = await fetch(url, { method: 'POST', headers: { origin: url.origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method, rpcId: randomUUID(), payload }) })
    assert.equal(response.status, 200, method)
    return (await response.json()).result
  }
  async function rpc(...request) {
    const result = await call(...request)
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.value
  }
  const settings = async (cookie, request) => (await rpc(cookie, 'threadMessages/request', { args: { request } })).settings
  const enable = (cookie, value) => settings(cookie, { action: 'configure', field: 'collaborators', value })
  const create = async (cookie, visibility) => (await rpc(cookie, 'session.create', { visibility })).sessionId
  const input = (sessionId, text) => ({ sessionId, mode: 'steer', durable: true, requestId: randomUUID(), content: [{ type: 'text', text }] })
  async function history(cookie, sessionId) {
    const events = []
    let beforeSeq
    for (;;) {
      const page = await rpc(cookie, 'session.history', { sessionId, detail: 'full', beforeSeq })
      events.unshift(...page.records.map(row => row.event))
      if (!page.hasMore) return events
      const next = page.records[0].event.seq
      assert.ok(beforeSeq === undefined || next < beforeSeq)
      beforeSeq = next
    }
  }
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
  async function handoff(cookie, target, allowed) {
    await observeCapacity()
    const before = await history(owner, source)
    const received = texts(await history(cookie, target))
    const prompt = input(source, 'CHECK ' + target)
    await rpc(owner, 'session.prompt', prompt)
    if (allowed) await rpc(owner, 'session.prompt', prompt)
    const after = await until(owner, source, events => ends(events) > ends(before))
    assert.equal(results(after).length, results(before).length + 1,
      JSON.stringify(after.slice(-9).map(event => [event.type, event.data.reason?.kind])))
    assert.equal(results(after).at(-1).isError, !allowed)
    if (allowed) {
      const receiver = await until(cookie, target, events => results(events).length === 1 && ends(events) === 2)
      assert.deepEqual(texts(receiver), [...received, task])
      assert.equal(prompts(receiver).at(-1).data.source.participant.userId, userId)
      assert.equal(results(receiver)[0].isError, false)
      const sender = await until(owner, source, events => texts(events).length >= texts(before).length + 2)
      assert.deepEqual(texts(sender), [...texts(before), 'CHECK ' + target, report])
    } else {
      assert.deepEqual(texts(await history(cookie, target)), received)
      assert.deepEqual(texts(after), [...texts(before), 'CHECK ' + target])
    }
  }

  assert.deepEqual(await settings(owner, { action: 'settings' }), { enabled: true, crossProject: false, collaborators: false })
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
  await handoff(otherOwner, release, false)
  const crossProject = value => settings(owner, { action: 'configure', field: 'crossProject', value })
  await crossProject(true)
  await handoff(otherOwner, release, true)
  await handoff(otherPeer, await recipient(otherPeer, 'project'), false)
  await crossProject(false)
  await handoff(otherOwner, release, false)
  transcript.push('Cross-project delivery requires opt-in and still excludes another member’s conversations.')
  await makeReadOnly()
  const before = texts(await history(peer, shared))
  const denied = await call(peer, 'session.prompt', input(shared, 'CHECK ' + source))
  assert.equal(denied.error?.code, 'collaboration-forbidden')
  assert.deepEqual(texts(await history(peer, shared)), before)
  transcript.push('A read-only member can read the prior exchange and cannot initiate another one.')
}
