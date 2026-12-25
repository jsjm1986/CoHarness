/** Run actual CPU sampling in a fresh process. Only the result leaves this fixture. */
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { Config, apply, inject, name, startInspector } from '../../src/index.ts'
import { httpFetch } from '../api-fetch.ts'

const config = { port: 0, captureFetch: false, profileStalls: true, stallThresholdMs: 65, stallHeartbeatIntervalMs: 10 }
const instance = await startInspector(config)
const reader = instance.captures
try {
  assert.ok(reader)
} finally {
  await instance.close()
}
assert.deepEqual(reader.list(), [])

const context = new Context()
let allowed = false
try {
  const register = () => () => {}
  context.provide('webServer', { register, registerUpgrade: register })
  const connection = new HostConnectionService(context, [], {
    isAuthenticated: () => true,
    operatorInteractions: () => undefined,
    authorizeIndex(_req, res) {
      if (allowed) return true
      res.writeHead(401).end()
      return false
    },
  })
  await context.plugin({ name, Config, inject: [...inject], apply }, config).await()
  const read = (suffix = '', address = '127.0.0.1') => httpFetch(connection,
    new Request('http://localhost/api/experimental-inspector/bootstrap/stalls' + suffix, { headers: { host: 'localhost' } }), address)
  assert.equal((await read()).status, 401)
  allowed = true
  assert.equal((await read('', '192.0.2.1')).status, 403)
  assert.equal((await read('/unexpected')).status, 404)
  // Spend several heartbeats on the main thread while the Worker samples it.
  const stop = performance.now() + 300
  while (performance.now() < stop) Math.sqrt(performance.now())
  let id
  const deadline = performance.now() + 5_000
  do {
    await wait(25)
    const response = await read()
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    id = (await response.json()).find(row => row.durationMs >= config.stallThresholdMs)?.id
  } while (!id && performance.now() < deadline)
  assert.match(id, /^[1-9]\d*$/u)
  const response = await read('/' + id)
  assert.match(response.headers.get('content-disposition'), /\.cpuprofile/u)
  const profile = await response.json()
  assert.ok(Array.isArray(profile.nodes) && Array.isArray(profile.samples))
  context.provide('collaborationRequired', true)
  assert.ok([403, 404].includes((await read('/' + id)).status))
} finally {
  await context.fiber.dispose()
}
console.log('Private profile verified and released')
