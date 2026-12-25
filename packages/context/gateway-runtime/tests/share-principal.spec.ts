import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { verifyGatewayPrincipal, type GatewayRuntimeCredential } from '../src/index.ts'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const RUNTIME_ID = '11111111-1111-4111-8111-111111111111' as NonNullable<GatewayRuntimeCredential['runtime']['runtimeId']>

function makeCredential(kind: 'user' | 'project', id: number): GatewayRuntimeCredential {
  return {
    version: 1,
    gatewayUrl: 'http://127.0.0.1:8787',
    organization: 'org-1',
    runtime: { kind, id, generation: 1, runtimeId: RUNTIME_ID },
    token: 'runtime-token',
    principalPublicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

function signClaims(claims: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64url')
  return `${payload}.${signature}`
}

describe('verifyGatewayPrincipal share claims', () => {
  const now = 1_700_000_000_000

  it('verifies valid personal and project share assertions', () => {
    const projectCred = makeCredential('project', 5)
    const projectToken = signClaims({
      version: 1,
      issuer: 'harness-gateway',
      audience: 'dsh-runtime',
      organization: 'org-1',
      user: { id: 7, username: 'lin', displayName: '林工', role: 'user' },
      scope: { kind: 'project', projectId: 5, projectName: '支付', mode: 'rw', canManage: false },
      runtime: { kind: 'project', id: 5, generation: 1, runtimeId: RUNTIME_ID },
      issuedAt: now,
      expiresAt: now + 30_000,
      nonce: 'n-1',
      share: {
        shareId: 'share-1',
        sessionId: 'sess-1',
        mode: 'rw',
        expiresAt: now + 60_000,
        audience: 'user',
        actorDisplayName: '外部成员',
        actorUserId: 9,
      },
    })
    const verifiedProject = verifyGatewayPrincipal(projectToken, projectCred, publicKey, now + 1_000)
    expect(verifiedProject.share?.shareId).toBe('share-1')
    expect(verifiedProject.share?.actorUserId).toBe(9)

    const personalCred = makeCredential('user', 7)
    const personalToken = signClaims({
      version: 1,
      issuer: 'harness-gateway',
      audience: 'dsh-runtime',
      organization: 'org-1',
      user: { id: 7, username: 'lin', displayName: '林工', role: 'user' },
      scope: { kind: 'personal' },
      runtime: { kind: 'user', id: 7, generation: 1, runtimeId: RUNTIME_ID },
      issuedAt: now,
      expiresAt: now + 30_000,
      nonce: 'n-2',
      share: {
        shareId: 'share-2',
        sessionId: 'sess-2',
        mode: 'ro',
        expiresAt: now + 30_000,
        audience: 'guest',
        actorDisplayName: '访客',
      },
    })
    const verifiedPersonal = verifyGatewayPrincipal(personalToken, personalCred, publicKey, now + 1_000)
    expect(verifiedPersonal.share?.mode).toBe('ro')
  })

  it('rejects malformed or escalated share assertions', () => {
    const projectCred = makeCredential('project', 5)
    const base = {
      version: 1,
      issuer: 'harness-gateway',
      audience: 'dsh-runtime',
      organization: 'org-1',
      user: { id: 7, username: 'lin', displayName: '林工', role: 'admin' },
      scope: { kind: 'project', projectId: 5, projectName: '支付', mode: 'ro', canManage: false },
      runtime: { kind: 'project', id: 5, generation: 1, runtimeId: RUNTIME_ID },
      issuedAt: now,
      expiresAt: now + 30_000,
      nonce: 'n-3',
      share: {
        shareId: 'share-3',
        sessionId: 'sess-3',
        mode: 'ro',
        expiresAt: now + 60_000,
        audience: 'guest',
        actorDisplayName: '访客',
      },
    }

    const cases: Array<Record<string, unknown>> = [
      { ...base, share: 'bad' },
      { ...base, purpose: 'archive-read' },
      { ...base, scope: { ...base.scope, canManage: true } },
      { ...base, scope: { ...base.scope, mode: 'rw' } },
      { ...base, expiresAt: now + 90_000 },
      { ...base, share: { ...base.share, audience: 'invalid' } },
      { ...base, share: { ...base.share, actorUserId: -1 } },
      { ...base, share: { ...base.share, shareId: '' } },
    ]
    for (const bad of cases) {
      expect(() => verifyGatewayPrincipal(signClaims(bad), projectCred, publicKey, now + 1_000)).toThrow(
        'invalid Gateway share assertion',
      )
    }
  })
})
