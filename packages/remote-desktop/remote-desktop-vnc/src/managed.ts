/** Managed-credential RFB handshake: when an endpoint declares a
 * `passwordRef`, the provider terminates the security negotiation itself —
 * it performs the real client-side handshake against the VNC server with the
 * resolved credential while presenting `security type None` to the browser
 * socket, so the desktop password never leaves the host. After ServerInit the
 * regular {@link pumpRfb} takes over and the stream is a raw frame pump again.
 * Supported upstream security types are None (1) and Apple Remote Desktop
 * (30); anything else fails loud rather than downgrading the browser's view
 * of the session.
 * @module @deepseek-ai/dsh-remote-desktop-vnc/managed
 */

import { createCipheriv, createDiffieHellman, createHash, randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { RemoteDesktopError } from '@deepseek-ai/dsh-remote-desktop'

/** The protocol version the host speaks on both legs: 3.8 security-type lists. */
const RFB_38 = Buffer.from('RFB 003.008\n', 'latin1')

/** Browser-facing security list — exactly one offered type: None. */
const SECURITY_NONE_LIST = Buffer.from([1, 1])

/** RFB SecurityResult success word. */
const SECURITY_OK = Buffer.alloc(4)

const MAX_HANDSHAKE_BUFFER = 256 * 1024
const MAX_DESKTOP_NAME = 64 * 1024
const MAX_SECURITY_REASON = 4 * 1024
const MIN_ARD_KEY_BYTES = 64
const MAX_ARD_KEY_BYTES = 512

/** Hard ceiling on the whole managed handshake; a stalled peer cannot hold the socket forever. */
const HANDSHAKE_TIMEOUT_MS = 15_000

function fail(detail: string, code: 'REMOTE_DESKTOP_TRANSPORT' | 'REMOTE_DESKTOP_FORBIDDEN' = 'REMOTE_DESKTOP_TRANSPORT'): never {
  throw new RemoteDesktopError(`RFB handshake: ${detail}`, code)
}

/**
 * Sequential incremental reader over a Duplex: `take(n)` resolves with exactly
 * n bytes in arrival order while everything already read past the caller's
 * asks stays buffered for {@link residual}. The pump's later `data` listener
 * is unaffected — a `data` handler is a passive tap, not an exclusive
 * consumer — and {@link close} detaches before the pump attaches.
 */
class ByteReader {
  private buffer = Buffer.alloc(0)
  private start = 0
  private end = 0
  private waiting: { n: number; resolve: (chunk: Buffer) => void; reject: (error: Error) => void } | undefined
  private failure?: Error

  constructor(private readonly socket: Duplex, private readonly stop: (error: Error) => void) {
    socket.on('data', this.onData)
    socket.once('close', this.onEnd)
    socket.once('end', this.onEnd)
    socket.once('error', this.onError)
  }

  /** Resolve with the next n bytes; rejects on close, error, or {@link failWith}. */
  take(n: number): Promise<Buffer> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    if (this.end - this.start >= n) return Promise.resolve(this.consume(n))
    return new Promise<Buffer>((resolve, reject) => {
      this.waiting = { n, resolve, reject }
    })
  }

  /** Everything received but not yet consumed. */
  residual(): Buffer {
    if (this.failure !== undefined) throw this.failure
    return this.consume(this.end - this.start)
  }

  /** Reject the pending and every later {@link take}. */
  failWith(error: Error): void {
    this.failure ??= error
    this.waiting?.reject(error)
    this.waiting = undefined
  }

  /** Detach all listeners; the socket's later data belongs to the pump. */
  close(): void {
    this.socket.off('data', this.onData)
    this.socket.off('close', this.onEnd)
    this.socket.off('end', this.onEnd)
    this.socket.off('error', this.onError)
  }

  private consume(n: number): Buffer {
    const taken = Buffer.from(this.buffer.subarray(this.start, this.start + n))
    this.start += n
    if (this.start === this.end) this.start = this.end = 0
    return taken
  }

  private readonly onData = (chunk: Buffer): void => {
    if (this.failure !== undefined) return
    const held = this.end - this.start
    const needed = held + chunk.length
    if (needed > MAX_HANDSHAKE_BUFFER) {
      this.stop(new RemoteDesktopError('RFB handshake buffer limit exceeded', 'REMOTE_DESKTOP_TRANSPORT'))
      this.socket.pause()
      return
    }
    if (this.end + chunk.length > this.buffer.length) {
      const next = needed <= this.buffer.length ? this.buffer
        : Buffer.allocUnsafe(Math.min(MAX_HANDSHAKE_BUFFER, Math.max(1024, this.buffer.length * 2, needed)))
      this.buffer.copy(next, 0, this.start, this.end)
      this.buffer = next
      this.start = 0
      this.end = held
    }
    chunk.copy(this.buffer, this.end)
    this.end += chunk.length
    const waiting = this.waiting
    if (waiting !== undefined && this.end - this.start >= waiting.n) {
      this.waiting = undefined
      waiting.resolve(this.consume(waiting.n))
    }
  }

  private readonly onEnd = (): void => {
    this.stop(new RemoteDesktopError('RFB peer closed mid-handshake', 'REMOTE_DESKTOP_TRANSPORT'))
  }

  private readonly onError = (error: Error): void => {
    this.stop(error)
  }
}

/**
 * The client's Apple Remote Desktop (security type 30) answer: the
 * 128-byte credential blob — 64-byte UTF-8 username and password fields,
 * zero-terminated inside a random fill — encrypted AES-128-ECB under
 * `MD5(shared secret)`, followed by the client's DH public key, in the order
 * the exchange sends them.
 * @returns `credentials ‖ clientPublicKey`, `128 + keyLength` bytes.
 */
function ardResponse(options: {
  prime: Buffer
  generator: Buffer
  serverPublicKey: Buffer
  keyLength: number
  username: string
  password: string
}): Buffer {
  const dh = createDiffieHellman(options.prime, options.generator)
  const publicKey = dh.generateKeys()
  const secret = dh.computeSecret(options.serverPublicKey)
  // Diffie-Hellman yields a minimal big-endian integer; the shared secret the
  // MAC hashes is the field-width byte string, so leading zeros must be restored.
  const padded = secret.length >= options.keyLength
    ? secret
    : Buffer.concat([Buffer.alloc(options.keyLength - secret.length), secret])
  const key = createHash('md5').update(padded).digest()
  const blob = randomBytes(128)
  const username = Buffer.from(options.username, 'utf8').subarray(0, 63)
  const password = Buffer.from(options.password, 'utf8').subarray(0, 63)
  username.copy(blob, 0)
  blob[username.length] = 0
  password.copy(blob, 64)
  blob[64 + password.length] = 0
  const cipher = createCipheriv('aes-128-ecb', key, null)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(blob), cipher.final(), Buffer.alloc(options.keyLength - publicKey.length), publicKey])
}

/**
 * Pick the upstream security type: ARD when offered and a username is
 * configured (ARD credentials carry a user name), otherwise None, otherwise
 * fail — a managed endpoint cannot silently pass a type it does not speak.
 */
function pickSecurityType(types: Buffer, credential: { username?: string }): number {
  if (types.includes(30)) {
    if (credential.username === undefined) {
      return types.includes(1) ? 1 : fail(
        'upstream offers only ARD authentication but the endpoint configures no username')
    }
    return 30
  }
  if (types.includes(1)) return 1
  return fail(`upstream offers no manageable security type (${[...types].join(', ')}); managed credentials support None and Apple Remote Desktop`)
}

/** Outcome of a managed handshake; the pump seeds both directions from it. */
export interface ManagedHandshake {
  /** Browser bytes already received past ClientInit — input-filter them upstream. */
  clientResidual: Buffer
  /** Upstream bytes already received past ServerInit — forward to the browser. */
  upstreamResidual: Buffer
}

async function withHandshake(
  client: Duplex, upstream: Duplex, timeoutMs: number, signal: AbortSignal | undefined,
  exchange: (inClient: ByteReader, inUpstream: ByteReader) => Promise<void>,
): Promise<ManagedHandshake> {
  signal?.throwIfAborted()
  const stop = (error: Error): void => {
    inClient.failWith(error)
    inUpstream.failWith(error)
  }
  const inClient = new ByteReader(client, stop)
  const inUpstream = new ByteReader(upstream, stop)
  const timeout = setTimeout(() => {
    stop(new RemoteDesktopError('RFB handshake timed out', 'REMOTE_DESKTOP_TRANSPORT'))
  }, timeoutMs)
  const abort = (): void => { stop(new RemoteDesktopError('RFB handshake cancelled', 'REMOTE_DESKTOP_TRANSPORT')) }
  signal?.addEventListener('abort', abort, { once: true })
  timeout.unref()
  try {
    if (signal?.aborted === true) abort()
    client.resume()
    upstream.resume()
    await exchange(inClient, inUpstream)
    return { clientResidual: inClient.residual(), upstreamResidual: inUpstream.residual() }
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
    client.pause()
    upstream.pause()
    inClient.close()
    inUpstream.close()
  }
}

function versionOf(banner: Buffer, fromServer: boolean): number {
  switch (banner.toString('latin1')) {
    case 'RFB 003.003\n': return 3
    case 'RFB 003.007\n': return 7
    case 'RFB 003.008\n': return 8
    case 'RFB 003.889\n': if (fromServer) return 8
  }
  return fail('unsupported RFB version')
}

function ardKeyLength(head: Buffer): number {
  const length = head.readUInt16BE(2)
  if (length < MIN_ARD_KEY_BYTES || length > MAX_ARD_KEY_BYTES) fail('unsupported ARD key length')
  return length
}

async function relayServerInit(client: Duplex, input: ByteReader): Promise<void> {
  const header = await input.take(24)
  const length = header.readUInt32BE(20)
  if (length > MAX_DESKTOP_NAME) fail('desktop name exceeds its byte limit')
  const name = await input.take(length)
  client.write(Buffer.concat([header, name]))
}

/**
 * Relay only the fields allowed by the negotiated RFB version and server security offer.
 * @param client - browser-side socket.
 * @param upstream - VNC server socket.
 * @param timeoutMs - total handshake budget.
 * @param signal - attachment cancellation.
 * @returns the residual bytes from both paused sockets after ServerInit.
 */
export function viewHandshake(client: Duplex, upstream: Duplex, timeoutMs?: number, signal?: AbortSignal): Promise<ManagedHandshake> {
  return withHandshake(client, upstream, timeoutMs ?? HANDSHAKE_TIMEOUT_MS, signal, async (inClient, inUpstream) => {
    const banner = await inUpstream.take(12)
    const offered = versionOf(banner, true)
    client.write(banner)
    const selected = await inClient.take(12)
    const version = versionOf(selected, false)
    if (version > offered) fail('client selected a higher RFB version than offered')
    upstream.write(selected)

    let type: number
    if (version === 3) {
      const security = await inUpstream.take(4)
      type = security.readUInt32BE(0)
      if (type !== 1 && type !== 2) fail('unsupported RFB 3.3 security type')
      client.write(security)
    } else {
      const count = (await inUpstream.take(1)).readUInt8()
      const types = (await inUpstream.take(count)).filter(value => value === 1 || value === 2 || value === 30)
      if (types.length === 0) fail('no supported view-only RFB security type')
      client.write(Buffer.concat([Buffer.from([types.length]), types]))
      const choice = await inClient.take(1)
      type = choice.readUInt8()
      if (!types.includes(type)) fail('client selected a security type outside the offer')
      upstream.write(choice)
    }

    if (type === 2) {
      client.write(await inUpstream.take(16))
      upstream.write(await inClient.take(16))
    } else if (type === 30) {
      const header = await inUpstream.take(4)
      const width = ardKeyLength(header)
      const values = await inUpstream.take(2 * width)
      client.write(Buffer.concat([header, values]))
      upstream.write(await inClient.take(128 + width))
    }
    if (type !== 1 || version === 8) {
      const result = await inUpstream.take(4)
      if (result.readUInt32BE() !== 0) fail('VNC server refused authentication', 'REMOTE_DESKTOP_FORBIDDEN')
      client.write(result)
    }

    upstream.write(await inClient.take(1))
    await relayServerInit(client, inUpstream)
  })
}

/**
 * Splice a credential-managed attachment: authenticate to the VNC server as
 * the endpoint's configured credential, complete a `None`-security handshake
 * toward the browser, relay ClientInit, and hand the real ServerInit back.
 * Both sockets stay owned by the caller — every failure path leaves them for
 * `serveStream`'s destroy-and-detach cleanup.
 * @param client - the upgraded browser socket.
 * @param upstream - the dialed VNC endpoint socket.
 * @param credential - the resolved endpoint credential; `username` may be
 *   absent for None-capable servers.
 * @param timeoutMs - handshake budget in milliseconds; defaults to
 *   {@link HANDSHAKE_TIMEOUT_MS}.
 * @param signal - attachment cancellation.
 * @returns both directions' already-consumed residual bytes for the pump.
 *   Both sockets resolve paused: the readers' `data` taps put them in
 *   flowing mode, so bytes arriving between reader detach and the caller's
 *   pump attach would be discarded — the caller must `resume()` each socket
 *   after its own listeners are installed.
 */
export async function managedHandshake(
  client: Duplex,
  upstream: Duplex,
  credential: { username?: string; password: string },
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ManagedHandshake> {
  return withHandshake(client, upstream, timeoutMs, signal, async (inClient, inUpstream) => {
    client.write(RFB_38)

    const banner = await inUpstream.take(12)
    if (versionOf(banner, true) !== 8) fail('managed credentials require RFB 3.8')
    upstream.write(RFB_38)
    const count = (await inUpstream.take(1)).readUInt8(0)
    if (count === 0) {
      const length = (await inUpstream.take(4)).readUInt32BE()
      if (length > MAX_SECURITY_REASON) fail('upstream security refusal exceeds its byte limit')
      const reason = (await inUpstream.take(length)).toString('utf8')
      fail(`upstream refused security negotiation: ${reason}`)
    }
    const type = pickSecurityType(await inUpstream.take(count), credential)
    upstream.write(Buffer.from([type]))
    if (type === 30) {
      const header = await inUpstream.take(4)
      const generator = header.subarray(0, 2)
      const keyLength = ardKeyLength(header)
      const prime = await inUpstream.take(keyLength)
      const serverPublicKey = await inUpstream.take(keyLength)
      upstream.write(ardResponse({
        prime, generator, serverPublicKey, keyLength,
        username: credential.username ?? fail('ARD selected without a username'),
        password: credential.password,
      }))
    }
    if ((await inUpstream.take(4)).readUInt32BE(0) !== 0) {
      fail('the VNC server rejected the configured credential', 'REMOTE_DESKTOP_FORBIDDEN')
    }

    const version = await inClient.take(12)
    if (versionOf(version, false) !== 8) fail('browser must select RFB 3.8')
    client.write(SECURITY_NONE_LIST)
    if ((await inClient.take(1)).readUInt8(0) !== 1) {
      fail('browser rejected the offered None security type')
    }
    client.write(SECURITY_OK)
    upstream.write(await inClient.take(1))

    await relayServerInit(client, inUpstream)
  })
}
