import { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { describe, expect, it, vi } from 'vitest'
import type { SchemaNode } from '../src/client/schema.ts'
import { SettingsSchemaService } from '../src/client/schema.ts'

const service = new SettingsSchemaService(new Context())
const wire = (schema: Schema): unknown => JSON.parse(JSON.stringify(schema.toJSON()))

describe('SettingsSchemaService validation', () => {
  it('rehydrates a serialized envelope into a working validator', () => {
    const root = service.rehydrate(wire(Schema.object({ name: Schema.string().required() })))
    expect(service.validate(root, { name: 'ok' })).toBeUndefined()
    expect(service.validate(root, { name: 42 })).toContain('name')
  })

  it('retains input checks and recursive references while keeping transforms on the Host', () => {
    const field = Schema.transform(Schema.string().required(), (value: string) => value.toUpperCase())
    const tree: Schema = Schema.object({ callback: field, refs: field })
    const branch = Schema.object({ leaves: Schema.array(Schema.lazy(() => tree)) })
    tree.set('branch', Schema.lazy(() => branch))
    const root = service.rehydrate(wire(tree))
    expect(field('mixed')).toBe('MIXED')
    expect(root.dict?.callback).toBe(root.dict?.refs)
    expect(root.dict?.branch?.inner?.dict?.leaves?.inner?.inner).toBe(root)
    const value = { callback: 'mixed', refs: 'a', branch: { leaves: [{ callback: 'lower', refs: 'b' }] } }
    expect(root(structuredClone(value))).toMatchObject(value)
    expect(service.validate(root, { ...value, branch: { leaves: [{ callback: 1, refs: 'b' }] } })).toContain('callback')
  })

  it('reads fields, including unused graph nodes, without compiling callback text', () => {
    const compiler = vi.spyOn(globalThis, 'Function')
    try {
      const root = service.rehydrate({ uid: 0, refs: {
        0: { type: 'dict', inner: 1, sKey: 1 },
        1: { type: 'string', callback: 'value => value', meta: { description: 'Values' } },
        2: { type: 'string', refs: { unused: { callback: 'value => value' } } },
      } })
      expect(root({ field: 'kept' })).toEqual({ field: 'kept' })
      expect(root.inner?.meta.description).toBe('Values')
      expect(compiler).not.toHaveBeenCalled()
    } finally {
      compiler.mockRestore()
    }
  })

  it.each([
    null, { uid: 1, refs: {} }, { uid: '0', refs: {} }, { uid: 0, refs: { 0: null } },
    { uid: 0, refs: { 0: { type: 'array', inner: 2 } } },
    { uid: 0, refs: { 0: { type: 'union', list: {} } } },
    { uid: 0, refs: { 0: { type: 'object', dict: [] } } },
  ])('rejects an invalid namespace graph at the settings interface %#', (wire) => {
    expect(() => service.rehydrate(wire)).toThrow(/Invalid settings schema/)
  })

  it('stringifies non-Error validation throws', () => {
    const hostile = (() => {
      throw 'plain-string failure'
    }) as unknown as SchemaNode
    expect(service.validate(hostile, {})).toBe('plain-string failure')
  })
})

describe('SettingsSchemaService path operations', () => {
  const root = { providers: { openai: { baseURL: 'https://x' } }, models: [{ id: 'a' }] }

  it('reads nested object and array paths', () => {
    expect(service.getPath(root, [])).toBe(root)
    expect(service.getPath(root, ['providers', 'openai', 'baseURL'])).toBe('https://x')
    expect(service.getPath(root, ['models', '0', 'id'])).toBe('a')
    expect(service.getPath(root, ['providers', 'missing', 'x'])).toBeUndefined()
    expect(service.getPath(root, ['providers', 'openai', 'baseURL', 'deep'])).toBeUndefined()
  })

  it('reports presence by key existence rather than value truthiness', () => {
    expect(service.hasPath({ flag: false }, ['flag'])).toBe(true)
    expect(service.hasPath({ nested: { key: undefined } }, ['nested', 'key'])).toBe(true)
    expect(service.hasPath({}, ['missing'])).toBe(false)
    expect(service.hasPath({ leaf: 'x' }, ['leaf', 'deeper'])).toBe(false)
    expect(service.hasPath({ models: ['a'] }, ['models', '0'])).toBe(true)
    expect(service.hasPath({ models: ['a'] }, ['models', '1'])).toBe(false)
    expect(service.hasPath({ root: true }, [])).toBe(true)
    expect(service.hasPath(undefined, [])).toBe(false)
  })

  it('sets nested paths immutably and materializes missing containers', () => {
    const draft = {}
    const next = service.setPath(draft, ['providers', 'openai', 'baseURL'], 'https://y')
    expect(draft).toEqual({})
    expect(next).toEqual({ providers: { openai: { baseURL: 'https://y' } } })
    const withArray = service.setPath(next, ['models', '0'], { id: 'a' })
    expect(withArray).toEqual({ providers: { openai: { baseURL: 'https://y' } }, models: [{ id: 'a' }] })
    const replaced = service.setPath(withArray, ['models', '0', 'id'], 'b')
    expect(replaced.models).toEqual([{ id: 'b' }])
    expect((withArray as { models: unknown[] }).models).toEqual([{ id: 'a' }])
    expect(() => service.setPath({}, [], 'x')).toThrow(/non-empty path/)
  })

  it('deletes nested paths immutably and splices array indexes', () => {
    const draft = { providers: { openai: { baseURL: 'https://x', apiKey: 'k' } }, models: ['a', 'b'] }
    const withoutKey = service.deletePath(draft, ['providers', 'openai', 'apiKey'])
    expect(withoutKey).toEqual({ providers: { openai: { baseURL: 'https://x' } }, models: ['a', 'b'] })
    expect(draft.providers.openai.apiKey).toBe('k')
    const withoutModel = service.deletePath(withoutKey, ['models', '0'])
    expect(withoutModel.models).toEqual(['b'])
    expect(service.deletePath(draft, ['providers', 'missing', 'x'])).toBe(draft)
    expect(() => service.deletePath({}, [])).toThrow(/non-empty path/)
  })

  it('deletes keys through array intermediates immutably', () => {
    const draft = { models: [{ id: 'a', contextWindow: 1 }] }
    const next = service.deletePath(draft, ['models', '0', 'contextWindow'])
    expect(next).toEqual({ models: [{ id: 'a' }] })
    expect(draft.models[0]).toEqual({ id: 'a', contextWindow: 1 })
  })
})

describe('SettingsSchemaService node traversal', () => {
  const rootSchema = Schema.object({
    providers: Schema.dict(Schema.object({ baseURL: Schema.string() })),
    models: Schema.array(Schema.object({ id: Schema.string() })),
    leaf: Schema.string(),
  })

  it('resolves object, dict, and array positions', () => {
    const root = service.rehydrate(wire(rootSchema))
    expect(service.nodeAtPath(root, [])).toBe(root)
    expect(service.nodeAtPath(root, ['providers', 'openai'])?.type).toBe('object')
    expect(service.nodeAtPath(root, ['providers', 'openai', 'baseURL'])?.type).toBe('string')
    expect(service.nodeAtPath(root, ['models', '0', 'id'])?.type).toBe('string')
    expect(service.nodeAtPath(root, ['missing'])).toBeUndefined()
    expect(service.nodeAtPath(root, ['missing', 'deeper'])).toBeUndefined()
    expect(service.nodeAtPath(root, ['leaf', 'below'])).toBeUndefined()
  })

  it('tolerates structural nodes missing their relation maps', () => {
    expect(service.nodeAtPath({ type: 'object' } as SchemaNode, ['x'])).toBeUndefined()
    expect(service.nodeAtPath({ type: 'dict' } as SchemaNode, ['x'])).toBeUndefined()
  })
})
