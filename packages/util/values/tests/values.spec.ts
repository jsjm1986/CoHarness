import { describe, expect, it } from 'vitest'
import { assertNever, deepEqualJson, deepFreeze, formatThrownValue } from '../src/index.ts'

describe('shared value primitives', () => {
  it('renders ordinary thrown values and contains failures from string conversion', () => {
    expect(formatThrownValue(new Error('provider failed'))).toBe('Error: provider failed')
    expect(formatThrownValue('message')).toBe('message')
    expect(formatThrownValue(undefined)).toBe('undefined')
    expect(formatThrownValue(Object.create(null))).toBe('[unrenderable thrown value]')
    expect(formatThrownValue({ toString() { throw new Error('render failed') } })).toBe('[unrenderable thrown value]')
  })

  it('reports an unexpected variant with or without JSON text and context', () => {
    expect(() => assertNever('unexpected' as never, 'parser')).toThrow('in parser: "unexpected"')
    expect(() => assertNever(undefined as never)).toThrow('unreachable variant: undefined')
  })

  it('compares own JSON properties independently of inherited values', () => {
    const inherited = Object.create({ required: 1 }) as Record<string, unknown>
    inherited.other = 1
    expect(deepEqualJson({ required: 1 }, inherited)).toBe(false)
    expect(deepEqualJson({ value: [1, null] }, { value: [1, null] })).toBe(true)
    expect(deepEqualJson([1], { 0: 1 })).toBe(false)
    expect(deepEqualJson({ 0: 1 }, [1])).toBe(false)
    expect(deepEqualJson([1], [1, 2])).toBe(false)
    expect(deepEqualJson([1], [2])).toBe(false)
    expect(deepEqualJson({ value: 1 }, { value: 2 })).toBe(false)
  })

  it('includes enumerable symbol properties while leaving hidden children alone', () => {
    const child = { nested: {} }
    const key = Symbol('child')
    const hidden = { nested: {} }
    const graph = Object.defineProperty({ [key]: child }, Symbol('private'), { value: hidden })
    expect(deepFreeze(graph)).toBe(graph)
    expect(Object.isFrozen(child)).toBe(true)
    expect(Object.isFrozen(child.nested)).toBe(true)
    expect(Object.isFrozen(hidden)).toBe(false)
  })

  it('freezes cyclic shared objects without freezing their cancellation signal', () => {
    const controller = new AbortController()
    const shared = { value: 1 }
    const graph = { left: shared, right: shared, signal: controller.signal, self: {} }
    graph.self = graph
    expect(deepFreeze(graph)).toBe(graph)
    expect(Object.isFrozen(graph)).toBe(true)
    expect(Object.isFrozen(shared)).toBe(true)
    expect(Object.isFrozen(controller.signal)).toBe(false)
    controller.abort('cancelled')
    expect(graph.signal.reason).toBe('cancelled')
  })
})
