import { describe, expect, it } from 'vitest'
import { BrowserLeaseId, BrowserProfileError, BrowserProfileId } from '../src/index.ts'

describe('@deepseek-ai/dsh-browser-profile', () => {
  it('brands profile and lease IDs and constructs typed BrowserProfileError', () => {
    const pid = BrowserProfileId('11111111-1111-4111-8111-111111111111')
    const lid = BrowserLeaseId('22222222-2222-4222-8222-222222222222')
    expect(String(pid)).toBe('11111111-1111-4111-8111-111111111111')
    expect(String(lid)).toBe('22222222-2222-4222-8222-222222222222')

    const err = new BrowserProfileError('denied', 'BROWSER_PROFILE_FORBIDDEN')
    expect(err.name).toBe('BrowserProfileError')
    expect(err.code).toBe('BROWSER_PROFILE_FORBIDDEN')
    expect(err.message).toBe('denied')
  })
})
