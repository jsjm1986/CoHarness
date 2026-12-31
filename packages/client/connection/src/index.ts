/** Host HTTP bridge for browser-client RPC. */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingHttpHeaders } from 'node:http'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-attachment'
// Activates the webServer Context merge used below.
import type { IndexInjection, WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  DEFAULT_HISTORY_PAGE_TARGET_BYTES,
  toFetchHandler,
} from '@deepseek-ai/dsh-host-apiproxy'
import { API_PATH, HOST_EVENTS_PATH, MUX_EVENTS_PATH } from './api-path.ts'
import type { ConnectionAuthenticationRequest } from './rpc.ts'
import { bridge, DEFAULT_MAX_REQUEST_BODY_BYTES } from './http-bridge.ts'
import { assertTrustedAuthority } from './api-request-trust.ts'
import { bindRequestInteractions } from '@deepseek-ai/dsh-host-apiproxy/api/request-scope'
import { BrowserAuth, hostLaunchAuthority } from './browser-auth.ts'
import { DEFAULT_BROWSER_RPC_TIMEOUT_MS, DEFAULT_ENTRY_REQUEST_LIMIT } from './browser-timing.ts'
import { HostConnectionService } from './rpc-host.ts'
import { DEFAULT_DOWNLINK_COMPRESSION, WebSocketDownlinks } from './websocket-downlink.ts'
import { buildConnectionRequestBoundary, createUpgradeRouteHandler } from './ws-upgrade.ts'

export type {
  ConnectionAuthenticationRequest,
  ConnectionIndexRequest,
  ConnectionIndexResponse,
  ConnectionRequestRejection,
  ConnectionRpcAuthority,
  ConnectionRpcEndpointMatcher,
  ConnectionRpcHandler,
  ConnectionRpcHandlerOptions,
  ConnectionTrustRequest,
  HostConnectionRpc,
} from './rpc.ts'
export type {
  ConnectionHttpHandler,
  HostConnectionHandle,
  HostConnectionHttp,
} from './rpc-host.ts'
export type {
  ConnectionWebSocket,
  ConnectionWebSocketHandler,
  ConnectionWebSocketOptions,
  HostConnectionWebSocket,
} from './websocket-channel.ts'
export { HostConnectionService } from './rpc-host.ts'

export { API_PATH, HOST_EVENTS_PATH, MUX_EVENTS_PATH } from './api-path.ts'

/** One accepted HTTP request or WebSocket opening entering the Connection carrier. */
export interface ConnectionRequestBoundary {
  kind: 'http' | 'upgrade'
  headers: IncomingHttpHeaders
  /** HTTP method when the carrier has one (upgrade requests use the opening method). */
  method?: string
  /** URL pathname before any RPC dispatch. */
  pathname?: string
  /** Full request URL as sent by the client; carriers that cannot set headers declare credentials and modes in its query. */
  url?: string
  /** Socket-owned close/error lifetime on upgrades; absent on carriers without a retained socket. */
  signal?: AbortSignal
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Bind browser cookies to a local deployment's current credential generation.
     * @mode bail
     * @returns a stable generation identifier or undefined for normal cookie lifetime.
     */
    'connection/browser-cookie-scope'(): string | undefined
    /**
     * Wrap an accepted Connection request before any RPC dispatch or event-stream opening.
     * Listeners must call `next()` so later authentication and request-context plugins run.
     * @param request - request kind and immutable-at-entry HTTP headers.
     * @mode waterfall
     */
    'connection/request'(request: ConnectionRequestBoundary, next: () => Promise<void>): Promise<void>
    /**
     * Authenticate one index, `/api`, or upgrade request through a deployment
     * provider. The first defined answer replaces the direct-browser token
     * exchange and cookie entirely: `'allow'` admits the request without
     * minting a runtime cookie, `'deny'` refuses it even when a cookie or
     * launch token is present, and `undefined` defers to the direct-browser
     * flow. `loopback` subtrees and endpoints keep their declared machine
     * fence and never consult this event. A listener must only allow requests
     * whose credentials it verified itself — a header seen but not verified
     * is not an identity.
     * @param request - request headers, method, URL, and arrival carrier.
     * @mode bail
     * @returns the provider's admission decision, or undefined to defer.
     */
    'connection/authenticate'(
      request: ConnectionAuthenticationRequest,
    ): 'allow' | 'deny' | undefined
  }
}

/** Stable Cordis plugin name. */
export const name = 'client-connection'

/** Maximum delay accepted by the browser timer APIs (the platform limit). */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Headroom for RPC JSON fields around aggregate base64 image payloads. */
const REQUEST_ENVELOPE_HEADROOM_BYTES = 1024 * 1024

function assertImageBodyCapacity(ctx: Context, maxRequestBodyBytes: number): void {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) return
  const requiredImageBodyBytes = Math.ceil(
    attachments.imageLimits.maxMessageImageBytes * 4 / 3,
  ) + REQUEST_ENVELOPE_HEADROOM_BYTES
  if (maxRequestBodyBytes < requiredImageBodyBytes) {
    throw new Error(
      `client-connection maxRequestBodyBytes (${String(maxRequestBodyBytes)}) must be at least `
      + `${String(requiredImageBodyBytes)} for the configured aggregate image limit`,
    )
  }
}

/** Services required before providing Connection; API Proxy is an optional `/api` fallback. */
export const inject = ['credentials']

/** Plugin config: the deployment's non-loopback serving authorities. */
export interface ConnectionConfig {
  /** Allow authenticated project pages served by this Host to persist bounded conversation tails in IndexedDB. */
  allowProjectLocalTailCache?: boolean
  /** Include runtime dispatch and unary processing durations in Server-Timing; disabled by default. */
  serverTiming?: boolean
  /** Percentage of served documents eligible to report aggregate latency observations. */
  browserPerformanceSamplePercent?: number
  /** Deadline for bounded browser unary RPC calls in milliseconds. */
  rpcTimeoutMs?: number
  /** Browser generation recovery timing delivered through the served index. */
  recovery?: {
    /** First retry delay cap in milliseconds. */
    backoffBaseMs?: number
    /** Multiplicative retry growth factor. */
    backoffFactor?: number
    /** Maximum retry delay cap in milliseconds. */
    backoffMaxMs?: number
    /** Legacy stream-open guard in milliseconds. */
    streamOpenTimeoutMs?: number
    /** Warning delay for a stalled generation. */
    generationReadyWarnMs?: number
    /** Hard readiness deadline in milliseconds. */
    generationReadyTimeoutMs?: number
    /** Concurrent explicit Runtime preparations admitted per browser document. */
    maxConcurrentEntryRequests?: number
  }
  /**
   * Authorities this deployment serves beyond loopback: exact `host:port`, or
   * port-less `host` matching any port. The fence accepts loopback and the
   * listener's own bind IP independently; other remote authorities require
   * an entry here. A non-canonical or non-bare authority fails plugin load.
   */
  trustedHosts?: string[]
  /** Absolute browser-session lifetime in days. Default: 30. */
  cookieMaxAgeDays?: number
  /** Maximum buffered JSON body for every `/api` request. */
  maxRequestBodyBytes?: number
  /**
   * Target size of the complete uncompressed history RPC `server-response`
   * JSON in UTF-8 bytes. Defaults to 131072 bytes; one indivisible complete
   * message group may exceed it.
   */
  historyPageTargetBytes?: number
  /** Cap the first prepared conversation page. Omission uses the request's existing size. */
  preparedHistoryMessages?: number
  /** Interval between host-side WebSocket Ping control frames. */
  websocketHeartbeatIntervalMs?: number
  /** RFC 7692 minimum message size in bytes and zlib level (0–9), or false to disable compression. */
  websocketCompression?: false | {
    /** Smallest message in bytes eligible for compression. */
    thresholdBytes: number
    /** zlib deflate level from 0 through 9. */
    level: number
  }
}

export const Config: z<ConnectionConfig> = z.object({
  serverTiming: z.boolean().default(false),
  browserPerformanceSamplePercent: z.natural().max(100).default(0),
  websocketCompression: z.union([z.const(false), z.object({
    thresholdBytes: z.natural().max(Number.MAX_SAFE_INTEGER).default(DEFAULT_DOWNLINK_COMPRESSION.thresholdBytes),
    level: z.natural().max(9).default(DEFAULT_DOWNLINK_COMPRESSION.level),
  })]).default(DEFAULT_DOWNLINK_COMPRESSION),
  allowProjectLocalTailCache: z.boolean().default(false),
  rpcTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_BROWSER_RPC_TIMEOUT_MS),
  recovery: z.object({
    backoffBaseMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(500),
    backoffFactor: z.number().min(1).default(2),
    backoffMaxMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(10_000),
    streamOpenTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(3_000),
    generationReadyWarnMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(3_000),
    generationReadyTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(15_000),
    maxConcurrentEntryRequests: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_ENTRY_REQUEST_LIMIT),
  }).default({
    backoffBaseMs: 500,
    backoffFactor: 2,
    backoffMaxMs: 10_000,
    streamOpenTimeoutMs: 3_000,
    generationReadyWarnMs: 3_000,
    generationReadyTimeoutMs: 15_000,
    maxConcurrentEntryRequests: DEFAULT_ENTRY_REQUEST_LIMIT,
  }),
  trustedHosts: z.array(String).default([]),
  cookieMaxAgeDays: z.natural().min(1).default(30),
  maxRequestBodyBytes: z.natural().min(1).default(DEFAULT_MAX_REQUEST_BODY_BYTES),
  historyPageTargetBytes: z.natural().min(1).default(DEFAULT_HISTORY_PAGE_TARGET_BYTES),
  preparedHistoryMessages: z.natural().min(1).max(Number.MAX_SAFE_INTEGER),
  websocketHeartbeatIntervalMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(30_000),
})

/**
 * Methods gated to loopback even on a trusted-host deployment. Native dialogs
 * act on the host machine; the settings and credential domains mutate the
 * user's configuration and secret store, and READING them is equally
 * privileged — `settings.describe` returns every exposed namespace's
 * configuration and `credentials.describe` reports whether an arbitrary
 * environment-variable name is configured and where from, which is
 * reconnaissance no anonymous caller should have. Browser-session
 * authentication covers the whole `/api` surface, and the configuration
 * plane additionally stays loopback-same-origin so a borrowed browser
 * cookie cannot reach it from the LAN. `llm.discoverModels` belongs to that
 * plane on both counts: it
 * carries a draft credential, and it makes the HOST issue a GET to a URL the
 * caller chose and reports back the status or the parsed body — an anonymous
 * LAN caller would have a probe for whatever the host can reach and the
 * browser cannot.
 *
 * The model catalog (`llm.providers`, `llm.models`) is deliberately NOT here:
 * it carries provider ids, display names, and model lists — no endpoints,
 * keys, or key state — and a LAN client's model picker legitimately needs it.
 */
const PRIVILEGED_METHODS = new Set([
  // A preset composition names the plugins a session runs, so reading one is
  // reconnaissance; copy and delete rearrange what the deployment offers, and
  // openDocument drives the host desktop — all more than the roster beside
  // them. Authoring is copy-only, so no method here accepts composition text
  // or a path; the pin is about who may manage the roster at all. The Remote
  // paths carry the same payloads the dotted routes once did, so the pin
  // follows the endpoint, not the carrier.
  //
  // CHOOSING one is not pinned, and the roster list is not either. Picking a
  // preset looks like escalation — one of them mounts the toolset that edits the
  // live runtime — but `session.create` already takes an `agentPreset`, so
  // pinning only the switch would leave the same capability one method over.
  // The deeper reason is that the capability is not the preset's to grant: the
  // deployment's own default already carries `bash` and the filesystem tools, so
  // any caller that may start a session at all can already run commands as this
  // process. Pinning the switch would be a fence beside an open gate.
  'agentPresets/read',
  'agentPresets/copy',
  'agentPresets/deletePreset',
  'agentPreset.openDocument',
  'host.pickDirectory',
  'host.openPath',
  'host.fileApplications',
  'settings.describe',
  'settings.openDocument',
  'settings.update',
  'settings.replace',
  'settings.mutate',
  'credentials.describe',
  'credentials.set',
  'credentials.unset',
  'llm.discoverModels',
  // Model discovery probes provider endpoints from the host on both carriers.
  'llm/discoverModels',
])

/**
 * Provides carrier-neutral RPC and Fetch registries. When `webServer` is
 * present, the plugin also mounts the `/api` browser transport. Every request
 * on the prefix passes the browser-trust fence first (DNS-rebinding and
 * cross-site defense — [api-request-trust](./api-request-trust.ts)) and the
 * browser-session cookie ([browser-auth](./browser-auth.ts)); registered
 * `loopback` subtrees and endpoints keep their own machine-caller fence, and
 * privileged methods additionally pass the fence with an empty trust list,
 * which pins them to loopback.
 * @param ctx - Host plugin context.
 * @param config - resolved plugin config (schema defaults applied).
 */
export async function apply(ctx: Context, config?: ConnectionConfig): Promise<void> {
  // The Loader resolves schema defaults; hand-built test contexts may pass none.
  const trustedHosts = config?.trustedHosts ?? []
  const cookieMaxAgeDays = config?.cookieMaxAgeDays ?? 30
  const maxRequestBodyBytes = config?.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES
  const serverTiming = config?.serverTiming ?? false
  const historyPageTargetBytes =
    config?.historyPageTargetBytes ?? DEFAULT_HISTORY_PAGE_TARGET_BYTES
  const preparedHistoryMessages = config?.preparedHistoryMessages
  const websocketHeartbeatIntervalMs = config?.websocketHeartbeatIntervalMs ?? 30_000
  const recovery = config?.recovery ?? {}
  const rpcTimeoutMs = config?.rpcTimeoutMs ?? DEFAULT_BROWSER_RPC_TIMEOUT_MS
  if (!Number.isSafeInteger(rpcTimeoutMs) || rpcTimeoutMs < 1 || rpcTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`client-connection rpcTimeoutMs must be a positive safe integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (!Number.isSafeInteger(maxRequestBodyBytes) || maxRequestBodyBytes < 1) {
    throw new Error('client-connection maxRequestBodyBytes must be a positive safe integer')
  }
  if (!Number.isSafeInteger(historyPageTargetBytes) || historyPageTargetBytes < 1) {
    throw new Error('client-connection historyPageTargetBytes must be a positive safe integer')
  }
  if (preparedHistoryMessages !== undefined && (!Number.isSafeInteger(preparedHistoryMessages) || preparedHistoryMessages < 1)) {
    throw new Error('client-connection preparedHistoryMessages must be a positive safe integer')
  }
  if (!Number.isSafeInteger(websocketHeartbeatIntervalMs)
    || websocketHeartbeatIntervalMs < 1
    || websocketHeartbeatIntervalMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`client-connection websocketHeartbeatIntervalMs must be a positive safe integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  // Config boundary: a malformed entry fails the load loudly here rather than
  // silently authorizing its hostname prefix at request time.
  for (const entry of trustedHosts) assertTrustedAuthority(entry)
  assertImageBodyCapacity(ctx, maxRequestBodyBytes)
  const browserAuth = await BrowserAuth.create(hostLaunchAuthority(ctx), ctx.credentials, cookieMaxAgeDays,
    () => ctx.bail('connection/browser-cookie-scope'))
  // Bind each accepted request's interaction scope before any downstream
  // waterfall listener or dispatch runs: the same propagation point
  // request-context plugins use, so API handlers read the admitted mode
  // synchronously through `requestInteractions`.
  const unbind = ctx.on('connection/request', (request, next) =>
    bindRequestInteractions(ctx, browserAuth.scopeInteractions(request), next))
  const ingress = ctx.plugin((scope) => {
    const connection = new HostConnectionService(
      scope,
      trustedHosts,
      browserAuth,
      websocketHeartbeatIntervalMs,
      maxRequestBodyBytes,
    )
    // Construct the Fetch carrier once per resident ApiProxy. Rebuilding its
    // route tables on every request adds avoidable allocations on the hot path;
    // a WeakMap still lets HMR replace the proxy without retaining the old one.
    const fetchHandlers = new WeakMap<object, ReturnType<typeof toFetchHandler>>()
    scope.inject(['webServer'], (webCtx) => {
      assertImageBodyCapacity(webCtx, maxRequestBodyBytes)
      webCtx.on('webserver/index-inject', (table: IndexInjection[]) => {
        if (config?.allowProjectLocalTailCache === true) table.push({ kind: 'global', name: '__DSH_PROJECT_TAIL_CACHE__', value: true })
        table.push({ kind: 'global', name: '__DSH_CONNECTION_RECOVERY__', value: recovery })
        table.push({ kind: 'global', name: '__DSH_CONNECTION_RPC_TIMEOUT_MS__', value: rpcTimeoutMs })
        const samplePercent = config?.browserPerformanceSamplePercent ?? 0
        if (samplePercent > 0) table.push({ kind: 'global', name: '__DSH_BROWSER_PERFORMANCE_SAMPLE_PERCENT__', value: samplePercent })
      })
      const fetchHandler = connection.createSharedFetchHandler(API_PATH, {
        async fetch(request) {
          const pathname = new URL(request.url).pathname
          if (request.method === 'GET' && (pathname === MUX_EVENTS_PATH || pathname === HOST_EVENTS_PATH)) {
            return new Response('upgrade required', {
              status: 426,
              headers: { connection: 'Upgrade', upgrade: 'websocket' },
            })
          }
          const apiProxy = scope.get('apiProxy')
          if (apiProxy === undefined) return new Response('not found', { status: 404 })
          // Keep the inner Fetch parser on the same budget as the outer node:http
          // bridge. Otherwise a valid aggregate image body would be buffered by
          // the bridge and then rejected by the inner parser's smaller default.
          let carrier = fetchHandlers.get(apiProxy)
          if (carrier === undefined) {
            carrier = toFetchHandler(apiProxy, {
              serverTiming,
              historyPageTargetBytes,
              ...(preparedHistoryMessages === undefined ? {} : { preparedHistoryMessages }),
              requestBodyMaxBytes: maxRequestBodyBytes,
            })
            fetchHandlers.set(apiProxy, carrier)
          }
          return carrier.fetch(request)
        },
      }, { loopbackEndpoints: PRIVILEGED_METHODS })
      const route: WebRoute = {
        kind: 'prefix',
        path: API_PATH,
        handler: async (req, res) => {
          const rejection = connection.requestRejection(req, 'http')
          if (rejection !== undefined) {
            res.writeHead(rejection)
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
            return
          }
          const startedAt = serverTiming && req.method === 'POST' ? performance.now() : undefined
          await webCtx.waterfall('connection/request', buildConnectionRequestBoundary('http', req), async () => {
            if (await connection.dispatchHttp(req, res)) return
            const handler = startedAt === undefined ? fetchHandler : {
              async fetch(request: Request): Promise<Response> {
                const response = await fetchHandler.fetch(request)
                response.headers.append('server-timing', `dsh_conn;dur=${(performance.now() - startedAt).toFixed(2)}`)
                return response
              },
            }
            await bridge(req, res, handler, maxRequestBodyBytes)
          })
        },
      }
      webCtx.effect(() => webCtx.webServer.register(route), 'client-connection: /api route')
    })
    scope.inject(['apiProxy', 'webServer'], (apiCtx) => {
      assertImageBodyCapacity(apiCtx, maxRequestBodyBytes)
      const downlinks = new WebSocketDownlinks(apiCtx.apiProxy, websocketHeartbeatIntervalMs, config?.websocketCompression)
      apiCtx.effect(() => {
        const routeLifetime = new AbortController()
        const inFlight = new Set<Promise<void>>()
        const unregisterMux = apiCtx.webServer.registerUpgrade({
          path: MUX_EVENTS_PATH,
          handler: createUpgradeRouteHandler({
            owner: apiCtx,
            isRejected: req => connection.requestRejection(req, 'upgrade') !== undefined,
            routeSignal: routeLifetime.signal,
            inFlight,
            onAccepted: (req, socket, head) => {
              downlinks.handleMux(req, socket, head)
              return Promise.resolve()
            },
          }),
        })
        const unregisterHost = apiCtx.webServer.registerUpgrade({
          path: HOST_EVENTS_PATH,
          handler: createUpgradeRouteHandler({
            owner: apiCtx,
            isRejected: req => connection.requestRejection(req, 'upgrade') !== undefined,
            routeSignal: routeLifetime.signal,
            inFlight,
            onAccepted: (req, socket, head) => {
              downlinks.handleHost(req, socket, head)
              return Promise.resolve()
            },
          }),
        })
        return async () => {
          unregisterMux()
          unregisterHost()
          routeLifetime.abort()
          await Promise.allSettled([...inFlight])
          await downlinks.close()
        }
      }, 'client-connection: WebSocket downlinks')
    })
    scope.inject(['attachments'], (attachmentCtx) => {
      assertImageBodyCapacity(attachmentCtx, maxRequestBodyBytes)
    })
  })
  ctx.effect(function* () {
    yield unbind
    yield ingress.dispose
  }, 'client-connection: admitted ingress')
  await ingress.await()
}

export { createRpcStreamHttpHandler, type ConnectionRpcStreamHandler } from './rpc-stream-host.ts'
export { RPC_STREAM_PATH } from './rpc-stream.ts'
