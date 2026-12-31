import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export const ends = events => events.filter(event => event.type === 'turn/end').length
export const results = events => events.filter(event => event.type === 'tool/result').map(event => event.data.message)
export const prompts = events => events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')
export const texts = events => prompts(events).map(event => event.data.content.at(-1).text)

/**
 * Exercise the same signed-in Web RPCs with each selected account and project.
 * @param fixture - project URL resolver and cookies for the second runtime.
 * @returns RPC, admission and paginated history helpers.
 */
export function threadClient({ otherOwner, otherPeer, other, runtimeUrl }) {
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
  return { call, rpc, settings, enable, create, input, history }
}
