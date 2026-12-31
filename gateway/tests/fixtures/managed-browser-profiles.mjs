/** Two real project Hosts, a synthetic completion stream and a grant shared by both projects. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ends, results, threadClient } from './project-thread-client.mjs'

/**
 * Follow the advertised browser tools without starting Chrome or requiring provider credentials.
 * @param request - model messages and advertised tools.
 * @returns one browser call per step followed by the final message.
 */
export function browserCompletion({ messages, tools }) {
  const last = messages.at(-1)
  const text = JSON.stringify(messages.slice(messages.findLastIndex(row => row.role === 'assistant') + 1))
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] })
  const advertises = name => tools?.some(tool => tool.function.name === name)
  if (last?.role === 'user' && text.includes('Check the managed browser') && advertises('browser_profile_list')) {
    return call('browser_profile_list', {})
  }
  const id = /联调浏览器 \(([0-9a-f-]{36}),/u.exec(text)?.[1]
  if (last?.role === 'tool' && id && advertises('browser_action')) return call('browser_action', { profileId: id, action: 'snapshot' })
  return { content: 'Finished' }
}

/**
 * Check the actual tool transcript from each Runtime before a lease is acquired.
 * @param fixture - two authenticated projects and their shared Gateway.
 */
export async function verifyBrowserProfiles(fixture) {
  const { create, history, input, rpc } = threadClient(fixture)
  let shared
  for (const cookie of [fixture.owner, fixture.otherOwner]) {
    await fixture.observeCapacity()
    const id = await create(cookie, 'project')
    await rpc(cookie, 'session.prompt', input(id, 'Check the managed browser without acquiring it.'))
    let events
    const deadline = performance.now() + 30000
    do {
      await delay(120)
      events = await history(cookie, id)
      assert.ok(performance.now() < deadline, 'Timed out waiting for managed browser calls')
    } while (!ends(events))
    const calls = results(events)
    assert.equal(calls.length, 2)
    const listed = calls[0].content[0].text
    const profileId = /\(([0-9a-f-]{36}),/u.exec(listed)?.[1]
    assert.ok(profileId)
    if (shared) assert.equal(profileId, shared)
    shared = profileId
    assert.equal(calls[0].isError, false)
    assert.equal(calls[1].isError, true)
    fixture.transcript.push(listed.replace(profileId, '<profile>'), calls[1].content[0].text)
  }
}
