/** Browser-session authentication for the Host Connection carrier. */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import {
  INTERACTIONS_HEADER,
  INTERACTIONS_QUERY,
  LAUNCH_TOKEN_QUERY,
  parseInteractions,
  type ConnectionInteractions,
} from '@deepseek-ai/dsh-host-apiproxy/api/interactions'
import type {
  ConnectionIndexRequest,
  ConnectionIndexResponse,
  ConnectionTrustRequest,
} from './rpc.ts'

const AUTH_RECORD_KEY = credentialKey('client-connection', 'browser-session')
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000
const SECRET_BYTES = 32
const TOKEN_QUERY = LAUNCH_TOKEN_QUERY
const COOKIE_PREFIX = 'dsh-auth-'
const COOKIE_PAYLOAD_VERSION = 1
const STORED_SECRET_VERSION = 1
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/
interface BrowserLaunchAuthority {
  /**
   * @param baseUrl - clean URL of the trusted Host application.
   * @returns the launch URL printed by the Host for direct-browser access.
   */
  authenticatedUrl(baseUrl: string): string
  /**
   * @param candidate - token presented to the direct-browser exchange or operator carrier.
   * @returns whether this root issued the token.
   */
  accepts(candidate: string): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** In-memory direct-browser launch authority owned by this Host application root. */
    clientConnectionLaunchAuthority: BrowserLaunchAuthority
  }
}

interface StoredSecretPayload {
  readonly version: typeof STORED_SECRET_VERSION
  readonly secret: string
}

interface BrowserCookiePayload {
  readonly version: typeof COOKIE_PAYLOAD_VERSION
  readonly authority: string
  readonly issuedAt: number
  readonly expiresAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function encodeBase64Url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

function decodeBase64Url(value: string): Buffer | undefined {
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - value.length % 4) % 4)
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  return encodeBase64Url(decoded) === value ? decoded : undefined
}

/**
 * Obtain the direct-browser launch authority that survives Connection reactivation.
 * @param ctx - trusted Host plugin context.
 * @returns the in-memory authority of this Host root, independent of its cookie signing key.
 */
export function hostLaunchAuthority(ctx: Context): BrowserLaunchAuthority {
  const root = ctx[Context.root]
  const existing = root.get('clientConnectionLaunchAuthority')
  if (existing !== undefined) return existing
  const token = encodeBase64Url(randomBytes(SECRET_BYTES))
  const authority: BrowserLaunchAuthority = Object.freeze({
    authenticatedUrl(baseUrl: string) {
      const url = new URL(baseUrl)
      url.searchParams.set(TOKEN_QUERY, token)
      return url.href
    },
    accepts(candidate: string) { return tokenMatches(candidate, token) },
  })
  root.effect(() => root.provide('clientConnectionLaunchAuthority', authority), 'Connection launch authority')
  return authority
}

function header(
  headers: ConnectionTrustRequest['headers'],
  name: string,
): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

/** Protocol-scoped cookie audience; HTTP retains its existing authority-only spelling. */
function requestAudience(headers: ConnectionTrustRequest['headers'], secure: boolean): string | undefined {
  const host = header(headers, 'host')
  if (host === undefined) return undefined
  try {
    const url = new URL(`${secure ? 'https:' : 'http:'}//${host}`)
    return secure ? url.origin : url.host
  } catch {
    return undefined
  }
}

function canonicalSecret(value: unknown): Buffer | undefined {
  if (typeof value !== 'string') return undefined
  const decoded = decodeBase64Url(value)
  if (decoded === undefined || decoded.byteLength !== SECRET_BYTES) return undefined
  return decoded
}

function storedSecret(record: CredentialRecord | undefined): Buffer | undefined {
  if (record === undefined) return undefined
  if (record.kind !== 'grant' || !isRecord(record.payload)
    || record.payload.version !== STORED_SECRET_VERSION) {
    throw new Error('client-connection: browser-session credential record has an unsupported format')
  }
  const secret = canonicalSecret(record.payload.secret)
  if (secret === undefined) {
    throw new Error('client-connection: browser-session credential record has an invalid secret')
  }
  return secret
}

function tokenMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, 'utf8')
  const expectedBytes = Buffer.from(expected, 'utf8')
  return actualBytes.byteLength === expectedBytes.byteLength && timingSafeEqual(actualBytes, expectedBytes)
}

/** Read the Bearer credential out of one Authorization header, or undefined when the scheme is not Bearer. */
function bearerToken(authorization: string | undefined): string | undefined {
  if (authorization === undefined) return undefined
  const at = authorization.indexOf(' ')
  if (at === -1 || authorization.slice(0, at).toLowerCase() !== 'bearer') return undefined
  return authorization.slice(at + 1).trim()
}

function cookieName(authority: string): string {
  return COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest())
}

/** Read the exact generated cookie without implementing general Cookie decoding. */
function cookieValue(headerValue: string, name: string): string | undefined {
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1 || segment.slice(0, at).trim() !== name) continue
    return segment.slice(at + 1).trim()
  }
  return undefined
}

/** Serialize the fixed browser-session attributes; generated names and values are cookie-safe base64url. */
function sessionCookie(
  name: string,
  value: string,
  expiresAt: number,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  const attributes = `${name}=${value}; Max-Age=${String(maxAgeSeconds)}; Path=/; Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=Strict`
  return secure ? `${attributes}; Secure` : attributes
}

function signature(secret: Buffer, body: string): Buffer {
  return createHmac('sha256', secret).update(body).digest()
}

function encodeCookie(payload: BrowserCookiePayload, secret: Buffer): string {
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))
  return `v1.${body}.${encodeBase64Url(signature(secret, body))}`
}

function decodeCookie(value: string, secret: Buffer): BrowserCookiePayload | undefined {
  const parts = value.split('.')
  const [version, body, encodedSignature] = parts
  if (parts.length !== 3 || version !== 'v1' || body === undefined || encodedSignature === undefined) {
    return undefined
  }
  const actualSignature = decodeBase64Url(encodedSignature)
  if (actualSignature === undefined) return undefined
  const expectedSignature = signature(secret, body)
  if (actualSignature.byteLength !== expectedSignature.byteLength
    || !timingSafeEqual(actualSignature, expectedSignature)) return undefined
  let decoded: unknown
  try {
    const bodyBytes = decodeBase64Url(body)
    if (bodyBytes === undefined) return undefined
    decoded = JSON.parse(bodyBytes.toString('utf8'))
  } catch {
    return undefined
  }
  if (!isRecord(decoded)
    || decoded.version !== COOKIE_PAYLOAD_VERSION
    || typeof decoded.authority !== 'string'
    || !Number.isSafeInteger(decoded.issuedAt)
    || !Number.isSafeInteger(decoded.expiresAt)) return undefined
  return decoded as unknown as BrowserCookiePayload
}

async function initializeSecret(credentials: CredentialProvider): Promise<Buffer> {
  const generated: StoredSecretPayload = {
    version: STORED_SECRET_VERSION,
    secret: encodeBase64Url(randomBytes(SECRET_BYTES)),
  }
  const record = await credentials.modifyRecord(AUTH_RECORD_KEY, (current) => {
    if (current !== undefined) {
      storedSecret(current)
      return Promise.resolve(undefined)
    }
    return Promise.resolve({ kind: 'grant', payload: generated })
  })
  const secret = storedSecret(record)
  if (secret === undefined) {
    throw new Error('client-connection: browser-session credential record was not created')
  }
  return secret
}

/**
 * Process launch-token exchange and persistent signed-cookie verification.
 * Connection loads the credential provider's signing secret during activation
 * and retains it for synchronous request authentication.
 */
export class BrowserAuth {
  private readonly maxAgeMilliseconds: number

  private constructor(
    private readonly launch: BrowserLaunchAuthority,
    private readonly secret: Buffer,
    private readonly scope: () => string | undefined,
    maxAgeDays: number,
  ) {
    this.maxAgeMilliseconds = maxAgeDays * DAY_MILLISECONDS
    if (!Number.isSafeInteger(this.maxAgeMilliseconds)
      || !Number.isSafeInteger(Date.now() + this.maxAgeMilliseconds)) {
      throw new Error('client-connection: cookieMaxAgeDays exceeds the safe timestamp range')
    }
  }

  /**
   * Initialize browser authentication and create its durable signing secret
   * when this Harness home has none.
   * @param launch - in-memory launch authority owned by the Host application root.
   * @param credentials - persistent credential provider for the Web profile.
   * @param maxAgeDays - positive absolute browser-cookie lifetime in days.
   * @param scope - current deployment-specific browser session generation.
   * @returns initialized authentication owner with the process owner's launch token.
   */
  static async create(
    launch: BrowserLaunchAuthority,
    credentials: CredentialProvider,
    maxAgeDays: number,
    scope: () => string | undefined = () => undefined,
  ): Promise<BrowserAuth> {
    return new BrowserAuth(launch, await initializeSecret(credentials), scope, maxAgeDays)
  }

  private cookieSecret(): Buffer {
    const generation = this.scope()
    return generation === undefined ? this.secret : signature(this.secret, 'cookie-scope:' + generation)
  }

  /**
   * Add this process's launch token to the caller's application URL.
   * @param baseUrl - clean browser URL whose authority and mount are preserved.
   * @returns the same URL carrying the process token as its sole authentication input.
   */
  authenticatedUrl(baseUrl: string): string {
    return this.launch.authenticatedUrl(baseUrl)
  }

  /**
   * Authenticate an index request. A valid root query token mints the cookie
   * and redirects to the directory-relative clean `./`; a valid cookie lets
   * the caller serve the index; every other request receives the same minimal
   * 401 response.
   * @param req - incoming root or configured-index request.
   * @param res - response owned when this method returns false.
   * @param provider - a deployment provider's decision, when one answered:
   *   `false` writes the ordinary 401 before any token exchange and `true`
   *   admits without minting a cookie; `undefined` keeps token/cookie behavior.
   * @param secure - whether the listener receiving this request serves TLS; the
   *   minted cookie carries `Secure` when it does. Only that listener's own
   *   protocol decides, never a `publicUrl` announcement or a forwarded header:
   *   those describe a hop this process does not terminate.
   * @returns true only when the caller may serve index.html.
   */
  authorizeIndex(req: ConnectionIndexRequest, res: ConnectionIndexResponse, provider?: boolean, secure = false): boolean {
    if (provider === false) {
      this.writeUnauthorized(req, res)
      return false
    }
    if (provider === true) return true
    /* v8 ignore next -- node:http always supplies url on server requests. */
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    if (tokens.length > 0) {
      const authority = requestAudience(req.headers, secure)
      if (req.method === 'GET' && url.pathname === '/' && tokens.length === 1
        && authority !== undefined && this.launch.accepts(tokens.join(''))) {
        const issuedAt = Date.now()
        const expiresAt = issuedAt + this.maxAgeMilliseconds
        const value = encodeCookie({
          version: COOKIE_PAYLOAD_VERSION,
          authority,
          issuedAt,
          expiresAt,
        }, this.cookieSecret())
        res.writeHead(303, {
          'cache-control': 'no-store',
          'location': './',
          'referrer-policy': 'no-referrer',
          'set-cookie': sessionCookie(
            cookieName(authority), value, expiresAt, Math.floor(this.maxAgeMilliseconds / 1000), secure,
          ),
        })
        res.end()
        return false
      }
      if (req.method === 'GET' && url.pathname === '/' && this.isAuthenticated(req, secure)) {
        res.writeHead(303, {
          'cache-control': 'no-store',
          'location': './',
          'referrer-policy': 'no-referrer',
        })
        res.end()
        return false
      }
      this.writeUnauthorized(req, res)
      return false
    }
    if (this.isAuthenticated(req, secure)) return true
    this.writeUnauthorized(req, res)
    return false
  }

  /**
   * Verify a non-cookie operator credential: the process launch token
   * presented as an `Authorization: Bearer` header or the `?token=` query of
   * the request URL — the same credential the index exchange redeems, held
   * by programmatic connections that never mint a cookie — plus the optional
   * `x-dsh-interactions`/`?interactions=` mode declaration.
   * @param request - request headers and URL.
   * @returns the declared mode or 'none' when the credential is valid,
   *   'invalid' for a mismatched token or a malformed mode declaration, or
   *   undefined when no operator credential is present.
   */
  operatorInteractions(request: ConnectionIndexRequest): ConnectionInteractions | 'invalid' | undefined {
    const bearer = bearerToken(header(request.headers, 'authorization'))
    const url = new URL(request.url ?? '/', 'http://dsh.invalid')
    const token = bearer ?? url.searchParams.get(TOKEN_QUERY) ?? undefined
    if (token === undefined || token === '') return bearer === '' ? 'invalid' : undefined
    if (!this.launch.accepts(token)) return 'invalid'
    const declared = parseInteractions(
      header(request.headers, INTERACTIONS_HEADER) ?? url.searchParams.get(INTERACTIONS_QUERY) ?? undefined,
    )
    if (declared === 'invalid') return 'invalid'
    // The launch credential admits a non-page connection; its interaction
    // participation defaults to 'none' until the client declares otherwise.
    return declared ?? 'none'
  }

  /**
   * Resolve the interaction scope one admitted request binds: a valid
   * declared mode wins; otherwise a valid operator credential defaults to
   * 'none' and every other request keeps the historical full 'answer'
   * participation.
   * @param request - accepted request headers and URL.
   * @returns the mode the request scope binds for this dispatch.
   */
  scopeInteractions(request: ConnectionIndexRequest): ConnectionInteractions {
    const url = new URL(request.url ?? '/', 'http://dsh.invalid')
    const declared = parseInteractions(
      header(request.headers, INTERACTIONS_HEADER) ?? url.searchParams.get(INTERACTIONS_QUERY) ?? undefined,
    )
    if (declared !== undefined && declared !== 'invalid') return declared
    const operator = this.operatorInteractions(request)
    return operator === undefined || operator === 'invalid' ? 'answer' : operator
  }

  /**
   * Verify the authority-bound browser cookie on a Host request.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener uses TLS, including its default port.
   * @returns true only for an unexpired cookie signed by this activation's loaded secret.
   */
  isAuthenticated(request: ConnectionTrustRequest, secure = false): boolean {
    const authority = requestAudience(request.headers, secure)
    const rawCookie = header(request.headers, 'cookie')
    if (authority === undefined || rawCookie === undefined) return false
    const value = cookieValue(rawCookie, cookieName(authority))
    if (value === undefined) return false
    const payload = decodeCookie(value, this.cookieSecret())
    if (payload === undefined || payload.authority !== authority) return false
    const now = Date.now()
    return payload.issuedAt <= now
      && payload.expiresAt > now
      && payload.expiresAt > payload.issuedAt
      && payload.expiresAt - payload.issuedAt <= this.maxAgeMilliseconds
  }

  private writeUnauthorized(req: ConnectionIndexRequest, res: ConnectionIndexResponse): void {
    res.writeHead(401, {
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
    })
    res.end(req.method === 'HEAD'
      ? undefined
      : 'dsh web authentication required; reopen the URL printed by dsh web.\n')
  }
}
