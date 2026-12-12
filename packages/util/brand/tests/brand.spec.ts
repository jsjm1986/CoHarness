import { describe, expect, expectTypeOf, it } from 'vitest'
import { brandNumber, brandString, type Branded, type BrandedNumber } from '../src/index.ts'

type EventOrdinal = BrandedNumber<'EventOrdinal'>

it('preserves the string identity while keeping different domains distinct', () => {
  const value = brandString<Branded<'Session'>>('abc')
  expect(value).toBe('abc')
  expectTypeOf(value).toEqualTypeOf<Branded<'Session'>>()
  expectTypeOf(value).not.toExtend<Branded<'Project'>>()
  expectTypeOf<string>().not.toExtend<typeof value>()
})

describe('numeric brands', () => {
  it('brands a number without changing its runtime value', () => {
    const value = brandNumber<EventOrdinal>(7)

    expect(value).toBe(7)
    expectTypeOf(value).toEqualTypeOf<EventOrdinal>()
    expectTypeOf(value).not.toExtend<BrandedNumber<'StepOrdinal'>>()
    expectTypeOf<number>().not.toExtend<EventOrdinal>()
  })
})
