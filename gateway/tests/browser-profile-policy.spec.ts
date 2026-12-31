import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BLOCKED_AGENT_CDP_METHODS,
  DEFAULT_SENSITIVE_URL_DENYLIST,
  evaluateAgentCdpCommand,
  evaluateBrowserUrlPolicy,
  validateHostProfileMountPath,
  type BrowserUrlPolicy,
} from '../src/browser-profile-policy.ts'
import { detectHostProfileLock } from '../src/browser-profile-daemon.ts'

describe('browser-profile-policy', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const defaultPolicy: BrowserUrlPolicy = {
    disableDevtools: true,
    urlPolicyMode: 'denylist',
    allowedDomains: [],
    deniedUrlPatterns: DEFAULT_SENSITIVE_URL_DENYLIST,
  }

  it('blocks DevTools, chrome password pages, local file schemes, and default sensitive URLs in normal mode', () => {
    const blockedUrls = [
      'devtools://devtools/bundled/inspector.html',
      'chrome://settings/passwords',
      'chrome://password-manager/passwords',
      'chrome://extensions',
      'file:///etc/passwd',
      'view-source:https://mail.google.com',
      'https://myaccount.google.com/security',
      'https://myaccount.google.com/signinoptions/password',
      'https://passwords.google.com/options',
    ]
    for (const url of blockedUrls) {
      const verdict = evaluateBrowserUrlPolicy(url, defaultPolicy, 'normal')
      expect(verdict.allowed, `expected ${url} to be blocked`).toBe(false)
    }

    expect(evaluateBrowserUrlPolicy('https://mail.google.com/mail/u/0/', defaultPolicy, 'normal').allowed).toBe(true)
    expect(evaluateBrowserUrlPolicy('about:blank', defaultPolicy, 'normal').allowed).toBe(true)
  })

  it('allows admin_maintenance mode to visit login/security pages while still blocking local/devtools schemes', () => {
    expect(evaluateBrowserUrlPolicy('https://myaccount.google.com/security', defaultPolicy, 'admin_maintenance').allowed).toBe(true)
    expect(evaluateBrowserUrlPolicy('https://accounts.google.com/signin/v2', defaultPolicy, 'admin_maintenance').allowed).toBe(true)
    expect(evaluateBrowserUrlPolicy('devtools://devtools/bundled/inspector.html', defaultPolicy, 'admin_maintenance').allowed).toBe(false)
    expect(evaluateBrowserUrlPolicy('file:///etc/hosts', defaultPolicy, 'admin_maintenance').allowed).toBe(false)
    expect(evaluateBrowserUrlPolicy('chrome://settings/passwords', defaultPolicy, 'admin_maintenance').allowed).toBe(false)
  })

  it('enforces strict domain allowlist mode with subdomain matching', () => {
    const allowlistPolicy: BrowserUrlPolicy = {
      disableDevtools: true,
      urlPolicyMode: 'allowlist',
      allowedDomains: ['docs.google.com', '*.stripe.com'],
      deniedUrlPatterns: DEFAULT_SENSITIVE_URL_DENYLIST,
    }
    expect(evaluateBrowserUrlPolicy('https://docs.google.com/document/d/123', allowlistPolicy).allowed).toBe(true)
    expect(evaluateBrowserUrlPolicy('https://dashboard.stripe.com/payments', allowlistPolicy).allowed).toBe(true)
    expect(evaluateBrowserUrlPolicy('https://stripe.com/', allowlistPolicy).allowed).toBe(true)
    expect(evaluateBrowserUrlPolicy('https://evil-stripe.com/', allowlistPolicy).allowed).toBe(false)
    expect(evaluateBrowserUrlPolicy('https://mail.google.com/', allowlistPolicy).allowed).toBe(false)
  })

  it('hard-blocks cookie exfiltration and sensitive navigations on the Agent Filtered CDP Proxy', () => {
    for (const method of ['Network.getAllCookies', 'Network.getCookies', 'Storage.getCookies', 'Network.setCookie', 'Target.createBrowserContext']) {
      expect(BLOCKED_AGENT_CDP_METHODS.has(method)).toBe(true)
      const verdict = evaluateAgentCdpCommand(method, {}, defaultPolicy)
      expect(verdict.allowed).toBe(false)
      if (!verdict.allowed) expect(verdict.code).toBe('cdp-method-blocked')
    }

    const blockedNav = evaluateAgentCdpCommand('Page.navigate', { url: 'https://myaccount.google.com/security' }, defaultPolicy)
    expect(blockedNav.allowed).toBe(false)
    if (!blockedNav.allowed) expect(blockedNav.code).toBe('navigation-blocked')

    expect(evaluateAgentCdpCommand('Page.navigate', { url: 'https://docs.google.com/' }, defaultPolicy).allowed).toBe(true)
    expect(evaluateAgentCdpCommand('Page.captureScreenshot', { format: 'png' }, defaultPolicy).allowed).toBe(true)
  })

  it('validates host Chrome profile mount paths against allowed roots, forbidden roots, and symlink escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-host-mount-'))
    tempDirs.push(root)

    const allowedRoot = join(root, 'chrome-profiles')
    const validProfile = join(allowedRoot, 'google-ops')
    const forbiddenRoot = join(root, 'gateway-state')
    const outsideDir = join(root, 'outside')
    mkdirSync(validProfile, { recursive: true })
    mkdirSync(forbiddenRoot, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const ok = validateHostProfileMountPath(validProfile, 'Profile 1', [allowedRoot], [forbiddenRoot])
    expect(ok.profileDirectory).toBe('Profile 1')

    expect(() => validateHostProfileMountPath(validProfile, undefined, [], [forbiddenRoot])).toThrow(/disabled/iu)
    expect(() => validateHostProfileMountPath('relative/path', undefined, [allowedRoot], [forbiddenRoot])).toThrow(/absolute/iu)
    expect(() => validateHostProfileMountPath(outsideDir, undefined, [allowedRoot], [forbiddenRoot])).toThrow(/strict subdirectory/iu)
    expect(() => validateHostProfileMountPath(allowedRoot, undefined, [allowedRoot], [forbiddenRoot])).toThrow(/strict subdirectory/iu)
    expect(() => validateHostProfileMountPath(validProfile, '../escape', [allowedRoot], [forbiddenRoot])).toThrow(/Invalid Chrome profile directory/iu)

    const nestedForbidden = join(allowedRoot, 'forbidden-sub')
    mkdirSync(nestedForbidden, { recursive: true })
    expect(() => validateHostProfileMountPath(nestedForbidden, undefined, [allowedRoot], [nestedForbidden])).toThrow(/must not overlap/iu)

    const defaultMacChrome = join(allowedRoot, 'Library', 'Application Support', 'Google', 'Chrome')
    mkdirSync(defaultMacChrome, { recursive: true })
    expect(() => validateHostProfileMountPath(defaultMacChrome, undefined, [allowedRoot], [forbiddenRoot])).toThrow(/default OS Chrome/iu)

    if (process.platform !== 'win32') {
      const escapeLink = join(allowedRoot, 'escape-link')
      symlinkSync(outsideDir, escapeLink)
      expect(() => validateHostProfileMountPath(escapeLink, undefined, [allowedRoot], [forbiddenRoot])).toThrow(/strict subdirectory/iu)
    }
  })

  it('detects active host Chrome profile locks while ignoring stale locks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-chrome-lock-'))
    tempDirs.push(dir)

    expect(detectHostProfileLock(dir)).toEqual({ locked: false })

    if (process.platform !== 'win32') {
      symlinkSync(`localhost-${process.pid}`, join(dir, 'SingletonLock'))
      expect(detectHostProfileLock(dir).locked).toBe(true)
    } else {
      writeFileSync(join(dir, 'lockfile'), 'locked', 'utf8')
      expect(detectHostProfileLock(dir).locked).toBe(true)
    }
  })
})
