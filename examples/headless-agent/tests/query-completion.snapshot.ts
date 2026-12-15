/** Shared TypeScript and Python SDK expectations for ownership before work begins. */
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { withAuxiliaryModelHarness } from './auxiliary-model-fixture.ts'

const fixture = new URL('./fixtures/query-completion/', import.meta.url)

it('reports unclaimed commands and cancels creation when the calling plugin unloads', () =>
  withAuxiliaryModelHarness(fixture, { provider: 'query-completion', model: 'm' }, async (harness) => {
    const expected = JSON.parse(await readFile(new URL('expected.json', fixture), 'utf8')) as
      { input: string; finishReason: string; finalResponse: string }[]
    for (const { input, ...completion } of expected) {
      const result = await harness.run(`/plan ${input}`, { sessionId: `query-${input}` })
      expect({ finishReason: result.finishReason, finalResponse: result.finalResponse }, input).toEqual(completion)
    }
  }), 120_000)
