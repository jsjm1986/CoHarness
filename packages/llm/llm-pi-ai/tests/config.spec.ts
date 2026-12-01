import { describe, expect, it } from 'vitest'
import { assertServiceable, Config, resolveProfiles } from '../src/config.ts'

/** Validate one hand-declared route, with the caller's fields layered onto it. */
const routeWith = (profile: Record<string, unknown>): (() => unknown) =>
  () => Config({
    providers: {
      'acme-gateway': {
        api: 'openai-completions',
        baseURL: 'https://acme.test',
        models: [{ id: 'm' }],
        ...profile,
      },
    },
  })

/** Validate that route with the caller's fields on its single model entry. */
const configWith = (model: Record<string, unknown>): (() => unknown) =>
  routeWith({ models: [{ id: 'm', ...model }] })

describe('reasoning schema boundary', () => {
  it('rejects a level pi-ai does not know at the write that produced it', () => {
    expect(configWith({ reasoningEfforts: { ultra: 'x' } })).toThrow(/"off"/)
    expect(configWith({ reasoningEfforts: { high: 42 } })).toThrow()
  })

  it('keeps false distinguishable from an absent declaration', () => {
    type Materialized = { providers: Record<string, { models?: { reasoningEfforts?: unknown }[] }> }
    const withFalse = configWith({ reasoningEfforts: false })() as Materialized
    expect(withFalse.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBe(false)
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBeUndefined()
  })

  it('rejects a thinking format outside the offered set', () => {
    expect(configWith({ compat: { thinkingFormat: 'quantum' } })).toThrow(/expected/)
  })
})

describe('modality schema boundary', () => {
  it('rejects a modality pi-ai does not know, at either level', () => {
    expect(configWith({ input: ['audio'] })).toThrow(/expected/)
    expect(routeWith({ defaultInput: ['text', 'audio'] })).toThrow(/expected/)
  })

  it('refuses a route whose models could accept nothing', () => {
    // The pair the settings seam runs: the schema accepts the empty list as
    // well-typed, and the namespace validator is what refuses it. Asserting
    // only the schema would report this route as writable.
    expect(routeWith({ defaultInput: [] })).not.toThrow()
    expect(() => { assertServiceable(routeWith({ defaultInput: [] })() as Config) })
      .toThrow(/defaultInput must name at least one modality/)
  })

  type Materialized = {
    providers: Record<string, { defaultInput?: unknown; models?: { input?: unknown }[] }>
  }

  it('materializes an absent entry list as empty and an absent route list as text', () => {
    // The empty-list inheritance rule exists because of exactly this: an entry
    // that declares nothing reaches resolution as `[]`, not as `undefined`.
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.input).toEqual([])
    expect(absent.providers['acme-gateway']?.defaultInput).toEqual(['text'])
  })
})

describe('assertServiceable', () => {
  it('retains an invalid URL as a per-route diagnostic when reading stored configuration', () => {
    const profiles = { anthropic: { api: 'anthropic-messages' as const, baseURL: 'incomplete endpoint' }, openai: {} }
    const resolved = resolveProfiles(profiles, 'deferred')
    expect(resolved.get('anthropic')?.catalogError).toContain('requires an absolute HTTP(S) baseURL')
    expect(resolved.get('openai')?.piProvider).toBeDefined()
    expect(() => resolveProfiles(profiles)).toThrow('requires an absolute HTTP(S) baseURL')
  })
  it('checks only providers the edit changed', () => {
    // A stored entry the catalog no longer serves must not block an edit
    // elsewhere; only the changed route is revalidated.
    const stored = Config({ providers: { legacy: { defaultInput: [] } } })
    const edited = Config({
      providers: {
        legacy: { defaultInput: [] },
        'acme-gateway': { api: 'openai-completions', baseURL: 'https://acme.test', models: [{ id: 'm' }] },
      },
    })
    expect(() => { assertServiceable(edited, stored) }).not.toThrow()
    expect(() => { assertServiceable(edited, Config({})) }).toThrow(/defaultInput must name at least one modality/)
    expect(() => { assertServiceable(Config({})) }).not.toThrow()
    expect(() => { assertServiceable({}) }).not.toThrow()
  })

  it('rejects non-positive image budgets on raw stored profiles', () => {
    // The schema boundary stops these on writes; the guards below serve the
    // raw dicts `resolveProfiles` reads from storage.
    for (const field of ['requestImagePixelBudget', 'requestImageMaxBytes'] as const) {
      for (const value of [0, 1.5]) {
        expect(() => resolveProfiles({
          'acme-gateway': {
            api: 'openai-completions',
            baseURL: 'https://acme.test',
            models: [{ id: 'm' }],
            [field]: value,
          },
        })).toThrow(new RegExp(`${field} must be a positive safe integer`))
      }
    }
  })
})
