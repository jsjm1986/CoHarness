import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { realpathSync, mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import {
  ExternalBindingStore,
  EXTERNAL_TURN_OUTCOME_UNKNOWN,
  externalMemberTurn,
  type ExternalTurnBound,
  type ExternalTurnOutcome,
} from '@deepseek-ai/dsh-subagent/external'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { spawnSubprocess } from '@deepseek-ai/dsh-subprocess-local/src/spawn.ts'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import * as acp from '../src/index.ts'
import {
  ACP_MEMBER_MODEL,
  ACP_MEMBER_ROUTE,
  AcpMemberAdapter,
  AcpMemberTransport,
  type AcpMemberConfig,
} from '../src/member.ts'
import type { PermissionPolicy } from '../src/run.ts'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'

/**
 * Keyless member tests for persistent ACP children: the scripted mock agent
 * gains `loadSession` + a durable transcript file, so the member path —
 * session/new, session/load resume, pending recovery, restart rebinding, and
 * the no-replay rule — runs end to end over real ACP stdio subprocesses.
 */

const mockServer = fileURLToPath(new URL('./mock-acp-server.ts', import.meta.url))
const signal = new AbortController().signal

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-member-'))
  roots.push(dir)
  return dir
}

function memberConfig(
  dir: string,
  env: Record<string, string>,
  permission: PermissionPolicy = 'reject',
): AcpMemberConfig {
  return {
    command: process.execPath,
    args: [mockServer],
    cwd: dir,
    permission,
    env,
    disposeEofGraceMs: 500,
    disposeGraceMs: 1_000,
  }
}

function userMessages(texts: string[]) {
  return texts.map(text => createUserMessage({
    content: [{ type: 'text' as const, text }],
    source: { kind: 'user' as const },
  }))
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/** Collect one member session turn's pieces (prompt-bound, bound, or outcome). */
async function collectTurn(
  turn: AsyncIterable<string | ExternalTurnBound | ExternalTurnOutcome>,
): Promise<(string | ExternalTurnBound | ExternalTurnOutcome)[]> {
  const pieces: (string | ExternalTurnBound | ExternalTurnOutcome)[] = []
  for await (const piece of turn) pieces.push(piece)
  return pieces
}

function outcomeText(chunks: StreamChunk[]): string {
  return chunks
    .filter((c): c is StreamChunk & { type: 'text-delta'; text: string } => c.type === 'text-delta')
    .map(c => c.text)
    .join('')
}

interface TranscriptEntry { sessionId: string; role: string; text: string }
function transcriptRead(file: string): TranscriptEntry[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n').filter(l => l !== '')
    .map(l => JSON.parse(l) as TranscriptEntry)
}

describe('AcpMemberTransport', () => {
  it.each(['initialize', 'load', 'new', 'prompt'])('cancels and reaps a real ACP child with an unanswered %s request', async (method) => {
    const dir = root()
    const ready = join(dir, 'held')
    const controller = new AbortController()
    const reason = new Error('member cancelled')
    const id = SessionId('member')
    const store = new ExternalBindingStore(join(dir, 'bindings.jsonl'))
    if (method === 'load') store.bind(id, 'bound-acp-session')
    let child: SubprocessHandle | undefined
    const transport = new AcpMemberTransport(memberConfig(dir, {
      MOCK_LOAD_SESSION: '1',
      MOCK_HELD_METHOD: method,
      MOCK_HELD_READY_FILE: ready,
    }), (spec) => {
      child = spawnSubprocess(spec)
      return child
    })
    let error: unknown
    const turn = collect(externalMemberTurn({
      sessionId: id, messages: userMessages(['continue']), signal: controller.signal,
    }, store, transport)).catch((failure: unknown) => { error = failure })
    try {
      await vi.waitFor(() => { expect(existsSync(ready)).toBe(true) }, { timeout: 5_000 })
      controller.abort(reason)
      await vi.waitFor(() => { expect(error).toBe(reason) }, { timeout: 5_000 })
      expect(await child?.waitForExit()).toBe(true)
    } finally {
      controller.abort(reason)
      child?.terminate()
      await child?.waitForExit()
      await turn
    }
  })

  it('rejects probe when the agent cannot load sessions', async () => {
    const dir = root()
    const transport = new AcpMemberTransport(memberConfig(dir, {}), spawnSubprocess)
    await expect(transport.probe(signal)).rejects.toThrow(/loadSession/)
  })

  it('accepts probe when the agent advertises loadSession', async () => {
    const dir = root()
    const transport = new AcpMemberTransport(
      memberConfig(dir, { MOCK_LOAD_SESSION: '1' }),
      spawnSubprocess,
    )
    await expect(transport.probe(signal)).resolves.toBeUndefined()
  })
})

describe('externalMemberTurn over ACP', () => {
  const loadEnv = (transcript: string): Record<string, string> => ({
    MOCK_LOAD_SESSION: '1',
    MOCK_TRANSCRIPT_FILE: transcript,
    MOCK_SESSION_ID: 'acp-session-1',
    MOCK_TEXT: 'mock answer',
  })

  it('creates a durable session on the first turn and resumes it on the next', async () => {
    const dir = root()
    const transcript = join(dir, 'transcript.jsonl')
    const env = loadEnv(transcript)
    const child = SessionId('child-1')
    const store = new ExternalBindingStore(join(dir, 'bindings.jsonl'))
    const transport = new AcpMemberTransport(memberConfig(dir, env), spawnSubprocess)

    const first = await collect(externalMemberTurn(
      { sessionId: child, messages: userMessages(['first task']), signal },
      store, transport,
    ))
    expect(outcomeText(first)).toBe('mock answer')
    expect(store.binding(child)?.externalId).toBe('acp-session-1')

    // Second call re-attaches to the SAME durable ACP session: the mock's
    // transcript proves both turns landed on session acp-session-1.
    const second = await collect(externalMemberTurn(
      { sessionId: child, messages: userMessages(['first task', 'follow up']), signal },
      store, transport,
    ))
    expect(outcomeText(second)).toBe('mock answer')
    const entries = transcriptRead(transcript)
    expect(entries).toHaveLength(4)
    expect(entries.map(e => `${e.sessionId}:${e.role}`)).toEqual([
      'acp-session-1:user', 'acp-session-1:agent',
      'acp-session-1:user', 'acp-session-1:agent',
    ])
  })

  it('reloads the binding from the store after a restart', async () => {
    const dir = root()
    const transcript = join(dir, 'transcript.jsonl')
    const env = loadEnv(transcript)
    const child = SessionId('child-1')
    const file = join(dir, 'bindings.jsonl')

    const first = new ExternalBindingStore(file)
    const transport = new AcpMemberTransport(memberConfig(dir, env), spawnSubprocess)
    await collect(externalMemberTurn(
      { sessionId: child, messages: userMessages(['first task']), signal },
      first, transport,
    ))

    // A fresh store instance over the same file — the post-restart read model.
    const revived = new ExternalBindingStore(file)
    expect(revived.binding(child)?.externalId).toBe('acp-session-1')
    const second = await collect(externalMemberTurn(
      { sessionId: child, messages: userMessages(['first task', 'follow up']), signal },
      revived, transport,
    ))
    expect(outcomeText(second)).toBe('mock answer')
    expect(transcriptRead(transcript)).toHaveLength(4)
  })

  it('refuses replayed assistant chunks as completion and does not resend', async () => {
    const dir = root()
    const transcript = join(dir, 'transcript.jsonl')
    const env = loadEnv(transcript)
    const child = SessionId('child-1')
    const messages = userMessages(['task one'])
    const store = new ExternalBindingStore(join(dir, 'bindings.jsonl'))

    store.bind(child, 'acp-session-1')
    store.markPending(child, {
      prompt: 'task one',
      throughMessageId: messages[0]!.id,
    })
    const { appendFileSync } = await import('node:fs')
    appendFileSync(transcript, JSON.stringify({ sessionId: 'acp-session-1', role: 'user', text: 'task one' }) + '\n')
    appendFileSync(transcript, JSON.stringify({ sessionId: 'acp-session-1', role: 'agent', text: 'settled answer' }) + '\n')

    const transport = new AcpMemberTransport(memberConfig(dir, env), spawnSubprocess)
    await expect(collect(externalMemberTurn(
      { sessionId: child, messages, signal },
      store, transport,
    ))).rejects.toMatchObject({ code: EXTERNAL_TURN_OUTCOME_UNKNOWN })
    // The prompt was NOT re-issued: the transcript still holds one exchange.
    expect(transcriptRead(transcript)).toHaveLength(2)
    expect(store.binding(child)?.pending).toBeUndefined()
  })

  it('does not resend a bound prompt absent from loaded history', async () => {
    const dir = root()
    const transcript = join(dir, 'transcript.jsonl')
    const env = loadEnv(transcript)
    const child = SessionId('child-1')
    const messages = userMessages(['lost task'])
    const store = new ExternalBindingStore(join(dir, 'bindings.jsonl'))
    store.bind(child, 'acp-session-1')
    store.markPending(child, {
      prompt: 'lost task',
      throughMessageId: messages[0]!.id,
    })

    const transport = new AcpMemberTransport(memberConfig(dir, env), spawnSubprocess)
    await expect(collect(externalMemberTurn(
      { sessionId: child, messages, signal },
      store, transport,
    ))).rejects.toMatchObject({ code: EXTERNAL_TURN_OUTCOME_UNKNOWN })
    expect(transcriptRead(transcript)).toHaveLength(0)
  })

  it('drops an unprovable pending prompt rather than resending it', async () => {
    const dir = root()
    const transcript = join(dir, 'transcript.jsonl')
    const env = loadEnv(transcript)
    const child = SessionId('child-1')
    const messages = userMessages(['unknown task'])
    const store = new ExternalBindingStore(join(dir, 'bindings.jsonl'))
    store.bind(child, 'acp-session-1')
    store.markPending(child, {
      prompt: 'unknown task',
      throughMessageId: messages[0]!.id,
    })
    // The transcript shows the prompt arrived but no answer settled.
    const { appendFileSync } = await import('node:fs')
    appendFileSync(transcript, JSON.stringify({ sessionId: 'acp-session-1', role: 'user', text: 'unknown task' }) + '\n')

    const transport = new AcpMemberTransport(memberConfig(dir, env), spawnSubprocess)
    await expect(collect(externalMemberTurn(
      { sessionId: child, messages, signal },
      store, transport,
    ))).rejects.toMatchObject({ code: EXTERNAL_TURN_OUTCOME_UNKNOWN })
    // Still one user entry: nothing was resent.
    expect(transcriptRead(transcript).filter(e => e.role === 'user')).toHaveLength(1)
    // The cursor advanced past the abandoned prompt so later calls proceed.
    expect(store.binding(child)?.pending).toBeUndefined()
  })
})

describe('ACP member plugin composition', () => {
  it('loads one-shot only when resume is off, and needs no llm service', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await expect(ctx.plugin(acp, {
      providerName: 'acp',
      command: process.execPath,
      args: [mockServer],
      permission: 'reject',
      env: {},
    })).resolves.toBeDefined()
  })

  it('fails loud when resume is on without the llm service', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await expect(ctx.plugin(acp, {
      providerName: 'acp',
      command: process.execPath,
      args: [mockServer],
      resume: true,
      permission: 'reject',
      env: {},
    })).rejects.toThrow(/llm/)
  })

  it('restores distinct named routes and binding files when the LLM service is replaced', async () => {
    const dir = root()
    const stateDir = join(dir, 'state')
    const ctx = new Context()
    contexts.push(ctx)
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
    const first = await ctx.plugin(LlmRuntime)
    const entries = [['alpha-acp', true], ['beta-acp', false]] as const
    for (const [providerName, legacyMemberRoute] of entries) {
      await ctx.plugin(acp, {
        providerName, legacyMemberRoute, command: process.execPath, args: [mockServer],
        resume: true, permission: 'reject', stateDir, memberCwd: dir,
        env: { MOCK_LOAD_SESSION: '1', MOCK_TEXT: providerName },
      })
    }
    const routes = entries.map(([name]) => ctx.subagents.getProvider(name)!.agentRouteDefaults!.provider)
    expect(routes[0]).toBe(ACP_MEMBER_ROUTE)
    expect(routes[1]).not.toBe(routes[0])
    expect(ctx.llm.listProviders().map(provider => provider.id).sort()).toEqual([...routes].sort())
    await expect(ctx.plugin(acp, {
      providerName: 'another-legacy-owner', legacyMemberRoute: true,
      command: process.execPath, args: [mockServer], env: {}, resume: true, permission: 'reject', stateDir,
    })).rejects.toThrow('an adapter for provider "acp-member" is already registered')
    expect(ctx.subagents.getProvider('another-legacy-owner')).toBeUndefined()
    await first.dispose()
    await ctx.plugin(LlmRuntime)
    expect(ctx.llm.listProviders().map(provider => provider.id).sort()).toEqual([...routes].sort())
    for (const [index, [name]] of entries.entries()) {
      const session = ctx.sessions.create(SessionId(name), { meta: { cwd: dir } })
      ctx.agents.register({ id: session.id, session, ctx, status: 'idle' } as Agent)
      expect(outcomeText(await collect(ctx.llm.stream({
        provider: routes[index]!, model: ACP_MEMBER_MODEL, messages: userMessages(['task']), sessionId: session.id,
      })))).toBe(name)
    }
    expect(readdirSync(stateDir).sort()).toEqual([expect.stringMatching(/^acp-[a-f0-9]+\.jsonl$/), 'acp.jsonl'])
  })

  it.each([false, true])('routes ACP member and one-shot calls to the selected world (remote=%s)', async (remote) => {
    const dir = root()
    const transcript = join(dir, 'transcript.jsonl')
    const ctx = new Context()
    contexts.push(ctx)
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    const target = remote ? new Context() : ctx
    if (remote) {
      contexts.push(target)
      await target.plugin(LocalSubprocessRuntime)
      vi.spyOn(await import('@deepseek-ai/dsh-subagent'), 'resolveChildExecution').mockResolvedValue({
        cwd: dir, remote: true, target: 'ssh:17', subprocess: target.subprocess,
      })
      vi.spyOn(target.subprocess, 'resolveExecutable').mockResolvedValue(process.execPath)
    }
    const hostSpawn = remote ? vi.spyOn(ctx.subprocess, 'spawn') : undefined
    const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(acp, {
      providerName: 'acp',
      command: process.execPath,
      args: [mockServer],
      resume: true,
      permission: 'reject',
      stateDir: join(dir, 'state'),
      memberCwd: dir,
      env: {
        MOCK_LOAD_SESSION: '1',
        MOCK_TRANSCRIPT_FILE: transcript,
        MOCK_SESSION_ID: 'acp-session-1',
        MOCK_TEXT: 'member answer',
      },
    })
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    const memberSession = ctx.sessions.create(SessionId('member-child'), { meta: { cwd: dir } })
    ctx.agents.register({ id: memberSession.id, session: memberSession, ctx, status: 'idle' } as Agent)
    const chunks = await collect(ctx.llm.stream({
      provider: ACP_MEMBER_ROUTE,
      model: 'acp',
      messages: userMessages(['member task']),
      sessionId: SessionId('member-child'),
    }))
    expect(outcomeText(chunks)).toBe('member answer')
    expect(transcriptRead(transcript)).toHaveLength(2)
    if (remote) {
      const run = await ctx.subagents.start('acp', { parent: { id: memberSession.id, session: memberSession, ctx } as Agent,
        prompt: [{ type: 'text', text: 'one shot' }], signal })
      expect((await run.result).stopReason).toBe('completed')
      await run.dispose()
      expect(hostSpawn).not.toHaveBeenCalled()
    }
  })

  it('keeps two member workspaces distinct through real ACP processes without a memberCwd override', async () => {
    const dir = root(), ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(acp, {
      providerName: 'acp', permission: 'reject', command: process.execPath, args: [mockServer], resume: true,
      stateDir: join(dir, 'bindings'), env: { MOCK_LOAD_SESSION: '1', MOCK_ECHO_CWD: '1' },
    })
    const owners = []
    for (const name of ['workspace A', '工作区 B']) {
      const cwd = join(dir, name)
      mkdirSync(cwd)
      owners.push(await ctx.agents.create({ sessionId: SessionId(name), meta: { cwd } }))
    }
    try {
      const results = await Promise.all(owners.map(async ({ agent }) => outcomeText(await collect(ctx.llm.stream({
        provider: ACP_MEMBER_ROUTE, model: 'acp', sessionId: agent.id, messages: userMessages(['workspace']),
      })))))
      expect(results).toEqual(owners.map(({ agent }) => {
        const cwd = realpathSync(agent.session.header.cwd!)
        return `${cwd}\n${cwd}`
      }))
    } finally { for (const owner of owners) await owner.dispose() }
  })

  it('rejects startContinuable for a non-resume ACP provider and accepts one with resume', async () => {
    const dir = root()
    const transcript = join(dir, 'transcript.jsonl')
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    const persistedRoot = join(dir, 'sessions')
    await ctx.plugin(JsonlSessionPersistence, { root: persistedRoot })
    await ctx.plugin(AgentLoop, { agents: [] })
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    // A no-op adapter for the parent agent's own route.
    const { LlmAdapter } = await import('@deepseek-ai/dsh-llm')
    class ParentAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new ParentAdapter())

    const memberEnv = {
      MOCK_LOAD_SESSION: '1',
      MOCK_TRANSCRIPT_FILE: transcript,
      MOCK_SESSION_ID: 'acp-member-session',
      MOCK_TEXT: 'member answer',
    }
    await ctx.plugin(acp, {
      providerName: 'acp-one-shot',
      command: process.execPath,
      args: [mockServer],
      permission: 'reject',
      env: memberEnv,
    })
    await ctx.plugin(acp, {
      providerName: 'acp-member',
      command: process.execPath,
      args: [mockServer],
      resume: true,
      permission: 'reject',
      stateDir: join(dir, 'state'),
      memberCwd: dir,
      env: memberEnv,
    })

    const parent = await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
    await expect(ctx.subagents.startContinuable({
      childId: SessionId('rejected-member'),
      provider: 'acp-one-shot',
      label: 'member',
      request: { prompt: [{ type: 'text' as const, text: 'task' }], parent },
      signal,
    })).rejects.toThrow(/does not support continuable children/)

    const started = await ctx.subagents.startContinuable({
      childId: SessionId('accepted-member'),
      provider: 'acp-member',
      label: 'member',
      request: { prompt: [{ type: 'text' as const, text: 'member task' }], parent },
      signal,
    })
    expect(started.messageId).toBeDefined()
    // The member turn runs async; the mock transcript is the durable proof.
    const deadline = Date.now() + 10_000
    while (transcriptRead(transcript).length < 2) {
      if (Date.now() > deadline) throw new Error('member turn never reached the ACP agent')
      await new Promise(r => setTimeout(r, 25))
    }
    const entries = transcriptRead(transcript)
    expect(entries[0]).toMatchObject({ sessionId: 'acp-member-session', role: 'user' })
    // The delivered prompt is the child Agent's assembled first user message:
    // the task text plus its runtime-context and delegation preamble.
    expect(entries[0]!.text).toContain('member task')
    expect(entries[1]).toMatchObject({ sessionId: 'acp-member-session', role: 'agent', text: 'member answer' })
  })
})

describe('AcpMemberSession surface', () => {
  it('rejects a turn on a session whose session/new carried no id, and disposes without cancel', async () => {
    const dir = root()
    const transport = new AcpMemberTransport(
      memberConfig(dir, { MOCK_MISSING_SESSION_ID: '1' }),
      spawnSubprocess,
    )
    const session = await transport.open(undefined, signal)
    expect(session.externalId).toBeUndefined()
    await expect(collectTurn(session.turn('task', signal)))
      .rejects.toThrow('prompt issued before the ACP session opened')
    // An unbound session has nothing to cancel remotely: dispose still tears
    // the child down and stays idempotent.
    await session.dispose()
    await session.dispose()
  })

  it('rejects a turn on an aborted signal before the prompt issues', async () => {
    const dir = root()
    const transport = new AcpMemberTransport(memberConfig(dir, {}), spawnSubprocess)
    const session = await transport.open(undefined, signal)
    const controller = new AbortController()
    controller.abort()
    await expect(collectTurn(session.turn('task', controller.signal)))
      .rejects.toThrow('turn aborted before the prompt was issued')
    await session.dispose()
    // The idempotent guard makes a second dispose a no-op.
    await session.dispose()
  })

  it('folds session updates only for the bound id and only for text message chunks', async () => {
    const dir = root()
    const transport = new AcpMemberTransport(memberConfig(dir, {}), spawnSubprocess)
    const session = await transport.open(undefined, signal)
    const sessionId = session.externalId as string
    expect(sessionId).toBeDefined()

    // A notification for a foreign session id is dropped.
    session.pushUpdate('foreign-id', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'stray' },
    })
    // A non-message update is consumed but never accumulated.
    session.pushUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking' },
    })
    // A message chunk with non-text content carries no text.
    session.pushUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'resource', resource: { uri: 'file:///x' } },
    })
    // A user chunk outside the load window is folded into neither the
    // transcript nor the turn text.
    session.pushUpdate(sessionId, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'user echo' },
    })

    // The prompt now answering proves none of the above text leaked into it.
    const pieces = await collectTurn(session.turn('task', signal))
    expect(pieces).toEqual([{ text: 'mock child answer' }])
    await session.dispose()
  })

  it('streams past a thought chunk without letting it into the turn text', async () => {
    const dir = root()
    const store = new ExternalBindingStore(join(dir, 'bindings.jsonl'))
    const transport = new AcpMemberTransport(
      memberConfig(dir, { MOCK_THOUGHT: '1', MOCK_TEXT: 'settled' }),
      spawnSubprocess,
    )
    const chunks = await collect(externalMemberTurn(
      { sessionId: SessionId('child-thought'), messages: userMessages(['task']), signal },
      store, transport,
    ))
    expect(outcomeText(chunks)).toBe('settled')
  })

  it('cancels the remote turn on dispose, best-effort when the child is already dead', async () => {
    const dir = root()
    const handles: SubprocessHandle[] = []
    const transport = new AcpMemberTransport(
      memberConfig(dir, {}),
      (spec: SubprocessSpawnSpec) => {
        const handle = spawnSubprocess(spec)
        handles.push(handle)
        return handle
      },
    )
    const session = await transport.open(undefined, signal)
    const child = handles[0]!
    child.stdin!.destroy()
    child.terminate()
    await child.waitForExit()
    // The cancel notify cannot reach a dead child; the failure stays swallowed.
    await session.dispose()
  })
})

describe('AcpMemberTransport startup failures', () => {
  it('rejects resuming a bound session when the agent cannot load sessions', async () => {
    const dir = root()
    const transport = new AcpMemberTransport(memberConfig(dir, {}), spawnSubprocess)
    await expect(transport.open('acp-session-1', signal))
      .rejects.toThrow('does not advertise `loadSession`')
  })

  it('rejects open and probe on an already-aborted signal', async () => {
    const dir = root()
    const transport = new AcpMemberTransport(memberConfig(dir, {}), spawnSubprocess)
    const controller = new AbortController()
    controller.abort()
    await expect(transport.probe(controller.signal))
      .rejects.toThrow('open aborted before the child spawned')
    await expect(transport.open(undefined, controller.signal))
      .rejects.toThrow('open aborted before the child spawned')
  })

  it('rejects a child handle that dropped a piped protocol stream', async () => {
    const dir = root()
    const stubHandle: SubprocessHandle = {
      pid: undefined,
      control: undefined,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      collected: {},
      done: new Promise(() => {}),
      terminate: () => {},
      waitForExit: async () => true,
    }
    const transport = new AcpMemberTransport(memberConfig(dir, {}), () => stubHandle)
    await expect(transport.open(undefined, signal))
      .rejects.toThrow('dropped a piped protocol stream')
  })

  it('disposes the child and rethrows when initialize fails', async () => {
    const dir = root()
    const transport = new AcpMemberTransport(
      memberConfig(dir, { MOCK_CRASH_ON_INITIALIZE: '1' }),
      spawnSubprocess,
    )
    await expect(transport.open(undefined, signal)).rejects.toThrow()
  })

  it.each(['initialization', 'session opening'] as const)('preserves a %s failure alongside its cleanup failure', async (stage) => {
    const initialization = stage === 'initialization'
    const cleanupError = new Error('managed range wait failed')
    const transport = new AcpMemberTransport(
      memberConfig(root(), initialization ? { MOCK_CRASH_ON_INITIALIZE: '1' } : {}),
      (spec) => {
        const child = spawnSubprocess(spec)
        return {
          ...child,
          waitForExit: async (waitSignal) => {
            if (waitSignal !== undefined) throw cleanupError
            return child.waitForExit()
          },
        }
      },
    )
    const failure = await transport.open(initialization ? undefined : 'acp-session-1', signal).catch((error: unknown) => error)
    if (!(failure instanceof AggregateError)) throw new Error('Expected startup and cleanup failures', { cause: failure })
    expect(failure.message).toBe(`subagent-acp member: ${stage} and cleanup failed`)
    const failures: readonly unknown[] = failure.errors
    const [startupFailure, cleanupFailure] = failures
    expect(startupFailure).toBeInstanceOf(Error)
    if (!initialization) expect(String(startupFailure)).toContain('does not advertise `loadSession`')
    expect(cleanupFailure).toBe(cleanupError)
  })
})

describe('AcpMemberTransport permission policy', () => {
  function memberTurnChunks(
    dir: string,
    env: Record<string, string>,
    permission: PermissionPolicy,
  ): Promise<StreamChunk[]> {
    const store = new ExternalBindingStore(join(dir, 'bindings.jsonl'))
    const transport = new AcpMemberTransport(
      memberConfig(dir, env, permission),
      spawnSubprocess,
    )
    return collect(externalMemberTurn(
      { sessionId: SessionId('child-permission'), messages: userMessages(['task']), signal },
      store, transport,
    ))
  }

  it('selects an allow option under the allow policy', async () => {
    const chunks = await memberTurnChunks(root(), { MOCK_PERMISSION: '1' }, 'allow')
    expect(outcomeText(chunks)).toBe('mock child answer')
  })

  it('cancels the prompt under the allow policy when no allow option exists', async () => {
    await expect(memberTurnChunks(
      root(),
      { MOCK_PERMISSION: '1', MOCK_NO_ALLOW: '1' },
      'allow',
    )).rejects.toThrow('turn ended with cancelled')
  })

  it('cancels every permission prompt under the reject policy', async () => {
    await expect(memberTurnChunks(root(), { MOCK_PERMISSION: '1' }, 'reject')).rejects.toThrow('turn ended with cancelled')
  })
})

describe('AcpMemberAdapter', () => {
  it('reports the fixed member model and rejects auxiliary calls', async () => {
    const dir = root()
    const adapter = new AcpMemberAdapter(
      new AcpMemberTransport(memberConfig(dir, {}), spawnSubprocess),
      new ExternalBindingStore(join(dir, 'bindings.jsonl')),
    )
    expect(adapter.providerInfo('route-x')).toEqual({ id: 'route-x', name: 'ACP member' })
    await expect(adapter.listModels('route-x')).resolves.toEqual([
      { provider: 'route-x', id: ACP_MEMBER_MODEL, name: 'ACP member' },
    ])
    expect(() => adapter.stream({
      provider: ACP_MEMBER_ROUTE,
      model: ACP_MEMBER_MODEL,
      messages: userMessages(['x']),
      purpose: 'compaction',
      sessionId: SessionId('child-1'),
    })).toThrow('auxiliary model calls')
  })
})

describe('ACP member plugin defaults', () => {
  it('derives member workspace from the member Session working directory when memberCwd is omitted', async () => {
    const dir = root()
    const ctx = new Context()
    contexts.push(ctx)
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(acp, {
      providerName: 'acp-member-cwd',
      command: process.execPath,
      args: [mockServer],
      resume: true,
      permission: 'reject',
      stateDir: join(dir, 'state'),
      env: {},
    })
    expect(ctx.subagents.getProvider('acp-member-cwd')).toBeDefined()
  })

  it('registers the default store without capturing a workspace at plugin load', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(acp, {
      providerName: 'acp-member-defaults',
      command: process.execPath,
      args: [mockServer],
      resume: true,
      permission: 'reject',
      env: {},
    })
    expect(ctx.subagents.getProvider('acp-member-defaults')).toBeDefined()
  })
})
