/** Public Inspector option resolution refuses invalid endpoint and buffering limits before allocation. */
import { expect, it } from 'vitest'
import { resolveInspectorOptions, type InspectorOptions } from '../src/host/bridge/controller.ts'

it.each([
  [{ stallThresholdMs: 25 }, /stallHeartbeatIntervalMs/u],
  [{ stallMaxCaptureMs: 50 }, /stallMaxCaptureMs/u],
  [{ stallSamplingIntervalUs: 0 }, /stallSamplingIntervalUs/u],
  [{ stallSamplingIntervalUs: 2_147_483_648 }, /stallSamplingIntervalUs exceeds timer range/u],
  [{ stallWindowMs: 2_147_483_648 }, /stallWindowMs exceeds timer range/u],
  [{ stallMaxCaptureMs: 2_147_483_648 }, /stallMaxCaptureMs exceeds timer range/u],
  [{ maxStallProfiles: 21 }, /maxStallProfiles/u],
  [{ port: 65_536 }, /port must not exceed 65535/u],
  [{ port: -1 }, /port must be a non-negative safe integer/u],
  [{ startupTimeoutMs: 0 }, /startupTimeoutMs must be a positive safe integer/u],
  [{ startupTimeoutMs: 2_147_483_648 }, /startupTimeoutMs must not exceed 2147483647ms/u],
  [{ stopTimeoutMs: 2_147_483_648 }, /stopTimeoutMs must not exceed 2147483647ms/u],
  [{ maxBodyChunkBytes: 1_000_000, maxSourceFrameBytes: 4096 }, /cannot carry one base64 body chunk/u],
  [{ clientReconnectBaseMs: 100, clientReconnectMaxMs: 50 }, /must be at least clientReconnectBaseMs/u],
  [{ clientOrigins: ['http://localhost/path'] }, /client origin must be canonical/u],
] satisfies Array<[InspectorOptions, RegExp]>)('refuses options %j with %s', (options, message) => {
  expect(() => resolveInspectorOptions(options)).toThrow(message)
})

it('retains the largest supported Worker timer delays', () => {
  const limit = 2_147_483_647
  const delays = {
    startupTimeoutMs: limit, stopTimeoutMs: limit,
    stallWindowMs: limit, stallMaxCaptureMs: limit, stallSamplingIntervalUs: limit,
  }
  expect(resolveInspectorOptions(delays)).toMatchObject(delays)
})

it('accepts canonical Client origins and OS-assigned endpoint ports', () => {
  expect(resolveInspectorOptions({ port: 0, clientOrigins: ['http://localhost:4000'] }))
    .toMatchObject({ port: 0, clientOrigins: ['http://localhost:4000'] })
})

it('rejects a quoted false in JSON configuration before it can enable CPU collection', () => {
  const configuration = JSON.parse('{"profileStalls":"false"}') as InspectorOptions
  expect(() => resolveInspectorOptions(configuration)).toThrow('profileStalls must be boolean')
})
