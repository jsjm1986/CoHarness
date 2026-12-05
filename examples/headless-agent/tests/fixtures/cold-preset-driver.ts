/** Keyless first-create and durable model-turn transcript through the real Loader. */
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { standingMountFor } from '@deepseek-ai/dsh-agent-preset-registry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from './cold-preset-model.ts'

const path = process.argv[2]
if (path === undefined) throw new Error('Cold preset fixture requires a configuration')
const mode = process.argv[3]
const realm = mode === 'remote-inherited' || mode === 'remote-selected' ? 'fixture-ssh-realm' : undefined
const ctx = await boot('cold-preset-snapshot', resolveConfigPath(path, undefined))
const loader = ctx.loader, settle = loader.await.bind(loader)
const control = ctx.coldPresetControl
try {
  if (realm !== undefined) ctx.effect(() => ctx.agentPresets.registerRealm(realm, (scope) => {
    const isolate = Object.create(scope[Context.isolate]) as Record<string, symbol>
    isolate['fs'] = Symbol('fixture realm filesystem')
    scope[Context.isolate] = isolate
    new LocalFileSystem(scope, LocalFileSystem.Config({}))
  }))
  await loader.create({ name: new URL('./cold-preset-provider.ts', import.meta.url).href })
  await control.entered.promise
  let waited = false
  loader.await = async () => {
    waited = true
    control.release.resolve(undefined)
    await settle()
  }
  const handle = await ctx.agents.create({
    sessionId: SessionId('cold-preset'), agentOptions: { provider: 'cold-preset-model', model: 'fixture' },
    ...(realm === undefined ? {} : { meta: { cwd: process.cwd(), sshTarget: 7 } }),
    setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, undefined, realm) },
  })
  loader.await = settle
  if (!waited) throw new Error('First create did not await the pending Host provider')
  process.stdout.write('First create waited for its Host dependency.\n')
  const result = await runFixtureTurn(ctx, { task: 'Inspect the ready Host tool.' })
  const stored = await ctx.sessionPersistence.inspect(handle.agent.id)
  if (stored.events.filter(event => event.type === 'assistant/message').length !== 1) {
    throw new Error('First reply did not persist exactly once')
  }
  process.stdout.write(`${JSON.stringify(result)}\n`)
  process.stdout.write('One assistant reply persisted.\n')

  const signal = new AbortController().signal
  const mounts: ReturnType<typeof standingMountFor>[] = []
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.parentSession === handle.agent.id) mounts.push(standingMountFor(agent.ctx))
  })
  const child = await ctx.subagents.startContinuable({
    provider: 'spawn', label: 'Preset tool lookup', signal,
    request: { parent: handle.agent, prompt: [{ type: 'text', text: 'Inspect the ready Host tool.' }],
      ...(mode === 'remote-selected' ? { agentPreset: 'cold' } : {}) },
  })
  await ctx.subagents.waitForChildren(handle.agent)
  if (ctx.agents.get(child.childId) !== undefined) throw new Error('Child did not settle before resuming')
  await ctx.subagents.sendMessage(handle.agent, child.childId, [{ type: 'text', text: 'Inspect the Host tool again.' }], { signal })
  await ctx.subagents.waitForChildren(handle.agent)
  const continued = await ctx.sessionPersistence.inspect(child.childId)
  const replies = continued.events.filter(event => event.type === 'assistant/message')
  if (replies.length !== 2) throw new Error('Cold child did not complete its second turn')
  if (mounts.length !== 2 || mounts.some(mount => mount?.key !== standingMountFor(handle.agent.ctx)?.key)) {
    throw new Error('Child did not use the parent’s exact standing realm on both turns')
  }
  process.stdout.write(`Cold child replied in the same Session and ${realm ?? 'local preset'}.\n`)
  if (mode === 'remote-inherited') {
    const run = await ctx.subagents.start('spawn', { parent: handle.agent, label: 'One-shot realm', signal,
      prompt: [{ type: 'text', text: 'Inspect the ready Host tool.' }] })
    try {
      if ((await run.result).stopReason !== 'completed' || mounts.at(-1)?.key !== standingMountFor(handle.agent.ctx)?.key) {
        throw new Error('One-shot child did not complete in the parent’s realm')
      }
    } finally {
      await run.dispose()
    }
    process.stdout.write('One-shot child replied in the same remote realm.\n')
  }
  await handle.dispose()
} finally {
  loader.await = settle
  control.release.resolve(undefined)
  await settle()
  await ctx.fiber.dispose()
}
