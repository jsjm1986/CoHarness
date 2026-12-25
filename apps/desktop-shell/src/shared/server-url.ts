/**
 * Server address normalization shared by the shell UI, the main-process
 * registry, and tests. Pure module: no Electron imports.
 */

export type NormalizeResult =
  | { readonly ok: true; readonly origin: string; readonly secure: boolean }
  | { readonly ok: false; readonly error: 'empty' | 'invalid' | 'unsupported-scheme' | 'credentials' }

/**
 * Normalize a user-entered server address to its canonical origin.
 * Accepts bare hosts, host:port, and full URLs with paths (stripped to the
 * origin, so pasting a copied browser URL works). Missing scheme defaults to
 * HTTPS; an explicit http:// entry is preserved and reported as insecure so
 * the caller can warn rather than silently upgrade or reject LAN deployments.
 *
 * @param input - raw user input from the server-entry field.
 * @returns canonical origin plus its transport-security flag, or a rejection reason.
 */
export function normalizeServerUrl(input: string): NormalizeResult {
  const trimmed = input.trim()
  if (trimmed === '') return { ok: false, error: 'empty' }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return { ok: false, error: 'invalid' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'unsupported-scheme' }
  if (url.username !== '' || url.password !== '') return { ok: false, error: 'credentials' }
  if (url.hostname === '') return { ok: false, error: 'invalid' }
  return { ok: true, origin: url.origin, secure: url.protocol === 'https:' }
}
