/** Filesystem mutation budgets through the SDK, real tools, and model transcript. */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { validatedSessionEvent } from '@deepseek-ai/dsh-sdk-client'
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { withAuxiliaryModelHarness } from './auxiliary-model-fixture.ts'

const fixture = new URL('./fixtures/bounded-file-tools/', import.meta.url)

it('reports budget, create and ambiguous edit refusals without changing the workspace', () =>
  withAuxiliaryModelHarness(fixture, { provider: 'bounded-file-tools', model: 'm' }, async (harness, { cwd }) => {
    const notes = join(cwd, 'notes.txt')
    await writeFile(notes, 'abcdefghi\n')
    const overlap = join(cwd, 'overlap.txt')
    await writeFile(overlap, 'ababa')
    const result = await harness.run('Apply the file edits.', { sessionId: 'bounded-file-tools' })
    expect(result.finalResponse).toBe('FILE_CHANGES_REFUSED')
    const transcript = result.events.map(event => pluginRecordOf(validatedSessionEvent(event)))
      .find(record => record?.type === 'plugin:bounded-file-tools/complete')?.data
    expect(transcript).toMatchInlineSnapshot(`
      [
        "Error: Patch rejected before any change (1 problems):
      - operation 2 (update <workspace>/notes.txt, patch line 4): cannot read "<workspace>/notes.txt": 10 bytes exceeds the 4-byte limit",
        "Error: cannot read "<workspace>/notes.txt": 10 bytes exceeds the 8-byte limit",
        "Error: File already exists at: <workspace>/notes.txt. Cannot overwrite files using command \`create\`.",
        "Error: No replacement was performed. Multiple occurrences of old_str \`aba\` in lines [1, 1]. Please ensure it is unique",
      ]
    `)
    expect(await readFile(overlap, 'utf8')).toBe('ababa')
    expect(await readFile(notes, 'utf8')).toBe('abcdefghi\n')
    await expect(readFile(join(cwd, 'planned.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  }), 120_000)
