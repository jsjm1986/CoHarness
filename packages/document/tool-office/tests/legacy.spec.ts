import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished } from 'vitest'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type {} from '@deepseek-ai/dsh-tools'
import * as ToolOffice from '../src/index.ts'

it('retains the original format skills and Office call names without duplicate declarations', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const loop = await mountAgentLoopTestHarness(ctx)
  const fiber = await ctx.plugin(ToolOffice)
  const modelSelection = { provider: 'fixture', model: 'fixture' }
  const agent = await loop.create(SessionId('legacy'), modelSelection)
  const signal = new AbortController().signal
  agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Office' }], source: { kind: 'skill-invocation', name: 'office-docx', form: 'instructions' },
  }), { surfaceOp: 'append' })
  const toolSet = await ctx.tools.resolve({ agent, modelSelection, signal })
  try {
    expect(ctx.tools.schemas(agent, toolSet).map(tool => tool.name).filter(name => /^(?:document|office)_/.test(name)).sort())
      .toEqual(['office_convert', 'office_recalculate', 'office_render'])
    const result = await executeToolFixture(ctx, {
      name: 'office_convert', arguments: { input: 'missing.docx', format: 'pdf' },
      agent, callId: ToolCallId('convert'), signal, toolSet,
    })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('document converter is unavailable')
  } finally { toolSet.dispose() }
  await fiber.dispose()
  expect(ctx.tools.schemas().some(tool => tool.name.startsWith('office_'))).toBe(false)
})
