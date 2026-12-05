/**
 * Wire-error translation for management and listing methods: capability
 * rejections must reach clients with their stable code in `details.code`, the
 * field RemoteDesktopBody branches on.
 */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { RemoteDesktopError } from '@deepseek-ai/dsh-remote-desktop'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteDesktopController } from '../src/index.ts'
import type { GatewayPrincipalClaims } from '@deepseek-ai/dsh-gateway-runtime'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())) })
const signal = (): AbortSignal => new AbortController().signal

function agent(ctx: Context): Agent {
  return { id: 'session' as SessionId, ctx } as Agent
}

/**
 * Controller over a capability that rejects every call with the given error.
 * Standalone mode (no `executionAuthorityRequired`) resolves the local
 * administrator actor, so method calls reach the mocked capability directly.
 */
function fixture(capability: Record<string, unknown>) {
  const ctx = new Context()
  roots.push(ctx)
  ctx.provide('remoteDesktop', capability as never)
  return { ctx, controller: new RemoteDesktopController(ctx) }
}

async function wireCode(call: Promise<unknown>): Promise<string | undefined> {
  const failure = await call.then(
    () => { throw new Error('call unexpectedly succeeded') },
    (error: unknown) => remoteErrorOf(error),
  )
  expect(failure?.code).toBe('remote-desktop/failure')
  return (failure?.details as { code?: string }).code
}

describe('RemoteDesktopController error translation', () => {
  const capabilityError = new RemoteDesktopError('grant row is gone', 'REMOTE_DESKTOP_GRANT_NOT_FOUND')

  it('detaches an attachment that finishes after its caller cancels', async () => {
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const detach = vi.fn(async () => {})
    const abort = new AbortController()
    const attach = vi.fn(async (_request, signal: AbortSignal) => {
      expect(signal).toBe(abort.signal)
      started.resolve(undefined)
      await release.promise
      return { detach }
    })
    const h = fixture({ attach })
    const result = h.controller.attach(agent(h.ctx), { nodeId: 'fixture', level: 'view' }, abort.signal)
    const refusal = expect(result).rejects.toThrow('caller left')
    await started.promise
    abort.abort(new Error('caller left'))
    release.resolve(undefined)
    await refusal
    expect(detach).toHaveBeenCalledOnce()
  })

  it('translates listGrants capability rejections into the wire failure code', async () => {
    const h = fixture({ listGrants: async () => { throw capabilityError } })
    expect(await wireCode(h.controller.listGrants(agent(h.ctx), {}, signal()))).toBe('REMOTE_DESKTOP_GRANT_NOT_FOUND')
  })

  it('translates grant capability rejections into the wire failure code', async () => {
    const h = fixture({ grant: async () => { throw capabilityError } })
    const request = {
      target: { nodeId: 'n1' }, principal: 'alice', level: 'view' as const,
      scope: { kind: 'machine' as const }, recording: false,
    }
    expect(await wireCode(h.controller.grant(agent(h.ctx), request, signal()))).toBe('REMOTE_DESKTOP_GRANT_NOT_FOUND')
  })

  it('translates setLevel capability rejections into the wire failure code', async () => {
    const h = fixture({ setLevel: async () => { throw capabilityError } })
    expect(await wireCode(h.controller.setLevel(agent(h.ctx), { grantId: 'g1', level: 'control' }, signal()))).toBe('REMOTE_DESKTOP_GRANT_NOT_FOUND')
  })

  it('translates revoke capability rejections into the wire failure code', async () => {
    const h = fixture({ revoke: async () => { throw capabilityError } })
    expect(await wireCode(h.controller.revoke(agent(h.ctx), { grantId: 'g1' }, signal()))).toBe('REMOTE_DESKTOP_GRANT_NOT_FOUND')
  })
})

describe('RemoteDesktopController without a desktop provider', () => {
  function withoutProvider(role?: 'user' | 'admin') {
    const ctx = new Context()
    roots.push(ctx)
    const claims: GatewayPrincipalClaims = {
      version: 1, issuer: 'harness-gateway', audience: 'dsh-runtime', organization: 'org',
      user: { id: 1, username: 'alice', displayName: 'Alice', role: role ?? 'user' },
      scope: { kind: 'personal' }, runtime: { kind: 'user', id: 1, generation: 1 },
      issuedAt: Date.now(), expiresAt: Date.now() + 60_000, nonce: 'n',
    }
    ctx.provide('executionAuthorityRequired', true as never)
    ctx.provide('gatewayRuntime', { interactive: () => role === undefined ? undefined : { assertion: 'a', claims } } as never)
    return { ctx, controller: new RemoteDesktopController(ctx) }
  }

  it('keeps anonymous requests forbidden before reporting availability', async () => {
    const h = withoutProvider(), a = agent(h.ctx)
    await expect(h.controller.listGrants(a, {}, signal())).rejects.toMatchObject({ code: 'remote-desktop/forbidden' })
    await expect(h.controller.status(a, { nodeId: 'n1' }, signal())).rejects.toMatchObject({ code: 'remote-desktop/forbidden' })
  })

  it('returns no attachable targets and the existing unavailable code to authenticated callers', async () => {
    const h = withoutProvider('user'), a = agent(h.ctx), target = { nodeId: 'n1', level: 'view' as const }
    expect(await h.controller.listGrants(a, { attachable: true }, signal())).toEqual([])
    for (const result of [
      h.controller.status(a, target, signal()), h.controller.confirm(a, target, signal()), h.controller.attach(a, target, signal()),
    ]) {
      await expect(result).rejects.toMatchObject({ code: 'remote-desktop/unavailable' })
    }
    await expect(h.controller.revoke(a, { grantId: 'old' }, signal())).rejects.toMatchObject({ code: 'remote-desktop/forbidden' })
  })

  it('reports unavailable for administrator mutations without granting a fallback provider', async () => {
    const h = withoutProvider('admin')
    await expect(h.controller.revoke(agent(h.ctx), { grantId: 'old' }, signal())).rejects.toMatchObject({ code: 'remote-desktop/unavailable' })
    expect(h.ctx.get('remoteDesktop')).toBeUndefined()
  })
})
