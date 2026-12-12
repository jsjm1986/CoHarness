/** Team state projected incrementally from committed Session events, with a durable-only client view. */

import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionEventMap, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {
  TeamId,
  TeamProjection,
  TeamTaskSnapshot,
  TeamTaskView,
} from './types.ts'
import {
  TeamId as toTeamId,
  TeamTaskId as toTeamTaskId,
} from './types.ts'
import { assertTaskGraphCandidate } from './task-graph.ts'
import { projectTaskView } from './task-view.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host fold state of the Team rooted at the projected Session. */
    agentTeam: TeamProjectionState
  }
}

const nonNegativeSafeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const positiveSafeInteger = nonNegativeSafeInteger.min(1)
const sessionIdSchema = z.string().min(1).transform(value => brandString<SessionId>(value))
const teamIdSchema = z.string().min(1).transform(value => toTeamId(value))
const numericTaskIdPattern = /^task-(\d+)$/u
const teamTaskIdSchema = z.string().min(1).refine((value) => {
  const match = numericTaskIdPattern.exec(value)
  return match === null || Number.isSafeInteger(Number(match[1]))
}, { message: 'numeric task id suffix must be a safe integer' }).transform(value => toTeamTaskId(value))
const teamTaskSnapshotSchema = z.object({
  id: teamTaskIdSchema,
  revision: positiveSafeInteger,
  subject: z.string(),
  description: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed', 'deleted']),
  ownerId: sessionIdSchema.optional(),
  ownerName: z.string().min(1).optional(),
  blockedBy: z.array(teamTaskIdSchema),
  writeScopes: z.array(z.string()),
}).strict().refine(task => task.ownerName === undefined || task.ownerId !== undefined, {
  message: 'task ownerName requires ownerId',
}) as z.ZodType<TeamTaskSnapshot>

const teamEventSelectorSchema = z.object({
  version: nonNegativeSafeInteger,
  teamId: teamIdSchema,
}).loose()

/**
 * Persisted task envelope: version 1 records share the current task snapshot
 * fields exactly, so one schema decodes both generations. The writer emits
 * only version 2.
 */
const teamTaskEventSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  teamId: teamIdSchema,
  task: teamTaskSnapshotSchema,
}).strict() as z.ZodType<SessionEventMap['team/task']>

/**
 * Task board and saved mode selected by durable Team identity. Mode changes
 * preserve the task collection reference.
 */
export interface TeamState {
  /** Saved selection; absent until an explicit selection or historical task. */
  readonly enabled?: boolean
  readonly id: TeamId
  /** Active and completed tasks. Only this list contributes to the board and dependency graph. */
  readonly tasks: readonly TeamTaskSnapshot[]
  /** Deleted tasks grouped by powers of two for immutable lookup and retention. */
  readonly retired: readonly (Readonly<Record<string, TeamTaskSnapshot>> | null)[]
  readonly nextTaskNumber: number
}

/**
 * Construct empty state for one Team identity.
 * @param rootId - root Session identity.
 * @param inheritedEventCount - inherited prefix excluded from the new root's Team mode; defaults to zero.
 * @returns empty Team state.
 */
export function emptyTeamState(rootId: SessionId, inheritedEventCount = 0): TeamProjectionState {
  return {
    inheritedEventCount,
    id: toTeamId(rootId),
    tasks: [],
    retired: [],
    nextTaskNumber: 1,
  }
}

/** Checkpoint-safe state for the Team owned by the projected Session. */
export interface TeamProjectionState extends TeamState {
  readonly inheritedEventCount: number
  readonly failure?: string
}

const teamModeSchema = z.object({ enabled: z.boolean() }).strict()

const teamProjectionEntrySchema = z.object({
  inheritedEventCount: nonNegativeSafeInteger,
  enabled: z.boolean().optional(),
  id: teamIdSchema,
  tasks: z.array(teamTaskSnapshotSchema.refine(task => task.status !== 'deleted')),
  retired: z.array(z.record(z.string(), teamTaskSnapshotSchema).nullable()),
  nextTaskNumber: positiveSafeInteger,
  failure: z.string().optional(),
}).strict().transform((state, context) => {
  const ids = new Set<string>()
  let next = state.nextTaskNumber
  const include = (task: TeamTaskSnapshot) => {
    if (ids.has(task.id)) context.addIssue({ code: 'custom', message: 'Duplicate Team task id' })
    ids.add(task.id)
    next = nextAfter(next, task.id)
  }
  for (const task of state.tasks) include(task)
  for (const batch of state.retired) {
    if (!batch) continue
    for (const [key, task] of Object.entries(batch)) {
      if (key !== retiredKey(task.id) || task.status !== 'deleted') {
        context.addIssue({ code: 'custom', message: 'Invalid retired Team task' })
      }
      include(task)
    }
  }
  return { ...state, nextTaskNumber: next }
}) as z.ZodType<TeamProjectionState>

function nextAfter(next: number, id: string): number {
  const match = numericTaskIdPattern.exec(id)
  return match === null ? next : Math.max(next, Math.min(Number.MAX_SAFE_INTEGER, Number(match[1]) + 1))
}

// Prefix historical free-form IDs so every key survives a plain JSON object round trip.
function retiredKey(id: string): string {
  return `t:${id}`
}

/**
 * Look up a retired task without traversing earlier task revisions.
 * @param state - current Team checkpoint.
 * @param id - exact task identifier.
 * @returns the deleted task, or undefined if it has never been retired.
 */
export function retiredTask(state: TeamState, id: string): TeamTaskSnapshot | undefined {
  const key = retiredKey(id)
  for (const batch of state.retired) {
    const task = batch?.[key]
    if (task) return task
  }
  return undefined
}

function retireTask(state: TeamState, task: TeamTaskSnapshot): TeamState['retired'] {
  const batches = state.retired.slice()
  let carry: Readonly<Record<string, TeamTaskSnapshot>> = { [retiredKey(task.id)]: task }
  let level = 0
  for (const batch of batches) {
    if (!batch) break
    carry = { ...batch, ...carry }
    batches[level++] = null
  }
  batches[level] = carry
  return batches
}

/** Decode one persisted Team value and retain the schema failure as its cause. */
function parsePersisted<T>(type: 'team/task' | 'team/mode', schema: z.ZodType<T>, value: unknown): T {
  try {
    return schema.parse(value)
  } catch (error: unknown) {
    throw new Error(`persisted Agent Teams ${type} payload is invalid`, { cause: error })
  }
}

function applyProjectionEvent(state: TeamProjectionState, event: SessionEvent): TeamProjectionState {
  try {
    if (event.type === 'team/mode') {
      if (event.seq < state.inheritedEventCount) return state
      return { ...state, ...parsePersisted(event.type, teamModeSchema, event.data) }
    }
    if (state.failure !== undefined || event.type !== 'team/task') return state
    const selector = parsePersisted(event.type, teamEventSelectorSchema, event.data)
    if (selector.teamId !== state.id) return state
    if (selector.version !== 1 && selector.version !== 2) {
      throw new Error(`unsupported Agent Teams event version ${String(selector.version)}`)
    }
    return applyTask(state, parsePersisted(event.type, teamTaskEventSchema, event.data).task)
  } catch (error: unknown) {
    /* v8 ignore next -- the owned Team transition throws Error instances. */
    return { ...state, failure: state.failure ?? (error instanceof Error ? error.message : String(error)) }
  }
}

function replaceAt<T>(items: readonly T[], index: number, item: T): T[] {
  const next = [...items]
  if (index < 0) next.push(item)
  else next[index] = item
  return next
}

function applyTask(state: TeamProjectionState, task: TeamTaskSnapshot): TeamProjectionState {
  const index = state.tasks.findIndex(candidate => candidate.id === task.id)
  const prior = state.tasks[index]
  if (!prior && retiredTask(state, task.id)) throw new Error(`team task "${task.id}" is deleted`)
  if (prior === undefined && task.revision !== 1) {
    throw new Error(`team task "${task.id}" must begin at revision 1`)
  }
  if (prior !== undefined && task.revision !== prior.revision + 1) {
    throw new Error(`team task "${task.id}" revision is not contiguous`)
  }
  assertTaskGraphCandidate(state.tasks, task)
  const deleted = task.status === 'deleted'
  return {
    ...state,
    enabled: state.enabled ?? true,
    tasks: deleted ? state.tasks.filter(item => item.id !== task.id) : replaceAt(state.tasks, index, task),
    retired: deleted ? retireTask(state, task) : state.retired,
    nextTaskNumber: nextAfter(state.nextTaskNumber, task.id),
  }
}

const teamTaskViewSchema = z.object({
  id: teamTaskIdSchema,
  revision: positiveSafeInteger,
  subject: z.string(),
  description: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed', 'deleted']),
  blockedBy: z.array(teamTaskIdSchema),
  writeScopes: z.array(z.string()),
  ownerId: sessionIdSchema.optional(),
  ownerName: z.string().min(1).optional(),
  ready: z.boolean(),
  writeScopeWarnings: z.array(z.string()),
}).strict() as z.ZodType<TeamTaskView>

const teamProjectionSchema = z.object({
  enabled: z.boolean(),
  tasks: z.array(teamTaskViewSchema),
  failure: z.string().optional(),
}).strict() as z.ZodType<TeamProjection>

function buildTeamProjection(state: TeamProjectionState): TeamProjection {
  return {
    enabled: state.enabled === true,
    tasks: state.tasks.map(task => projectTaskView(state, task)),
    ...state.failure === undefined ? {} : { failure: state.failure },
  }
}

/**
 * Register one Team projection whose cached task views belong to this plugin instance.
 * @returns the durable Team fold and its memoized client view.
 */
export function createTeamProjectionDefinition(): Required<ProjectionDefinition<'agentTeam'>> {
  const views = new WeakMap<readonly TeamTaskSnapshot[], TeamProjection>()
  return {
    key: 'agentTeam',
    stateVersion: 2,
    stateSchema: teamProjectionEntrySchema,
    init: (header, inheritedEventCount: SessionLogOffset) => emptyTeamState(header.id, inheritedEventCount),
    apply: applyProjectionEvent,
    wire: {
      viewSchema: teamProjectionSchema,
      view(state: TeamProjectionState): TeamProjection {
        if (state.failure !== undefined) return buildTeamProjection(state)
        const saved = views.get(state.tasks)
        if (saved !== undefined && saved.enabled === (state.enabled === true)) return saved
        const view = buildTeamProjection(state)
        views.set(state.tasks, view)
        return view
      },
    },
  }
}
