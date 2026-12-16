import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { BundleInfo } from '@deepseek-ai/dsh-api-remotes/client'
import { describe, expect, it } from 'vitest'
import { createPluginReferenceSource } from '../src/client/plugin-reference.ts'
import { en, type PluginManagerLocaleKey } from '../src/client/locales.ts'

const t = ((key: PluginManagerLocaleKey): string => en[key]) as Parameters<typeof createPluginReferenceSource>[0]['t']

function bundle(name: string, title?: { en: string; zh?: string }, description?: { en: string; zh?: string }): BundleInfo {
  return {
    name,
    installed: true,
    optional: false,
    removable: true,
    enabled: true,
    rows: [],
    overrides: [],
    ...(title === undefined ? {} : { meta: { title, ...(description === undefined ? {} : { description }) } }),
  }
}

function deps(bundles: readonly BundleInfo[] = [
  bundle('@acme/plugin', { en: 'Acme', zh: '插件' }, { en: 'Acme plugin', zh: '插件说明' }),
  bundle('@acme/tool', { en: 'Tool' }),
]) {
  return {
    source: createPluginReferenceSource({
      listBundles: async () => bundles,
      resolveText: text => typeof text === 'string' ? text : text.en,
      t,
    }),
  }
}

const session: ClientSessionContext = { sessionId: 'session' as ClientSessionContext['sessionId'] }
const signal = new AbortController().signal
const request = { query: '', position: 'inline' as const, drilled: false, signal }

describe('plugin reference source', () => {
  it('lists packages once, searches every language, and inserts canonical mentions', async () => {
    const { source } = deps()
    const all = await source.candidates(session, request)
    expect(all.map(candidate => candidate.name)).toEqual(['@acme/plugin', '@acme/tool'])
    expect(all[0]).toMatchObject({
      label: 'Acme',
      description: 'Acme plugin',
      section: 'Plugins',
      value: '@[Acme](dsh-plugin:@acme/plugin)',
    })
    const chinese = await source.candidates(session, { ...request, query: '插件' })
    expect(chinese.map(candidate => candidate.name)).toEqual(['@acme/plugin'])
    const abbreviation = await source.candidates(session, { ...request, query: 'TOOL' })
    expect(abbreviation.map(candidate => candidate.name)).toEqual(['@acme/tool'])
    const pick = source.onPick({
      candidate: all[0]!, session, position: 'inline', via: 'menu', action: 'pick',
      span: { start: 0, end: 1, draftRev: 1 },
    })
    expect(pick).toEqual({
      insert: {
        source: 'plugin',
        ref: '@[Acme](dsh-plugin:@acme/plugin)',
        label: 'Acme',
        clipboardText: '@[Acme](dsh-plugin:@acme/plugin)',
      },
    })
    await expect(source.codec?.serialize('@[Acme](dsh-plugin:@acme/plugin)', signal))
      .resolves.toBe('@[Acme](dsh-plugin:@acme/plugin)')
    expect(source.codec?.clipboardText('ref')).toBe('ref')
  })

  it('falls back for metadata-less text, skips names a mention cannot carry, and handles missing pick values', async () => {
    const { source } = deps([
      bundle('@acme/plain'),
      bundle('@acme/empty', { en: '' }, { en: '' }),
      bundle('@acme/late', { en: 'Late' }),
    ])
    const rows = await source.candidates(session, request)
    expect(rows.find(row => row.name === '@acme/plain')).toMatchObject({ label: '@acme/plain' })
    expect(rows.find(row => row.name === '@acme/empty')).toMatchObject({ label: '@acme/empty' })
    expect(rows.find(row => row.name === '@acme/plain')?.description).toBeUndefined()
    expect(rows.find(row => row.name === '@acme/late')).toMatchObject({ label: 'Late' })
    const odd = await deps([bundle('Legacy_Name'), bundle('@acme/ok')]).source.candidates(session, request)
    expect(odd.map(row => row.name)).toEqual(['@acme/ok'])
    const pick = (candidate: Parameters<NonNullable<typeof source.onPick>>[0]['candidate']) => source.onPick({
      candidate, session, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 1, draftRev: 1 },
    })
    expect(pick({ name: 'none' })).toBeUndefined()
    expect(pick({ name: 'fallback', value: 'm' })).toMatchObject({ insert: { label: 'fallback' } })
  })

  it('returns no candidates for an aborted request', async () => {
    const { source } = deps()
    const aborted = new AbortController()
    aborted.abort()
    await expect(source.candidates(session, { ...request, signal: aborted.signal })).resolves.toEqual([])
  })
})
