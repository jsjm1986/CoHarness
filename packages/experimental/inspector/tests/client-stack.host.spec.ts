import { describe, expect, it, vi } from 'vitest'
import { inspectorId } from '../src/shared/bridge/ids.ts'
import { ClientScriptIdentity } from '../src/worker/realms/client/scripts.ts'
import { ClientSourceBackend } from '../src/worker/realms/client/sources.ts'
import { clientConsoleEvent } from '../src/worker/realms/client/values.ts'

describe('Worker Client stack projection', () => {
  it('shares a pending catalog request and lets a later read retry after failure', async () => {
    type Args = ConstructorParameters<typeof ClientSourceBackend>
    const request = vi.fn<Args[2]['request']>().mockRejectedValueOnce(new Error('catalog unavailable'))
      .mockResolvedValue({ op: 'list-scripts', scripts: [] })
    const backend = new ClientSourceBackend(
      { source: {} } as Args[0],
      inspectorId<'ClientSourceSessionId'>('catalog', 'sourceSessionId'),
      { request: request as Args[2]['request'] } as Args[2],
      new ClientScriptIdentity(-7),
    )
    const first = backend.listScripts()
    const concurrent = backend.listScripts()
    await expect(first).rejects.toThrow('catalog unavailable')
    await expect(concurrent).rejects.toThrow('catalog unavailable')
    expect(request).toHaveBeenCalledTimes(1)
    await expect(backend.listScripts()).resolves.toEqual([])
    await expect(backend.listScripts()).resolves.toEqual([])
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('uses one script key in Client Console and Sources projections', () => {
    const localKey = inspectorId<'RuntimeScriptKey'>('client-bundle', 'scriptKey')
    const scripts = new ClientScriptIdentity(-7)
    const projected = clientConsoleEvent({
      type: 'console-api',
      event: {
        type: 'log',
        arguments: [],
        timestamp: 1,
        stackTrace: {
          callFrames: [{
            functionName: 'apply',
            scriptKey: localKey,
            url: 'http://client.test/client.js',
            lineNumber: 1,
            columnNumber: 2,
          }],
        },
      },
    }, scriptKey => scripts.toRuntime(scriptKey))
    if (projected.type !== 'console-api') throw new Error('unexpected exception event')
    expect(projected.event.stackTrace?.callFrames[0]?.scriptKey).toBe(scripts.toRuntime(localKey))
  })
})
