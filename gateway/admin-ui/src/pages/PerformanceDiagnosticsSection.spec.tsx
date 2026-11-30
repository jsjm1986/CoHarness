/** On-demand Gateway performance diagnostics panel: zero mount overhead, live metrics, and abort hygiene. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as perfApi from '../performance-api.ts'
import { PerformanceDiagnosticsSection } from './PerformanceDiagnosticsSection.tsx'

vi.mock('../performance-api.ts', () => ({
  getPerformanceDiagnostics: vi.fn(),
}))

const sampleSnapshot: perfApi.PerformanceDiagnosticsSnapshot = {
  schemaVersion: 1,
  enabled: true,
  disposed: false,
  measurement: { kind: 'cumulative', startedAtUnixMs: 1_700_000_000_000, endedAtUnixMs: 1_700_000_365_000, elapsedMs: 365_000 },
  requests: {
    started: 120, completed: 120, inflight: 0, peakInflight: 6, errors: 1, clientErrors: 2, aborted: 0,
    durationMs: { count: 120, sumMs: 2400, maxMs: 95, p50Ms: 12, p95Ms: 42, p99Ms: 80 },
  },
  operationClasses: {
    http: {
      started: 100, completed: 100, inflight: 2, peakInflight: 5, errors: 1, clientErrors: 2, aborted: 0,
      durationMs: { count: 100, sumMs: 1800, maxMs: 95, p50Ms: 10, p95Ms: 38, p99Ms: 75 },
    },
    websocket: {
      started: 10, completed: 8, inflight: 2, peakInflight: 3, errors: 0, clientErrors: 0, aborted: 0,
      durationMs: { count: 8, sumMs: 400, maxMs: 80, p50Ms: 40, p95Ms: 70, p99Ms: 80 },
    },
    internal: {
      started: 10, completed: 10, inflight: 0, peakInflight: 2, errors: 0, clientErrors: 0, aborted: 0,
      durationMs: { count: 10, sumMs: 100, maxMs: 20, p50Ms: 8, p95Ms: 18, p99Ms: 20 },
    },
  },
  readySession: {
    forwarded: { ready: 45, delegated: 5, fallbackNotRetained: 2, refused: 0 },
    ordinary: { ready: 30, delegated: 0, fallbackNotRetained: 1, refused: 0 },
  },
  eventLoop: { samples: 200, meanMs: 1.2, maxMs: 12, p50Ms: 1.0, p95Ms: 3.4, p99Ms: 8.5, utilization: 0.082 },
  memory: { rss: 96 * 1024 * 1024, heapUsed: 48 * 1024 * 1024, heapTotal: 64 * 1024 * 1024 },
  gatewayVolume: { availableBytes: 128 * 1024 * 1024, capacityBytes: 2048 * 1024 * 1024 },
  clockOffset: { minimumMs: -11000, maximumMs: -9000 },
  browser: { pageMount: { count: 2, sumMs: 139, maxMs: 102, p50Ms: 50, p95Ms: 200, p99Ms: 200 } },
  databasePool: {
    maximum: 20, total: 8, idle: 6, waiting: 1, admission: { pending: 3, maxPending: 30, rejected: 9 },
    sessionAdmission: { maximum: 4, total: 2, idle: 1, waiting: 0, admission: { pending: 1, maxPending: 256, rejected: 2 } },
  },
  nodeForwarding: {
    httpTotal: 50, upgradeTotal: 4, accessSyncCalls: 12, accessSyncSkipped: 38,
    preparedReadEligible: 20, preparedReadHit: 18, preparedReadFallback: 2,
    pool: { reused: 46, opened: 4, queued: 1, active: 2, idle: 4, waiting: 0, closedIdleEntries: 1 },
  },
  runtimeAssets: {
    remoteCacheHits: 19, remoteCacheMisses: 1, remoteCacheEntries: 4, remoteCacheBytes: 2 * 1024 * 1024,
  },
}

describe('PerformanceDiagnosticsSection', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('localStorage', { getItem: () => 'zh' })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('starts collapsed without issuing any network request until expanded', async () => {
    vi.mocked(perfApi.getPerformanceDiagnostics).mockResolvedValue(sampleSnapshot)
    render(<PerformanceDiagnosticsSection />)
    expect(perfApi.getPerformanceDiagnostics).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '展开诊断' }))
    expect(await screen.findByText('92.0%')).toBeTruthy()
    expect(screen.getByText('95.0%')).toBeTruthy()
    expect(screen.getByText('38 ms')).toBeTruthy()
    expect(screen.getByText('连接上限 20')).toBeTruthy()
    expect(screen.getByText('网关所在磁盘可用空间')).toBeTruthy()
    expect(screen.getByText('128.0 MiB')).toBeTruthy()
    expect(screen.getByText('总容量 2048.0 MiB')).toBeTruthy()
    expect(screen.getByText('−10.00 s')).toBeTruthy()
    expect(screen.getByText('测量范围 −11.00 s 至 −9.00 s')).toBeTruthy()
    expect(screen.getByText('2 笔浏览器样本')).toBeTruthy()
    expect(screen.getByText('活跃 2 · 空闲 6 · 等待连接 1')).toBeTruthy()
    expect(screen.getByText('等待取用 3 / 30 · 累计拒绝 9')).toBeTruthy()
    expect(screen.getByText('PostgreSQL 独立准入池')).toBeTruthy()
    expect(screen.getByText('连接上限 4')).toBeTruthy()
    expect(screen.getByText('等待取用 1 / 256 · 累计拒绝 2')).toBeTruthy()
    expect(perfApi.getPerformanceDiagnostics).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '刷新诊断' }))
    expect(perfApi.getPerformanceDiagnostics).toHaveBeenCalledTimes(2)
  })

  it('reports unavailable volume space alongside the other diagnostics', async () => {
    vi.mocked(perfApi.getPerformanceDiagnostics).mockResolvedValue({ ...sampleSnapshot, gatewayVolume: null })
    render(<PerformanceDiagnosticsSection />)
    fireEvent.click(screen.getByRole('button', { name: '展开诊断' }))
    expect(await screen.findByText('无法读取')).toBeTruthy()
    expect(screen.getByText('连接上限 20')).toBeTruthy()
  })

  it('renders error notice on failure and aborts an in-flight read on unmount', async () => {
    const pending = Promise.withResolvers<perfApi.PerformanceDiagnosticsSnapshot>()
    vi.mocked(perfApi.getPerformanceDiagnostics).mockReturnValueOnce(pending.promise)
    const view = render(<PerformanceDiagnosticsSection />)
    fireEvent.click(screen.getByRole('button', { name: '展开诊断' }))
    const signal = vi.mocked(perfApi.getPerformanceDiagnostics).mock.calls[0]![0]!
    expect(signal.aborted).toBe(false)
    view.unmount()
    expect(signal.aborted).toBe(true)

    vi.mocked(perfApi.getPerformanceDiagnostics).mockRejectedValueOnce(new Error('HTTP 503'))
    render(<PerformanceDiagnosticsSection />)
    fireEvent.click(screen.getByRole('button', { name: '展开诊断' }))
    expect((await screen.findByRole('alert')).textContent).toContain('HTTP 503')
  })
})
