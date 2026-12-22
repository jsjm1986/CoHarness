/** Host Cordis plugin for the cross-realm Inspector Worker and full fetch capture. */

import { symbols, Context } from '@deepseek-ai/cordis'
import { fileURLToPath } from 'node:url'
import { connect } from 'node:net'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { isCollaborationRequired } from '@deepseek-ai/dsh-collaboration'
import type {} from '@deepseek-ai/dsh-execution-authority'
import type {} from '@deepseek-ai/dsh-cmdline'
import { resolveInspectorOptions, startInspector, type InspectorHandle, type InspectorOptions } from './bridge/controller.ts'
import type { InspectorClientBootstrap } from '../shared/bridge/messages/control.ts'
import { createInspectorService } from '../shared/service.ts'
import { publishCordisTree } from './inspection/cordis.ts'
import {
  INSPECTOR_BOOTSTRAP_PATH, INSPECTOR_CLIENT_QUERY, INSPECTOR_SOURCE_SCOPE_QUERY, readInspectorClientSelection,
} from '../shared/web.ts'
import { disposeInspectorResources } from '../shared/dispose.ts'
import { ResourceAdmissionError, resourceBudgetOf, type ResourceBudget } from '@deepseek-ai/dsh-resource-budget'
import { InspectorStartupCleanupError } from './bridge/controller.ts'

const DEVTOOLS_PATH = '/inspector/devtools'
const MANAGED_DEBUGGING_ERROR = 'Inspector requires an independent local runtime; managed execution cannot expose Host or Client debugging.'

/** Node's standard code for a feature the running platform cannot provide, such as `worker_threads` in a browser Worker host. */
const FEATURE_UNAVAILABLE_ON_PLATFORM = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM'

function inspectorRequestUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? '/', 'http://inspector.invalid')
}

export { InspectorStartupCleanupError, resolveInspectorOptions, startInspector } from './bridge/controller.ts'
export type { InspectorAdmission, InspectorEndpoint, InspectorHandle, InspectorOptions, InspectorSpec } from './bridge/controller.ts'
export type { CordisRuntimeTreeReader } from '../shared/cordis/reader.ts'
export type {
  CordisRuntimeConnection,
  CordisRuntimeContext,
  CordisRuntimeFiber,
  CordisRuntimeNode,
  CordisRuntimeRealm,
  CordisRuntimeSource,
  CordisRuntimeTree,
} from '../shared/cordis/model.ts'
export type { InspectorClientBootstrap } from '../shared/bridge/messages/control.ts'
export type { InspectorRecordInput, InspectorSourceDescriptor, InspectorSourceKind } from '../shared/bridge/messages/observation.ts'
export type { InspectorJsonObject, InspectorJsonPrimitive, InspectorJsonValue } from '../shared/json.ts'
export type {
  CordisContextTreeNode,
  CordisFiberTreeNode,
  CordisTreeNode,
  CordisTreeSnapshot,
} from '../shared/cordis/snapshot.ts'

/** Configuration consumed by the Host implementation after package-entry validation. */
export interface HostPluginConfig extends Omit<InspectorOptions, 'clientOrigins'> {
  /** Browser origins allowed to open the Client ingest WebSocket. */
  clientOrigins?: string[]
}

/**
 * Start the Worker, expose `ctx.inspector`, and inject the matching Client bootstrap.
 * The bootstrap route exists before the Worker is ready, so a Client published during startup waits instead of failing.
 * When the platform cannot run the Worker (`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`), the plugin warns once and stays active
 * with only that route, which answers 503; every other startup failure rolls back and rejects the fiber.
 * Execution authority rejects startup and permanently stops a live instance before removing its debugging transports.
 * @throws When managed execution is configured or startup and cleanup cannot complete.
 */
export async function apply(ctx: Context, config: HostPluginConfig): Promise<void> {
  if (managedDebugging(ctx)) throw new Error(MANAGED_DEBUGGING_ERROR)
  const startup = new AbortController()
  ctx.on('internal/plugin', (fiber) => {
    if (fiber === ctx.fiber && fiber.uid === null) startup.abort(new Error('inspector: provider is stopping'))
  })
  ctx.effect(() => () => { startup.abort(new Error('inspector: provider is stopping')) }, 'experimental-inspector.startup')
  await ctx.effect(async () => {
    const spec = resolveInspectorOptions(config)
    const ready = Promise.withResolvers<InspectorClientBootstrap | undefined>()
    const disposers: Array<() => unknown> = []
    let worker: InspectorHandle | undefined
    let blocked = false, closing: Promise<void> | undefined
    const dispose = (): Promise<void> => closing ??= disposeInspectorResources(
      disposers, () => worker?.close(), 'experimental-inspector: disposal failed',
    ).catch((error: unknown) => { closing = undefined; throw error })
    const assertIndependent = (): void => {
      if (blocked || managedDebugging(ctx)) throw new Error(MANAGED_DEBUGGING_ERROR)
    }
    try {
      const authorityChanged = (service: string): void => {
        if (service !== 'executionAuthority' && service !== 'executionAuthorityRequired'
          && service !== 'collaboration' && service !== 'collaborationRequired') return
        if (blocked || !managedDebugging(ctx)) return
        blocked = true
        startup.abort(new Error(MANAGED_DEBUGGING_ERROR))
        if (worker === undefined) return
        void dispose().catch((error: unknown) => {
          ctx.logger.error('experimental-inspector: managed debugging cleanup failed', error)
        })
      }
      disposers.push(ctx.on('internal/service', authorityChanged))
      disposers.push(ctx.effect(() => ctx[Context.root].on('internal/service', authorityChanged),
        'experimental-inspector: root execution authority'))
      // Fork seam: exact-path Fetch routes do not exist here; the bootstrap is
      // a buffered GET on the streaming prefix below /api, behind the same
      // trusted-host Host/Origin fence and browser authentication.
      disposers.push(ctx.connection.http.handlePrefix(
        INSPECTOR_BOOTSTRAP_PATH,
        (req, res) => {
          if (blocked || managedDebugging(ctx)) { res.writeHead(403).end(); return }
          const prefix = INSPECTOR_BOOTSTRAP_PATH + '/stalls'
          const path = inspectorRequestUrl(req).pathname
          if (path === prefix || path.startsWith(prefix + '/')) {
            if (!spec.profileStalls || worker?.captures === undefined) { res.writeHead(404).end(); return }
            if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
            if (!ctx.connection.authorizeIndex(req, res)) return
            const address = req.socket.remoteAddress
            if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') {
              res.writeHead(403).end()
              return
            }
            const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
            if (path === prefix) {
              res.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify(worker.captures.list()))
              return
            }
            const id = path.slice(prefix.length + 1)
            const profile = /^[1-9]\d{0,15}$/u.test(id) ? worker.captures.get(id) : undefined
            if (!profile) { res.writeHead(404).end(); return }
            res.writeHead(200, {
              ...headers, 'content-type': 'application/octet-stream',
              'content-disposition': `attachment; filename="stall-${id}.cpuprofile"`,
            }).end(profile)
            return
          }
          void bootstrapResponse(ready.promise, req, res)
        },
        { authority: 'trusted-host' },
      ))
      const budget = resourceBudgetOf(ctx)
      const original = (value: ResourceBudget | undefined): ResourceBudget | undefined =>
        (value as (ResourceBudget & { [symbols.original]?: ResourceBudget }) | undefined)?.[symbols.original] ?? value
      const handle = await startInspector(spec, { budget, signal: startup.signal, assertOwnership() {
        assertIndependent()
        if (original(resourceBudgetOf(ctx)) !== original(budget)) {
          throw new ResourceAdmissionError('unavailable', 'Inspector resource owner changed; retry with its current provider.')
        }
      } }).catch((error: unknown) => {
        if (error instanceof InspectorStartupCleanupError) disposers.push(error.cleanup)
        if (!isUnavailableOnPlatform(error)) throw error
        ctx.logger.warn('experimental-inspector: NodeJS Inspector is unavailable on this platform; Host inspection stays disabled', error)
        return undefined
      })
      if (handle === undefined) {
        ready.resolve(undefined)
        return dispose
      }
      worker = handle
      assertIndependent()
      // Node-only frontend and launcher packages load after the Worker starts, so a platform without it never loads them.
      const { default: serveStatic } = await import('serve-static')
      assertIndependent()
      disposers.push(publishCordisTree(ctx, handle.source, {
        maxNodes: spec.maxCordisNodes,
        maxBytes: spec.maxSourceFrameBytes - 4_096,
      }))
      disposers.push(ctx.provide('inspector', createInspectorService(handle.source)))
      disposers.push(ctx.on('webserver/index-inject', (table: IndexInjection[]) => {
        if (!blocked) table.push({ kind: 'global', name: '__DSH_INSPECTOR__', value: handle.endpoint.client })
        if (!blocked && spec.profileStalls) table.push({ kind: 'global', name: '__DSH_INSPECTOR_STALLS__', value: true })
      }))
      const assets = serveStatic(fileURLToPath(new URL('./lib/devtools/',
        import.meta.resolve('@deepseek-ai/dsh-experimental-inspector/package.json'))), {
        index: false, redirect: false, fallthrough: true,
        setHeaders: (res) => { res.setHeader('X-Content-Type-Options', 'nosniff') },
      })
      disposers.push(ctx.webServer.register({
        kind: 'prefix', path: DEVTOOLS_PATH,
        handler: (req, res) => {
          if (blocked) { res.writeHead(403).end(); return }
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { allow: 'GET, HEAD' }).end()
            return
          }
          if (!ctx.connection.authorizeIndex(req, res)) return
          const url = inspectorRequestUrl(req)
          if (url.pathname === DEVTOOLS_PATH || url.pathname === `${DEVTOOLS_PATH}/`) {
            const location = `${url.pathname === DEVTOOLS_PATH ? 'devtools/' : ''}devtools_app.html${url.search}`
            res.writeHead(302, { location }).end()
            return
          }
          req.url = `${url.pathname.slice(DEVTOOLS_PATH.length)}${url.search}`
          assets(req, res, (error?: unknown) => {
            if (error !== undefined) {
              ctx.logger.warn('experimental-inspector: frontend asset request failed', error)
              if (res.headersSent) res.destroy()
              else res.writeHead(500).end()
            } else res.writeHead(404).end()
          })
        },
      }))
      const sockets = new Set<Duplex>()
      const track = (socket: Duplex): void => {
        sockets.add(socket)
        socket.once('close', () => { sockets.delete(socket) })
      }
      disposers.push(async () => {
        await Promise.all([...sockets].map(socket => new Promise<void>((resolve) => {
          socket.once('close', resolve)
          socket.destroy()
        })))
      })
      const target = new URL(handle.endpoint.webSocketDebuggerUrl)
      disposers.push(ctx.webServer.registerUpgrade({
        path: `${DEVTOOLS_PATH}/cdp`,
        handler: (req, socket, head) => {
          if (blocked) {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
            return
          }
          const rejection = ctx.connection.requestRejection(req)
          if (rejection !== undefined) {
            const reason = rejection === 401 ? 'Unauthorized' : 'Forbidden'
            socket.end(`HTTP/1.1 ${rejection} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
            return
          }
          const endpoint = new URL(target)
          try {
            const selected = readInspectorClientSelection(inspectorRequestUrl(req))
            if (selected === null) endpoint.searchParams.set(INSPECTOR_SOURCE_SCOPE_QUERY, 'host')
            else if (selected !== undefined) endpoint.searchParams.set(INSPECTOR_CLIENT_QUERY, selected)
          } catch (error) {
            void error // Invalid selectors must not open an unfiltered connection.
            socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
            return
          }
          const upstream = connect(Number(target.port), target.hostname)
          track(socket)
          track(upstream)
          upstream.once('connect', () => {
            upstream.write(`GET ${endpoint.pathname}${endpoint.search} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`)
            for (const [key, value] of Object.entries(req.headers)) {
              if (key.startsWith('sec-websocket-') && value !== undefined) {
                upstream.write(`${key}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`)
              }
            }
            upstream.write('\r\n')
            if (head.length > 0) upstream.write(head)
            socket.pipe(upstream).pipe(socket)
          })
          upstream.once('error', () => { socket.destroy() })
          socket.once('error', () => { upstream.destroy() })
          upstream.once('close', () => { socket.destroy() })
          socket.once('close', () => { upstream.destroy() })
        },
      }))
      // This readiness URL is emitted while the plugin tree is still loading, before a logger sink is guaranteed.
      console.log(`dsh inspector: ${handle.endpoint.devtoolsFrontendUrl}`)
      ready.resolve(handle.endpoint.client)
      if (ctx.get('cmdlineArgs')?.get().includes('--inspect')) {
        try {
          const { default: open, apps } = await import('open')
          await open(handle.endpoint.devtoolsFrontendUrl, { app: { name: apps.chrome }, wait: false })
        } catch (error) {
          ctx.logger.error('experimental-inspector: Chrome could not open DevTools', error)
        }
      }
    } catch (error) {
      ready.resolve(undefined)
      await dispose().catch((cleanupError: unknown) => {
        ctx.logger.error('experimental-inspector: initialization rollback failed', cleanupError)
      })
      throw error
    }
    return dispose
  }, 'experimental-inspector: Host Worker')
}

/** Host evaluation and shared fetch capture cannot preserve per-request execution restrictions. */
function managedDebugging(ctx: Context): boolean {
  return isCollaborationRequired(ctx) || isCollaborationRequired(ctx[Context.root])
    || ctx[Context.root].get('executionAuthorityRequired') === true || ctx[Context.root].get('executionAuthority') !== undefined
    || ctx.get('executionAuthorityRequired') === true || ctx.get('executionAuthority') !== undefined
}

/**
 * Report whether a Worker startup failure means this platform cannot run the Inspector at all.
 * @param error - Rejection from {@link startInspector}.
 * @returns True only for Node's `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` code; messages are never inspected.
 */
function isUnavailableOnPlatform(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === FEATURE_UNAVAILABLE_ON_PLATFORM
}

/**
 * Answer one bootstrap request once Host initialization settles or the browser abandons the request.
 * The fork carrier is the streaming HTTP prefix face (`IncomingMessage`/`ServerResponse`), so the
 * upstream Fetch-shaped `bootstrapResponse` writes through the equivalent status/headers here.
 * @param ready - Resolves with the Client bootstrap, or with undefined after initialization failed or found the platform unavailable.
 * @param req - Incoming bootstrap request admitted by the streaming prefix dispatcher.
 * @param res - Response this handler owns end-to-end.
 */
async function bootstrapResponse(
  ready: Promise<InspectorClientBootstrap | undefined>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // A matching prefix requires a server request URL; IncomingMessage also types client responses without one.
  const pathname = new URL(req.url as string, 'http://inspector.invalid').pathname
  if (req.method !== 'GET' || pathname !== INSPECTOR_BOOTSTRAP_PATH) {
    res.writeHead(req.method === 'GET' ? 404 : 405, req.method === 'GET' ? {} : { allow: 'GET' }).end()
    return
  }
  const headers = { 'cache-control': 'no-store' }
  const abandoned = Promise.withResolvers<undefined>()
  const abandon = (): void => { abandoned.resolve(undefined) }
  res.once('close', abandon)
  try {
    const client = await Promise.race([ready, abandoned.promise])
    if (res.destroyed) return
    if (client === undefined) res.writeHead(503, headers).end()
    else res.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify(client))
  } finally {
    res.removeListener('close', abandon)
  }
}
