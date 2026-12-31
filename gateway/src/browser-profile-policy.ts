/**
 * Managed browser profile security policy: URL allowlist/denylist evaluation,
 * DevTools & sensitive-scheme blocking, Agent CDP command sanitization, and
 * host Chrome profile mount path validation.
 * @module
 */

import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** URL policy configuration attached to one managed browser profile. */
export interface BrowserUrlPolicy {
  readonly disableDevtools: boolean
  readonly urlPolicyMode: 'denylist' | 'allowlist'
  readonly allowedDomains: readonly string[]
  readonly deniedUrlPatterns: readonly string[]
}

/** Result of evaluating a navigation target against the profile URL policy. */
export type UrlPolicyVerdict =
  | { readonly allowed: true; readonly domain: string | null; readonly path: string }
  | { readonly allowed: false; readonly reason: 'forbidden-scheme' | 'devtools-blocked' | 'denied-pattern' | 'outside-allowlist' | 'invalid-url'; readonly matchedRule?: string; readonly domain: string | null; readonly path: string }

/** Built-in high-risk URL patterns recommended for shared organizational accounts. */
export const DEFAULT_SENSITIVE_URL_DENYLIST: readonly string[] = [
  'myaccount.google.com/security*',
  'myaccount.google.com/signinoptions*',
  'myaccount.google.com/personal-info*',
  'accounts.google.com/SignOutOptions*',
  'passwords.google.com/*',
  'chrome://settings/passwords*',
  'chrome://password-manager*',
  'chrome://inspect*',
]

/** Schemes permanently blocked in managed browser sessions regardless of mode. */
const ALWAYS_BLOCKED_SCHEMES = new Set([
  'file:',
  'devtools:',
  'view-source:',
  'chrome-extension:',
  'chrome-untrusted:',
  'filesystem:',
  'ftp:',
])

/** Benign internal browser URLs permitted during tab creation or blank loads. */
const SAFE_INTERNAL_URLS = new Set([
  'about:blank',
  'chrome://newtab/',
  'chrome://newtab',
])

/** Chrome internal pages permanently blocked even when DevTools is enabled. */
const BLOCKED_CHROME_PREFIXES = [
  'chrome://settings/passwords',
  'chrome://password-manager',
  'chrome://inspect',
  'chrome://chrome-urls',
  'chrome://flags',
  'chrome://extensions',
  'chrome://policy',
]

function domainMatches(hostname: string, rule: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '')
  const pattern = rule.trim().toLowerCase().replace(/\.$/u, '')
  if (!pattern) return false
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2)
    return host === suffix || host.endsWith(`.${suffix}`)
  }
  return host === pattern
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*')
  return new RegExp(`^${escaped}$`, 'iu')
}

function urlMatchesPattern(parsed: URL, rawPattern: string): boolean {
  const trimmed = rawPattern.trim()
  if (!trimmed) return false
  if (trimmed.includes('://')) {
    return wildcardToRegex(trimmed).test(parsed.href)
  }
  const slashIndex = trimmed.indexOf('/')
  const hostRule = slashIndex === -1 ? trimmed : trimmed.slice(0, slashIndex)
  const pathRule = slashIndex === -1 ? '/*' : trimmed.slice(slashIndex)
  if (!domainMatches(parsed.hostname, hostRule)) return false
  const fullPath = `${parsed.pathname}${parsed.search}`
  if (pathRule === '/*') return true
  return wildcardToRegex(pathRule).test(fullPath) || wildcardToRegex(pathRule).test(parsed.pathname)
}

/**
 * Evaluate whether a browser navigation URL is permitted under the profile's
 * security policy and current actor mode.
 * @param rawUrl - requested navigation URL.
 * @param policy - profile URL & DevTools policy.
 * @param mode - `admin_maintenance` bypasses domain allowlist/denylist to complete initial login/2FA while still blocking unsafe local schemes.
 * @returns structured allow or block verdict with normalized domain/path for auditing.
 */
export function evaluateBrowserUrlPolicy(
  rawUrl: string,
  policy: BrowserUrlPolicy,
  mode: 'normal' | 'admin_maintenance' = 'normal',
): UrlPolicyVerdict {
  const trimmed = rawUrl.trim()
  if (SAFE_INTERNAL_URLS.has(trimmed.toLowerCase())) {
    return { allowed: true, domain: null, path: trimmed }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { allowed: false, reason: 'invalid-url', domain: null, path: trimmed.slice(0, 256) }
  }
  const scheme = parsed.protocol.toLowerCase()
  const domain = parsed.hostname ? parsed.hostname.toLowerCase() : null
  const path = `${parsed.pathname}${parsed.search}`.slice(0, 1024)

  if (scheme === 'devtools:' && policy.disableDevtools) {
    return { allowed: false, reason: 'devtools-blocked', matchedRule: 'devtools:*', domain, path }
  }
  if (ALWAYS_BLOCKED_SCHEMES.has(scheme)) {
    return { allowed: false, reason: 'forbidden-scheme', matchedRule: scheme, domain, path }
  }
  if (scheme === 'chrome:') {
    const lowerHref = parsed.href.toLowerCase()
    for (const prefix of BLOCKED_CHROME_PREFIXES) {
      if (lowerHref.startsWith(prefix)) {
        return { allowed: false, reason: 'devtools-blocked', matchedRule: prefix, domain, path }
      }
    }
    return { allowed: false, reason: 'forbidden-scheme', matchedRule: 'chrome:', domain, path }
  }
  if (scheme !== 'http:' && scheme !== 'https:') {
    return { allowed: false, reason: 'forbidden-scheme', matchedRule: scheme, domain, path }
  }

  // Administrator maintenance sessions may visit auth/account pages to perform initial sign-in and 2FA.
  if (mode === 'admin_maintenance') {
    return { allowed: true, domain, path }
  }

  for (const rule of policy.deniedUrlPatterns) {
    if (urlMatchesPattern(parsed, rule)) {
      return { allowed: false, reason: 'denied-pattern', matchedRule: rule, domain, path }
    }
  }

  if (policy.urlPolicyMode === 'allowlist') {
    if (domain === null || !policy.allowedDomains.some(allowed => domainMatches(domain, allowed))) {
      return { allowed: false, reason: 'outside-allowlist', domain, path }
    }
  }

  return { allowed: true, domain, path }
}

/** CDP commands permanently forbidden on the Agent-facing filtered CDP proxy to prevent credential exfiltration. */
export const BLOCKED_AGENT_CDP_METHODS: ReadonlySet<string> = new Set([
  'Network.getAllCookies',
  'Network.getCookies',
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Storage.getCookies',
  'Storage.setCookies',
  'Storage.clearCookies',
  'Storage.getSharedStorageEntries',
  'Browser.getHistories',
  'Browser.setDownloadBehavior',
  'Target.exposeDevToolsProtocol',
  'Target.createBrowserContext',
  'Target.disposeBrowserContext',
  'SystemInfo.getProcessInfo',
  'Fetch.continueWithAuth',
])

/** Result of evaluating one Agent CDP command before forwarding to Chrome. */
export type CdpCommandVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: 'cdp-method-blocked' | 'navigation-blocked'; readonly detail: string }

/**
 * Filter an Agent CDP request before forwarding it to the managed Chrome instance.
 * Blocks cookie/credential exfiltration methods and enforces URL policy on navigation commands.
 * @param method - CDP method name (e.g. `Page.navigate`, `Network.getAllCookies`).
 * @param params - CDP parameter object.
 * @param policy - active profile security policy.
 * @returns whether the command may be forwarded.
 */
export function evaluateAgentCdpCommand(
  method: string,
  params: Record<string, unknown> | undefined,
  policy: BrowserUrlPolicy,
): CdpCommandVerdict {
  if (BLOCKED_AGENT_CDP_METHODS.has(method)) {
    return { allowed: false, code: 'cdp-method-blocked', detail: `CDP method ${method} is disabled for managed browser profiles` }
  }
  if ((method === 'Page.navigate' || method === 'Target.createTarget') && typeof params?.url === 'string') {
    const verdict = evaluateBrowserUrlPolicy(params.url, policy, 'normal')
    if (!verdict.allowed) {
      return {
        allowed: false,
        code: 'navigation-blocked',
        detail: `Navigation blocked by profile policy (${verdict.reason}${verdict.matchedRule ? `: ${verdict.matchedRule}` : ''})`,
      }
    }
  }
  return { allowed: true }
}

function isWithinOrEqual(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function isStrictDescendant(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate)
  return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)
}

function isDefaultOsChromeUserDataDir(canonicalPath: string): boolean {
  const normalized = canonicalPath.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
  return normalized.endsWith('/library/application support/google/chrome')
    || normalized.endsWith('/library/application support/chromium')
    || normalized.endsWith('/library/application support/microsoft edge')
    || normalized.endsWith('/.config/google-chrome')
    || normalized.endsWith('/.config/chromium')
    || normalized.endsWith('/appdata/local/google/chrome/user data')
    || normalized.endsWith('/appdata/local/microsoft/edge/user data')
}

/**
 * Validate an administrator-supplied host Chrome `user-data-dir` mount path.
 * Requires an existing directory strictly inside `allowedRoots`, disjoint from
 * every forbidden Gateway/user/project/release root, and not the OS default
 * personal browser User Data directory (Chrome 136+ blocks remote debugging on
 * the default directory and may reject legacy default-profile cookies).
 * @param rawUserDataDir - candidate absolute directory on the node host.
 * @param profileDirectory - optional Chrome profile subdir name (e.g. `Default`, `Profile 1`).
 * @param allowedRoots - configured `HGW_BROWSER_HOST_MOUNT_ROOTS`.
 * @param forbiddenRoots - Gateway state, user homes, projects, and release directories.
 * @returns canonicalized `{ userDataDir, profileDirectory }`.
 * @throws Error with explicit diagnostic message on any violation.
 */
export function validateHostProfileMountPath(
  rawUserDataDir: string,
  profileDirectory: string | undefined,
  allowedRoots: readonly string[],
  forbiddenRoots: readonly string[],
): { readonly userDataDir: string; readonly profileDirectory: string } {
  if (allowedRoots.length === 0) {
    throw new Error('Host Chrome profile mounting is disabled on this node (HGW_BROWSER_HOST_MOUNT_ROOTS is empty)')
  }
  if (!isAbsolute(rawUserDataDir)) {
    throw new Error('Host Chrome profile path must be an absolute path')
  }
  if (!existsSync(rawUserDataDir)) {
    throw new Error(`Host Chrome profile directory does not exist: ${rawUserDataDir}`)
  }
  const canonical = realpathSync(rawUserDataDir)
  if (isDefaultOsChromeUserDataDir(canonical)) {
    throw new Error(
      'Mounting the default OS Chrome User Data directory is blocked (Chrome 136+ forbids remote debugging on the default directory); '
      + 'mount a dedicated non-default Chrome profile directory or use a Gateway-managed profile and sign in via Maintenance Login',
    )
  }
  const resolvedAllowed = allowedRoots.filter(existsSync).map(root => realpathSync(root))
  if (!resolvedAllowed.some(root => isStrictDescendant(root, canonical))) {
    throw new Error('Host Chrome profile path must be a strict subdirectory inside HGW_BROWSER_HOST_MOUNT_ROOTS')
  }
  const resolvedForbidden = forbiddenRoots.filter(existsSync).map(root => realpathSync(root))
  for (const forbidden of resolvedForbidden) {
    if (isWithinOrEqual(forbidden, canonical) || isWithinOrEqual(canonical, forbidden)) {
      throw new Error('Host Chrome profile path must not overlap Gateway state, user homes, projects, or release directories')
    }
  }
  const cleanProfileDir = (profileDirectory ?? 'Default').trim()
  if (!/^[A-Za-z0-9._ -]{1,128}$/u.test(cleanProfileDir) || cleanProfileDir === '.' || cleanProfileDir === '..') {
    throw new Error('Invalid Chrome profile directory name')
  }
  return { userDataDir: canonical, profileDirectory: cleanProfileDir }
}
