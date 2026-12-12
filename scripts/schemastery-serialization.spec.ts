/** JSON serialization preserves recursive Schemastery edges and releases its traversal state. */
import { expect, it } from 'vitest'
import z from '@deepseek-ai/schemastery'

it('preserves extension keys while dropping defaults in nested and intersected objects', () => {
  const config = z.object({ port: z.number().default(42), nested: z.object({ label: z.string().default('local') }) })
  const extra = { provider: { region: 'local' }, fallback: null, nested: { additional: false } }
  expect(config.simplify(config(extra))).toEqual(extra)
  expect(config.simplify({ fallback: null })).toEqual({ fallback: null })
  const both = z.intersect([config, z.object({ limit: z.number().default(8) })])
  expect(both.simplify(both(extra))).toEqual(extra)
})

it.each([false, true])('passes the nested path into transform callbacks with preserve=%s', (preserve) => {
  const paths: PropertyKey[][] = []
  const config = z.object({
    value: z.transform(z.string(), (text, options) => {
      paths.push([...(options.path ?? [])])
      return text.toUpperCase()
    }, preserve),
  })
  expect(config({ value: 'example' })).toEqual({ value: 'EXAMPLE' })
  expect(paths).toEqual(preserve ? [['value']] : [['value'], ['value']])
})

it('round trips a nested mutual cycle and the identity of shared schemas', () => {
  const folder: z = z.lazy(() => z.object({ name: z.string().required(), entries: z.array(entry) }))
  const entry: z = z.lazy(() => z.object({ bytes: z.number().required(), folder }))
  const schema = z.object({ root: folder, also: folder })
  const wire = JSON.parse(JSON.stringify(schema)) as z<unknown>
  const restored = new z<unknown>(wire)
  const root = restored.dict?.root
  expect(root).toBeDefined()
  expect(restored.dict?.also).toBe(root)
  expect(root?.inner?.dict?.entries?.inner?.inner?.dict?.folder).toBe(root)
  const value = { root: { name: 'docs', entries: [{ bytes: 48, folder: { name: 'notes' } }] }, also: { name: 'shared' } }
  expect(restored(value)).toEqual({
    root: { name: 'docs', entries: [{ bytes: 48, folder: { name: 'notes', entries: [] } }] },
    also: { name: 'shared', entries: [] },
  })
})

it('discards a partial subtree after a metadata callback handles a lazy schema failure', () => {
  let builds = 0
  let recovered = false
  const firstFailure = new Error('field schema temporarily unavailable')
  const field = z.lazy(() => {
    builds += 1
    if (builds === 1) throw firstFailure
    return z.string().required()
  })
  const first: z = z.lazy(() => z.object({ next: second, field }))
  const second: z = z.lazy(() => z.object({ back: first }))
  const hint = z.string().extra('extra', {
    toJSON() {
      try {
        JSON.stringify(first)
      } catch (error) {
        if (error !== firstFailure) throw error
        recovered = true
      }
      return 'Form hint'
    },
  })
  const wire = z.object({ hint, second }).toJSON()
  expect(recovered).toBe(true)
  expect(builds).toBe(2)
  const restored = new z(structuredClone(wire))
  const root = restored.dict?.second
  expect(root).toBeDefined()
  expect(root?.inner?.dict?.back?.inner?.dict?.next).toBe(root)
})

it('keeps subsequent serialization independent after a nested builder fails', () => {
  const marker = '__schemastery_refs__'
  const before = Object.getOwnPropertyDescriptor(globalThis, marker)
  const failure = new Error('section schema unavailable')
  const broken = z.object({ section: z.object({ lazy: z.lazy(() => { throw failure }) }) })
  try {
    expect(() => JSON.stringify(broken)).toThrow(failure)
    expect(Object.getOwnPropertyDescriptor(globalThis, marker)).toEqual(before)
    const ordinary = z.object({ name: z.string().required() })
    const wire = JSON.parse(JSON.stringify(ordinary)) as z<unknown>
    expect(wire).toHaveProperty('refs')
    expect(new z<unknown>(wire)({ name: 'next setting' })).toEqual({ name: 'next setting' })
  } finally {
    if (before === undefined) Reflect.deleteProperty(globalThis, marker)
    else Object.defineProperty(globalThis, marker, before)
  }
})
