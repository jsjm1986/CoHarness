/** The SDK reads the accepted answer and continuation from the original stored Session. */
import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { withAuxiliaryModelHarness } from '../../../../../examples/headless-agent/tests/auxiliary-model-fixture.ts'

it('restores the adopted project question in the next SDK model request', async () => {
  const fixture = new URL('../../../../../examples/headless-agent/tests/fixtures/project-question-history/', import.meta.url)
  await withAuxiliaryModelHarness(fixture, { provider: 'project-history', model: 'fixture' }, async (harness) => {
    const session = await harness.resumeSession('project-question-history')
    const result = await session.run('Read the adopted decision.')
    expect(result.finishReason).toBe('completed')
    expect(JSON.parse(result.finalResponse)).toEqual(JSON.parse(await readFile(new URL('expected.json', fixture), 'utf8')))
  })
})
