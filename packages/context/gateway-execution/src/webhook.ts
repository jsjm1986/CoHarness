/** Loopback-only managed webhook dispatch: a Gateway-verified delivery becomes one Session. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-collaboration'
import type { ConnectionHttpHandler } from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { GATEWAY_WEBHOOK_DISPATCH_PATH, type GatewayRequestPrincipal, type GatewayRuntime } from '@deepseek-ai/dsh-gateway-runtime'
import { createWebhookSession, WebhookPresetError, WebhookRuntime, WebhookDeliveryId, WebhookRuleId, WebhookSourceId, type VerifiedWebhookDelivery } from '@deepseek-ai/dsh-webhook'
import { isJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'

const DISPATCH_BODY_LIMIT = 1_048_576

const dispatchBody = z.object({
  ruleId: z.string().min(1).max(256),
  delivery: z.object({
    kind: z.string().min(1).max(64),
    source: z.string().min(1).max(128),
    deliveryId: z.string().min(1).max(256),
    event: z.unknown(),
    receivedAt: z.number().int().min(0),
  }).strict(),
  request: z.object({
    workspacePath: z.string().min(1).max(1024),
    title: z.string().min(1).max(512),
    prompt: z.string().min(1).max(65_536),
    agentPreset: z.string().min(1).max(128),
    permissionPreset: z.string().min(1).max(128),
    projectVisibility: z.enum(['project', 'private']).default('project'),
    model: z.object({
      provider: z.string().min(1).max(128),
      model: z.string().min(1).max(256),
      maxTokens: z.number().int().positive().optional(),
    }).strict().optional(),
  }).strict(),
}).strict()

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

class DispatchBodyTooLargeError extends Error {}
type WebhookAdmission = (principal: GatewayRequestPrincipal, operation: () => Promise<SessionId>) => Promise<SessionId>

async function readBody(req: IncomingMessage, limit: number, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const chunks: Buffer[] = []
  let bytes = 0
  const abort = (): void => { req.destroy() }
  signal.addEventListener('abort', abort, { once: true })
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      bytes += chunk.byteLength
      if (bytes > limit) throw new DispatchBodyTooLargeError('dispatch body too large')
      chunks.push(chunk)
    }
    signal.throwIfAborted()
    return Buffer.concat(chunks, bytes).toString('utf8')
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/**
 * Register the managed dispatch route; only `webhook-dispatch` principals reach
 * the handler, and the runtime admission authority stamps the Session. Project
 * dispatch requires collaboration; personal dispatch has no such dependency.
 * @param ctx - runtime context carrying gatewayRuntime and the webhook services.
 * @param signal - owning plugin lifetime; disposal aborts in-flight admission.
 * @param admit - owns execution attestation for this dispatch's creation only.
 */
export function registerWebhookDispatch(ctx: Context, signal: AbortSignal, admit: WebhookAdmission = (_principal, next) => next()): void {
  ctx.inject(WebhookRuntime.inject, (scope) => { registerRoute(scope, signal, admit) })
}

function registerRoute(ctx: Context, ownerSignal: AbortSignal, admit: WebhookAdmission): void {
  const connection = ctx.get('connection') as {
    http?: { handlePrefix?: (path: string, handler: ConnectionHttpHandler, options: { authority: 'loopback' }) => () => Promise<void> }
  } | undefined
  const runtime = ctx.get('gatewayRuntime') as Pick<GatewayRuntime, 'current'> | undefined
  const http = connection?.http
  const handlePrefix = http?.handlePrefix
  if (http === undefined || handlePrefix === undefined || runtime === undefined) return
  const lifetime = new AbortController()
  const routeSignal = AbortSignal.any([ownerSignal, lifetime.signal])
  const pending = new Set<Promise<void>>()
  const dispatch = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let CollaborationFailure: typeof import('@deepseek-ai/dsh-collaboration').CollaborationError | undefined
    const peer = new AbortController()
    const signal = AbortSignal.any([routeSignal, peer.signal])
    const disconnected = (): void => { peer.abort(new Error('Webhook dispatcher disconnected')) }
    res.once('close', disconnected)
    try {
      signal.throwIfAborted()
      const principal = runtime.current()
      if (req.method !== 'POST' || principal === undefined || principal.claims.purpose !== 'webhook-dispatch'
        || principal.claims.expiresAt <= Date.now()) {
        send(res, 403, { error: 'webhook-dispatch-required' })
        return
      }
      const raw = await readBody(req, DISPATCH_BODY_LIMIT, signal)
      let parsedBody: z.infer<typeof dispatchBody>
      try {
        const parsed = dispatchBody.safeParse(JSON.parse(raw))
        if (!parsed.success) throw new Error('invalid dispatch body')
        parsedBody = parsed.data
      } catch {
        send(res, 400, { error: 'invalid-dispatch' })
        return
      }
      if (!isJsonValue(parsedBody.delivery.event)) { send(res, 400, { error: 'invalid-dispatch' }); return }
      const event = parsedBody.delivery.event as JsonValue
      const delivery: VerifiedWebhookDelivery = {
        kind: parsedBody.delivery.kind,
        source: WebhookSourceId(parsedBody.delivery.source),
        deliveryId: WebhookDeliveryId(parsedBody.delivery.deliveryId),
        event,
        receivedAt: parsedBody.delivery.receivedAt,
      }
      const { model, projectVisibility, ...request } = parsedBody.request
      const create = () => createWebhookSession(ctx, delivery,
        WebhookRuleId(parsedBody.ruleId),
        {
          ...request,
          ...(model === undefined ? {} : {
            model: { provider: model.provider, model: model.model,
              ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }) },
          }),
        }, signal)
      const collaboration = ctx.get('collaboration')
      let sessionId: SessionId
      if (principal.claims.scope.kind === 'project') {
        if (collaboration === undefined) throw new Error('Project webhook dispatch requires collaboration')
        CollaborationFailure = (await import('@deepseek-ai/dsh-collaboration')).CollaborationError
        sessionId = await admit(principal, () => collaboration.withSessionCreation({ visibility: projectVisibility }, create))
      } else {
        sessionId = await admit(principal, create)
      }
      send(res, 200, { sessionId })
    } catch (error: unknown) {
      if (res.writableEnded || res.destroyed) return
      if (error instanceof DispatchBodyTooLargeError) {
        res.writeHead(413, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' })
        res.end('{"error":"dispatch-body-too-large"}')
        return
      }
      const status = error instanceof TypeError || error instanceof WebhookPresetError ? 400
        : CollaborationFailure !== undefined && error instanceof CollaborationFailure && error.code !== 'gateway-unavailable' ? 403 : 502
      send(res, status, {
        error: error instanceof WebhookPresetError ? 'preset-invalid'
          : status === 400 ? 'invalid-dispatch' : 'dispatch-failed',
      })
      ctx.logger.warn('webhook dispatch failed', { error: error instanceof Error ? error.message : String(error) })
    } finally {
      res.off('close', disconnected)
    }
  }
  ctx.effect(function* () {
    yield handlePrefix.call(http, GATEWAY_WEBHOOK_DISPATCH_PATH, (req, res) => {
      if (routeSignal.aborted) {
        send(res, 503, { error: 'dispatch-unavailable' })
        return
      }
      const operation = dispatch(req, res).finally(() => { pending.delete(operation) })
      pending.add(operation)
      return operation
    }, { authority: 'loopback' })
    yield ctx.effect(() => async () => {
      lifetime.abort(new Error('Webhook Session services disposed'))
      await Promise.allSettled(pending)
    }, 'gateway-execution: drain webhook dispatch')
  }, 'gateway-execution: webhook dispatch route')
}
