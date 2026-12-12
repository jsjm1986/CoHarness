/** Endpoint declarations can advance ahead of the generated Cordis catalog. */
import { expect, it } from 'vitest'
import { remoteEndpoints } from './fixtures/remote-policy-endpoints.ts'

it('includes new methods of a listed service, respecting aliases and generator methods', () => {
  const catalog = [{ key: 'files', methods: [{ signature: '@Remote list(): string[]' }] }]
  const source = [
    '@Remote list(): string[] { return [] }',
    "@Remote({ mode: 'stream' })",
    'async* watch() {}',
    "@Remote('save')",
    'saveFromClient() {}',
  ].join('\n')
  const { endpoints, catalogSize } = remoteEndpoints(catalog, new Map([['files', { namespace: 'workspace', source }]]))
  expect(catalogSize).toBe(1)
  expect([...endpoints]).toEqual(['workspace/list', 'workspace/watch', 'workspace/save'])
})

it('includes both catalog-only and source-only methods', () => {
  const catalog = [{ key: 'files', methods: [{ signature: '@Remote list(): string[]' }] }]
  const bound = new Map([['editor', { namespace: 'editor', source: '@Remote close() {}' }]])
  expect([...remoteEndpoints(catalog, bound).endpoints]).toEqual(['files/list', 'editor/close'])
})
