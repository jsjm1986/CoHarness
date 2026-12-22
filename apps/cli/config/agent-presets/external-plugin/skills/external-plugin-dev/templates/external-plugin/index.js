/**
 * Minimal external plugin: a private loopback HTTP surface published through a
 * temporary cloudflared quick tunnel or an operator-managed named tunnel. Copy
 * this directory, rename the package and row id, then replace `/api/echo`.
 * Model turn → session-trigger.md; slow/revisitable work → async-jobs.md; auth → auth.md.
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

const URL_PATTERN = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/u
const RATE_LIMIT_PATTERN = /quick tunnel provisioning failed[\s\S]*429|status 429/u
const STARTUP_TIMEOUT_MS = 30_000
const BODY_LIMIT_BYTES = 64 * 1024
const RESPONSE_HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

export const name = 'external-plugin-template'

class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message); this.status = status; this.headers = headers
  }
}

function isFile(path) { try { return statSync(path).isFile() } catch { return false } }

function missingCloudflaredHint() {
  const install = process.platform === 'win32' ? 'winget install Cloudflare.cloudflared'
    : process.platform === 'darwin' ? 'brew install cloudflared'
      : 'install cloudflared in PATH (https://github.com/cloudflare/cloudflared/releases)'
  return `cloudflared is not installed; run "${install}", set DSH_CLOUDFLARED / config.cloudflaredPath, or configure fixed config.port + config.publicUrl for an operator-managed named tunnel`
}

/** Resolve an already-installed cloudflared; never download one. */
function findCloudflared(config) {
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
  const stateDir = process.env.HGW_TUNNEL_STATE_DIR
  const gatewayState = typeof stateDir === 'string' && stateDir !== '' ? [join(stateDir, 'bin', exe), join(stateDir, exe)] : []
  const wellKnown = process.platform === 'darwin' ? ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']
    : process.platform === 'linux' ? ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared'] : []
  const candidates = [
    config.cloudflaredPath, process.env.DSH_CLOUDFLARED, process.env.HGW_CLOUDFLARED, ...gatewayState,
    join(homedir(), '.harness-gateway', 'tunnel', 'bin', exe), join(homedir(), '.harness-gateway', 'tunnel', exe),
    ...(process.env.PATH ?? '').split(delimiter).filter(dir => dir !== '').map(dir => join(dir, exe)), ...wellKnown,
  ]
  return candidates.find(path => typeof path === 'string' && path !== '' && isFile(path))
}

function terminateChild(child) {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise(resolve => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(killTimer); clearTimeout(hardTimer)
      child.off('exit', done); child.off('close', done)
      resolve()
    }
    child.once('exit', done); child.once('close', done)
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) try { child.kill('SIGKILL') } catch {}
    }, 2_000)
    killTimer.unref?.()
    const hardTimer = setTimeout(done, 4_000)
    hardTimer.unref?.()
    try { child.kill() } catch { done() }
  })
}

function closeHttpServer(target) {
  if (target === undefined) return Promise.resolve()
  try { target.closeAllConnections?.() } catch {}
  if (!target.listening) {
    try { target.close() } catch {}
    return Promise.resolve()
  }
  return new Promise(resolve => {
    try { target.close(() => resolve()) } catch { resolve() }
  })
}

/** Start a quick tunnel and resolve its public URL, or fail fast. */
function startTunnel(bin, port, signal, onChild) {
  if (signal.aborted) return Promise.reject(new Error('cloudflared startup aborted'))
  const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  onChild?.(child)
  return new Promise((resolve, reject) => {
    let stderr = '', settled = false
    const finish = (error, url) => {
      if (settled) return
      settled = true
      clearTimeout(timer); signal.removeEventListener('abort', onAbort)
      child.stderr?.off('data', onStderr)
      if (error === undefined) { child.stderr?.resume(); resolve({ child, url }) }
      else { void terminateChild(child); reject(error) }
    }
    const onStderr = chunk => {
      stderr = (stderr + String(chunk)).slice(-4_000)
      if (RATE_LIMIT_PATTERN.test(stderr)) {
        finish(new Error('Cloudflare quick tunnel provisioning was rate-limited (429); back off and try later'))
        return
      }
      const match = URL_PATTERN.exec(stderr)
      if (match !== null) finish(undefined, match[0])
    }
    const onAbort = () => finish(new Error('cloudflared startup aborted'))
    const timer = setTimeout(() => finish(new Error(`cloudflared produced no URL within ${STARTUP_TIMEOUT_MS}ms: ${stderr.slice(-500)}`)), STARTUP_TIMEOUT_MS)
    signal.addEventListener('abort', onAbort, { once: true })
    child.stderr?.on('data', onStderr)
    child.on('error', error => finish(new Error(`cloudflared could not start: ${error.message}`)))
    child.on('exit', (code, exitSignal) => finish(new Error(`cloudflared exited before publishing a URL (code ${String(code)}, signal ${String(exitSignal)})`)))
  })
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { server.off('listening', onListening); server.off('error', onError) }
    const onListening = () => { cleanup(); resolve() }
    const onError = error => { cleanup(); reject(error) }
    server.once('listening', onListening); server.once('error', onError)
    server.listen(port, '127.0.0.1')
  })
}

async function readBody(req, limit = BODY_LIMIT_BYTES) {
  const length = Number(req.headers['content-length'])
  if (Number.isFinite(length) && length > limit) throw new HttpError(413, 'request body too large')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, 'request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function send(res, status, body, type, head = false, headers = {}) {
  res.writeHead(status, { ...RESPONSE_HEADERS, 'content-type': type, 'content-length': Buffer.byteLength(body), ...headers })
  res.end(head ? undefined : body)
}
function sendJson(res, status, value, head = false, headers = {}) {
  send(res, status, JSON.stringify(value), 'application/json; charset=utf-8', head, headers)
}

function writeFileAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, text)
    try { renameSync(temporary, file) } catch (renameError) {
      try { writeFileSync(file, text) } catch { throw renameError }
    }
  } finally { try { rmSync(temporary, { force: true }) } catch {} }
}
function requireMethod(req, allowed) {
  if (!allowed.includes(req.method)) throw new HttpError(405, 'method not allowed', { allow: allowed.join(', ') })
}

export async function apply(ctx, config = {}) {
  const state = { url: undefined, error: undefined }
  const statusFile = typeof config.statusFile === 'string' && config.statusFile !== '' ? config.statusFile
    : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'external-plugins', `${config.id ?? 'external-plugin'}.json`)
  let disposed = false, tunnelChild, server
  const startupAbort = new AbortController()
  ctx.effect(() => async () => {
    disposed = true
    startupAbort.abort()
    await Promise.allSettled([terminateChild(tunnelChild), closeHttpServer(server)])
    try { rmSync(statusFile, { force: true }) } catch {}
  })

  let port = 0
  const publishStatus = () => {
    try {
      const status = { port, publicUrl: state.url ?? null, error: state.error ?? null, at: new Date().toISOString() }
      writeFileAtomic(statusFile, JSON.stringify(status, null, 2) + '\n')
    } catch (error) {
      ctx.logger?.warn?.(`external-plugin: status file ${statusFile} could not be written: ${String(error)}`)
    }
  }
  const recordError = (message, logPrefix = '') => {
    state.error = message
    ctx.logger?.warn?.(`external-plugin: ${logPrefix}${message}`)
    publishStatus()
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const head = req.method === 'HEAD'
    if (url.pathname === '/api/health') {
      requireMethod(req, ['GET', 'HEAD'])
      return sendJson(res, 200, { ok: true, port, publicUrl: state.url ?? null, error: state.error ?? null }, head)
    }
    if (url.pathname === '/api/echo') {
      requireMethod(req, ['POST'])
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, 'content-type must be application/json')
      let payload
      try { payload = JSON.parse(await readBody(req)) } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(400, 'body must be JSON')
      }
      // Replace with the approved action. Keep outside input untrusted.
      return sendJson(res, 200, { id: randomUUID(), received: payload, at: new Date().toISOString() })
    }
    if (url.pathname === '/') {
      requireMethod(req, ['GET', 'HEAD'])
      return send(res, 200, 'external plugin is running\n', 'text/plain; charset=utf-8', head)
    }
    throw new HttpError(404, 'not found')
  }

  server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message }, req.method === 'HEAD', error.headers)
      } else {
        ctx.logger?.warn?.(`external-plugin: request failed: ${String(error?.stack ?? error)}`)
        sendJson(res, 500, { error: 'internal error' }, req.method === 'HEAD')
      }
    })
  })

  const listenPort = Number.isInteger(config.port) && config.port > 0 ? config.port : 0
  try { await listen(server, listenPort) } catch (error) { if (!disposed) throw error; return }
  if (disposed) { await closeHttpServer(server); return }
  port = server.address().port
  publishStatus()

  // A named tunnel is operator-managed: bind only the loopback port its ingress targets.
  if (typeof config.publicUrl === 'string' && config.publicUrl !== '') {
    state.url = config.publicUrl
    ctx.logger?.info?.(`external-plugin: named entry ${config.publicUrl} -> 127.0.0.1:${port}`)
    publishStatus()
    return
  }

  const bin = findCloudflared(config)
  if (bin === undefined) {
    recordError(missingCloudflaredHint())
    return
  }

  let tunnel
  try {
    tunnel = await startTunnel(bin, port, startupAbort.signal, child => { tunnelChild = child })
  } catch (error) {
    if (disposed) return
    recordError(String(error?.message ?? error), 'tunnel failed: ')
    return
  }
  if (disposed) { await terminateChild(tunnel.child); return }
  tunnelChild = tunnel.child
  tunnel.child.on('exit', (code, exitSignal) => {
    if (disposed) return
    state.url = undefined
    recordError(`cloudflared exited unexpectedly (code ${String(code)}, signal ${String(exitSignal)})`)
  })
  state.url = tunnel.url
  ctx.logger?.info?.(`external-plugin: public URL ${tunnel.url}`)
  publishStatus()

  // Always-on entries may veto gateway idle release with
  // ctx[Symbol.for('cordis.root')].on('runtime/idle-release-check', () => 'busy', { global: true });
  // it is a harmless no-op without such a controller. See references/async-jobs.md.
}
