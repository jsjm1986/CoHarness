/** Native transport cleanup and durable workflow endings through the SDK profile. */
import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { expect, it } from 'vitest'
import { withAuxiliaryModelHarness } from '../../../../../examples/headless-agent/tests/auxiliary-model-fixture.ts'

const fixture = new URL('../../../../../examples/headless-agent/tests/fixtures/workflow-foreground-recovery/', import.meta.url)

it.each(['workflow', 'ralph', 'workflow-shutdown'] as const)('recovers foreground %s without losing cleanup ownership', async (mode) => {
  const expected = JSON.parse(await readFile(new URL('expected.json', fixture), 'utf8')) as {
    reply: string
    workflow: unknown
    ralph: unknown
    'workflow-shutdown': { reply: string; proof: unknown; recordTypes: string[] }
  }
  await withAuxiliaryModelHarness(fixture, { provider: 'foreground-workflow-fixture', model: 'main-model' }, async (harness, options) => {
    if (options.env === undefined) throw new Error('Foreground workflow fixture requires its owned environment')
    options.env.DSH_FOREGROUND_WORKFLOW = mode
    await harness.start()
    const result = await harness.run('Verify foreground workflow cleanup recovery.', { sessionId: 'foreground-workflow' })
    const proof = JSON.parse(await readFile(join(options.cwd, 'foreground-workflow-proof.json'), 'utf8')) as unknown
    if (mode === 'workflow-shutdown') {
      const afterShutdown = expected[mode]
      expect(result.finalResponse).toBe(afterShutdown.reply)
      expect(proof).toEqual(afterShutdown.proof)
      await harness.close()
      const files = await readdir(join(options.cwd, '.dsh', 'sessions'), { recursive: true, withFileTypes: true })
      const logs = files.filter(file => file.isFile() && file.name.endsWith('.jsonl') && basename(file.parentPath) === 'foreground-workflow')
      expect(logs).toHaveLength(1)
      const events = (await readFile(join(logs[0]!.parentPath, logs[0]!.name), 'utf8')).trimEnd().split('\n')
        .map(line => JSON.parse(line) as { type?: string; data?: { runId?: string } })
        .filter(event => event.type?.startsWith('tool-workflow/'))
      expect(events.map(event => event.type)).toEqual(afterShutdown.recordTypes)
      expect(new Set(events.map(event => event.data?.runId)).size).toBe(1)
      expect(events[0]?.data?.runId).toBeTruthy()
      return
    }
    expect(result.finalResponse, JSON.stringify(proof)).toBe(expected.reply)
    expect(proof).toEqual(expected[mode])
  })
})
