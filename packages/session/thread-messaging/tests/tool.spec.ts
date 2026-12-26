import { createHash } from 'node:crypto'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { turnBoundaryProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { COLLABORATION_PREFIX, RESULT_PREFIX, instruction, replyAddress } from '../src/protocol.ts'
import { chatRoute } from '../src/tool.ts'

const settings = { enabled: true, crossProject: false, collaborators: false }
const target = { id: 'opaque', title: 'Build', project: 'Library', sessionId: SessionId('build-id') }
const page = { settings, items: [target] }

async function setup(meta: { origin?: 'subagent'; delegationDepth?: number } = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const stop = ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
  const execute = vi.fn<Parameters<typeof chatRoute>[1]>()
  const route = chatRoute(ctx, execute, 2, 10000)
  const session = ctx.sessions.create(SessionId('source'), { meta })
  const agent = { id: session.id, session } as Agent
  session.append('turn/start', { turn: 1 })
  const prompt = (text = 'Please message the build chat', rpcId = 'user-request', second?: string) =>
    session.append('user/message', createUserMessage({
      source: { kind: 'user', rpcId },
      content: (second ? [text, second] : [text]).map(value => ({ type: 'text', text: value })),
    }), { surfaceOp: 'append' })
  const signal = new AbortController().signal
  const send = (address = 'chat:Build', message = 'Test', call = 'send') =>
    route.send(address, message, { agent, signal, callId: ToolCallId(call) } as ToolRunContext)
  return { ctx, session, agent, execute, prompt, route, send, stop, signal }
}

describe('send_message chat addresses', () => {
  it('uses the existing candidate directory for a unique title, ID or session_search hit and keeps retry identity', async () => {
    const { execute, prompt, send, agent, signal } = await setup()
    prompt()
    for (let count = 0; count < 5; count++) {
      execute.mockResolvedValueOnce(page).mockResolvedValueOnce({ settings, accepted: true })
    }
    const id = await send()
    expect(execute).toHaveBeenCalledWith({ action: 'list', source: agent.id, query: 'Build' }, agent, signal)
    expect(execute).toHaveBeenCalledWith({ action: 'send', source: agent.id, mode: 'steer', target: target.id, message: 'Test',
      requestId: id }, agent, signal, { kind: 'task' })
    expect(await send()).toBe(id)
    expect(await send('queue:opaque', 'Run', 'second')).not.toBe(id)
    expect(execute.mock.lastCall![0]).toMatchObject({ mode: 'queue', target: target.id })
    expect(await send('chat:build-id', 'Run', 'third')).not.toBe(id)
    prompt('Try again')
    expect(await send('chat:BUILD')).not.toBe(id)
  })

  it('does not send on missing, duplicate, truncated or disabled discovery and refuses a changed prompt', async () => {
    const { execute, prompt, send } = await setup()
    prompt()
    for (const result of [{ ...page, items: [] }, { ...page, items: [target, { ...target, id: 'another' }] },
      { ...page, truncated: true }, { settings: { ...settings, enabled: false } }, { settings }]) {
      execute.mockResolvedValueOnce(result)
      await expect(send()).rejects.toThrow()
    }
    execute.mockImplementationOnce(async () => { prompt('Stop'); return page })
    await expect(send()).rejects.toThrow('changed')
    expect(execute.mock.calls.every(([request]) => request.action === 'list')).toBe(true)
    execute.mockResolvedValueOnce(page).mockResolvedValueOnce({ settings })
    await expect(send()).rejects.toThrow('not accepted')
  })

  it('restricts follow-ups to the same partner and stops at the configured round limit', async () => {
    const { execute, prompt, send, agent, signal } = await setup()
    const requestId = '6'.repeat(64)
    const rpc = 'thread-message-NEW_TASK-' + requestId
    for (const header of ['{', 'null', '{}']) {
      prompt(COLLABORATION_PREFIX + '\n' + header, rpc, 'Build')
      await expect(send('reply:')).rejects.toThrow()
    }
    prompt(COLLABORATION_PREFIX + '\n{"type":"NEW_TASK","source":"bound","signature":"proof","step":1}\nPayload:\n', rpc, 'Build')
    execute.mockResolvedValue({ settings, accepted: true })
    await expect(send()).rejects.toThrow('Forwarded')
    expect(await send(replyAddress(requestId), 'Done')).toBe(requestId)
    expect(execute).toHaveBeenCalledWith({ action: 'send', source: agent.id, requestId,
      target: 'bound', message: 'Done', mode: 'steer' }, agent, signal,
    { kind: 'reply', step: 1, signature: 'proof', bodyHash: createHash('sha256').update('Build').digest('hex') })
    const result = 'thread-message-MESSAGE-' + requestId
    const header = (step: number) => RESULT_PREFIX + '\n' + JSON.stringify({ type: 'MESSAGE', source: 'peer', signature: 'proof2', step })
    prompt(header(2), result, 'Need a build id')
    await expect(send()).rejects.toThrow('Forwarded')
    await expect(send(replyAddress(requestId), 'Check build 7')).resolves.toBe(requestId)
    expect(execute.mock.lastCall![0]).toMatchObject({ target: 'peer', message: 'Check build 7' })
    prompt(header(4), result, 'Done')
    await expect(send('reply:')).rejects.toThrow('limit')
    prompt('result', 'thread-message-MESSAGE-123')
    await expect(send('reply:')).rejects.toThrow()
    await expect(send()).rejects.toThrow()
    prompt('  ' + COLLABORATION_PREFIX)
    await expect(send()).rejects.toThrow()
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('keeps a cancelled delivery out of the next task and refuses ambiguous unaddressed replies', async () => {
    const { session, execute, prompt, send } = await setup()
    const task = (id: string, source: string) => prompt(instruction('NEW_TASK', id) + '\n'
      + JSON.stringify({ type: 'NEW_TASK', step: 1, source, signature: 'proof' }), 'thread-message-NEW_TASK-' + id, source)
    const east = '1'.repeat(64), west = '2'.repeat(64)
    task(east, 'east')
    session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    session.append('turn/start', { turn: 2 })
    task(west, 'west')
    await expect(send(replyAddress(east))).rejects.toThrow('exact reply')
    await expect(send('reply:')).rejects.toThrow('exact reply')
    expect(execute).not.toHaveBeenCalled()
    execute.mockResolvedValue({ settings, accepted: true })
    await expect(send(replyAddress(west))).resolves.toBe(west)
    expect(execute.mock.calls[0]![0]).toMatchObject({ target: 'west', requestId: west })
  })

  it('selects a specific result among multiple current peers until new human input arrives', async () => {
    const { session, execute, prompt, send } = await setup()
    const first = 'a'.repeat(64), second = 'b'.repeat(64)
    const inbound = 'c'.repeat(64)
    prompt(instruction('NEW_TASK', inbound) + '\n' + JSON.stringify({ type: 'NEW_TASK', step: 1, source: 'other', signature: 'proof' }),
      'thread-message-NEW_TASK-' + inbound, 'Review')
    for (const id of [first, second]) {
      prompt(instruction('MESSAGE', id) + '\n' + JSON.stringify({ type: 'MESSAGE', step: 2, source: id, signature: 'proof' }),
        'thread-message-MESSAGE-' + id, 'Ready')
      session.append('user/message', createUserMessage({
        source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Updated project context' }],
      }), { surfaceOp: 'append' })
    }
    execute.mockResolvedValue({ settings, accepted: true })
    await expect(send('reply:')).rejects.toThrow('exact reply')
    await expect(send(replyAddress(inbound))).rejects.toThrow()
    await expect(send(replyAddress(first))).resolves.toBe(first)
    expect(execute.mock.calls[0]![0]).toMatchObject({ target: first, requestId: first })
    prompt('Stop')
    await expect(send(replyAddress(second))).rejects.toThrow()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('requires an active direct user prompt, a target and a non-empty task', async () => {
    const { session, execute, send, prompt, stop, route } = await setup()
    await expect(route.send('chat:Build', 'Test', {} as ToolRunContext)).rejects.toThrow('calling agent')
    await expect(send()).rejects.toThrow()
    prompt('  ')
    await expect(send()).rejects.toThrow()
    session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'Task' }],
    }), { surfaceOp: 'append' })
    await expect(send('chat:')).rejects.toThrow()
    await expect(send('chat:Build', ' ')).rejects.toThrow()
    await expect(send('reply:')).rejects.toThrow()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await expect(send()).rejects.toThrow()
    session.append('turn/start', { turn: 2 })
    await expect(send()).rejects.toThrow()
    const input = prompt()
    session.append('user/message', input.data, {
      surfaceOp: { op: 'replace', startSeq: input.seq, endSeq: input.seq }, sourceEventSeqs: [input.seq],
    })
    await expect(send()).rejects.toThrow()
    stop()
    await expect(send()).rejects.toThrow()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([{ origin: 'subagent' as const }, { delegationDepth: 1 }])('refuses child sessions with %o', async (meta) => {
    const { execute, send, prompt } = await setup(meta)
    prompt()
    await expect(send()).rejects.toThrow('Subagents')
    expect(execute).not.toHaveBeenCalled()
  })
})

it.each([true, false])('mounts wait_threads in the control scope with bounded status snapshots (managed=%s)', async (managed) => {
  const { ctx, prompt, agent, execute, signal } = await setup()
  if (managed) ctx.provide('gatewayRuntime', {} as Context['gatewayRuntime'])
  const route = chatRoute(ctx, execute, 2, 10000)
  const register = vi.fn((_definition: ToolDefinition) => () => {})
  ctx.provide('tools', { register } as object as Context['tools'])
  route.install(ctx)
  const tool = register.mock.calls[0]![0]
  expect(tool.name).toBe('wait_threads')
  prompt()
  Object.assign(agent, { inbox: { nextStep: [] } })
  execute.mockResolvedValueOnce(page).mockResolvedValueOnce({ settings, accepted: true })
  await route.send('chat:Build', 'Test', { agent, signal, callId: ToolCallId('test') } as ToolRunContext)
  const targets = [{ threadId: 'chat:Build' }]
  const exec = { agent, signal } as ToolRunContext
  const progress = { status: 'completed' as const, cursor: '4-completed' }
  execute.mockResolvedValue({ settings, progress })
  const value = await tool.execute({ targets, timeoutMs: 0 }, exec)
  const snapshot = { reason: 'snapshot', threads: [{ ...targets[0], ...progress, changed: true }] }
  expect(value).toEqual(snapshot)
  expect(tool.output.render({ targets }, snapshot)).toEqual([{ type: 'text', text: JSON.stringify(value) }])
  await tool.execute({ targets }, exec)
  expect(execute.mock.lastCall![0]).toMatchObject({ action: 'wait', timeoutMs: managed ? 10000 : 120000 })
})
