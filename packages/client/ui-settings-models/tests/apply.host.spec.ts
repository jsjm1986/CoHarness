/** The ordinary Host can mount the settings plugin without rescue services. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { apply as nodeApply } from '../src/index.ts'

describe('ui-settings-models node half', () => {
  it('leaves the ordinary Web profile unchanged', () => {
    expect(() => { nodeApply(new Context()) }).not.toThrow()
  })
})
