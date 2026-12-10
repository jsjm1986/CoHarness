/** Loopback RFB transport under a Gateway-issued desktop ticket. @module */
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startRfbFixture } from '../../apps/web/tests/rfb-fixture.ts'
import { GatewayDesktopBroker } from '../src/remote-desktop-broker.ts'

const RFB_VERSION = Buffer.from('RFB 003.008\n')

async function read(socket: Socket, length: number): Promise<Buffer> {
  const signal = AbortSignal.timeout(5000)
  for (;;) {
    const bytes = socket.read(length) as Buffer | null
    if (bytes !== null) return bytes
    if (socket.destroyed || socket.readableEnded) throw new Error('The RFB socket closed during a read')
    await once(socket, 'readable', { signal })
  }
}

function dial(port: number): Socket {
  const socket = connect(port, '127.0.0.1')
  onTestFinished(async () => {
    if (socket.closed) return
    const closed = once(socket, 'close')
    socket.destroy()
    await closed
  })
  return socket
}

it('relays a framebuffer and filters input under a single-use view ticket', async () => {
  const peer = await startRfbFixture()
  onTestFinished(() => peer.close())
  const resolveCredential = vi.fn(async () => 'test credential')
  const broker = new GatewayDesktopBroker(resolveCredential)
  onTestFinished(() => broker.dispose())
  const authorize = () => Promise.resolve({ host: peer.host, port: peer.port, passwordRef: 'FIXTURE_DESKTOP' })
  const lease = await broker.reserve('view', authorize, new AbortController().signal)
  expect(Object.keys(lease).sort()).toEqual(['port', 'ticket'])

  const browser = dial(lease.port)
  await once(browser, 'connect')
  browser.write(lease.ticket)
  expect(await read(browser, 12)).toEqual(RFB_VERSION)
  browser.write(RFB_VERSION)
  expect(await read(browser, 2)).toEqual(Buffer.from([1, 1]))
  browser.write(Buffer.from([1]))
  expect(await read(browser, 4)).toEqual(Buffer.alloc(4))
  browser.write(Buffer.from([1]))
  const init = await read(browser, 24)
  expect(init.readUInt16BE(0)).toBe(640)
  await read(browser, init.readUInt32BE(20))

  const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 97])
  const framebuffer = Buffer.from([3, 0, 0, 0, 0, 0, 0, 1, 0, 1])
  browser.write(Buffer.concat([key, framebuffer]))
  const frame = await read(browser, 20)
  expect(frame.readUInt16BE(2)).toBe(1)
  expect(frame.subarray(16, 20)).toEqual(Buffer.from([220, 80, 40, 0]))
  expect(peer.inputs).toEqual([])
  expect(peer.initialized).toBe(1)
  expect(resolveCredential.mock.calls).toEqual([
    ['FIXTURE_DESKTOP', expect.any(AbortSignal)], ['FIXTURE_DESKTOP', expect.any(AbortSignal)],
  ])

  const replay = dial(lease.port)
  const replayClosed = once(replay, 'close')
  replay.resume()
  replay.write(lease.ticket)
  await replayClosed
  expect(peer.initialized).toBe(1)
})

it('refuses an unconfigured credential before issuing a ticket', async () => {
  const broker = new GatewayDesktopBroker(() => Promise.resolve(undefined))
  onTestFinished(() => broker.dispose())
  await expect(broker.reserve('view', () => Promise.resolve({ host: '127.0.0.1', port: 5900, passwordRef: 'MISSING' }),
    new AbortController().signal)).rejects.toMatchObject({ status: 503, message: 'remote-desktop-endpoint-credential-unconfigured' })
})
