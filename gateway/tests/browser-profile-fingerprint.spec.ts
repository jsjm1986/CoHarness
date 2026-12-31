import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  browserFingerprintSchema,
  fingerprintCollisionKey,
  generateUniqueFingerprint,
  mergeFingerprintUpdate,
  readFingerprintManifest,
  sanitizeProxyForDisplay,
  toPlaintextFingerprintView,
  writeFingerprintManifest,
  type BrowserFingerprintConfig,
} from '../src/browser-profile-fingerprint.ts'

describe('browser-profile-fingerprint', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('generates OS-coherent, non-colliding plaintext fingerprints across multiple accounts on the same node', () => {
    const existing: BrowserFingerprintConfig[] = []
    const collisionKeys = new Set<string>()
    const seeds = new Set<string>()

    for (let i = 0; i < 12; i += 1) {
      const fp = generateUniqueFingerprint({
        existing,
        hostPlatform: 'macOS',
        hostArch: 'arm',
        now: new Date(Date.UTC(2026, 11, 26, 10, i, 0)),
      })
      expect(browserFingerprintSchema.safeParse(fp).success).toBe(true)
      expect(fp.platform).toBe('macOS')
      expect(fp.platformString).toBe('MacIntel')
      expect(fp.secChUaPlatform).toBe('"macOS"')
      expect(fp.secChUaArch).toBe('arm')
      expect(fp.userAgent).toContain(`Chrome/${fp.chromeMajorVersion}.0.0.0`)
      expect(fp.secChUa).toContain(`v="${fp.chromeMajorVersion}"`)
      expect(fp.acceptLanguage.startsWith(fp.locale)).toBe(true)
      expect(fp.screen.width).toBeGreaterThanOrEqual(fp.viewport.width)
      expect(fp.screen.height).toBeGreaterThanOrEqual(fp.viewport.height)

      const key = fingerprintCollisionKey(fp)
      expect(collisionKeys.has(key)).toBe(false)
      expect(seeds.has(fp.seed)).toBe(false)
      collisionKeys.add(key)
      seeds.add(fp.seed)
      existing.push(fp)
    }
  })

  it('preserves fixed seed and untouched fields when explicitly updating a fingerprint', () => {
    const initial = generateUniqueFingerprint({
      existing: [],
      hostPlatform: 'Linux',
      hostArch: 'x86',
      overrides: {
        locale: 'en-US',
        timezoneId: 'America/New_York',
        hardwareConcurrency: 8,
        deviceMemory: 8,
      },
    })
    const updated = mergeFingerprintUpdate(initial, {
      timezoneId: 'Asia/Tokyo',
      proxyServer: 'http://ops:topsecret@proxy.internal.example:8080',
      webrtcPolicy: 'disable_non_proxied_udp',
    })

    expect(updated.seed).toBe(initial.seed)
    expect(updated.platform).toBe(initial.platform)
    expect(updated.userAgent).toBe(initial.userAgent)
    expect(updated.locale).toBe('en-US')
    expect(updated.hardwareConcurrency).toBe(8)
    expect(updated.deviceMemory).toBe(8)
    expect(updated.timezoneId).toBe('Asia/Tokyo')
    expect(updated.webrtcPolicy).toBe('disable_non_proxied_udp')
    expect(updated.proxyServer).toBe('http://ops:topsecret@proxy.internal.example:8080')
  })

  it('exposes every fingerprint parameter verbatim in plaintext while stripping proxy credentials', () => {
    const fp = generateUniqueFingerprint({
      existing: [],
      hostPlatform: 'Windows',
      hostArch: 'x86',
      overrides: {
        proxyServer: 'socks5://alice:super-secret-pass@10.20.30.40:1080',
      },
    })
    const view = toPlaintextFingerprintView(fp)

    expect(view.userAgent).toBe(fp.userAgent)
    expect(view.secChUa).toBe(fp.secChUa)
    expect(view.platform).toBe('Windows')
    expect(view.platformString).toBe('Win32')
    expect(view.locale).toBe(fp.locale)
    expect(view.timezoneId).toBe(fp.timezoneId)
    expect(view.viewport).toEqual(fp.viewport)
    expect(view.screen).toEqual(fp.screen)
    expect(view.hardwareConcurrency).toBe(fp.hardwareConcurrency)
    expect(view.deviceMemory).toBe(fp.deviceMemory)
    expect(view.webrtcPolicy).toBe(fp.webrtcPolicy)
    expect(view.seed).toBe(fp.seed)
    expect(view.collisionKey).toBe(fingerprintCollisionKey(fp))
    expect(view.proxyServer).toBe('socks5://10.20.30.40:1080')
    expect(view.proxyServer).not.toContain('super-secret-pass')
    expect(sanitizeProxyForDisplay('http://10.0.0.1:8080')).toBe('http://10.0.0.1:8080')
  })

  it('persists and reloads fingerprint.json cleanly on disk without drift', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-fp-manifest-'))
    tempDirs.push(dir)

    const fp = generateUniqueFingerprint({ existing: [], hostPlatform: 'macOS', hostArch: 'arm' })
    writeFingerprintManifest(dir, fp)
    const reloaded = readFingerprintManifest(dir)

    expect(reloaded).toEqual(fp)
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'fingerprint.json')).mode & 0o777).toBe(0o600)
    }
  })

  it('rejects invalid timezones and unsupported proxy protocols', () => {
    expect(() => generateUniqueFingerprint({
      existing: [],
      overrides: { timezoneId: 'Mars/Olympus_Mons' },
    })).toThrow()
    expect(() => generateUniqueFingerprint({
      existing: [],
      overrides: { proxyServer: 'ftp://evil.example:21' },
    })).toThrow()
  })
})
