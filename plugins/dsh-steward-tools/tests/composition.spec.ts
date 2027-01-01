import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as StewardTools from '../src/index.ts'

async function setup(response?: object) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  const request = vi.fn(async () => new Response(JSON.stringify(response)))
  ctx.provide('gatewayRuntime', { request } as never)
  const fiber = await ctx.plugin(StewardTools)
  return { ctx, fiber, request }
}

describe('dsh-steward-tools composition', () => {
  it.each([true, false])('renders a dry-run plan with truncated=%s through the tool executor', async truncated => {
    const { ctx, request } = await setup({
      classification: 'write', dryRun: true, columns: ['QUERY PLAN'],
      rows: null, plan: [{ 'QUERY PLAN': 'Update on projects' }], rowCount: truncated ? 2 : 1, truncated,
    })
    const { signal } = new AbortController()
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: ToolCallId('dry-run-plan'), name: 'steward_query',
        arguments: JSON.stringify({ sql: 'UPDATE projects SET active = false', dry_run: true, row_limit: 1 }),
      }],
      signal,
    })
    const result = batch.results[0]!.result
    expect(result.isError).not.toBe(true)
    expect(result.content).toEqual([{
      type: 'text',
      text: 'Dry run plan:\n{"QUERY PLAN":"Update on projects"}'
        + (truncated ? '\n(result truncated — raise row_limit or narrow the statement)' : ''),
    }])
    expect(request).toHaveBeenCalledWith('/internal/runtime/steward/query', {
      method: 'POST', signal: expect.any(AbortSignal), headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sql: 'UPDATE projects SET active = false', dryRun: true, rowLimit: 1 }),
    })
  })

  it('refuses diagnostics without a verified execution before Gateway dispatch', async () => {
    const { ctx, request } = await setup()
    const { results } = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('no-scope'), name: 'steward_diagnostics', arguments: '{}' }],
      signal: new AbortController().signal,
    })
    expect(results[0]!.result.isError).toBe(true)
    expect(JSON.stringify(results[0]!.result)).toContain('需要已验证的运维对话')
    expect(request).not.toHaveBeenCalled()
  })

  it('registers the steward channel section and the audited SQL tool', async () => {
    const { ctx } = await setup()
    const prompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(prompt).toContain('resident maintenance channel')
    expect(prompt).toContain('steward_query')
    expect(prompt).toContain('steward_diagnostics')
    expect(prompt).toContain('lastCompleted')
    expect(prompt).toContain('Diagnosis is read-only')
    expect(prompt).toContain('whether the current Host is still serving')
    expect(prompt).toContain('Only an administrator can authorize one retry')
    expect(prompt).toContain('Never use SQL to change startup protection.')
    expect(prompt).not.toContain('release a hold')
    expect(ctx.tools.schemas().map(schema => schema.name)).toContain('steward_query')
  })

  it('includes the complete original statement in the write approval', async () => {
    const { ctx, request } = await setup()
    const capture = vi.fn()
    ctx.on('tools/pre-execute', async (_exec, next) => {
      const decision = await next()
      capture(decision)
      return decision
    }, { prepend: true })
    const sql = `  /* Approve this maintenance change /* audit note */ ${'x'.repeat(2100)} */\nUPDATE projects SET active = false\nWHERE id = 12  `
    await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('review-full-write'), name: 'steward_query', arguments: JSON.stringify({ sql }) }],
      signal: new AbortController().signal,
    })
    expect(capture).toHaveBeenCalledWith({ kind: 'ask', reason: `steward write statement: ${sql}` })
    expect(request).not.toHaveBeenCalled()
  })

  it('removes the section and the tool when the plugin fiber is disposed', async () => {
    const { ctx, fiber } = await setup()
    await fiber.dispose()
    expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain('resident maintenance channel')
    expect(ctx.tools.schemas().map(schema => schema.name)).not.toContain('steward_query')
    expect(ctx.tools.schemas().map(schema => schema.name)).not.toContain('steward_diagnostics')
  })
})
