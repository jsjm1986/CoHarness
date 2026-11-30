/** Bounds the clock difference using simultaneous reads against the entry and selected Gateway. */
import { afterEach, expect, it, vi } from 'vitest'
import { bindAdminPath } from './computer-target.ts'
import { getPerformanceDiagnostics } from './performance-api.ts'

const nodeId = 'e8f22355-2355-4546-847f-8ecf801f1708'
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('keeps the serving Gateway snapshot and bounds positive skew using both request intervals', async () => {
  const dispose = bindAdminPath(() => '/admin/computers/' + nodeId + '/deployment')
  const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(105)
    .mockReturnValueOnce(150).mockReturnValueOnce(220)
  const fetch = vi.fn(async (url: string) => Response.json(url.includes('dshNode=')
    ? { enabled: true, gatewayUnixMs: 12_000, gatewayVolume: null }
    : { gatewayUnixMs: 2_000 }))
  vi.stubGlobal('fetch', fetch)
  try {
    const result = await getPerformanceDiagnostics()
    expect(clock).toHaveBeenCalledTimes(4)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/admin/api/performance?dshNode=' + nodeId,
      '/admin/api/performance?clock=1',
    ])
    expect(result).toMatchObject({ enabled: true, gatewayVolume: null, clockOffset: {
      minimumMs: 9_954, maximumMs: 10_121,
    } })
  } finally { dispose() }
})

it('preserves diagnostics from an older Gateway when the clock cannot be compared', async () => {
  const dispose = bindAdminPath(() => '/admin/computers/' + nodeId + '/deployment')
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('dshNode=')
    ? Response.json({ enabled: true })
    : Response.json({ error: 'unavailable' }, { status: 503 })))
  try {
    await expect(getPerformanceDiagnostics()).resolves.toMatchObject({ enabled: true, clockOffset: null })
  } finally { dispose() }
})

it('reads only one snapshot when the Admin page is already at the entry Gateway', async () => {
  const dispose = bindAdminPath(() => '/admin/deployment')
  const fetch = vi.fn(async () => Response.json({ enabled: true }))
  vi.stubGlobal('fetch', fetch)
  try {
    await expect(getPerformanceDiagnostics()).resolves.toEqual({ enabled: true })
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally { dispose() }
})
