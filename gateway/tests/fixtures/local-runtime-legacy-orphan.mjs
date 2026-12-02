/** The detached test descendant owns a socket whose closure ends its lifetime. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LocalRuntimeControl } from '../../lib/local-runtime-control.js'
import { LocalRuntimeOwnerStore } from '../../lib/local-runtime-owner.js'
import { localKernelBootId } from '../../lib/local-runtime-protocol.js'

const [role, port] = process.argv[1] === fileURLToPath(import.meta.url) ? process.argv.slice(2) : []
if (role === 'descendant') {
  const socket = connect(Number(port), '127.0.0.1')
  socket.once('error', () => { process.exitCode = 1 })
  socket.resume()
} else if (role === 'owner') {
  const descendant = spawn(process.execPath, [fileURLToPath(import.meta.url), 'descendant', port], {
    detached: true, stdio: 'ignore',
  })
  descendant.unref()
  setInterval(() => {}, 1000)
}

/** Verify that an orphaned legacy allocation stays occupied after its original group disappears. */
export async function verifyLostLegacyGroup(root, identity) {
  const socketServer = createServer()
  socketServer.listen(0, '127.0.0.1')
  await once(socketServer, 'listening')
  const { port } = socketServer.address()
  let leader, socket
  socketServer.once('connection', client => { socket = client })
  const connected = once(socketServer, 'connection', { signal: AbortSignal.timeout(10_000) })
    .then(() => ({ kind: 'connected' }), error => ({ kind: 'missing', error }))
  const store = new LocalRuntimeOwnerStore(join(root, 'legacy-owner'), identity)
  try {
    const lease = await store.acquire()
    try {
      const reserved = await lease.create(await localKernelBootId())
      leader = spawn(process.execPath, [fileURLToPath(import.meta.url),
        'owner', String(port)], { detached: true, stdio: ['ignore', 'ignore', 'ignore', lease.fd] })
      await once(leader, 'spawn')
      const starting = await lease.publish({ ...reserved, phase: 'starting', groupPid: leader.pid, url: 'http://127.0.0.1:0/' })
      await lease.publish({ ...starting, phase: 'running' })
    } finally { await lease.close() }
    const connection = await connected
    if (connection.kind === 'missing') throw connection.error
    const lost = once(leader, 'exit')
    leader.kill('SIGKILL')
    await lost
    assert.throws(() => process.kill(-leader.pid, 0), { code: 'ESRCH' })
    const control = new LocalRuntimeControl(store, 2_000)
    await assert.rejects(control.terminate(0), { code: 'LOCAL_RUNTIME_REBOOT_REQUIRED' })
    await assert.rejects(control.isAlive(), { code: 'LOCAL_RUNTIME_REBOOT_REQUIRED' })
    assert.equal(control.hasExited(), false)
    assert.equal((await store.read()).phase, 'running')
    assert.equal(socket.destroyed, false)
  } finally {
    socket?.destroy()
    if (leader?.pid !== undefined && leader.exitCode === null && leader.signalCode === null) {
      const exited = once(leader, 'exit')
      leader.kill('SIGKILL')
      await exited
    }
    await new Promise(resolve => socketServer.close(resolve))
  }
}
