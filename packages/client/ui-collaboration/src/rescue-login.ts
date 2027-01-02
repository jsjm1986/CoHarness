/** Browser entry points mounted only in the independently supervised maintenance profile. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { mountRescueAdmin } from './rescue-admin.ts'
import { signInPage } from './rescue-page.ts'

const generateKey = () => randomBytes(32).toString('base64url') + '\n'

async function localKey(path: string): Promise<Buffer> {
  try {
    await writeFile(path, generateKey(), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 45
    || (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) {
    throw new Error('Maintenance requires an owner-private rescue.key in DSH_HOME')
  }
  const key = (await readFile(path, 'utf8')).trimEnd()
  if (!/^[\w-]{43}$/u.test(key)) throw new Error('Invalid rescue.key in DSH_HOME')
  return Buffer.from(key)
}

async function accepts(req: IncomingMessage, expected: Buffer): Promise<boolean> {
  const size = Number(req.headers['content-length'])
  if (!(size > 0 && size <= 512) || req.headers['content-type'] !== 'application/x-www-form-urlencoded') {
    req.resume()
    return false
  }
  const form = new URLSearchParams(await text(req))
  const input = Buffer.from(form.get('key') ?? '')
  return form.size === 1 && input.length === expected.length && timingSafeEqual(input, expected)
}

/**
 * Offer a public reachability response and a local sign-in form without admitting anonymous API requests.
 * @param ctx - independent profile with its own Web server and Connection.
 * @param managementUrl - optional trusted main site for password-confirmed Admin actions.
 */
export async function mountRescueLogin(ctx: Context, managementUrl?: string): Promise<void> {
  const home = process.env.DSH_HOME
  if (!home || !isAbsolute(home)) throw new Error('Independent maintenance requires an absolute DSH_HOME')
  const path = join(home, 'rescue.key')
  let key = await localKey(path)
  let generation = createHash('sha256').update(key).digest('hex')
  ctx.on('connection/browser-cookie-scope', () => generation)
  // Distinct from cookie scope, this document marker can only restrict requests.
  const receiptScope = () => createHash('sha256').update('rescue-prompt-receipts-v1:').update(generation).digest('hex')
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_RESCUE_RECEIPTS__', value: receiptScope() })
  })
  if (managementUrl) mountRescueAdmin(ctx, home, new URL(managementUrl).origin, async (rotate) => {
    if (rotate) {
      const next = generateKey()
      await writeFileAtomic(path, next, { mode: 0o600, createParent: false })
      key = Buffer.from(next.trimEnd())
      generation = createHash('sha256').update(key).digest('hex')
    }
    return key.toString()
  })
  const { connection, webServer } = ctx
  ctx.effect(() => webServer.register({
    kind: 'exact', path: '/rescue/status',
    handler(req, res) {
      // Only the credential-free, constant response is readable across origins.
      if (req.method !== 'GET' || !connection.isTrustedRequest({ headers: { host: req.headers.host } })) {
        res.writeHead(403).end()
        return
      }
      res.writeHead(200, { 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'content-type': 'text/plain' })
      res.end('coharness-rescue')
    },
  }), 'maintenance: public reachability')
  ctx.effect(() => webServer.registerRequestGuard((req, res) => {
    const scope = req.headers['x-dsh-rescue-receipts']
    if (scope !== undefined && scope !== receiptScope()) {
      req.resume()
      // Only this guard knows that the prompt never reached the dispatcher.
      const attempt = req.headers['x-dsh-rescue-attempt']
      if (req.method === 'POST' && req.url?.split('?', 1)[0] === '/api/session.prompt'
        && typeof scope === 'string' && /^[a-f0-9]{64}$/u.test(scope)
        && typeof attempt === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(attempt)) {
        res.setHeader('x-dsh-rescue-not-dispatched', attempt)
      }
      res.writeHead(403, { 'cache-control': 'no-store' }).end()
      return false
    }
    if (req.method !== 'GET' || (req.url !== '/' && !req.url?.startsWith('/?'))
      || !req.headers.accept?.includes('text/html')) return true
    const query = new URLSearchParams(req.url.slice(2))
    if (query.has('token') || query.has('dshBootstrap')) return true
    const rejection = connection.requestRejection(req)
    // A cross-site navigation from the static directory can see only the sign-in form.
    const directoryVisit = rejection === 403 && req.headers['sec-fetch-mode'] === 'navigate'
      && req.headers['sec-fetch-site'] === 'cross-site' && connection.isTrustedRequest({ headers: { host: req.headers.host } })
    if (rejection !== 401 && !directoryVisit) return true
    signInPage(req, res)
    return false
  }), 'maintenance: unsigned browser entry')

  async function login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.headers.host === undefined || !connection.isTrustedRequest(req)
      || req.headers.origin !== 'https://' + req.headers.host) {
      req.resume()
      res.writeHead(403).end()
      return
    }
    const current = key
    if (!await accepts(req, current) || current !== key) {
      signInPage(req, res, true)
      return
    }
    // Redeem the native launch credential inside this process. Connection still owns provider
    // denial, the audience-bound cookie, its expiry and the clean relative redirect.
    const url = connection.authenticatedUrl(req.headers.origin)
    if (connection.authorizeIndex({ method: 'GET', headers: req.headers, url }, res)) {
      res.writeHead(303, { location: './', 'cache-control': 'no-store' }).end()
    }
  }
  ctx.effect(() => webServer.register({ kind: 'exact', path: '/login', handler: login }), 'maintenance: sign in')
}
