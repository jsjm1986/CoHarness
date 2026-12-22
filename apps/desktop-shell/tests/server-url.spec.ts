import { describe, expect, it } from 'vitest'
import { normalizeServerUrl } from '../src/shared/server-url.ts'

describe('normalizeServerUrl', () => {
  it('upgrades a bare host to https and strips the path', () => {
    expect(normalizeServerUrl('harness.example.com')).toEqual({ ok: true, origin: 'https://harness.example.com', secure: true })
  })

  it('strips paths, queries, and fragments copied from a browser address bar', () => {
    expect(normalizeServerUrl('https://harness.example.com/login?next=/#x'))
      .toEqual({ ok: true, origin: 'https://harness.example.com', secure: true })
  })

  it('keeps an explicit non-default port', () => {
    expect(normalizeServerUrl('harness.example.com:8899'))
      .toEqual({ ok: true, origin: 'https://harness.example.com:8899', secure: true })
  })

  it('preserves explicit http and reports it as insecure', () => {
    const result = normalizeServerUrl('http://192.168.1.10:8899')
    expect(result).toEqual({ ok: true, origin: 'http://192.168.1.10:8899', secure: false })
  })

  it('normalizes default ports away through URL canonicalization', () => {
    expect(normalizeServerUrl('https://harness.example.com:443'))
      .toEqual({ ok: true, origin: 'https://harness.example.com', secure: true })
    expect(normalizeServerUrl('http://harness.example.com:80'))
      .toEqual({ ok: true, origin: 'http://harness.example.com', secure: false })
  })

  it('trims surrounding whitespace', () => {
    expect(normalizeServerUrl('  harness.example.com  '))
      .toEqual({ ok: true, origin: 'https://harness.example.com', secure: true })
  })

  it('rejects empty input', () => {
    expect(normalizeServerUrl('   ')).toEqual({ ok: false, error: 'empty' })
  })

  it('rejects non-http schemes', () => {
    expect(normalizeServerUrl('ftp://harness.example.com')).toEqual({ ok: false, error: 'unsupported-scheme' })
    expect(normalizeServerUrl('javascript:alert(1)').ok).toBe(false)
  })

  it('rejects embedded credentials', () => {
    expect(normalizeServerUrl('https://user:pass@harness.example.com')).toEqual({ ok: false, error: 'credentials' })
  })

  it('rejects unparseable input', () => {
    const result = normalizeServerUrl('https://exa mple.com')
    expect(result.ok).toBe(false)
  })

  it('accepts internationalized domains through punycode canonicalization', () => {
    const result = normalizeServerUrl('https://例子.com')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.origin).toMatch(/^https:\/\/xn--/u)
  })

  it('accepts ipv6 literals in brackets', () => {
    expect(normalizeServerUrl('http://[::1]:8899'))
      .toEqual({ ok: true, origin: 'http://[::1]:8899', secure: false })
  })
})
