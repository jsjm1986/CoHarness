import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { codingHarness, finalText, SYSTEM_PROMPT, waitForIdle } from './harness.ts'
import { SessionId } from '@deepseek-ai/dsh-session'

/**
 * Key-gated smoke for mid-session compaction. It verifies the compact event
 * pair, replacement of older surface nodes, and a final answer after compaction.
 */
// The keyless headless snapshot pins deterministic overflow recovery; this test
// remains the independent live-provider smoke for organic pressure and summary quality.

let workdir: string | undefined
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (workdir !== undefined) await rm(workdir, { recursive: true, force: true })
  workdir = undefined
})

describe.skipIf(!process.env.DEEPSEEK_API_KEY)('compaction: a long session compacts mid-flight and keeps running', () => {
  it('summarizes older history into a checkpoint without breaking the task', async () => {
    workdir = await mkdtemp(join(tmpdir(), 'dsh-compaction-'))
    for (let i = 1; i <= 4; i++) {
      await writeFile(join(workdir, `file${i}.txt`), `This is file number ${i}. `.repeat(50))
    }

    // Reasoning tokens count toward the summary call's generation cap: the
    // default thinking effort can consume a tight cap before any checkpoint
    // text, so keep it well above the retained region.
    ctx = await codingHarness(workdir, {
      persona: SYSTEM_PROMPT,
      modelContextWindow: 12_288,
      compact: {
        thresholdRatio: 0.5,
        retainTokens: 400,
        headroomTokens: 200,
        summarizationProvider: '',
        summarizationModel: '',
        maxTokens: 4096,
        compactionRetries: 1,
      },
      persistenceRoot: join(workdir, '.sessions'),
    })
    const agent = await ctx.agentLoop.create(SessionId('e2e-compaction'), {
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      // Reserve the conversation budget for tool calls and the visible answer.
      reasoningEffort: ReasoningEffortId('off'),
      maxTokens: 2048,
    }, { cwd: workdir })

    // The older trace alone exceeds the 6144-token pressure threshold. The
    // recent trace fills the 400-token retained tail even with one-word replies.
    for (const [length, observation] of [
      [240, 'The scheduler gave the next runnable worker a time slice. The worker used its quantum and returned to the queue.'],
      [24, 'The virtual page was resident in memory. The translation was cached and no disk access was needed.'],
    ] as const) {
      const trace = Array.from({ length }, (_, i) => `Sample ${i + 1}: ${observation}`).join('\n')
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: `Acknowledge this archived trace briefly. No action is needed.\n${trace}` }],
        source: { kind: 'user' },
      }))
      await waitForIdle(ctx, agent)
    }

    const taskStart = agent.session.seq
    agent.followup(createUserMessage({
      content: [{
        type: 'text',
        text: 'Read file1.txt, file2.txt, file3.txt, and file4.txt one at a '
        + 'time using cat (a separate bash command for each). After reading all four, tell me how '
        + 'many files you read and the number mentioned in file1.txt.',
      }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    const events = [...agent.session.snapshotEvents()]

    // A compaction ran: the start…end bracket landed in the real log.
    const starts = events.filter(e => e.type === 'compaction/start')
    const ends = events.filter(e => e.type === 'compaction/end')
    expect(starts.length).toBeGreaterThan(0)
    expect(ends.length).toBe(starts.length) // every start was released

    // It succeeded at least once: a `compaction/summary` event describing the summary and a
    // replace-op user/message (the surface mutation) both landed.
    const summaries = events.filter(e => e.type === 'compaction/summary')
    expect(summaries.length, JSON.stringify(ends.map(event => event.data.error))).toBeGreaterThan(0)
    const replaceNode = events.find((e) => {
      const se = e as unknown as { type: string; surfaceOp?: unknown }
      return se.type === 'user/message' && typeof se.surfaceOp === 'object' && se.surfaceOp !== null
    })
    expect(replaceNode).toBeDefined()

    // The summary shadowed real older nodes (the surface shrank vs. the raw
    // message-producing event count).
    const summaryData = summaries[0]!.data as { shadowedSeqs: number[] }
    expect(summaryData.shadowedSeqs.length).toBeGreaterThan(0)

    const task = events.slice(taskStart)
    const results = task.filter(event => event.type === 'tool/result')
      .flatMap(event => event.data.message.content.filter(block => block.type === 'text').map(block => block.text))
      .join('\n')
    for (let i = 1; i <= 4; i++) expect(results).toContain(`This is file number ${i}.`)

    const answer = finalText(task).toLowerCase()
    expect(answer.length).toBeGreaterThan(0)
    expect(answer).toMatch(/\b(4|four)\b/)
  }, 300_000)
})
