import { expect, it } from 'vitest'
import { admitsInspectorRequest } from '../src/worker/bridge/request-admission.ts'

it('admits local debugger clients only at the bound authority', () => {
  for (const host of ['127.0.0.1:7351', 'LOCALHOST:7351']) {
    for (const origin of [undefined, ['devtools://devtools'], [`http://${host.toLowerCase()}`]]) {
      expect(admitsInspectorRequest({ host: [host], origin }, 7351, 'debugger')).toBe(true)
    }
  }
  for (const host of ['localhost', 'localhost:80']) {
    expect(admitsInspectorRequest({ host: [host], origin: ['http://localhost'] }, 80, 'debugger')).toBe(true)
  }
})

it('rejects missing, ambiguous or nonlocal authorities on both transports', () => {
  for (const purpose of ['debugger', 'ingest'] as const) {
    for (const host of [undefined, [], ['localhost'], ['localhost:7352'], ['preview.example:7351'],
      ['localhost:7351', 'localhost:7351'], ['localhost:7351/'], ['localhost.:7351']]) {
      expect(admitsInspectorRequest({ host }, 7351, purpose)).toBe(false)
    }
    expect(admitsInspectorRequest({ host: ['localhost:7351'], origin: ['http://localhost:7351', 'http://localhost:7351'] }, 7351, purpose)).toBe(false)
  }
})

it('keeps browser-source admission independent of debugger authority', () => {
  for (const origin of ['null', '', 'http://localhost:7352', 'https://preview.example', 'devtools://other']) {
    expect(admitsInspectorRequest({ host: ['localhost:7351'], origin: [origin] }, 7351, 'debugger')).toBe(false)
  }
  expect(admitsInspectorRequest({ host: ['localhost:7351'], origin: ['https://preview.example'] }, 7351, 'ingest')).toBe(true)
})
