/** Explicit, billable DeepSeek regression. Only human instructions and recipient ledgers are supplied by the test. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import { ends, prompts, results, threadClient } from './project-thread-client.mjs'

export const provider = 'org-live-deepseek'
export const model = 'deepseek-flash'

/**
 * Register the real provider with the disposable organization's encrypted credential store.
 * @param governance - project model service.
 * @param repo - checkout containing the optional local environment file.
 * @param project - shared test project.
 */
export async function configureLiveModel(governance, repo, project) {
  const credential = process.env.DEEPSEEK_API_KEY || parseEnv(await readFile(join(repo, '.env'), 'utf8')
    .catch(error => { if (error.code === 'ENOENT') return ''; throw error })).DEEPSEEK_API_KEY
  assert.ok(credential, 'The live collaboration regression requires DEEPSEEK_API_KEY.')
  const spec = { provider, displayName: 'DeepSeek', driver: 'pi-ai', protocol: 'openai-completions',
    baseURL: 'https://api.deepseek.com/v1', authMode: 'api-key' }
  await governance.upsertProvider({ ...spec, status: 'draft', credential })
  await governance.upsertModel({ provider, model, displayName: 'DeepSeek Flash', enabled: true,
    inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheWriteMicrosPerMillion: 0 })
  await governance.upsertProvider({ ...spec, status: 'enabled' })
  await governance.setProjectAccess(project, provider, model, true)
}

const deliveries = events => prompts(events).filter(event => event.data.source.rpcId?.startsWith('thread-message-'))
const settled = events => ends(events) > 0 && events.findLastIndex(event => event.type === 'turn/end')
  > events.findLastIndex(event => event.type === 'turn/start' || event.type === 'user/message')

// Finish both sides of a concurrent operation before the fixture can tear down their shared Gateway.
async function together(operations) {
  const outcomes = await Promise.allSettled(operations)
  const errors = outcomes.filter(item => item.status === 'rejected').map(item => item.reason)
  if (errors.length) throw new AggregateError(errors, 'Live project operation failed')
  return outcomes.map(item => item.value)
}

/**
 * Check actual model-authored payloads at both ends of concurrent and interrupted deliveries.
 * @param fixture - isolated account cookies, runtime endpoints and synthetic project identities.
 */
export async function verifyProjectThreads(fixture) {
  const { owner, peer, reviewer, members, otherOwner, transcript, observeCapacity } = fixture
  const { rpc, create, input, history, enable, settings } = threadClient(fixture)
  async function until(cookie, id, predicate) {
    const deadline = performance.now() + 90_000
    do {
      const events = await history(cookie, id)
      assert.ok(!events.some(event => event.type === 'turn/end' && event.data.reason.kind === 'error'), 'Turn failed')
      if (predicate(events)) {
        const responses = events.filter(event => event.type === 'assistant/message')
        assert.ok(responses.length > 0)
        for (const { data } of responses) {
          assert.equal(data.message.source.provider, provider)
          assert.equal(data.message.source.model, model)
        }
        return events
      }
      await delay(150)
    } while (performance.now() < deadline)
    assert.fail('Timed out waiting for live project delivery in ' + id)
  }
  async function dispatch(cookie) {
    await observeCapacity()
    const id = await create(cookie, 'project')
    const instructions = '调度台账：东区有148箱，西区有111箱，各区各冻结12箱。后续只按工单所在区域计算可发箱数，'
      + '用 send_thread_message 向消息头指定地址回报原工单号和阿拉伯数字。不要提及另一工单。现在只确认接手，不调用工具。'
    await rpc(cookie, 'session.prompt', input(id, instructions))
    await until(cookie, id, settled)
    return id
  }
  async function submit(cookie, target, ticket, area) {
    const id = await create(cookie, 'project')
    const request = input(id, '请只调用一次 send_thread_message 向 ' + target + ' 派单，必须附上工单号 ' + ticket
      + '。请对方只基于本对话台账核对' + area + '可发多少箱，附工单号回信。你没有台账，不能推断。'
      + '提交后结束当前轮次，收到回信后汇报。不要重试或调用包括 wait_threads 在内的其他工具。')
    await rpc(cookie, 'session.prompt', request)
    await rpc(cookie, 'session.prompt', request)
    return { cookie, id, ticket }
  }
  async function check({ cookie, id, ticket }, actor, expected, forbidden) {
    const events = await until(cookie, id, rows => settled(rows) && deliveries(rows).length > 0)
    const messages = deliveries(events)
    assert.equal(events.findLast(event => event.type === 'turn/end').data.reason.kind, 'completed')
    assert.equal(prompts(events).length, 2)
    assert.equal(messages.length, 1)
    const { source, content } = messages[0].data
    assert.match(source.rpcId, /^thread-message-MESSAGE-[a-f0-9]{64}$/u)
    assert.equal(source.participant.userId, actor)
    assert.deepEqual(content[1].text.match(/[A-Z]{2}-[0-9]{3}/gu)?.filter((v, i, a) => a.indexOf(v) === i), [ticket])
    assert.match(content[1].text, expected)
    assert.doesNotMatch(content[1].text, forbidden)
  }
  await together([owner, peer, reviewer].map(cookie => enable(cookie, true)))
  const target = await dispatch(owner)
  const title = '华南调度专线'
  await rpc(owner, 'session.rename', { sessionId: target, title })
  const [east, west] = await together([
    submit(peer, 'chat:' + title, 'EA-601', '东区'), submit(reviewer, 'chat:' + target, 'WE-602', '西区'),
  ])
  const eastStock = /(?<!\d)136(?!\d)/u, westStock = /(?<!\d)99(?!\d)/u
  await together([check(east, members.peer, eastStock, westStock), check(west, members.reviewer, westStock, eastStock)])
  const received = await until(owner, target, events => settled(events) && ends(events) >= 3)
  assert.equal(ends(received), 3)
  assert.equal(deliveries(received).length, 2)
  for (const [order, actor] of [[east, members.peer], [west, members.reviewer]]) {
    const matches = deliveries(received).filter(event => event.data.content[1].text.includes(order.ticket))
    assert.equal(matches.length, 1)
    assert.match(matches[0].data.source.rpcId, /^thread-message-NEW_TASK-[a-f0-9]{64}$/u)
    assert.equal(matches[0].data.source.participant.userId, actor)
  }
  transcript.push('Two members submit twice by current title and ID. Separate turns deliver one verified regional result each.')

  const next = await dispatch(owner)
  const stopped = await submit(peer, 'queue:' + next, 'EA-811', '东区')
  await until(owner, next, events => deliveries(events).length === 1)
  await rpc(owner, 'session.cancel', { sessionId: next })
  const cancelled = await until(owner, next, events => settled(events) && ends(events) === 2)
  assert.equal(cancelled.findLast(event => event.type === 'turn/end').data.reason.kind, 'aborted')
  const later = await submit(reviewer, 'queue:' + next, 'WE-812', '西区')
  await check(later, members.reviewer, westStock, eastStock)
  assert.equal(deliveries(await until(peer, stopped.id, settled)).length, 0)
  transcript.push('Cancelling the east request leaves the next operator with the west result only.')

  const release = await dispatch(otherOwner)
  const cross = cookie => settings(cookie, { action: 'configure', field: 'crossProject', value: true })
  await together([cross(owner), cross(peer)])
  const denied = await submit(peer, 'chat:' + release, 'EA-901', '东区')
  const rejected = await until(peer, denied.id, settled)
  assert.equal(results(rejected).at(-1)?.isError, true)
  assert.equal(deliveries(await history(otherOwner, release)).length, 0)
  await check(await submit(owner, 'chat:' + release, 'WE-902', '西区'), fixture.userId, westStock, eastStock)
  transcript.push('Cross-project opt-in reaches the same creator and excludes another member.')
}
