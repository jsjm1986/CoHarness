/**
 * Parent-owned durable subagent catalog events and their chunked projection.
 *
 * @module @deepseek-ai/dsh-subagent/catalog
 */

import { z } from 'zod'
import { appendChunkedList, chunkedListSchema, iterateChunkedList } from '@deepseek-ai/dsh-chunked-list'
import type { ChunkedList } from '@deepseek-ai/dsh-chunked-list'
import type {
  Session,
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import { isAgentName } from './names.ts'
import type { SubagentCatalogEntry } from './projection-types.ts'

/** Catalog payload version emitted by continuable and external child creation. */
export const SUBAGENT_CATALOG_VERSION = 3

/** Catalog payload version emitted for local one-shot children; named records do not cover them. */
const ONE_SHOT_CATALOG_VERSION = 0

type KnownCatalogMode =
  | { readonly mode: 'one-shot'; readonly label?: string }
  | { readonly mode: 'continuable'; readonly label: string }

/**
 * Parent catalog v0 records local modes, v1 adds unknown children, v2 records
 * external executions, and v3 adds each child's name, unique among its siblings.
 */
export type SubagentCatalogEvent =
  & {
    readonly childId: SessionId
    readonly childCreatedAt: number
  } & (
    | ({ readonly version: 0 } & KnownCatalogMode)
    | ({ readonly version: 1 } & (KnownCatalogMode | { readonly mode: 'unknown'; readonly label?: string }))
    | { readonly version: 2; readonly mode: 'external'; readonly label?: string }
    | ({ readonly version: 3; readonly name: string } & (
      | { readonly mode: 'continuable'; readonly label: string }
      | { readonly mode: 'external'; readonly label?: string }
    ))
  )

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * A direct child's identity and available discovery fields.
     * @param data - versioned parent-owned catalog entry.
     */
    'subagent/catalog': SubagentCatalogEvent
  }
}

/** Host fold state for one parent catalog. */
export interface SubagentCatalogState {
  readonly inheritedEventCount: SessionLogOffset
  readonly head?: ChunkedList<SubagentCatalogEvent> | undefined
}

const sessionIdSchema = z.string() as unknown as z.ZodType<SessionId>
const oneShotCatalogSchema = z.object({
  version: z.union([z.literal(0), z.literal(1)]),
  childId: sessionIdSchema,
  childCreatedAt: z.number().int().nonnegative(),
  mode: z.literal('one-shot'),
  label: z.string().optional(),
}).strict()
const continuableCatalogSchema = z.object({
  version: z.union([z.literal(0), z.literal(1)]),
  childId: sessionIdSchema,
  childCreatedAt: z.number().int().nonnegative(),
  mode: z.literal('continuable'),
  label: z.string(),
}).strict()
const externalCatalogSchema = oneShotCatalogSchema.extend({ version: z.literal(2), mode: z.literal('external') })
const unknownCatalogSchema = oneShotCatalogSchema.extend({ version: z.literal(1), mode: z.literal('unknown') })
const nameSchema = z.string().refine(isAgentName, 'invalid agent name')
const namedContinuableCatalogSchema = continuableCatalogSchema.extend({ version: z.literal(3), name: nameSchema })
const namedExternalCatalogSchema = externalCatalogSchema.extend({ version: z.literal(3), name: nameSchema })
const eventDataSchema = z.union([
  oneShotCatalogSchema,
  externalCatalogSchema,
  continuableCatalogSchema,
  unknownCatalogSchema,
  namedContinuableCatalogSchema,
  namedExternalCatalogSchema,
]) as z.ZodType<SubagentCatalogEvent>
const viewSchema = z.array(z.union([
  oneShotCatalogSchema.omit({ version: true, childId: true, childCreatedAt: true }).extend({
    id: sessionIdSchema,
    createdAt: oneShotCatalogSchema.shape.childCreatedAt,
  }),
  externalCatalogSchema.omit({ version: true, childId: true, childCreatedAt: true }).extend({
    id: sessionIdSchema,
    createdAt: externalCatalogSchema.shape.childCreatedAt,
    name: nameSchema.optional(),
  }),
  continuableCatalogSchema.omit({ version: true, childId: true, childCreatedAt: true }).extend({
    id: sessionIdSchema,
    createdAt: continuableCatalogSchema.shape.childCreatedAt,
    name: nameSchema.optional(),
  }),
  unknownCatalogSchema.omit({ version: true, childId: true, childCreatedAt: true }).extend({
    id: sessionIdSchema,
    createdAt: unknownCatalogSchema.shape.childCreatedAt,
  }),
])) as z.ZodType<SubagentCatalogEntry[]>
const stateSchema: z.ZodType<SubagentCatalogState> = z.object({
  inheritedEventCount: z.number().int().nonnegative() as unknown as z.ZodType<SessionLogOffset>,
  head: chunkedListSchema(eventDataSchema).optional(),
}).strict()

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    subagentCatalog: SubagentCatalogState
  }
}

/**
 * Materialize complete and unknown-mode child identities from parent catalog events.
 * @param state - parent catalog fold state.
 * @returns current direct-child rows in parent catalog event order.
 */
function subagentCatalogEntries(state: SubagentCatalogState): SubagentCatalogEntry[] {
  const entries: SubagentCatalogEntry[] = []
  for (const data of iterateChunkedList(state.head)) {
    const { version: _version, childId, childCreatedAt, ...descriptor } = data
    entries.push({ id: childId, createdAt: childCreatedAt, ...descriptor })
  }
  return entries
}

/**
 * Omit failed folds before resolving names, reserving siblings or proving ancestry.
 * Retained prefix values are diagnostic and cannot establish current membership.
 * @param snapshot - Host progress and values at the requested log position.
 * @returns Only values whose projection did not stop on a malformed event.
 */
export function subagentValues(snapshot: ProjectionSnapshot | undefined): ProjectionSnapshot['values'] | undefined {
  if (snapshot === undefined) return undefined
  const { values, meta } = snapshot
  if (!Object.hasOwn(snapshot, 'error')) return values
  return Object.fromEntries(Object.entries(values).filter(([key]) => !meta[key]?.error))
}

/** Parent-owned direct-child catalog projection. An invalid fact stops the catalog at the last accepted event. */
export const subagentCatalogProjectionDefinition = {
  key: 'subagentCatalog',
  stateSchema,
  init: (_header: SessionHeader, inheritedEventCount: SessionLogOffset) => ({ inheritedEventCount }),
  apply: (state, event: SessionEvent) => {
    if (event.type !== 'subagent/catalog' || event.seq < state.inheritedEventCount) return state
    return { ...state, head: appendChunkedList(state.head, eventDataSchema.parse(event.data)) }
  },
  stateVersion: 4,
  wire: { viewSchema, view: subagentCatalogEntries },
} satisfies ProjectionDefinition<'subagentCatalog', SubagentCatalogState>

/**
 * Append a direct-child discovery fact to its parent Session. Local one-shot
 * children keep the historical v0 record; continuable children always carry
 * their reserved sibling name at v3.
 * @param parent - durable direct parent receiving the discovery fact.
 * @param child - established child's immutable Session metadata.
 * @param descriptor - mode-discriminated creation label frozen with the child.
 */
export function establishCatalogChild(
  parent: Session,
  child: SessionHeader,
  descriptor: { readonly mode: 'one-shot'; readonly label?: string },
): void
/**
 * Append a continuable direct-child discovery fact carrying its reserved sibling name at v3.
 * @param parent - durable direct parent receiving the discovery fact.
 * @param child - established child's immutable Session metadata.
 * @param descriptor - mode-discriminated creation label frozen with the child.
 * @param name - the continuable child's name, reserved unique among the parent's children.
 */
export function establishCatalogChild(
  parent: Session,
  child: SessionHeader,
  descriptor: { readonly mode: 'continuable'; readonly label: string },
  name: string,
): void
export function establishCatalogChild(
  parent: Session,
  child: SessionHeader,
  descriptor: KnownCatalogMode,
  name?: string,
): void {
  parent.append('subagent/catalog', descriptor.mode === 'one-shot'
    ? {
      version: ONE_SHOT_CATALOG_VERSION,
      childId: child.id,
      childCreatedAt: child.createdAt,
      mode: descriptor.mode,
      ...descriptor.label === undefined ? {} : { label: descriptor.label },
    }
    : {
      version: SUBAGENT_CATALOG_VERSION,
      childId: child.id,
      childCreatedAt: child.createdAt,
      mode: descriptor.mode,
      label: descriptor.label,
      // The continuable overload requires the reserved name.
      name: name as string,
    })
}

/**
 * Record an external execution without a local child Session. A named call
 * emits the v3 record; callers that cannot deduplicate a sibling name — a
 * deployment without the catalog projection — keep the historical v2 record.
 * @param parent - durable direct parent receiving the discovery fact.
 * @param childId - identity minted by the external provider, unique in the parent namespace.
 * @param label - display label assigned by the caller.
 * @param name - the child's name, reserved unique among the parent's children.
 */
export function establishExternalCatalogChild(parent: Session, childId: SessionId, label: string, name?: string): void {
  parent.append('subagent/catalog', name === undefined
    ? {
      version: 2,
      childId,
      childCreatedAt: Date.now(),
      mode: 'external',
      label,
    }
    : {
      version: SUBAGENT_CATALOG_VERSION,
      childId,
      childCreatedAt: Date.now(),
      mode: 'external',
      label,
      name,
    })
}

/**
 * Collect the names recorded in one parent's catalog.
 * @param entries - the parent's current catalog rows.
 * @returns names of every named child; historical entries contribute none.
 */
export function catalogNames(entries: readonly SubagentCatalogEntry[]): Set<string> {
  const names = new Set<string>()
  for (const entry of entries) {
    if ('name' in entry) names.add(entry.name)
  }
  return names
}
