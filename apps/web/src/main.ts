/**
 * Thin web entry: start the authenticated remote bootstrap request immediately
 * while downloading the main shell chunk in parallel.
 */
import type { EarlyRemoteFetch } from '@deepseek-ai/dsh-client-web/boot'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const SCOPE = /^(?:personal|project:[1-9][0-9]*)$/u

function startEarlyBootstrap(): EarlyRemoteFetch | undefined {
  const marker = document.getElementById('dsh-runtime-bootstrap')
  if (marker === null) return undefined
  let value: unknown
  try {
    value = JSON.parse(marker.textContent)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== 1
    || typeof record.principalId !== 'number' || !Number.isSafeInteger(record.principalId) || record.principalId <= 0
    || typeof record.runtimeId !== 'string' || !UUID.test(record.runtimeId)
    || typeof record.nodeId !== 'string' || !UUID.test(record.nodeId)
    || typeof record.scope !== 'string' || !SCOPE.test(record.scope)) return undefined
  const url = new URL('/', location.origin)
  url.searchParams.set('dshRuntime', record.runtimeId)
  url.searchParams.set('dshNode', record.nodeId)
  url.searchParams.set('dshTarget', record.scope)
  url.searchParams.set('dshBootstrap', '1')
  const controller = new AbortController()
  const response = fetch(url, {
    signal: controller.signal,
    cache: 'no-store',
    redirect: 'error',
    headers: {
      accept: 'application/json',
      'x-dsh-expected-principal-id': String(record.principalId),
      'x-dsh-bootstrap-preload': '1',
    },
  })
  void response.catch(() => { /* Handled when AppWebEntry awaits the bootstrap fetch. */ })
  return {
    url: url.href,
    principalId: record.principalId,
    response,
    abort: (reason?: unknown) => { controller.abort(reason) },
  }
}

const el = document.getElementById('root')
if (el === null) throw new Error('web app: missing #root')
const earlyRemoteFetch = startEarlyBootstrap()
void import('./app.ts').then(({ startWebApp }) => { void startWebApp(el, earlyRemoteFetch).catch(console.error) }, (error: unknown) => {
  earlyRemoteFetch?.abort(error)
  console.error(error)
  el.setAttribute('role', 'alert')
  el.textContent = document.documentElement.lang.startsWith('zh')
    ? '应用加载失败，请重新加载此页面。' : 'The application could not load. Reload this page to try again.'
})
