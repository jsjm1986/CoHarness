import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { collaborationCapabilities } from '../src/index.ts'

describe('collaborationCapabilities for shared sessions', () => {
  const base = {
    userId: 7,
    username: 'lin',
    displayName: '林工',
    role: 'admin' as const,
    scope: { kind: 'personal' as const },
  }

  it('restricts read-only shares strictly to read', () => {
    expect(collaborationCapabilities({
      ...base,
      share: {
        shareId: 'share-1',
        sessionId: SessionId('sess-1'),
        mode: 'ro',
        expiresAt: Date.now() + 60_000,
        audience: 'guest',
        actorDisplayName: 'Guest',
      },
    })).toEqual({ actions: ['read'] })
  })

  it('restricts interactive shares to read/write/approve and never manage', () => {
    expect(collaborationCapabilities({
      ...base,
      share: {
        shareId: 'share-2',
        sessionId: SessionId('sess-1'),
        mode: 'rw',
        expiresAt: Date.now() + 60_000,
        audience: 'user',
        actorDisplayName: 'Collaborator',
        actorUserId: 9,
      },
    })).toEqual({ actions: ['read', 'write', 'approve'] })
  })
})
