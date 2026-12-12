/** Drive the foreground workflow tool and read its durable result from a fresh Host. */
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionDraftId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tool-workflow'
import { LlmAdapter, type StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'

class WorkflowAdapter extends LlmAdapter {
  private first = true

  override async * stream(): AsyncIterable<StreamChunk> {
    if (this.first) {
      this.first = false
      const id = ToolCallId('check')
      const args = JSON.stringify({
        meta: { name: 'check', description: 'Run a foreground task' },
        script: 'return await pipeline([1], () => agent("check"))',
      })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: 'workflow', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'workflow', arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'The child result was unavailable.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const config = process.argv[2]
if (config === undefined) throw new Error('Missing headless configuration')
const sessionId = SessionId('browser-task')
const cwd = process.cwd()
async function openHost(path: string) {
  const ctx = await boot('workflow-draft', path, [
    { id: 'llm-deepseek', disabled: true },
    { id: 'persistence', config: { root: join(cwd, 'sessions'), compression: 'zstd' } },
    { id: 'agent-spine', config: { agents: [], workspaceContext: false, skills: { enabled: false }, toolBash: false, toolJobs: false, goals: false } },
    { id: 'workflow-ptc', config: { provider: 'fixture' } },
  ])
  const api = createApiProxy(ctx, { cwd, defaultModelSelection: () => ({ provider: 'fixture', model: 'chat' }) })
  return { ctx, api }
}

const live = await openHost(config)
try {
  const ctx = live.ctx
  ctx.effect(() => ctx.llm.registerAdapter(['fixture'], new WorkflowAdapter()))
  let attempts = 0
  ctx.effect(() => ctx.subagents.registerProvider({
    name: 'fixture', inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
    start: async () => ({
      id: SessionId('task-child'), localAgent: undefined,
      result: Promise.reject(new Error('result unavailable')),
      async dispose() {
        if (++attempts === 1) throw new Error('cleanup unavailable')
      },
    }),
  }))
  const created = await live.api.sessions.create({ rpcId: RpcId('create'), payload: {
    sessionId, draftId: SessionDraftId('browser-draft'), cwd,
  } })
  if (!created.result.ok) throw new Error(created.result.error.message)
  const sent = await live.api.sessions.prompt({ rpcId: RpcId('send'), payload: {
    sessionId, mode: 'queue', requestId: RpcId('submission'), durable: true,
    content: [{ type: 'text', text: 'Run the workflow.' }],
  } })
  if (!sent.result.ok) throw new Error(sent.result.error.message)
  await ctx.agents.get(sessionId)!.whenIdle()
} finally { await live.ctx.fiber.dispose() }

const cold = await openHost(config)
try {
  const list = await cold.api.sessions.list({ rpcId: RpcId('list'), payload: {} })
  if (!list.result.ok) throw new Error(list.result.error.message)
  const { events } = await cold.ctx.sessionPersistence.inspect(sessionId)
  for (const event of events) {
    if (event.type === 'tool-workflow/run-end') process.stdout.write(`workflow ${event.data.stopReason}\n`)
    if (event.type === 'tool/result') {
      const message = event.data.message
      if (!message.isError || !/result unavailable[\s\S]*cleanup unavailable/.test(JSON.stringify(message.content))) {
        throw new Error(`Unexpected tool result: ${JSON.stringify(message.content)}`)
      }
      process.stdout.write('tool failure with primary and cleanup diagnostics\n')
    }
  }
  for (const item of list.result.value.items) {
    if (!item.blank) process.stdout.write(`visible ${item.sessionId}\n`)
  }
} finally { await cold.ctx.fiber.dispose() }
