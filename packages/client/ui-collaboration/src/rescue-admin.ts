/** The node owns both the recovery secret and the decision to trust an online approver. */
import { createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'

async function approver(home: string): Promise<KeyObject | undefined> {
  const path = join(home, 'rescue-admin.pub')
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > 4096 || (process.platform !== 'win32' && (stat.mode & 0o022) !== 0)) return undefined
  const pem = await readFile(path, 'utf8')
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) return undefined
  const key = createPublicKey(pem)
  return key.asymmetricKeyType === 'ed25519' ? key : undefined
}

function approval(token: string, signer: KeyObject, origin: string, challenge: string) {
  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra !== undefined || !verify(null, Buffer.from(body), signer, Buffer.from(signature, 'base64url'))) return
  let value: unknown
  try { value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) }
  catch { return }
  if (!value || typeof value !== 'object' || !('audience' in value) || value.audience !== 'coharness-rescue-v1'
    || !('origin' in value) || value.origin !== origin || !('challenge' in value) || value.challenge !== challenge
    || !('expiresAt' in value) || typeof value.expiresAt !== 'number' || value.expiresAt <= Date.now()
    || !('userId' in value) || typeof value.userId !== 'number' || !Number.isSafeInteger(value.userId)
    || !('action' in value) || (value.action !== 'view' && value.action !== 'rotate')) return
  return { action: value.action, userId: value.userId }
}

/**
 * Serve the selected computer's Admin browser directly. The primary site receives no local secret.
 * @param ctx - independent Web service.
 * @param home - node-owned directory containing the optional pinned approval key.
 * @param site - trusted HTTPS Admin origin.
 * @param access - read the current key or atomically replace it before returning it.
 */
export function mountRescueAdmin(ctx: Context, home: string, site: string, access: (rotate: boolean) => Promise<string>): void {
  let challenge = randomUUID()
  let busy = false
  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('vary', 'Origin')
    res.setHeader('x-content-type-options', 'nosniff')
    const { host, origin } = req.headers
    if (!host || origin !== site || !ctx.connection.isTrustedRequest({ headers: { host } })) {
      req.resume()
      res.writeHead(403).end()
      return
    }
    res.setHeader('access-control-allow-origin', site)
    res.setHeader('content-type', 'application/json')
    const size = Number(req.headers['content-length'])
    if (req.method !== 'GET' && (req.method !== 'POST' || !(size > 0 && size <= 2048) || req.headers['content-type'] !== 'text/plain')) {
      req.resume()
      res.writeHead(400).end()
      return
    }
    const token = req.method === 'POST' ? await text(req) : undefined
    // A missing or unreadable local trust file disables online management only.
    const signer = await approver(home).catch(() => undefined)
    if (busy) { res.writeHead(409).end(); return }
    if (token === undefined) {
      res.end(JSON.stringify({ configured: true, challenge: signer ? challenge : undefined }))
      return
    }
    const grant = signer && approval(token, signer, 'https://' + host, challenge)
    if (!grant) { res.writeHead(403).end(); return }
    // Consume before yielding to the filesystem. Restarting also discards every outstanding approval.
    busy = true
    challenge = randomUUID()
    try {
      const key = await access(grant.action === 'rotate')
      res.end(JSON.stringify({ key }))
    } catch {
      res.writeHead(503).end()
    } finally {
      busy = false
      // The service supervisor retains stdout even without a Cordis log exporter.
      console.info(JSON.stringify({ time: new Date().toISOString(), action: 'rescue.' + grant.action,
        userId: grant.userId, status: res.statusCode }))
    }
  }
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/rescue/credentials', handler }), 'maintenance: local credential management')
}
