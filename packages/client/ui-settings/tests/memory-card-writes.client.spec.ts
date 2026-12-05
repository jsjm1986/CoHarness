/** Memory card progress follows the ordered settings controller under overlapping toggles. */
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { expect, it, vi } from 'vitest'
import { SettingsSchemaService } from '../src/client/schema.ts'
import { SettingsDescribeMirror } from '../src/client/settings-mirror.ts'
import { SettingsScopeController } from '../src/client/settings-scope.ts'
import { MemoryCardController, type MemorySettingsSection } from '@deepseek-ai/dsh-client-ui-memory/client'

it.each(['accepted', 'failed', 'blocked'] as const)('retains the newer pending memory toggle after an earlier write is %s', async (firstOutcome) => {
  const schema = z.object({ enabled: z.boolean() }).toJSON()
  const view = (enabled: boolean, revision: number) => ({ ns: 'memory', value: { enabled }, revision, schema, secrets: [], applies: 'live' as const })
  const response = (enabled: boolean, revision: number) => ({ result: { ok: true, value: view(enabled, revision) } })
  const before = Promise.withResolvers<ReturnType<typeof response>>()
  const after = Promise.withResolvers<ReturnType<typeof response>>()
  const mutate = vi.fn()
  if (firstOutcome !== 'blocked') mutate.mockReturnValueOnce(before.promise)
  mutate.mockReturnValueOnce(after.promise)
  const wire = { settings: { mutate, describe: vi.fn(async () => ({ result: { ok: true, value: {
    writable: true, hasDocument: true, namespaces: [view(true, 1)],
  } } })) } } as never
  const ctx = new Context()
  const mirror = new SettingsDescribeMirror(wire)
  const scope = new SettingsScopeController<MemorySettingsSection>(wire, { namespace: 'memory' }, mirror, 'host', new SettingsSchemaService(ctx))
  await mirror.load()
  const card = new MemoryCardController(scope).inject()
  const observed: { saving: boolean; failed: boolean }[] = []
  const unsubscribe = card.hooks.memoryCard.subscribe(() => { observed.push(card.hooks.memoryCard.getSnapshot()) })
  let restorePermission = firstOutcome === 'blocked'
  const observePolicy = scope.subscribe(() => {
    if (restorePermission && scope.getSnapshot().write.status === 'blocked') {
      restorePermission = false
      mirror.acceptView({ ...view(true, 1), writable: true })
    }
  })
  try {
    card.setEnabled(false)
    card.setEnabled(true)
    if (firstOutcome === 'blocked') {
      mirror.acceptView({ ...view(true, 1), writable: false, writableReason: 'project' })
    } else {
      await vi.waitFor(() => { expect(mutate).toHaveBeenCalledTimes(1) })
      if (firstOutcome === 'accepted') before.resolve(response(false, 2))
      else before.reject(new Error('Earlier request lost its connection'))
    }
    await vi.waitFor(() => { expect(mutate).toHaveBeenCalledTimes(firstOutcome === 'blocked' ? 1 : 2) })
    expect(observed.length).toBeGreaterThan(0)
    expect(observed.every(state => state.saving && !state.failed)).toBe(true)
    expect(mutate.mock.lastCall?.[0]).toMatchObject({ expectedRevision: firstOutcome === 'accepted' ? 2 : 1 })
    after.resolve(response(true, 3))
    await vi.waitFor(() => { expect(card.hooks.memoryCard.getSnapshot()).toMatchObject({ enabled: true, saving: false, failed: false }) })
  } finally {
    before.resolve(response(false, 2))
    after.resolve(response(true, 3))
    observePolicy()
    unsubscribe()
    await scope.dispose()
    await ctx.fiber.dispose()
  }
})
