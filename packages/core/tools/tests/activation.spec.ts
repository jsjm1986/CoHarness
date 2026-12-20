/** Conditional registrations share step admission with direct and nested execution. */
import { executeModelToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { AgentToolRegistry, NativeToolRegistry, ToolCompositionError, defineTool, TOOL_ABORTED_BEFORE_DISPATCH, ToolActivationError } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionInput, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ToolEntries } from '../src/entries.ts'

const TEST_MODEL_SELECTION = { provider: 'test', model: 'test' }
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  const agent = { id: SessionId('activation') } as Agent
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent) }, { inject: ['tools'] }))
  const controller = new AbortController()
  let calls = 0
  const tool = defineTool({
    name: 'conditional', description: 'A conditional operation.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() { calls++; return 'done' },
  })
  const input = { agent, name: tool.name, arguments: {}, callId: ToolCallId('call'), signal: controller.signal }
  const execute = (overrides: Partial<ToolExecutionInput> = {}): Promise<ToolExecutionResult> =>
    executeToolFixture(ctx, { ...input, ...overrides })
  const resolve = () => ctx.tools.resolve({ agent, modelSelection: TEST_MODEL_SELECTION, signal: controller.signal })
  return { ctx, agent, scope, controller, tool, input, execute, resolve, calls: () => calls }
}

it('activates and deactivates a registered tool without allowing historical calls', async () => {
  const h = await setup()
  let enabled = false
  h.ctx.tools.register(h.tool, { when: () => enabled })
  const unavailable = await h.resolve()
  expect(h.ctx.tools.schemas(h.agent, unavailable)).toEqual([])
  enabled = true
  expect((await h.execute({ toolSet: unavailable })).error?.info?.code).toBe('UNKNOWN_TOOL')
  expect((await h.execute()).error?.info?.code).toBe('UNKNOWN_TOOL')
  const available = await h.resolve()
  expect(h.ctx.tools.schemas(h.agent, available).map(tool => tool.name)).toEqual(['conditional'])
  expect((await h.execute({ toolSet: available })).isError).toBe(false)
  enabled = false
  const disabled = await h.resolve()
  expect((await h.execute({ toolSet: disabled })).error?.info?.code).toBe('UNKNOWN_TOOL')
  expect(h.calls()).toBe(1)
})

it('applies a batch admission to the calls its executor runs', async () => {
  const h = await setup()
  h.ctx.tools.register(h.tool, { when: () => true })
  const toolSet = await h.resolve()
  expect((await executeModelToolFixture(h.ctx, { ...h.input, toolSet })).isError).toBe(false)
  expect((await executeModelToolFixture(h.ctx, h.input)).error?.info?.code).toBe('UNKNOWN_TOOL')
  expect(h.calls()).toBe(1)
})

it('keeps admissions specific to the requesting agent', async () => {
  const h = await setup()
  h.ctx.tools.register(h.tool, { when: () => true })
  const toolSet = await h.resolve()
  const other = { id: SessionId('other') } as Agent
  expect((await h.execute({ agent: other, toolSet })).error?.info?.code).toBe('UNKNOWN_TOOL')
  expect(h.calls()).toBe(0)
})

it('applies live restrictions and closes step admission permanently', async () => {
  const h = await setup()
  h.ctx.tools.register(h.tool, { when: () => true })
  const toolSet = await h.resolve()
  const lift = h.scope.ctx.tools.restrict({ deny: ['conditional'] })
  expect((await h.execute({ toolSet })).error?.info?.code).toBe('UNKNOWN_TOOL')
  lift()
  expect((await h.execute({ toolSet })).isError).toBe(false)
  toolSet.dispose()
  expect(h.ctx.tools.schemas(h.agent, toolSet)).toEqual([])
  expect((await h.execute({ toolSet })).error?.info?.code).toBe('UNKNOWN_TOOL')
  expect(h.calls()).toBe(1)
})

it('settles calls of a cancelled step through cancellation with their finalizers', async () => {
  const h = await setup()
  h.ctx.tools.register({ ...h.tool, finalizeContent: () => [{ type: 'text', text: 'finalized' }] }, { when: () => true })
  const toolSet = await h.resolve()
  h.controller.abort()
  const result = await h.execute({ toolSet })
  expect(result.error?.info?.code).toBe(TOOL_ABORTED_BEFORE_DISPATCH)
  expect(result.content).toEqual([{ type: 'text', text: 'finalized' }])
  expect(h.calls()).toBe(0)
})

it('reports a wrapper result completed at cancellation as cancelled rather than unknown', async () => {
  const h = await setup()
  h.ctx.tools.register(h.tool, { when: () => true })
  const toolSet = await h.resolve()
  h.ctx.on('tools/execute', async () => {
    h.controller.abort()
    return { isError: false, value: 'wrapped', content: [{ type: 'text', text: 'wrapped' }] }
  })
  expect((await h.execute({ toolSet })).error?.info?.code).toBe(TOOL_ABORTED_BEFORE_DISPATCH)
})

it('does not substitute a same-name registration after admission', async () => {
  const h = await setup()
  const unregister = h.ctx.tools.register(h.tool, { when: () => true })
  const old = await h.resolve()
  unregister()
  h.ctx.tools.register(h.tool, { when: () => true })
  expect((await h.execute({ toolSet: old })).error?.info?.code).toBe('UNKNOWN_TOOL')
  expect((await h.execute({ toolSet: await h.resolve() })).isError).toBe(false)
  expect(h.calls()).toBe(1)
})

it('does not restore a registration removed during its asynchronous condition', async () => {
  const h = await setup()
  const condition = Promise.withResolvers<boolean>()
  const entered = Promise.withResolvers<undefined>()
  const unregister = h.ctx.tools.register(h.tool, { when: () => { entered.resolve(undefined); return condition.promise } })
  const pending = h.resolve()
  await entered.promise
  unregister()
  condition.resolve(true)
  const toolSet = await pending
  expect(h.ctx.tools.schemas(h.agent, toolSet)).toEqual([])
  expect((await h.execute({ toolSet })).error?.info?.code).toBe('UNKNOWN_TOOL')
  expect(h.calls()).toBe(0)
})

it('propagates cancellation after an asynchronous condition settles', async () => {
  const h = await setup()
  const condition = Promise.withResolvers<boolean>()
  h.ctx.tools.register(h.tool, { when: ({ agent, modelSelection, signal }) => {
    expect(agent).toBe(h.agent)
    expect(modelSelection).toBe(TEST_MODEL_SELECTION)
    expect(signal).toBe(h.controller.signal)
    return condition.promise
  } })
  const pending = h.resolve()
  const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  h.controller.abort()
  condition.resolve(true)
  await rejection
  expect(h.calls()).toBe(0)
})

it('reports condition failures without treating them as disabled tools', async () => {
  const h = await setup()
  const cause = new Error('credential storage unavailable')
  h.ctx.tools.register(h.tool, { when: () => { throw cause } })
  await expect(h.resolve()).rejects.toMatchObject({
    name: ToolActivationError.name, code: 'TOOL_ACTIVATION_FAILED', cause,
  })
  expect(h.calls()).toBe(0)
})

it('limits the chat root to web tools while ordinary Agents keep their own capabilities', async () => {
  const h = await setup()
  const chat = h.scope.ctx
  h.ctx.tools.register({ ...h.tool, name: 'shell' })
  chat.tools.register({ ...h.tool, name: 'local' })
  await chat.plugin(NativeToolExecutor, { allow: ['web_search', 'web_fetch'] })
  h.ctx.tools.register({ ...h.tool, name: 'web_search' })
  chat.tools.register({ ...h.tool, name: 'web_fetch' })
  const toolSet = await h.resolve()
  expect(h.ctx.tools.getAll(h.agent, toolSet).map(d => d.name)).toEqual(['web_search', 'web_fetch'])
  expect(h.ctx.tools.getAll().map(d => d.name)).toEqual(['shell', 'web_search'])
  const assembly = await h.ctx.systemPrompt.assemble({ scope: h.agent, toolSet })
  expect(assembly.tools.map(tool => tool.name)).toEqual(['web_fetch', 'web_search'])
  for (const name of ['shell', 'local']) {
    const result = await executeModelToolFixture(h.ctx, { ...h.input, name, toolSet })
    expect(result.error?.info?.code).toBe('UNKNOWN_TOOL')
  }
  expect(h.calls()).toBe(0)
  expect((await executeModelToolFixture(h.ctx, { ...h.input, name: 'web_fetch', toolSet })).isError).toBe(false)
  expect(h.calls()).toBe(1)
})

it('rejects a root swap between step admission and batch dispatch', async () => {
  const h = await setup()
  h.ctx.tools.register(h.tool)
  const toolSet = await h.resolve()
  const release = h.scope.ctx.tools.setRoot(new NativeToolRegistry())
  expect(h.ctx.tools.getAll(h.agent, toolSet)).toEqual([])
  await expect(executeModelToolFixture(h.ctx, { ...h.input, toolSet })).rejects.toMatchObject({ code: 'TOOL_EXECUTOR_UNAVAILABLE' })
  await release()
  expect(h.ctx.tools.getAll(h.agent)).toEqual([])
  expect(h.calls()).toBe(0)
})

it('tracks live per-Agent entries, denies future registrations and revokes removed inclusions', async () => {
  const h = await setup()
  const source = new AgentToolRegistry()
  const remove = h.ctx.tools.include(source)
  h.scope.ctx.tools.restrict({ deny: ['later'] })
  source.register(h.tool)
  source.register({ ...h.tool, name: 'later' })
  expect(h.ctx.tools.getAll(h.agent)).toEqual([])
  expect(() => { source.set(h.agent, ['missing']) }).toThrow('unregistered tool')
  expect(() => { source.set(h.agent, ['missing', 'absent']) }).toThrow('unregistered tools "missing", "absent"')
  source.set(h.agent, [h.tool.name, 'later'])
  expect(source.get(h.tool.name, h.agent)).toBe(h.tool)
  expect(source.get(h.tool.name, {})).toBeUndefined()
  const toolSet = await h.resolve()
  expect(h.ctx.tools.getAll(h.agent, toolSet)).toEqual([h.tool])
  remove()
  h.ctx.tools.include(source)
  expect(h.ctx.tools.getAll(h.agent, toolSet)).toEqual([])
  expect(h.ctx.tools.getAll(h.agent)).toEqual([h.tool])
})

it('rolls back ambiguous inclusions and cycles without removing the existing entry', async () => {
  const h = await setup()
  const registry = new NativeToolRegistry()
  registry.register(h.tool)
  h.ctx.tools.include(registry)
  const conflict = new NativeToolRegistry()
  conflict.register({ ...h.tool })
  expect(() => h.ctx.tools.include(conflict)).toThrow(ToolCompositionError)
  expect(() => registry.include(registry)).toThrow(ToolCompositionError)
  expect(() => h.ctx.tools.include(h.ctx.tools)).toThrow(ToolCompositionError)
  expect(h.ctx.tools.getAll()).toEqual([h.tool])
})

it('keeps distinct late definitions visible until their owner removes the ambiguity', async () => {
  const { tool } = await setup()
  const entries = new ToolEntries('the test registry')
  const left = new NativeToolRegistry()
  const right = new NativeToolRegistry()
  const remove = entries.register(tool)
  expect(() => entries.register(tool)).toThrow('already registered in the test registry')
  entries.include(left)
  const release = entries.include(right)
  const duplicate = entries.include(left)
  const long = { ...tool, description: 'x'.repeat(90) + '\nPrivate detail' }
  const short = { ...tool, description: 'Second source' }
  left.register(long)
  right.register(short)
  expect(entries.getAll()).toEqual([tool, long, short])
  expect(() => entries.get(tool.name)).toThrow('"' + 'x'.repeat(79) + '…", "Second source"')
  expect(() => entries.resolveAll()).toThrow(ToolCompositionError)
  remove()
  release()
  expect(entries.resolveAll()).toEqual([long])
  expect(entries.get(tool.name)).toBe(long)
  duplicate()
  expect(entries.getAll()).toEqual([long])
  expect(() => entries.register(short)).toThrow(ToolCompositionError)
  expect(entries.resolveAll()).toEqual([long])
})

it('isolates a late registry conflict to its call and never submits it for approval', async () => {
  const h = await setup()
  const source = new AgentToolRegistry()
  h.ctx.tools.register(h.tool)
  h.ctx.tools.register({ ...h.tool, name: 'other' })
  h.ctx.tools.include(source)
  const toolSet = await h.resolve()
  const policy: string[] = []
  h.ctx.on('tools/pre-execute', async (exec, next) => {
    policy.push(exec.name)
    return next()
  })
  source.register({ ...h.tool, description: 'Conflicting definition' })
  source.set(h.agent, [h.tool.name])
  const batch = await h.ctx.tools.execute({
    agent: h.agent, signal: h.controller.signal, toolSet,
    calls: [
      { type: 'tool-call', name: h.tool.name, arguments: '{}', id: ToolCallId('conflict') },
      { type: 'tool-call', name: 'other', arguments: '{}', id: ToolCallId('other') },
    ],
  })
  expect(batch.results[0]?.result.error?.info?.code).toBe('INVALID_TOOL_COMPOSITION')
  expect(batch.results[1]?.result.isError).toBe(false)
  expect(h.ctx.tools.get('other', h.agent, toolSet)?.name).toBe('other')
  expect(policy).toEqual(['other'])
  expect(h.calls()).toBe(1)
})

it('rejects a same-name replacement made while policy is running outside a model step', async () => {
  const h = await setup()
  const release = h.ctx.tools.register(h.tool)
  h.ctx.on('tools/pre-execute', async (_exec, next) => {
    release()
    h.ctx.tools.register({ ...h.tool })
    return next()
  })
  expect((await h.execute()).error?.info?.code).toBe('UNKNOWN_TOOL')
  expect(h.calls()).toBe(0)
})

it('denies an unscoped call when an included tool starts conflicting during policy', async () => {
  const h = await setup()
  h.ctx.tools.register(h.tool)
  const provider = new NativeToolRegistry()
  h.ctx.tools.include(provider)
  let checks = 0
  h.ctx.on('tools/pre-execute', async (_exec, next) => {
    checks++
    provider.register({ ...h.tool, description: 'Private provider description' })
    return next()
  })
  const call = () => executeToolFixture(h.ctx, {
    callId: ToolCallId('unscoped'), name: h.tool.name, arguments: {}, signal: h.controller.signal,
  })
  const first = await call()
  expect(first.error?.info?.code).toBe('INVALID_TOOL_COMPOSITION')
  expect(first.error?.message).not.toContain('Private provider description')
  expect((await call()).error?.info?.code).toBe('INVALID_TOOL_COMPOSITION')
  expect(checks).toBe(1)
  expect(h.calls()).toBe(0)
})

it.each([undefined, process.cwd()])('binds the Session SSH target to tool policy with directory %s', async (cwd) => {
  const h = await setup()
  const id = h.agent.id
  const header = Session.create(id).header
  const session = Session.create(id, undefined, { ...header, sshTarget: 17, ...cwd === undefined ? {} : { cwd } })
  h.ctx.tools.register(h.tool)
  const hosts: unknown[] = []
  h.ctx.on('tools/pre-execute', async (exec, next) => {
    hosts.push(exec.host)
    return next()
  })
  expect((await h.execute({ agent: { ...h.agent, session } })).isError).toBe(false)
  expect(hosts).toStrictEqual([cwd === undefined ? { id: '17' } : { id: '17', cwd }])
})

it('refuses one registry lookup failure before policy without hiding its cause', async () => {
  const h = await setup()
  const registry = new NativeToolRegistry()
  h.scope.ctx.tools.setRoot({
    register: registry.register.bind(registry),
    include: registry.include.bind(registry),
    getAll: registry.getAll.bind(registry),
    get: () => { throw new Error('registry is offline') },
  })
  let policy = 0
  h.ctx.on('tools/pre-execute', async (_exec, next) => {
    policy++
    return next()
  })
  expect((await executeModelToolFixture(h.ctx, h.input)).error?.message).toBe('registry is offline')
  expect(policy).toBe(0)
})
