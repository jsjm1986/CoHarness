import { describe, expect, it, vi } from 'vitest'
import {
  WorkspaceResourceRegistry, WorkspaceResourceError, parseWorkspaceResourceAddress,
  workspaceResourceAddress, workspacePathForResource, workspaceResourceProvider,
} from '../src/client/workspace-resources.ts'
import type { WorkspaceResourceOpenRequest, WorkspaceResourceValue } from '../src/client/workspace-resources.ts'
import { ApiTransportError, type ConnectionRuntimeTarget, type SessionId } from '@deepseek-ai/dsh-client-connection/client'
import { FakeApiClient, err } from './fake-api.client.ts'

const sessionId = 'session-1' as SessionId
const base = { kind: 'base' as const }
function resource(path = 'src/index.ts'): WorkspaceResourceOpenRequest {
  return { runtimeTarget: base, sessionId, path, address: workspaceResourceAddress(sessionId, path) }
}
function value(version = 'v1'): WorkspaceResourceValue {
  return { sessionId, path: 'src/index.ts', type: 'file', bytes: 4, version, changed: false }
}
function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

describe('Workspace resource addresses', () => {
  it('applies the same segment rules to relative and absolute paths including volume roots', () => {
    expect(workspacePathForResource('/', '/')).toBe('.')
    expect(workspacePathForResource('/', '/manual//./intro.txt')).toBe('manual/intro.txt')
    expect(workspacePathForResource('C:/', 'C:/manual/./intro.txt')).toBe('manual/intro.txt')
    expect(workspacePathForResource('//server/share', '//server/share/sub/a')).toBe('sub/a')
    for (const [root, path] of [['/project', '/project/sub/../file'], ['C:/', 'C:/../file'], ['', '/a']] as const) {
      expect(() => workspacePathForResource(root, path)).toThrow()
    }
  })

  it('encodes Unicode, percent signs, Windows separators, and the root', () => {
    const address = workspaceResourceAddress(sessionId, 'src\\中文 100%.ts')
    expect(parseWorkspaceResourceAddress(address)).toEqual({ sessionId, path: 'src/中文 100%.ts' })
    expect(parseWorkspaceResourceAddress(workspaceResourceAddress(sessionId, '.'))).toEqual({ sessionId, path: '.' })
    expect(workspacePathForResource('C:\\project', 'C:\\project\\a.ts')).toBe('a.ts')
    expect(workspacePathForResource(undefined, 'src//./index.ts')).toBe('src/index.ts')
    expect(() => workspacePathForResource(undefined, '../secret')).toThrow('outside')
    expect(() => workspacePathForResource('/root', '/root-other/a')).toThrow('outside')
  })

  it.each(['file:///etc/passwd', 'dsh-resource://file/absolute/etc/passwd',
    'dsh-resource://file/session/s/%2Fetc', 'dsh-resource://file/session/s/a%5Cb',
    'dsh-resource://file/session/s/%2e%2e/secret', 'dsh-resource://file/session/s/C%3A/secret',
    'dsh-resource://file/session/s/%00', 'dsh-resource://file/session/s/%XX',
    'dsh-resource://file/session/a%2Fb/file', 'dsh-resource://file/session/s//file',
  ])('rejects unsafe addresses: %s', (address) => { expect(parseWorkspaceResourceAddress(address)).toBeUndefined() })

  it.each(['/etc/passwd', '../secret', 'C:\\secret', '\\\\host\\secret', 'https://host/file'])('rejects absolute or traversing input: %s', (path) => {
    expect(() => workspaceResourceAddress(sessionId, path)).toThrow()
  })
})

describe('Workspace resource lifetime', () => {
  it('isolates personal Runtime providers, identical file addresses, observations and disconnections', async () => {
    const registry = new WorkspaceResourceRegistry()
    const first: ConnectionRuntimeTarget = { kind: 'personal', runtimeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as never }
    const second: ConnectionRuntimeTarget = { kind: 'personal', runtimeId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as never }
    const statA = vi.fn(async () => value('a1')), statB = vi.fn(async () => value('b1'))
    const removeA = registry.register(first, { stat: statA }, 10)
    const removeB = registry.register(second, { stat: statB }, 10)
    const a = registry.source({ ...resource(), runtimeTarget: first })
    const b = registry.source({ ...resource(), runtimeTarget: second })
    const stopA = a.subscribe(() => {}), stopB = b.subscribe(() => {})
    try {
      await vi.waitFor(() => {
        expect(a.getSnapshot().value?.version).toBe('a1')
        expect(b.getSnapshot().value?.version).toBe('b1')
      })
      const before = a.getSnapshot()
      registry.handleChange(second, { sessionId, path: resource().path, version: 'b2' })
      expect(b.getSnapshot().value?.changed).toBe(true)
      expect(a.getSnapshot()).toBe(before)
      registry.disconnect(second, new WorkspaceResourceError('access-revoked', 'B grant revoked'))
      expect(b.getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'access-revoked' } })
      expect(b.getSnapshot().value).toBeUndefined()
      expect(a.getSnapshot()).toBe(before)
      expect(statA).toHaveBeenCalledOnce()
      expect(statB).toHaveBeenCalledOnce()
      removeB()
      expect(registry.hasProvider(first)).toBe(true)
      expect(registry.hasProvider(second)).toBe(false)
    } finally { stopA(); stopB(); removeA(); removeB() }
  })

  it('coalesces loads and preserves observations arriving before stat', async () => {
    const pending = deferred<WorkspaceResourceValue>()
    const stat = vi.fn(() => pending.promise)
    const registry = new WorkspaceResourceRegistry()
    const dispose = registry.register(base, { stat }, 10)
    const request = resource()
    const source = registry.source(request)
    const release = source.subscribe(vi.fn())
    const unpin = registry.pin(request)
    const reload = source.reload()
    registry.handleChange(base, { sessionId, path: request.path, version: 'v2' })
    pending.resolve(value())
    await reload
    expect(stat).toHaveBeenCalledTimes(1)
    expect(source.getSnapshot()).toMatchObject({ status: 'live', value: { version: 'v1', changed: true } })
    expect(registry.source(request)).toBe(source)
    release(); unpin(); dispose()
  })

  it('returns the identical snapshot between publications and releases listeners independently', async () => {
    const stat = vi.fn(async () => value())
    const registry = new WorkspaceResourceRegistry()
    registry.register(base, { stat }, 10)
    const source = registry.source(resource())
    const first = vi.fn()
    const second = vi.fn()
    const releaseFirst = source.subscribe(first)
    const releaseSecond = source.subscribe(second)
    const before = source.getSnapshot()
    expect(source.getSnapshot()).toBe(before)

    await source.reload()
    const live = source.getSnapshot()
    expect(live.status).toBe('live')
    expect(source.getSnapshot()).toBe(live)
    expect(first).toHaveBeenCalled()
    expect(second).toHaveBeenCalled()

    const heardByFirst = first.mock.calls.length
    const heardBySecond = second.mock.calls.length
    releaseFirst()
    registry.handleChange(base, { sessionId, path: 'src/index.ts', version: 'v2' })
    await vi.waitFor(() => { expect(second.mock.calls.length).toBeGreaterThan(heardBySecond) })
    expect(first).toHaveBeenCalledTimes(heardByFirst)
    expect(source.getSnapshot().value?.changed).toBe(true)
    releaseSecond()
  })

  it('releases each pin once and cancels the last pending read', async () => {
    const pending = deferred<WorkspaceResourceValue>()
    const stat = vi.fn((_address, _signal: AbortSignal) => pending.promise)
    const registry = new WorkspaceResourceRegistry()
    registry.register(base, { stat }, 10)
    const request = resource()
    const first = registry.pin(request)
    const second = registry.pin(request)
    await vi.waitFor(() => { expect(stat).toHaveBeenCalledTimes(1) })
    first(); first()
    expect(stat.mock.calls[0]?.[1].aborted).toBe(false)
    second()
    expect(stat.mock.calls[0]?.[1].aborted).toBe(true)
    pending.resolve(value())
    await Promise.resolve()
    expect(registry.source(request).getSnapshot().status).toBe('none')
  })

  it('does not retain already-aborted pins and removes pin abort listeners', async () => {
    const registry = new WorkspaceResourceRegistry()
    const stat = vi.fn(async () => value())
    registry.register(base, { stat }, 1)
    registry.pin(resource(), AbortSignal.abort())()
    expect(stat).not.toHaveBeenCalled()
    const abort = new AbortController()
    const remove = vi.spyOn(abort.signal, 'removeEventListener')
    const release = registry.pin(resource(), abort.signal)
    release()
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('isolates identical Session addresses across runtime targets', async () => {
    const registry = new WorkspaceResourceRegistry()
    const project = { kind: 'project' as const, projectId: 9 }
    registry.register(base, { stat: async () => value('personal') }, 10)
    registry.register(project, { stat: async () => value('project') }, 10)
    const first = registry.source(resource())
    const second = registry.source({ ...resource(), runtimeTarget: project })
    await Promise.all([first.reload(), second.reload()])
    registry.handleChange(project, { sessionId, path: resource().path, version: 'updated' })
    expect(first.getSnapshot()).toMatchObject({ value: { version: 'personal', changed: false } })
    expect(second.getSnapshot()).toMatchObject({ value: { version: 'project', changed: true } })
  })

  it('preserves metadata on transient failure but clears it on revoked access', async () => {
    const registry = new WorkspaceResourceRegistry()
    const stat = vi.fn(async () => value())
    registry.register(base, { stat }, 10)
    const source = registry.source(resource())
    await source.reload()
    stat.mockRejectedValueOnce(new Error('temporary failure'))
    await source.reload()
    expect(source.getSnapshot()).toMatchObject({ status: 'failed', value: { version: 'v1' } })
    stat.mockRejectedValueOnce(new WorkspaceResourceError('collaboration-forbidden', 'denied'))
    await source.reload()
    expect(source.getSnapshot()).toMatchObject({ status: 'failed' })
    expect(source.getSnapshot().value).toBeUndefined()
  })

  it.each([401, 403])('clears retained metadata after an HTTP %s authorization failure', async (status) => {
    const registry = new WorkspaceResourceRegistry()
    const stat = vi.fn(async () => value())
    const dispose = registry.register(base, { stat }, 10)
    const source = registry.source(resource())
    try {
      await source.reload()
      stat.mockRejectedValueOnce(new ApiTransportError(status, '/api/workspaceFiles.stat'))
      await source.reload()
      expect(source.getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'access-revoked' } })
      expect(source.getSnapshot().value).toBeUndefined()
    } finally { dispose() }
  })

  it.each([0, 429, 503])('retains metadata when the transport reports status %s', async (status) => {
    const registry = new WorkspaceResourceRegistry()
    const stat = vi.fn(async () => value())
    const dispose = registry.register(base, { stat }, 10)
    const source = registry.source(resource())
    try {
      await source.reload()
      stat.mockRejectedValueOnce(new ApiTransportError(status, '/api/workspaceFiles.stat'))
      await source.reload()
      expect(source.getSnapshot()).toMatchObject({ status: 'failed', value: { version: 'v1' } })
    } finally { dispose() }
  })

  it('ignores old-generation completion and revalidates without clearing retained content', async () => {
    const registry = new WorkspaceResourceRegistry()
    const old = deferred<WorkspaceResourceValue>()
    const stat = vi.fn(async () => value()).mockImplementationOnce(() => old.promise)
    registry.register(base, { stat }, 10)
    const request = resource()
    const release = registry.pin(request)
    await vi.waitFor(() => { expect(stat).toHaveBeenCalledTimes(1) })
    registry.disconnect(base)
    registry.connected(base)
    await vi.waitFor(() => { expect(registry.source(request).getSnapshot().status).toBe('live') })
    old.resolve(value('old-generation'))
    await Promise.resolve()
    expect(registry.source(request).getSnapshot()).toMatchObject({ value: { version: 'v1' } })
    registry.disconnect(base)
    expect(registry.source(request).getSnapshot()).toMatchObject({ status: 'failed', value: { version: 'v1' } })
    stat.mockResolvedValueOnce(value('v2'))
    registry.connected(base)
    await vi.waitFor(() => { expect(registry.source(request).getSnapshot()).toMatchObject({ value: { version: 'v2', changed: true } }) })
    release()
  })

  it.each(['subscribe', 'pin'] as const)('revalidates an idle disconnected resource when %s retains it after recovery', async (retention) => {
    const registry = new WorkspaceResourceRegistry()
    const stat = vi.fn(async () => value())
    const dispose = registry.register(base, { stat }, 10)
    const request = resource()
    const source = registry.source(request)
    await source.reload()
    registry.disconnect(base)
    registry.connected(base)
    expect(stat).toHaveBeenCalledTimes(1)
    expect(source.getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'connection-unavailable' } })
    const pending = deferred<WorkspaceResourceValue>()
    stat.mockImplementationOnce(() => pending.promise)
    const release = retention === 'subscribe' ? source.subscribe(vi.fn()) : registry.pin(request)
    try {
      expect(source.getSnapshot()).toMatchObject({ status: 'loading', value: { version: 'v1' } })
      const settled = source.reload()
      pending.resolve(value('v2'))
      await settled
      expect(stat).toHaveBeenCalledTimes(2)
      expect(source.getSnapshot()).toMatchObject({ status: 'live', value: { version: 'v2', changed: true } })
      expect(source.getSnapshot().error).toBeUndefined()
    } finally {
      release()
      dispose()
    }
  })

  it.each(['subscribe', 'pin'] as const)('keeps access denial and ordinary failures explicit when %s retains metadata', async (retention) => {
    for (const failure of [new WorkspaceResourceError('collaboration-forbidden', 'denied'), new Error('read failed')]) {
      const registry = new WorkspaceResourceRegistry()
      const stat = vi.fn(async () => { throw failure })
      const dispose = registry.register(base, { stat }, 10)
      const request = resource()
      const source = registry.source(request)
      await source.reload()
      const release = retention === 'subscribe' ? source.subscribe(vi.fn()) : registry.pin(request)
      try {
        expect(stat).toHaveBeenCalledTimes(1)
        expect(source.getSnapshot()).toMatchObject({ status: 'failed', error: failure })
      } finally {
        release()
        dispose()
      }
    }
  })

  it('evicts idle metadata while old source handles can subscribe again', async () => {
    const registry = new WorkspaceResourceRegistry()
    const stat = vi.fn(async () => value())
    registry.register(base, { stat }, 1)
    const first = registry.source(resource())
    await first.reload()
    await registry.source(resource('other.ts')).reload()
    expect(first.getSnapshot().status).toBe('none')
    const release = first.subscribe(vi.fn())
    await vi.waitFor(() => { expect(first.getSnapshot().status).toBe('live') })
    expect(stat).toHaveBeenCalledTimes(3)
    expect(() => registry.pin(resource('third.ts'))).toThrow('limit')
    release()
  })

  it('unregistering a provider clears data and rejects late stat completion', async () => {
    const registry = new WorkspaceResourceRegistry()
    const pending = deferred<WorkspaceResourceValue>()
    const dispose = registry.register(base, { stat: () => pending.promise }, 10)
    const source = registry.source(resource())
    const notify = vi.fn()
    const release = source.subscribe(notify)
    dispose(); dispose()
    pending.resolve(value())
    await Promise.resolve()
    expect(source.getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'access-revoked' } })
    expect(source.getSnapshot().value).toBeUndefined()
    release()
  })

  it('uses the explicitly bound API and preserves RPC errors', async () => {
    const api = new FakeApiClient()
    const stat = vi.spyOn(api.workspaceFiles, 'stat').mockResolvedValue(err({ code: 'collaboration-forbidden', message: 'denied', details: { action: 'read', reason: 'forbidden' } }))
    const provider = workspaceResourceProvider(api)
    await expect(provider.stat(resource().address, new AbortController().signal)).rejects.toMatchObject({ code: 'collaboration-forbidden' })
    expect(stat).toHaveBeenCalledWith({ sessionId, path: resource().path }, expect.any(AbortSignal))
  })

  it('aborts in-flight reads on disconnect and clears retained content on revoked access', async () => {
    const registry = new WorkspaceResourceRegistry()
    const pending = deferred<WorkspaceResourceValue>()
    const stat = vi.fn((_address, _signal: AbortSignal) => pending.promise)
    registry.register(base, { stat }, 10)
    const request = resource()
    const release = registry.pin(request)
    await vi.waitFor(() => { expect(stat).toHaveBeenCalledTimes(1) })
    registry.disconnect(base, new WorkspaceResourceError('collaboration-forbidden', 'denied'))
    expect(stat.mock.calls[0]?.[1].aborted).toBe(true)
    pending.resolve(value())
    await Promise.resolve()
    expect(registry.source(request).getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'collaboration-forbidden' } })
    expect(registry.source(request).getSnapshot().value).toBeUndefined()
    release()
  })

  it('defers outage-pinned resources until the stream reconnects', async () => {
    const registry = new WorkspaceResourceRegistry()
    const stat = vi.fn(async () => value())
    registry.register(base, { stat }, 10)
    registry.disconnect(base)
    const request = resource()
    const release = registry.pin(request)
    await Promise.resolve()
    expect(stat).not.toHaveBeenCalled()
    expect(registry.source(request).getSnapshot().status).toBe('none')
    registry.connected(base)
    await vi.waitFor(() => { expect(registry.source(request).getSnapshot()).toMatchObject({ status: 'live', value: { version: 'v1' } }) })
    release()
  })

  it('marks a deleted file changed and republishes authoritative metadata on reload', async () => {
    const registry = new WorkspaceResourceRegistry()
    const stat = vi.fn(async () => value())
    registry.register(base, { stat }, 10)
    const request = resource()
    const source = registry.source(request)
    await source.reload()
    registry.handleChange(base, { sessionId, path: request.path })
    expect(source.getSnapshot()).toMatchObject({ value: { changed: true } })
    await source.reload()
    expect(source.getSnapshot()).toMatchObject({ status: 'live', value: { version: 'v1', changed: false } })
    registry.handleChange(base, { sessionId, path: request.path, version: 'v1' })
    expect(source.getSnapshot()).toMatchObject({ value: { version: 'v1', changed: false } })
  })

  it('reports an unregistered target as unavailable without opening reads', async () => {
    const registry = new WorkspaceResourceRegistry()
    const source = registry.source(resource())
    expect(source.getSnapshot()).toMatchObject({ status: 'failed', error: { code: 'access-revoked' } })
    const listener = vi.fn()
    source.subscribe(listener)()
    registry.pin(resource())()
    await source.reload()
    expect(listener).not.toHaveBeenCalled()
  })
})
