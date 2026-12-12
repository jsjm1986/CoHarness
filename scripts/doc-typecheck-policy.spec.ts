import { expect, it } from 'vitest'
import { exampleSelectionError } from './doc-typecheck-policy.ts'

it('requires a compiled example even in small or entirely ignored inventories', () => {
  for (const ignored of [0, 1, 4]) expect(exampleSelectionError(0, ignored)).toContain('no TypeScript examples')
})

it('limits opt-outs to half the eligible examples for inventories of at least four', () => {
  expect(exampleSelectionError(1, 2)).toBeUndefined()
  expect(exampleSelectionError(2, 2)).toBeUndefined()
  expect(exampleSelectionError(1, 3)).toContain('3/4')
})
