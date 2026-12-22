import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { GatewayRequestPrincipal } from '@deepseek-ai/dsh-gateway-runtime'
import { CollaborationError } from '@deepseek-ai/dsh-collaboration'
import GatewayCollaboration from '../src/index.ts'

function sharePrincipal(options: {
  scopeKind: 'personal' | 'project'
  mode: 'ro' | 'rw'
  actorUserId?: number
}): GatewayRequestPrincipal {
  return {
    assertion: 'signed.assertion',
    claims: {
      version: 1,
      issuer: 'harness-gateway',
      audience: 'dsh-runtime',
      organization: 'org-1',
      user: { id: 7, username: 'lin', displayName: '林工', role: 'user' },
      scope: options.scopeKind === 'personal'
        ? { kind: 'personal' }
        : { kind: 'project', projectId: 5, projectName: '支付', mode: options.mode },
      runtime: options.scopeKind === 'personal'
        ? { kind: 'user', id: 7, generation: 1 }
        : { kind: 'project', id: 5, generation: 1 },
      issuedAt: Date.now(),
      expiresAt: Date.now() + 30_000,
      nonce: 'n-1',
      share: {
        shareId: 'share-1',
        sessionId: 'sess-alpha',
        mode: options.mode,
        expiresAt: Date.now() + 60_000,
        audience: options.actorUserId === undefined ? 'guest' : 'user',
        actorDisplayName: '外部协作者',
        ...(options.actorUserId === undefined ? {} : { actorUserId: options.actorUserId }),
      },
    },
  }
}

describe('GatewayCollaboration share containment', () => {
  it('propagates share claims, queries Gateway readable for personal shares, and blocks creation/ro claims', async () => {
    const ctx = new Context()
    let current = sharePrincipal({ scopeKind: 'personal', mode: 'ro' })
    const request = vi.fn(async (path: string) => {
      if (path === '/internal/runtime/collaboration/readable') {
        return Response.json({ sessionIds: ['sess-alpha'] })
      }
      return Response.json({ claimed: true })
    })
    ctx.provide('gatewayRuntime', {
      identity: { kind: 'user', id: 7, generation: 1 },
      requireCurrent: () => current,
      sessionCreation: () => undefined,
      request,
    } as never)
    const fiber = ctx.plugin(GatewayCollaboration)
    await fiber.await()
    try {
      const roAuthority = ctx.collaboration.capture()
      expect(roAuthority.participant.share).toMatchObject({
        shareId: 'share-1',
        sessionId: SessionId('sess-alpha'),
        mode: 'ro',
      })
      const readable = await roAuthority.readableSessionIds([SessionId('sess-alpha'), SessionId('sess-other')])
      expect([...readable]).toEqual([SessionId('sess-alpha')])
      expect(request).toHaveBeenCalledWith('/internal/runtime/collaboration/readable', expect.anything())

      await expect(roAuthority.claimInteraction(SessionId('sess-alpha'), 'approval', 'ap-1', { decision: 'allow' }))
        .rejects.toThrow(CollaborationError)
      expect(() => ctx.collaboration.withSessionCreation({ visibility: 'project' }, async () => 'nope'))
        .toThrow(CollaborationError)

      current = sharePrincipal({ scopeKind: 'project', mode: 'rw', actorUserId: 9 })
      const rwAuthority = ctx.collaboration.capture()
      expect(rwAuthority.participant.share?.actorUserId).toBe(9)
      await expect(rwAuthority.claimInteraction(SessionId('sess-alpha'), 'approval', 'ap-2', { decision: 'allow' }))
        .resolves.toBe(true)
    } finally {
      await fiber.dispose()
    }
  })
})
