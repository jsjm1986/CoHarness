/** A browser-created Session must survive a new Host without the projection cache. */
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionDraftId } from '@deepseek-ai/dsh-session/types'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { createApiProxy } from '../src/api-proxy.ts'
import { RpcId } from '../src/api/rpc.ts'

class Reply extends LlmAdapter {
  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Hello' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function host(root: string, compression: 'none' | 'zstd') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['fixture'], new Reply())
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storage = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storage)
  ctx.provide('storageDomain', storage)
  await ctx.plugin(WorkspaceRegistry)
  const api = createApiProxy(ctx, { cwd: root, defaultModelSelection: () => ({ provider: 'fixture', model: 'chat' }) })
  return { ctx, api }
}

it.each(['zstd', 'none'] as const)('lists a completed browser chat after restarting a %s Host without a projection checkpoint', async (compression) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-chat-restart-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const { ctx, api } = await host(root, compression)
  const sessionId = SessionId('browser-chat')
  const create = await api.sessions.create({ rpcId: RpcId('create'), payload: {
    defaultWorkspace: true, draftId: SessionDraftId('draft-browser-chat'), sessionId,
  } })
  expect(create.result).toMatchObject({ ok: true, value: { sessionId } })
  const prompt = await api.sessions.prompt({ rpcId: RpcId('prompt'), payload: {
    sessionId, mode: 'queue', requestId: RpcId('submission'), durable: true, content: [{ type: 'text', text: 'Hello' }],
  } })
  expect(prompt.result).toMatchObject({ ok: true, value: { accepted: true } })
  await ctx.agents.get(sessionId)!.whenIdle()
  await ctx.fiber.dispose()

  const cold = await host(root, compression)
  const [snapshot] = await cold.ctx.sessionPersistence.listSnapshots()
  expect(snapshot?.header).toMatchObject({ id: sessionId, draft: true })
  const location = cold.ctx.sessionPersistence.locate(snapshot!.header)!
  const original = await readFile(location.path)
  const probe = vi.spyOn(cold.ctx.sessionPersistence, 'readListedPrefix')
  expect(snapshot?.sizeBytes).toBeGreaterThan(1024)
  const listed = await cold.api.sessions.list({ rpcId: RpcId('list'), payload: {} })
  const log = await cold.ctx.sessionPersistence.inspect(sessionId)
  expect(log.events.map(event => event.type)).toEqual(expect.arrayContaining(['user/message', 'assistant/message']))
  expect(listed.result).toMatchObject({ ok: true, value: { items: [{ sessionId, blank: false }] } })
  expect((await cold.api.sessions.list({ rpcId: RpcId('list-again'), payload: {} })).result).toEqual(listed.result)
  expect(probe).toHaveBeenCalledOnce()
  expect(cold.ctx.sessions.get(sessionId)).toBeUndefined()
  expect(await readFile(location.path)).toEqual(original)
})
