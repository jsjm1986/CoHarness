import { describe, expect, it } from 'vitest'
import { evaluateServerAdd } from '../src/main/add-server.ts'
import type { ProbeFetch } from '../src/shared/probe-contract.ts'
import type { ProbeResult } from '../src/shared/probe-contract.ts'

/** Fabricate a probe transport that always answers with the given result. */
function probeReturning(result: ProbeResult): ProbeFetch {
  return async () => {
    if (!result.ok) {
      if (result.reason === 'network') throw new Error(result.detail)
      if (result.reason === 'http-status') {
        return { status: result.status, json: async () => ({}) }
      }
      if (result.reason === 'invalid-body') {
        return { status: 200, json: async () => { throw new Error('bad json') } }
      }
      return { status: 200, json: async () => ({ product: 'wordpress', version: null, release: null, instanceName: null }) }
    }
    return { status: 200, json: async () => result.identity }
  }
}

const OK_PROBE: ProbeFetch = probeReturning({ ok: true, identity: { product: 'coharness', version: '1', release: 'r', instanceName: '实例名' } })
const FAIL_401: ProbeFetch = probeReturning({ ok: false, reason: 'http-status', status: 401 })

describe('evaluateServerAdd', () => {
  it('rejects malformed input before probing', async () => {
    let probed = false
    const spy: ProbeFetch = async (url, init) => { probed = true; return OK_PROBE(url, init) }
    expect(await evaluateServerAdd('javascript:alert(1)', spy, false, true)).toEqual({ kind: 'invalid' })
    expect(probed).toBe(false)
  })

  it('adds a verified server with the instance name as label', async () => {
    const result = await evaluateServerAdd('harness.example.com', OK_PROBE, false, true)
    expect(result).toEqual({ kind: 'add', origin: 'https://harness.example.com', secure: true, label: '实例名' })
  })

  it('reports unverified with the probe reason when the endpoint is missing (401, pre-endpoint gateway)', async () => {
    const result = await evaluateServerAdd('harness.example.com', FAIL_401, false, true)
    expect(result).toEqual({ kind: 'unverified', reason: 'http-status', status: 401 })
  })

  it('adds an unverified server with the host label once the user confirms', async () => {
    const result = await evaluateServerAdd('harness.example.com', FAIL_401, true, true)
    expect(result).toEqual({ kind: 'add', origin: 'https://harness.example.com', secure: true, label: 'harness.example.com' })
  })

  it('still prefers the instance name when the probe succeeds on a confirmed retry', async () => {
    const result = await evaluateServerAdd('harness.example.com', OK_PROBE, true, true)
    expect(result).toEqual({ kind: 'add', origin: 'https://harness.example.com', secure: true, label: '实例名' })
  })

  it('classifies network failures as unverified with detail', async () => {
    const result = await evaluateServerAdd('harness.example.com', probeReturning({ ok: false, reason: 'network', detail: 'boom' }), false, true)
    expect(result).toEqual({ kind: 'unverified', reason: 'network', detail: 'boom' })
  })

  it('classifies a non-coharness product as unverified', async () => {
    const result = await evaluateServerAdd('harness.example.com', probeReturning({ ok: false, reason: 'not-coharness' }), false, true)
    expect(result).toEqual({ kind: 'unverified', reason: 'not-coharness' })
  })

  it('skips the probe entirely when disabled by the dev escape hatch', async () => {
    let probed = false
    const spy: ProbeFetch = async (url, init) => { probed = true; return FAIL_401(url, init) }
    const result = await evaluateServerAdd('harness.example.com', spy, false, false)
    expect(result).toMatchObject({ kind: 'add' })
    expect(probed).toBe(false)
  })

  it('keeps the insecure flag for explicit http input', async () => {
    const result = await evaluateServerAdd('http://192.168.1.10:8080', OK_PROBE, false, true)
    expect(result).toMatchObject({ kind: 'add', secure: false, origin: 'http://192.168.1.10:8080' })
  })
})
