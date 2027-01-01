/** Protect a managed selection through its first cold start. Keep package contents with their existing owner. */
import { createHash, randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import {
  INSTANCE_PROFILE, parseDesiredState, PluginStateError, readObservedState,
  type PluginDesiredState, type PluginRuntimeOwner, type PluginRuntimeQuerier, type PostgresPluginState,
} from './plugin-state.ts'
import type { PluginDiagnosis, PluginSelectionId } from './plugin-diagnostics.ts'
import type { InstanceManager } from './instances.ts'

export type { PluginSelectionId } from './plugin-diagnostics.ts'
const selectionId = z.uuid().transform(value => value as PluginSelectionId)
const digest = z.string().regex(/^[0-9a-f]{64}$/u)
const phase = z.enum(['pending', 'testing', 'paused'])
const holdReason = z.enum(['process-exited', 'readiness-timeout', 'interrupted', 'failed', 'cancelled', 'profile-changed'])
const candidate = z.strictObject({
  id: selectionId, phase, source: z.enum(['admin', 'host', 'node']), revision: z.string().regex(/^(0|[1-9][0-9]{0,18})$/u),
  before: digest.nullable(), after: digest,
  reason: holdReason.optional(),
  interruptedBy: z.enum(['readiness-timeout', 'process-exited', 'interrupted']).optional(),
  // A replacement may be saved while the failed selection is still on disk.
  heldBefore: z.union([holdReason, z.literal('pending')]).optional(),
}).refine(record => (record.phase === 'paused') === (record.reason !== undefined)
  && (record.phase === 'testing' || record.interruptedBy === undefined))
const editing = z.strictObject({
  id: selectionId, phase: z.literal('editing'), before: digest, prior: candidate.nullable(),
}).refine(record => record.prior?.phase !== 'testing')
const receipt = z.discriminatedUnion('phase', [candidate, editing]).nullable()
type Receipt = z.infer<typeof receipt>
/** Persisted selection identity checked at admission and again before process allocation. */
export type PendingSelection = z.infer<typeof candidate>
/** @param value - persisted selection record from the instance owner.
 * @returns the exact pending candidate, no guard, or a stop for invalid and unresolved records.
 */
export function startSelection(value: unknown): PendingSelection | 'held' | undefined {
  if (value === null) return undefined
  const parsed = candidate.safeParse(value)
  return parsed.success && parsed.data.phase === 'pending' ? parsed.data : 'held'
}

/** @param value - persisted record.
 * @returns safe public evidence and, separately, the exact hold for administrator actions.
 */
export function protectionSummary(value: unknown): { protection?: PluginDiagnosis['protection']; retry?: PluginSelectionId } {
  const result = receipt.safeParse(value)
  if (!result.success) return { protection: { phase: 'unknown' } }
  const record = result.data
  if (!record) return {}
  return {
    protection: record.phase === 'editing' ? { phase: 'editing' } : { phase: record.phase, reason: record.reason },
    ...(record.phase === 'editing' || record.phase === 'paused' ? { retry: record.id } : {}),
  }
}

const event = z.discriminatedUnion('step', [
  z.object({ step: z.literal('begin'), id: selectionId, state: z.record(z.string(), z.unknown()),
    replacing: z.string().regex(/^[1-9][0-9]{0,18}$/u).optional() }).strict(),
  z.object({ step: z.literal('finish'), id: selectionId, state: z.record(z.string(), z.unknown()),
    outcome: z.enum(['applied', 'restart-required', 'overridden', 'failed', 'cancelled']) }).strict(),
])

function fingerprint(state: PluginDesiredState): string {
  return createHash('sha256').update(JSON.stringify([
    state.entries.map(entry => [entry.id, entry.name, entry.disabled]), state.bundles,
  ])).digest('hex')
}

function conflict(): never {
  throw new PluginStateError(409, 'Plugin selection changed or requires review. Reload the space before retrying.')
}

/** The caller holds the exact instance row lock throughout these reads and writes. */
async function locked(client: PluginRuntimeQuerier, owner: PluginRuntimeOwner, source: 'admin' | 'host') {
  const { rows } = await client.query<{ plugin_start_guard: unknown; observed_state: string; applied: string }>(
    `SELECT plugin_start_guard,observed_state,applied_policy_revision::text applied
       FROM harness.instances WHERE organization_id=$1 AND runtime_id=$2
         AND ($3='admin' OR (observed_state='ready' AND desired_state='running' AND stop_reason IS NULL
           AND harness.runtime_node_execution_allowed(organization_id,assigned_node_id,node_connection_id,node_connection_epoch)))
       FOR UPDATE`, [owner.organizationId, owner.runtimeId, source])
  const row = rows[0]
  if (!row || row.observed_state === 'starting' || row.observed_state === 'stopping') conflict()
  const parsed = receipt.safeParse(row.plugin_start_guard)
  if (!parsed.success) conflict()
  return { current: parsed.data, observed: row.observed_state, applied: row.applied }
}

async function write(client: PluginRuntimeQuerier, owner: PluginRuntimeOwner, next: Receipt) {
  await client.query('UPDATE harness.instances SET plugin_start_guard=$3 WHERE organization_id=$1 AND runtime_id=$2',
    [owner.organizationId, owner.runtimeId, next])
}

/** Selection changes are serialized by the existing Host file lock and Gateway instance lock. */
export class PluginStartGuard {
  /** @param client - transaction holding the assignment.
   * @param owner - current Runtime.
   * @param raw - Host selection observation before or after a managed switch.
   */
  async observe(client: PluginRuntimeQuerier, owner: PluginRuntimeOwner, raw: unknown): Promise<void> {
    const input = event.safeParse(raw)
    if (!input.success) throw new PluginStateError(400, 'Invalid plugin selection observation')
    const change = input.data
    const actual = fingerprint(parseDesiredState(change.state))
    const { current, applied } = await locked(client, owner, 'host')
    if (change.step === 'begin') {
      if (current && (current.phase === 'editing' || current.phase === 'testing' || current.id === change.id)) conflict()
      if (change.replacing !== undefined) {
        if (current?.phase !== 'pending' || current.revision !== change.replacing
          || (current.before !== actual && current.after !== actual)) conflict()
      } else if (current && current.after !== actual) conflict()
      return write(client, owner, { phase: 'editing', id: change.id, before: actual, prior: current })
    }
    if (current?.phase !== 'editing' || current.id !== change.id) conflict()
    if (current.before === actual) return write(client, owner, current.prior)
    const reason = change.outcome === 'failed' || change.outcome === 'cancelled' ? change.outcome : undefined
    if (current.prior?.after === actual) {
      return write(client, owner, reason ? { ...current.prior, phase: 'paused', reason } : current.prior)
    }
    await write(client, owner, { id: change.id, source: 'host', revision: applied,
      before: current.before, after: actual, phase: reason ? 'paused' : 'pending', reason })
  }

  /** Check before a central or node-content write, then bind the committed revision.
   * @param client - transaction holding the assignment.
   * @param owner - current Runtime.
   * @param source - authenticated writer.
   * @param state - proposed selection, or a cleared override.
   * @param original - original managed files when observed by the administrator service.
   * @param retry - identity of the exact hold an administrator reviewed.
   * @returns finalizer for the committed revision.
   */
  async prepare(client: PluginRuntimeQuerier, owner: PluginRuntimeOwner, source: 'admin' | 'host',
    state: PluginDesiredState | null, original?: PluginDesiredState | null, retry?: PluginSelectionId) {
    const { current, observed } = await locked(client, owner, source)
    const before = original ? fingerprint(original) : null
    const after = state && fingerprint(state)
    const held = current && current.phase !== 'pending'
    if (retry && (source !== 'admin' || !held || current.phase === 'testing' || current.id !== retry || observed !== 'stopped'
      || !after || before !== after || (current.phase === 'paused' && current.after !== after))) conflict()
    if (source === 'host' && current && (current.phase !== 'pending' || current.after !== after)) conflict()
    const heldBefore = current?.phase === 'paused' && current.after === before ? current.reason
      : current?.phase === 'editing' ? 'interrupted'
        : current?.phase === 'pending' && current.after === before ? 'pending'
          : current?.phase === 'pending' && current.before === before ? current.heldBefore : undefined
    if (after === null && current?.phase === 'pending' && before !== current.after
      && (before !== current.before || heldBefore)) conflict()
    if (held && !retry && (!after || (observed !== 'stopped' && current.phase !== 'paused')
      || after === (current.phase === 'editing' ? before : current.after))) conflict()
    return async (revision: string) => {
      if (after === null) {
        // Clearing the override leaves the actual files in place.
        if (current && current.phase === 'pending' && current.after === before) {
          return write(client, owner, { ...current, id: randomUUID() as PluginSelectionId, revision })
        }
        return write(client, owner, null)
      }
      if (!retry && heldBefore && heldBefore !== 'pending' && after === before) {
        return write(client, owner, { id: randomUUID() as PluginSelectionId, phase: 'paused', source, revision,
          before, after, reason: heldBefore })
      }
      if (!retry && current?.phase === 'pending' && current.after === after) {
        return write(client, owner, { ...current, id: randomUUID() as PluginSelectionId, revision })
      }
      if (!current && before === after) return
      await write(client, owner, { id: randomUUID() as PluginSelectionId, phase: 'pending', source, revision,
        before, after, heldBefore: retry ? undefined : heldBefore })
    }
  }

  /**
   * Match an unapplied node-local revision or protect its first projection after an interrupted governance commit.
   * @param projection - verified node-local selection and revision.
   * @param home - profile of the starting generation.
   * @param pending - selection from generation admission, absent for an unguarded assignment.
   * @returns the matching or newly created candidate, or a hold on disagreement.
   */
  async nodeCandidate(projection: { revision: string; state: PluginDesiredState }, home: string,
    pending: PendingSelection | undefined): Promise<PendingSelection | 'held'> {
    const after = fingerprint(projection.state)
    if (pending) return pending.revision === projection.revision && pending.after === after ? pending : 'held'
    const original = await readObservedState(join(home, 'profiles', INSTANCE_PROFILE), 'diagnosis')
    return { id: randomUUID() as PluginSelectionId, phase: 'pending', source: 'node', revision: projection.revision,
      before: original && fingerprint(original), after }
  }

  /** @param home - Gateway-resolved profile home.
   * @param pending - the exact candidate from start admission.
   * @param projected - whether both projection writes should now have completed.
   * @returns whether the files are safe to project or launch.
   */
  async matches(home: string, pending: PendingSelection, projected: boolean): Promise<boolean> {
    const state = await readObservedState(join(home, 'profiles', INSTANCE_PROFILE), 'diagnosis')
    if (!state) {
      if (projected || pending.before !== null) return false
      // Only a genuinely new profile may start with no managed projection.
      for (const name of ['package.json', 'cordis.patch.yml']) {
        try {
          await lstat(join(home, 'profiles', INSTANCE_PROFILE, name))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        return false
      }
      return true
    }
    const actual = fingerprint(state)
    return actual === pending.after || (!projected && actual === pending.before)
  }
}

/**
 * Register one node-local guard for managed selection writes and cold starts.
 * @param state - Gateway selection store.
 * @param instances - the only owner of process lifecycle.
 * @returns a Cordis plugin for this node.
 */
export function pluginStartProtection(state: PostgresPluginState, instances: InstanceManager) {
  return {
    name: 'plugin-start-protection',
    apply(ctx: Context) {
      ctx.effect(() => {
        const guard = new PluginStartGuard()
        state.startGuard = guard
        const launches = { matches: guard.matches.bind(guard), bindNodeProjection: state.bindNodeProjection.bind(state) }
        instances.startGuard = launches
        return () => {
          if (state.startGuard === guard) state.startGuard = null
          if (instances.startGuard === launches) instances.startGuard = undefined
        }
      })
    },
  }
}
