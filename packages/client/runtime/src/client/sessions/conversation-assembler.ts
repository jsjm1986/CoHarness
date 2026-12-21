import type { LlmAttemptId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {
  ConversationContextReader, ConversationEventInput, ConversationLocationData, ConversationMatch,
  ConversationNodeContext, ConversationNodeDefinition, ConversationPreviousContext,
  ConversationLocationDataScope, ConversationPublication, ConversationViewBuilder,
  ConversationViewDefinition, ConversationViewNode, ConversationViewSnapshotMap,
  ConversationViewSnapshotStore, SessionEventLike,
} from '../contract/conversation.ts'
import { conversationContextKey } from '../contract/conversation.ts'
import {
  ConversationLocationIndex, type ConversationLocationDataChange,
} from './conversation-location-index.ts'

interface Dependency {
  readonly kind: string
  readonly key: string | undefined
  readonly revision: number | undefined
  readonly windowGap: boolean
}

interface InternalContext {
  readonly key: string
  readonly kind: string
  readonly id: string
  readonly definition: ConversationNodeDefinition
  startSeq: number | undefined
  start: ConversationMatch | undefined
  matches: ConversationMatch[]
  state: unknown
  revision: number
  readonly current: Map<string, ConversationViewNode | null>
  readonly locationData: Record<ConversationLocationDataScope, ConversationLocationData | null>
  dependencies: Map<string, Dependency>
}

interface PendingMatch {
  readonly definition: ConversationNodeDefinition
  readonly id: string
  readonly match: ConversationMatch
}

interface ViewState {
  readonly target: string
  readonly builder: ConversationViewBuilder
  snapshot: unknown
}

const PUBLICATION_RANK: Record<ConversationPublication, number> = {
  none: 0,
  'animation-frame': 1,
  immediate: 2,
}

const LOCATION_DATA_SCOPES: readonly ConversationLocationDataScope[] = ['step', 'turn']

function emptyLocationData(): Record<ConversationLocationDataScope, ConversationLocationData | null> {
  return { step: null, turn: null }
}

function maximumPublication(
  left: ConversationPublication,
  right: ConversationPublication,
): ConversationPublication {
  return PUBLICATION_RANK[left] >= PUBLICATION_RANK[right] ? left : right
}

function startSeq(context: InternalContext): number | undefined {
  return context.startSeq
}

function insertionIndex(contexts: readonly InternalContext[], seq: number): number {
  let low = 0
  let high = contexts.length
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2)
    const candidate = contexts[middle]
    if (candidate !== undefined && (candidate.startSeq as number) < seq) low = middle + 1
    else high = middle
  }
  return low
}

function contextSnapshot<State>(context: InternalContext): ConversationNodeContext<State> {
  return {
    key: context.key,
    kind: context.kind,
    id: context.id,
    matches: context.matches,
    start: context.start,
    state: context.state as State | undefined,
    current: context.current,
  }
}

function mergeMatches(
  key: string,
  additions: readonly ConversationMatch[],
  existing: readonly ConversationMatch[],
): ConversationMatch[] {
  const merged: ConversationMatch[] = []
  let added = 0
  let current = 0
  while (added < additions.length || current < existing.length) {
    const left = additions[added]
    const right = existing[current]
    if (left !== undefined && right !== undefined && left.event.seq === right.event.seq) {
      throw new Error(`conversation Context ${key} received duplicate Match ${left.event.seq}`)
    }
    if (right === undefined || (left !== undefined && left.event.seq < right.event.seq)) {
      merged.push(left as ConversationMatch)
      added++
    } else {
      merged.push(right)
      current++
    }
  }
  return merged
}

/** Event Registry subset consumed by a Session-owned Assembler. */
export interface ConversationEventDefinitions {
  /** @returns ordinary Definitions in registration order. */
  entries(): readonly ConversationNodeDefinition[]
  /** @returns unmatched-event fallback, when registered. */
  fallbackEntry(): ConversationNodeDefinition | undefined
}

/** View Registry subset consumed by a Session-owned Assembler. */
export interface ConversationViewDefinitions {
  /** @returns view builder factories in registration order. */
  entries(): readonly ConversationViewDefinition[]
}

/**
 * Session-owned incremental engine that assembles business Contexts from a
 * contiguous Event window and materializes registered view snapshots.
 */
export class ConversationNodeAssembler implements ConversationViewSnapshotStore {
  private readonly contexts = new Map<string, InternalContext>()
  private readonly contextsByKind = new Map<string, InternalContext[]>()
  private readonly contextsBySeq = new Map<number, Set<InternalContext>>()
  private readonly inputs = new Map<number, ConversationEventInput>()
  private readonly transientSeqs = new Map<LlmAttemptId, Set<number>>()
  private readonly locationIndex = new ConversationLocationIndex()
  private readonly dirty = new Set<InternalContext>()
  private readonly revised = new Set<InternalContext>()
  private readonly dependents = new Map<string, Set<InternalContext>>()
  private readonly views = new Map<string, ViewState>()
  private readonly retiredContexts = new Set<InternalContext>()
  private readonly retiredLocationData: ConversationLocationDataChange[] = []
  private readonly withdrawnTargets = new Set<string>()
  private hasMore = false
  private replacePending = true
  private timelineDirty = true

  /**
   * @param eventDefinitions - live Event Definition registry.
   * @param viewDefinitions - live view builder registry.
   */
  constructor(
    private readonly eventDefinitions: ConversationEventDefinitions,
    private readonly viewDefinitions: ConversationViewDefinitions,
  ) {
    this.resetViewBuilders()
  }

  /**
   * Replace the complete loaded window after open, resync, or gap repair.
   * @param entries - complete contiguous window.
   * @param hasMore - whether older history remains outside the window.
   * @returns immediate publication request.
   */
  replaceWindow(entries: readonly ConversationEventInput[], hasMore: boolean): ConversationPublication {
    this.contexts.clear()
    this.contextsByKind.clear()
    this.contextsBySeq.clear()
    this.inputs.clear()
    this.transientSeqs.clear()
    this.dirty.clear()
    this.revised.clear()
    this.dependents.clear()
    this.retiredContexts.clear()
    this.retiredLocationData.length = 0
    this.withdrawnTargets.clear()
    this.hasMore = hasMore
    const sorted = [...entries].sort((left, right) => left.event.seq - right.event.seq)
    for (const entry of sorted) this.setInput(entry)
    this.locationIndex.rebuild(sorted)
    this.timelineDirty = true
    for (const entry of sorted) this.matchInput(entry)
    this.replayDependencies()
    this.revised.clear()
    for (const context of this.contexts.values()) this.dirty.add(context)
    this.replacePending = true
    return 'immediate'
  }

  /**
   * Add one contiguous live tail event without scanning existing Contexts.
   * @param input - appended Event and optional wire view.
   * @returns highest requested publication cadence.
   */
  append(input: ConversationEventInput): ConversationPublication {
    if (this.inputs.has(input.event.seq)) return 'none'
    this.revised.clear()
    this.setInput(input)
    let publication: ConversationPublication = 'none'
    if (isLocationBoundaryEvent(input.event)) {
      const previousTimeline = this.locationIndex.snapshot()
      const changed = this.locationIndex.appendBoundary(input.event)
      if (this.locationIndex.snapshot() !== previousTimeline) {
        this.timelineDirty = true
        publication = 'immediate'
      }
      this.replayContexts(this.refreshMatchLocations(changed))
      if (changed.size > 0) publication = 'immediate'
    } else {
      this.locationIndex.appendNonBoundary(input.event)
    }
    publication = maximumPublication(publication, this.matchInput(input))
    if (this.replayRevisedDependents()) publication = 'immediate'
    this.revised.clear()
    return publication
  }

  /**
   * Add an older page while preserving existing Context and view identities.
   * @param entries - newly loaded older Events.
   * @param hasMore - whether history still precedes the expanded window.
   * @returns highest requested publication cadence.
   */
  prepend(entries: readonly ConversationEventInput[], hasMore: boolean): ConversationPublication {
    this.revised.clear()
    let publication: ConversationPublication = 'none'
    const previousHasMore = this.hasMore
    const fresh = entries
      .filter(entry => !this.inputs.has(entry.event.seq))
      .sort((left, right) => left.event.seq - right.event.seq)
    for (const entry of fresh) this.setInput(entry)
    this.hasMore = hasMore
    const previousTimeline = this.locationIndex.snapshot()
    const changedLocations = this.locationIndex.rebuild(this.sortedInputs())
    if (this.locationIndex.snapshot() !== previousTimeline) this.timelineDirty = true
    const affected = this.refreshMatchLocations(changedLocations)
    const pending = new Map<string, PendingMatch[]>()
    for (const entry of fresh) {
      publication = maximumPublication(publication, this.collectInput(entry, pending))
    }
    this.applyPendingMatches(pending, affected)
    this.replayContexts(affected)
    if ((this.revised.size > 0 || previousHasMore !== hasMore) && this.replayDependencies()) {
      publication = 'immediate'
    }
    if (changedLocations.size > 0) publication = 'immediate'
    this.revised.clear()
    return publication
  }

  /**
   * Replace one attempt's transient `assistant/live-chunk` rows with its
   * committed durable settlement, or drop them on abandonment. Transients
   * leave `inputs` so a later window rebuild cannot resurrect them; the
   * settlement event joins the same ordered window. Only Contexts owning
   * retired rows, changed Locations, or predecessor dependencies replay.
   * @param attemptId - process-local attempt whose live rows are now redundant.
   * @param entry - durable settlement committed for that attempt, when committed.
   * @returns immediate publication request when the window changed.
   */
  settleAssistant(attemptId: LlmAttemptId, entry?: ConversationEventInput): ConversationPublication {
    const retiredSeqs = this.transientSeqs.get(attemptId)
    if (retiredSeqs === undefined && entry === undefined) return 'none'
    this.revised.clear()
    const affected = new Set<InternalContext>()
    for (const seq of retiredSeqs ?? []) {
      this.inputs.delete(seq)
      for (const context of this.contextsBySeq.get(seq) ?? []) affected.add(context)
      this.contextsBySeq.delete(seq)
    }
    this.transientSeqs.delete(attemptId)
    for (const context of affected) {
      context.matches = context.matches.filter(match => !retiredSeqs?.has(match.event.seq))
      this.retiredContexts.add(context)
    }
    const existingEntry = entry === undefined ? undefined : this.inputs.get(entry.event.seq)
    if (entry !== undefined) this.setInput(entry)
    // An unflushed initial replacement has no published identities to retain;
    // replacing an existing durable row also requires rematching that row.
    if (this.replacePending || existingEntry !== undefined) {
      return this.replaceWindow(this.sortedInputs(), this.hasMore)
    }
    const previousTimeline = this.locationIndex.snapshot()
    const changedLocations = this.locationIndex.rebuild(this.sortedInputs())
    if (this.locationIndex.snapshot() !== previousTimeline) this.timelineDirty = true
    for (const context of this.refreshMatchLocations(changedLocations)) affected.add(context)
    const pending = new Map<string, PendingMatch[]>()
    if (entry !== undefined) this.collectInput(entry, pending)
    this.applyPendingMatches(pending, affected)
    for (const context of affected) {
      if (context.matches.length > 0) continue
      this.removeContext(context)
      affected.delete(context)
    }
    for (const context of affected) this.retiredContexts.add(context)
    this.replayContexts(affected)
    this.replayDependencies(this.retiredContexts)
    this.revised.clear()
    return 'immediate'
  }

  /**
   * Rebuild against the current Registry set after a low-frequency plugin change.
   * @returns immediate publication request.
   */
  rebuildRegistry(): ConversationPublication {
    this.resetViewBuilders()
    return this.replaceWindow(this.sortedInputs(), this.hasMore)
  }

  /**
   * Materialize dirty Contexts and advance every registered view builder.
   * @returns whether any view snapshot was rebuilt or incrementally applied.
   */
  flush(): boolean {
    if (!this.replacePending && this.dirty.size === 0 && !this.timelineDirty
      && this.withdrawnTargets.size === 0 && this.retiredLocationData.length === 0) return false
    if (this.replacePending) {
      this.replaceLocationData()
      const allByTarget = new Map<string, ConversationViewNode[]>()
      for (const target of this.views.keys()) allByTarget.set(target, [])
      for (const context of this.contexts.values()) {
        const target = context.definition.target
        if (target === undefined || !this.views.has(target)) continue
        const node = this.buildNode(context, target)
        context.current.set(target, node)
        if (node !== null) allByTarget.get(target)?.push(node)
      }
      for (const view of this.views.values()) {
        view.snapshot = view.builder.replace({
          nodes: allByTarget.get(view.target) ?? [],
          timeline: this.locationIndex.snapshot(),
        })
      }
      this.replacePending = false
      this.dirty.clear()
      this.retiredContexts.clear()
      this.retiredLocationData.length = 0
      this.withdrawnTargets.clear()
      this.timelineDirty = false
      this.locationIndex.publishData()
      return true
    }

    const upsertsByTarget = new Map<string, ConversationViewNode[]>()
    for (const target of this.views.keys()) upsertsByTarget.set(target, [])
    if (this.applyDirtyLocationData()) this.timelineDirty = true
    for (const context of this.dirty) {
      const target = context.definition.target
      if (target === undefined || !this.views.has(target)) continue
      const previous = context.current.get(target) ?? null
      const node = this.buildNode(context, target)
      if (node === null && previous !== null) {
        if (!this.retiredContexts.has(context)) {
          throw new Error(
            `conversation Definition "${context.kind}" withdrew materialized target "${target}"; return the same key with hidden visibility instead`,
          )
        }
        this.withdrawnTargets.add(target)
      }
      context.current.set(target, node)
      if (node !== null) upsertsByTarget.get(target)?.push(node)
    }
    this.dirty.clear()
    this.retiredContexts.clear()
    const timelineDirty = this.timelineDirty
    this.timelineDirty = false
    let published = false
    for (const view of this.views.values()) {
      if (this.withdrawnTargets.has(view.target)) {
        const nodes: ConversationViewNode[] = []
        for (const context of this.contexts.values()) {
          const node = context.current.get(view.target)
          if (node !== undefined && node !== null) nodes.push(node)
        }
        view.snapshot = view.builder.replace({ nodes, timeline: this.locationIndex.snapshot() })
        published = true
        continue
      }
      const upserts = upsertsByTarget.get(view.target) ?? []
      if (upserts.length === 0 && !timelineDirty) continue
      view.snapshot = view.builder.apply({
        upserts,
        timeline: this.locationIndex.snapshot(),
      })
      published = true
    }
    this.withdrawnTargets.clear()
    this.locationIndex.publishData()
    return published
  }

  /**
   * Read the latest snapshot of a registered target.
   * @param target - registered view target.
   * @returns target snapshot, or undefined when no builder is registered.
   */
  snapshot(target: string): unknown {
    return this.views.get(target)?.snapshot
  }

  /**
   * Read the current open turn without activating a View.
   * @returns the latest turn number when its start is loaded and it remains open, otherwise undefined.
   */
  openTurn(): number | undefined {
    const snapshot = this.locationIndex.snapshot()
    const latest = snapshot.turnOrder.at(-1)
    const turn = latest === undefined ? undefined : snapshot.turns.get(latest)
    return turn?.status === 'open' && turn.start !== undefined ? turn.turn : undefined
  }

  /**
   * Inspect the newest two turn boundaries without materializing a Chat view or scanning loaded events.
   * @returns number of those starts represented in the current contiguous window.
   */
  loadedTurnStarts(): number {
    const { turnOrder, turns } = this.locationIndex.snapshot()
    let count = 0
    for (const turn of turnOrder.slice(-2)) {
      if (turns.get(turn)?.start !== undefined) count++
    }
    return count
  }

  get<Target extends Extract<keyof ConversationViewSnapshotMap, string>>(
    target: Target,
  ): ConversationViewSnapshotMap[Target] | undefined {
    return this.snapshot(target) as ConversationViewSnapshotMap[Target] | undefined
  }

  private sortedInputs(): ConversationEventInput[] {
    return [...this.inputs.values()].sort((left, right) => left.event.seq - right.event.seq)
  }

  private setInput(input: ConversationEventInput): void {
    this.inputs.set(input.event.seq, input)
    if (input.event.type !== 'assistant/live-chunk') return
    const seqs = this.transientSeqs.get(input.event.data.attemptId) ?? new Set<number>()
    seqs.add(input.event.seq)
    this.transientSeqs.set(input.event.data.attemptId, seqs)
  }

  private removeContext(context: InternalContext): void {
    this.contexts.delete(context.key)
    const siblings = this.contextsByKind.get(context.kind)
    if (siblings !== undefined) this.contextsByKind.set(context.kind, siblings.filter(candidate => candidate !== context))
    this.replaceDependencies(context, new Map())
    this.dirty.delete(context)
    this.retiredContexts.delete(context)
    for (const scope of LOCATION_DATA_SCOPES) {
      const previous = context.locationData[scope]
      if (previous !== null) this.retiredLocationData.push({ owner: context.key, previous, next: null })
    }
    for (const [target, node] of context.current) {
      if (node !== null) this.withdrawnTargets.add(target)
    }
  }

  private matchInput(input: ConversationEventInput): ConversationPublication {
    return this.dispatchInput(input, (definition, id, role) =>
      this.acceptMatch(definition, id, role, input))
  }

  private collectInput(
    input: ConversationEventInput,
    pending: Map<string, PendingMatch[]>,
  ): ConversationPublication {
    return this.dispatchInput(input, (definition, id, role) => {
      const key = conversationContextKey(definition.kind, id)
      const match: ConversationMatch = {
        ...input,
        role,
        location: this.locationIndex.locationOf(input.event),
      }
      const matches = pending.get(key) ?? []
      matches.push({ definition, id, match })
      pending.set(key, matches)
      return definition.publication?.(match) ?? 'immediate'
    })
  }

  private dispatchInput(
    input: ConversationEventInput,
    accept: (
      definition: ConversationNodeDefinition,
      id: string,
      role: ConversationMatch['role'],
    ) => ConversationPublication,
  ): ConversationPublication {
    const matchedTargets = new Set<string>()
    let publication: ConversationPublication = 'none'
    for (const definition of this.eventDefinitions.entries()) {
      const result = definition.match(input.event)
      if (result === null) continue
      if (definition.target !== undefined) matchedTargets.add(definition.target)
      publication = maximumPublication(publication, accept(definition, result.id, result.role))
    }
    const fallback = this.eventDefinitions.fallbackEntry()
    const target = fallback?.target
    if (fallback !== undefined && target !== undefined && !matchedTargets.has(target)) {
      const result = fallback.match(input.event)
      if (result !== null) {
        publication = maximumPublication(publication, accept(fallback, result.id, result.role))
      }
    }
    return publication
  }

  private acceptMatch(
    definition: ConversationNodeDefinition,
    id: string,
    role: ConversationMatch['role'],
    input: ConversationEventInput,
  ): ConversationPublication {
    const key = conversationContextKey(definition.kind, id)
    let context = this.contexts.get(key)
    if (context === undefined) {
      context = {
        key,
        kind: definition.kind,
        id,
        definition,
        startSeq: undefined,
        start: undefined,
        matches: [],
        state: undefined,
        revision: 0,
        current: new Map(),
        locationData: emptyLocationData(),
        dependencies: new Map(),
      }
      this.contexts.set(key, context)
    }
    // A second start-roled Match (a transient start superseded by a durable
    // one — assistant live chunks settle into durable calls) updates an
    // already-started Context instead of throwing.
    const starting = role === 'start' && context.start === undefined
    const match: ConversationMatch = {
      ...input,
      role,
      location: this.locationIndex.locationOf(input.event),
    }
    const previous = context.matches.at(-1)
    if (previous !== undefined && previous.event.seq >= input.event.seq) {
      throw new Error(`conversation Context ${key} received non-appended Match ${input.event.seq}`)
    }
    if (starting && context.matches.length > 0) {
      throw new Error(`conversation Context ${key} received an update before its start Match`)
    }
    context.matches.push(match)
    if (starting) {
      context.startSeq = input.event.seq
      context.start = match
      this.indexStartedContext(context)
    }
    const owners = this.contextsBySeq.get(input.event.seq) ?? new Set<InternalContext>()
    owners.add(context)
    this.contextsBySeq.set(input.event.seq, owners)

    if (starting) {
      this.replayContext(context)
    } else if (context.state !== undefined) {
      const typed = contextSnapshot(context) as ConversationNodeContext & { readonly state: unknown }
      context.state = requireState(definition, 'update', definition.update(typed, match))
      context.revision++
      this.revised.add(context)
    }
    this.dirty.add(context)
    return definition.publication?.(match) ?? 'immediate'
  }

  private applyPendingMatches(
    pending: ReadonlyMap<string, readonly PendingMatch[]>,
    affected: Set<InternalContext>,
  ): void {
    for (const [key, entries] of pending) {
      const first = entries[0]
      if (first === undefined) continue
      let context = this.contexts.get(key)
      if (context === undefined) {
        context = {
          key,
          kind: first.definition.kind,
          id: first.id,
          definition: first.definition,
          startSeq: undefined,
          start: undefined,
          matches: [],
          state: undefined,
          revision: 0,
          current: new Map(),
          locationData: emptyLocationData(),
          dependencies: new Map(),
        }
        this.contexts.set(key, context)
      }
      const additions = entries
        .map((entry) => {
          if (entry.definition !== context.definition || entry.id !== context.id) {
            throw new Error(`conversation Context ${key} received inconsistent Definition identity`)
          }
          const owners = this.contextsBySeq.get(entry.match.event.seq) ?? new Set<InternalContext>()
          owners.add(context)
          this.contextsBySeq.set(entry.match.event.seq, owners)
          return entry.match
        })
        .sort((left, right) => left.event.seq - right.event.seq)
      context.matches = mergeMatches(context.key, additions, context.matches)
      affected.add(context)
      this.dirty.add(context)
    }
  }

  private replayContexts(contexts: ReadonlySet<InternalContext>): void {
    this.refreshStarts(contexts)
    const ordered = [...contexts].sort((left, right) =>
      (left.startSeq ?? Number.POSITIVE_INFINITY) - (right.startSeq ?? Number.POSITIVE_INFINITY))
    for (const context of ordered) {
      if (context.start === undefined) {
        context.state = undefined
        this.replaceDependencies(context, new Map())
        context.revision++
        this.revised.add(context)
        this.dirty.add(context)
        continue
      }
      this.replayContext(context)
    }
  }

  /**
   * Repair Context starts after merged matches changed their ordering. A
   * Context's start is always its earliest start-roled Match — window edits
   * (prepend, transient-settlement rebuild) can admit an earlier one or
   * retract the current one entirely.
   */
  private refreshStarts(contexts: ReadonlySet<InternalContext>): void {
    const changed = new Set<InternalContext>()
    const startsByKind = new Map<string, InternalContext[]>()
    for (const context of contexts) {
      const start = context.matches.find(match => match.role === 'start')
      if (start === context.start) continue
      context.start = start
      context.startSeq = start?.event.seq
      changed.add(context)
      const starts = startsByKind.get(context.kind) ?? []
      if (start !== undefined) starts.push(context)
      startsByKind.set(context.kind, starts)
    }
    for (const [kind, starts] of startsByKind) {
      const existing = this.contextsByKind.get(kind) ?? []
      this.contextsByKind.set(kind, existing.filter(context => !changed.has(context)))
      this.indexStartedContexts(kind, starts)
    }
  }

  private replayContext(context: InternalContext): void {
    const start = context.start
    if (start === undefined) {
      context.state = undefined
      return
    }
    if (context.matches[0] !== start) {
      throw new Error(`conversation Context ${context.key} received an update before its start Match`)
    }
    const dependencies = new Map<string, Dependency>()
    const reader = this.readerFor(start.event.seq, dependencies)
    context.state = undefined
    context.state = requireState(
      context.definition,
      'start',
      context.definition.start(contextSnapshot(context), start, reader),
    )
    this.replaceDependencies(context, dependencies)
    // Every match after the start folds through update(), whatever role it
    // carried: a second start-roled match is a transient start superseded by
    // a durable one mid-flight, not a fresh Context.
    for (let index = 1; index < context.matches.length; index++) {
      const match = context.matches[index]
      if (match === undefined) continue
      const typed = contextSnapshot(context) as ConversationNodeContext & { readonly state: unknown }
      context.state = requireState(
        context.definition,
        'update',
        context.definition.update(typed, match),
      )
    }
    context.revision++
    this.revised.add(context)
    this.dirty.add(context)
  }

  private replaceDependencies(context: InternalContext, dependencies: Map<string, Dependency>): void {
    for (const dependency of context.dependencies.values()) {
      if (dependency.key === undefined) continue
      const current = this.dependents.get(dependency.key)
      current?.delete(context)
      if (current?.size === 0) this.dependents.delete(dependency.key)
    }
    context.dependencies = dependencies
    for (const dependency of dependencies.values()) {
      if (dependency.key === undefined) continue
      const current = this.dependents.get(dependency.key) ?? new Set()
      current.add(context)
      this.dependents.set(dependency.key, current)
    }
  }

  private replayRevisedDependents(): boolean {
    const pending = [...this.revised]
    const affected = new Set<InternalContext>()
    for (let index = 0; index < pending.length; index++) {
      const dependency = pending[index]
      if (dependency === undefined) continue
      for (const dependent of this.dependents.get(dependency.key) ?? []) {
        if (affected.has(dependent)) continue
        affected.add(dependent)
        pending.push(dependent)
      }
    }
    this.replayContexts(affected)
    return affected.size > 0
  }

  private readerFor(
    beforeSeq: number,
    dependencies: Map<string, Dependency>,
  ): ConversationContextReader {
    return {
      previous: <State>(kind: string): ConversationPreviousContext<State> | undefined => {
        const predecessor = this.previousContext(kind, beforeSeq)
        dependencies.set(kind, {
          kind,
          key: predecessor?.key,
          revision: predecessor?.revision,
          windowGap: predecessor === undefined && this.hasMore,
        })
        if (predecessor?.state === undefined) return undefined
        const seq = startSeq(predecessor)
        if (seq === undefined) return undefined
        return {
          key: predecessor.key,
          kind: predecessor.kind,
          id: predecessor.id,
          startSeq: seq,
          state: predecessor.state as Readonly<State>,
          matches: predecessor.matches,
        }
      },
    }
  }

  private previousContext(kind: string, beforeSeq: number): InternalContext | undefined {
    const candidates = this.contextsByKind.get(kind) ?? []
    const indexBefore = insertionIndex(candidates, beforeSeq)
    for (let index = indexBefore - 1; index >= 0; index--) {
      const candidate = candidates[index]
      if (candidate?.state !== undefined) return candidate
    }
    return undefined
  }

  /** Insert one newly discovered start into its Definition's ordered predecessor index. */
  private indexStartedContext(context: InternalContext): void {
    const seq = context.startSeq
    if (seq === undefined) return
    const candidates = this.contextsByKind.get(context.kind) ?? []
    const previous = candidates.at(-1)
    if (previous === undefined || (previous.startSeq as number) < seq) candidates.push(context)
    else candidates.splice(insertionIndex(candidates, seq), 0, context)
    this.contextsByKind.set(context.kind, candidates)
  }

  private indexStartedContexts(kind: string, additions: readonly InternalContext[]): void {
    if (additions.length === 0) return
    const sorted = [...additions].sort((left, right) =>
      (left.startSeq as number) - (right.startSeq as number))
    const existing = this.contextsByKind.get(kind) ?? []
    const merged: InternalContext[] = []
    let before = 0
    let added = 0
    while (before < existing.length || added < sorted.length) {
      const left = existing[before]
      const right = sorted[added]
      if (right === undefined || (left !== undefined && (left.startSeq as number) < (right.startSeq as number))) {
        merged.push(left as InternalContext)
        before++
      } else {
        merged.push(right)
        added++
      }
    }
    this.contextsByKind.set(kind, merged)
  }

  private replayDependencies(retired?: Set<InternalContext>): boolean {
    let replayed = false
    const ordered = [...this.contexts.values()]
      .filter(context => startSeq(context) !== undefined)
      .sort((left, right) => (startSeq(left) as number) - (startSeq(right) as number))
    for (const context of ordered) {
      if (context.state === undefined || context.dependencies.size === 0) continue
      const before = startSeq(context)
      if (before === undefined) continue
      let changed = false
      for (const dependency of context.dependencies.values()) {
        const current = this.previousContext(dependency.kind, before)
        const windowGap = current === undefined && this.hasMore
        if (current?.key !== dependency.key
          || current?.revision !== dependency.revision
          || windowGap !== dependency.windowGap) {
          changed = true
          break
        }
      }
      if (changed) {
        retired?.add(context)
        this.replayContext(context)
        replayed = true
      }
    }
    return replayed
  }

  private refreshMatchLocations(changedSeqs: ReadonlySet<number>): Set<InternalContext> {
    const affected = new Set<InternalContext>()
    if (changedSeqs.size === 0) return affected
    for (const seq of changedSeqs) {
      for (const context of this.contextsBySeq.get(seq) ?? []) affected.add(context)
    }
    for (const context of affected) {
      let start = context.start
      const matches = context.matches.map((match): ConversationMatch => {
        if (!changedSeqs.has(match.event.seq)) return match
        const refreshed = { ...match, location: this.locationIndex.locationOf(match.event) }
        if (match === start) start = refreshed
        return refreshed
      })
      context.matches = matches
      context.start = start
    }
    return affected
  }

  private buildNode(context: InternalContext, target: string): ConversationViewNode | null {
    if (context.definition.target !== target || context.definition.buildViewNode === undefined) return null
    const node = context.definition.buildViewNode(contextSnapshot(context))
    if (node === null) return null
    if (node.key !== context.key) {
      throw new Error(`conversation Definition "${context.kind}" returned unstable key "${node.key}"; expected "${context.key}"`)
    }
    if (node.target !== target) {
      throw new Error(`conversation Definition "${context.kind}" returned target "${node.target}" while building "${target}"`)
    }
    return node
  }

  private buildLocationData(
    context: InternalContext,
    scope: ConversationLocationDataScope,
    previous: ConversationLocationData | null,
  ): ConversationLocationData | null {
    if (context.definition.buildLocationData === undefined) return null
    const data = context.definition.buildLocationData(contextSnapshot(context), scope, previous)
    if (data === null) return null
    if (data.kind !== scope) {
      throw new Error(
        `conversation Definition "${context.kind}" published ${data.kind} data through its ${scope} scope`,
      )
    }
    if (data.key !== context.kind) {
      throw new Error(
        `conversation Definition "${context.kind}" published Location data key "${data.key}"; expected its owned kind`,
      )
    }
    if (!Number.isSafeInteger(data.turn) || data.turn < 0) {
      throw new Error(`conversation Definition "${context.kind}" published invalid turn ${data.turn}`)
    }
    if (data.kind === 'step' && (!Number.isSafeInteger(data.step) || (data.step as number) < 0)) {
      throw new Error(`conversation Definition "${context.kind}" published invalid step ${String(data.step)}`)
    }
    return data
  }

  private replaceLocationData(): void {
    const entries: { owner: string; data: ConversationLocationData }[] = []
    for (const scope of LOCATION_DATA_SCOPES) {
      for (const context of this.contexts.values()) {
        const data = this.buildLocationData(context, scope, context.locationData[scope])
        context.locationData[scope] = data
        if (data !== null) entries.push({ owner: context.key, data })
      }
      // Turn publishers may read Step data from this same flush, so each phase
      // installs the cumulative replacement before the next phase builds.
      this.locationIndex.replaceData(entries)
    }
  }

  private applyDirtyLocationData(): boolean {
    let changed = this.locationIndex.applyData(this.retiredLocationData)
    this.retiredLocationData.length = 0
    for (const scope of LOCATION_DATA_SCOPES) {
      const changes: ConversationLocationDataChange[] = []
      for (const context of this.dirty) {
        const previous = context.locationData[scope]
        const next = this.buildLocationData(context, scope, previous)
        if (previous === next) continue
        context.locationData[scope] = next
        changes.push({ owner: context.key, previous, next })
      }
      changed = this.locationIndex.applyData(changes) || changed
    }
    return changed
  }

  private resetViewBuilders(): void {
    this.views.clear()
    for (const definition of this.viewDefinitions.entries()) {
      const builder = definition.create()
      this.views.set(definition.target, {
        target: definition.target,
        builder,
        snapshot: builder.empty,
      })
    }
    this.replacePending = true
  }
}

function isLocationBoundary(type: string): boolean {
  return type === 'turn/start' || type === 'turn/end' || type === 'step/start' || type === 'step/end'
}

/** Narrow a window event to the four durable Turn/Step boundary types. */
function isLocationBoundaryEvent(
  event: SessionEventLike,
): event is SessionEvent<'turn/start'> | SessionEvent<'turn/end'> | SessionEvent<'step/start'> | SessionEvent<'step/end'> {
  return isLocationBoundary(event.type)
}

function requireState(
  definition: ConversationNodeDefinition,
  phase: 'start' | 'update',
  state: unknown,
): unknown {
  if (state === undefined) {
    throw new Error(`conversation Definition "${definition.kind}" returned undefined from ${phase}()`)
  }
  return state
}

/** Structural registry pair accepted by Session and SessionManager. */
export interface ConversationRuntime {
  readonly events: ConversationEventDefinitions & { subscribe(listener: () => void): () => void }
  readonly views: ConversationViewDefinitions & { subscribe(listener: () => void): () => void }
}
