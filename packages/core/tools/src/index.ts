/** Tool definitions and scoped dispatch to plugin-owned executors. @module */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Disposable } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { AnonymousEntries, NamedEntries, ScopedLayers, scopeOf, scopeChainOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey, ScopeLayer } from '@deepseek-ai/dsh-scope'
import { ToolExecutorUnavailableError } from './executor.ts'
import type { ToolExecutor, ToolBatchInput, ToolBatchResult, ToolModelInput } from './executor.ts'
import './events.ts'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { projectToolSchema } from './schema.ts'
import { assertToolDefinition, resolveToolList, type ToolSource } from './entries.ts'
import type { ToolRegistry } from './registry.ts'
import { ToolExecutionPipeline, executeToolBatch } from './pipeline.ts'
import { RUN_CODE_NAME, ToolActivationError, ToolCompositionError } from './contracts.ts'
import type {
  ToolDefinition, ToolRestriction, ToolExecution, ToolGuard, ToolGuardDenial,
  ResolvedToolSet, ToolActivationContext, ToolRegistrationOptions,
} from './contracts.ts'

declare module '@deepseek-ai/dsh-system-prompt' {
  interface AssembleContext {
    /** Step-owned tool selection; absent when inspecting registered definitions. */
    toolSet?: ResolvedToolSet
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Tool availability changes supplied by the tool registry. */
    'tool-registry': { kind: 'tool-registry' }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolsService
  }
}

/** One restriction compiled at registration for repeated live-global lookup. */
interface CompiledToolRestriction {
  readonly allow?: ReadonlySet<string>
  readonly deny?: ReadonlySet<string>
}

/** One registered definition and its step-time activation condition. */
interface ToolRegistration {
  readonly definition: ToolDefinition
  readonly when: ToolRegistrationOptions['when']
}

/** One scope's complete registry view, derived in a single layer traversal. */
interface ToolView {
  /** Visible definitions after restrictions, scoped shadowing, and inherited restrictions. */
  readonly visible: ReadonlyMap<string, ToolDefinition>
  /** Registrations behind {@link visible}, keyed by the same names. */
  readonly registrations: ReadonlyMap<string, ToolRegistration>
  /** Pre-restriction capability names used by prompt-order validation. */
  readonly knownNames: ReadonlySet<string>
  /** Current global names that a scoped restriction may name. */
  readonly restrictableNames: ReadonlySet<string>
}

/** One scope's complete tool-registry contribution. */
class ToolLayer implements ScopeLayer {
  readonly tools: NamedEntries<ToolRegistration>
  readonly restrictions = new AnonymousEntries<CompiledToolRestriction>()
  readonly sources = new AnonymousEntries<{ source: ToolSource; cache: WeakMap<ToolDefinition, ToolRegistration> }>()
  private reading = false

  constructor(scope: ScopeKey | undefined) {
    this.tools = new NamedEntries(name => new Error(scope === undefined
      ? `tool "${name}" is already registered (for a per-agent variant, register through that agent's \`agent.ctx\` instead)`
      : `tool "${name}" is already registered in this scope`))
  }

  /** Whether every contribution table in this aggregate layer is empty. */
  isEmpty(): boolean {
    return this.tools.isEmpty() && this.restrictions.isEmpty() && this.sources.isEmpty()
  }

  /** A removed inclusion loses its identity even when a later source offers the same definition. */
  entries(scope?: ScopeKey, target?: string): Map<string, ToolRegistration> {
    if (this.reading) throw new ToolCompositionError('tool registry inclusion cycle reaches ctx.tools')
    const result = new Map<string, ToolRegistration>()
    if (target === undefined) {
      for (const [name, entry] of this.tools.entries()) result.set(name, entry)
    } else {
      const current = this.tools.get(target)
      if (current !== undefined) result.set(target, current)
    }
    this.reading = true
    try {
      for (const { source, cache } of this.sources.values()) {
        const candidates = target === undefined ? source.getAll(scope) : [source.get(target, scope)]
        for (const definition of candidates) {
          if (definition === undefined) continue
          const previous = result.get(definition.name)
          if (previous?.definition === definition) continue
          if (previous !== undefined) throw new ToolCompositionError(`tool "${definition.name}" has several definitions in one scope`)
          let registration = cache.get(definition)
          if (registration === undefined) {
            registration = { definition, when: undefined }
            cache.set(definition, registration)
          }
          result.set(definition.name, registration)
        }
      }
      return result
    } finally {
      this.reading = false
    }
  }

  /** Whether every compiled restriction in this layer admits a global tool name. */
  admits(name: string): boolean {
    for (const filter of this.restrictions.values()) {
      if ((filter.allow !== undefined && !filter.allow.has(name))
        || (filter.deny !== undefined && filter.deny.has(name))) return false
    }
    return true
  }

}

interface Registration {
  executor: ToolExecutor | undefined
  readonly registry?: ToolRegistry
  readonly cache: WeakMap<ToolDefinition, ToolRegistration>
}

class GuardLayer {
  readonly guards = new AnonymousEntries<ToolGuard>()
  isEmpty(): boolean { return this.guards.isEmpty() }
}

/** Concrete tool registry and scoped executor dispatcher. */
export class ToolsService extends Service implements ToolRegistry {
  static inject = ['systemPrompt']
  static Config = z.object({
    mode: z.never().description('Removed. Mount a native or PTC tool executor instead.'),
    maxParallelSubCalls: z.never().description('Moved to the PTC tool executor configuration.'),
  })

  private readonly layers = new ScopedLayers(scope => new ToolLayer(scope), () => { this.ctx.emit('tools/change') })
  private readonly scoped = new WeakMap<ScopeKey, Registration>()
  private root: Registration | undefined
  private readonly owners = new WeakMap<ResolvedToolSet, { owner: Registration | undefined; agent: ScopeKey }>()
  private readonly includedRoots = new WeakSet<ToolRegistry>()
  private readonly readingRoot = { active: false }
  private readonly guards = new ScopedLayers(() => new GuardLayer(), () => {})

  constructor(ctx: Context) {
    super(ctx, 'tools')
    ctx.systemPrompt.tools(({ scope, toolSet }) => this.describe(scope, toolSet))
  }


  /**
   * Register globally or in the calling agent scope. Scoped tools shadow
   * globals; duplicates within one layer and the reserved `run_code` name fail.
   * @param definition - tool schema, execution, and optional finalization/presentation callbacks.
   * @param options - optional step-time activation condition.
   * @returns the exact disposer that unregisters the tool.
   */
  register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void {
    assertToolDefinition(definition)
    return this.contribute(layer => layer.tools.insert(definition.name, { definition, when: options.when }), 'tools.register()')
  }

  /**
   * Include the live entries of a provider in the calling scope.
   * @param source - registry contributing its entries for each viewing Agent.
   * @returns the disposer for this inclusion.
   */
  include(source: ToolSource): () => void {
    return this.contribute(layer => layer.sources.append({ source, cache: new WeakMap() }), 'tools.include()')
  }

  private contribute(insert: (layer: ToolLayer) => () => void, label: string): () => void {
    const scope = scopeOf(this.ctx)
    return this.layers.effect(this.ctx, (layer) => {
      const undo = insert(layer)
      try {
        layer.entries(scope)
      } catch (error: unknown) {
        undo()
        throw error
      }
      return undo
    }, { label })
  }

  /**
   * Restrict inherited tools. An allow list names known inherited tools. A deny
   * list may precede the registrations it masks. Restrictions intersect and the
   * viewing scope's own registrations remain visible.
   * @param filter - global-tool mask: `allow` (keep only) and/or `deny` (remove).
   * @returns the exact disposer that lifts this restriction.
   */
  restrict(filter: ToolRestriction): () => void {
    const scope = scopeOf(this.ctx)
    if (scope === undefined) {
      throw new Error('tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead')
    }
    const allow = filter.allow
    const deny = filter.deny
    if (allow === undefined && deny === undefined) {
      throw new Error('tools.restrict({}) is a no-op: pass `allow` and/or `deny` (an empty filter is almost always a materialized-empty-config bug)')
    }
    const compiled: CompiledToolRestriction = {
      ...allow !== undefined ? { allow: new Set(allow) } : {},
      ...deny !== undefined ? { deny: new Set(deny) } : {},
    }
    if ([...allow ?? [], ...deny ?? []].includes(RUN_CODE_NAME)) {
      throw new Error(`tools.restrict() cannot name reserved PTC mode presentation transport "${RUN_CODE_NAME}"; restrict end-capability tools instead`)
    }
    const known = this.view(scope).restrictableNames
    const unknown = (allow ?? []).filter(name => !known.has(name))
    if (unknown.length > 0) {
      throw new Error(`tools.restrict() names unknown global tool${unknown.length > 1 ? 's' : ''} ${unknown.map(n => `"${n}"`).join(', ')}; known global tools: ${[...known].sort().join(', ') || '(none)'}`)
    }
    return this.layers.effect(
      this.ctx,
      layer => layer.restrictions.append(compiled),
      { label: 'tools.restrict()' },
    )
  }

  /**
   * Resolve visible tools and pre-restriction names. Restrictions across the
   * scope chain intersect over inherited global and ancestor tools; the viewing
   * scope's own registrations remain exempt. Nearer registrations shadow
   * farther ones. Pre-restriction names support restriction and prompt-order validation.
   * @param scope - the viewing scope (the agent), or undefined for the global view.
   * @param target - optional single tool name during call lookup.
   * @returns the complete derived view for that scope.
   */
  private layerView(scope?: ScopeKey, target?: string): ToolView {
    const layers = this.layers.chainLayers(scope)
    const own = this.layers.peek(scope)
    const inherited = this.layers.global.entries(scope, target)
    for (const layer of layers) {
      if (layer === own) continue
      for (const [name, registration] of layer.entries(scope, target)) inherited.set(name, registration)
    }
    const visible = new Map<string, ToolDefinition>()
    const registrations = new Map<string, ToolRegistration>()
    const restrictableNames = new Set(inherited.keys())
    if (target === undefined && scope !== undefined) {
      for (const layer of [this.layers.global, ...layers]) {
        if (layer !== own) for (const name of layer.entries().keys()) restrictableNames.add(name)
      }
    }
    const knownNames = new Set(restrictableNames)
    if (own !== undefined && target === undefined) for (const name of own.entries().keys()) knownNames.add(name)
    for (const [name, registration] of inherited) {
      knownNames.add(name)
      restrictableNames.add(name)
      if (layers.every(layer => layer.admits(name))) {
        visible.set(name, registration.definition)
        registrations.set(name, registration)
      }
    }
    if (own !== undefined) {
      for (const [name, registration] of own.entries(scope, target)) {
        knownNames.add(name)
        visible.set(name, registration.definition)
        registrations.set(name, registration)
      }
    }
    return { visible, registrations, knownNames, restrictableNames }
  }

  private readRoot<T>(read: () => T): T {
    if (this.readingRoot.active) throw new ToolCompositionError('a root tool registry must not include or read ctx.tools')
    this.readingRoot.active = true
    try {
      return read()
    } finally {
      this.readingRoot.active = false
    }
  }

  private view(scope?: ScopeKey, target?: string): ToolView {
    const layer = this.layerView(scope, target)
    const selection = this.selection(scope)
    const registry = selection?.registry
    if (registry === undefined || selection === undefined) return layer
    const entries = this.readRoot(() => {
      if (registry.bindings !== undefined) return resolveToolList(registry.bindings(scope, target))
      if (target === undefined) return resolveToolList(registry.getAll(scope))
      const entry = registry.get(target, scope)
      return entry === undefined ? [] : [entry]
    })
    const visible = new Map<string, ToolDefinition>()
    const registrations = new Map<string, ToolRegistration>()
    const knownNames = new Set(layer.knownNames)
    const restrictableNames = new Set(layer.restrictableNames)
    for (const definition of entries) {
      const name = definition.name
      let registration = layer.registrations.get(name)
      if (registration?.definition !== definition) {
        knownNames.add(name)
        restrictableNames.add(name)
        if (!this.layers.chainLayers(scope).every(layer => layer.admits(name))) continue
        registration = selection.cache.get(definition)
        if (registration === undefined) {
          registration = { definition, when: undefined }
          selection.cache.set(definition, registration)
        }
      }
      registrations.set(name, registration)
      visible.set(name, definition)
    }
    return { visible, registrations, knownNames, restrictableNames }
  }

  /**
   * Resolve a directly callable entry. A program's private bindings are absent.
   * @param name - model-facing entry name.
   * @param scope - viewing Agent, or the unscoped catalog.
   * @param toolSet - step admission when rendering a step.
   * @returns the admitted direct entry, or undefined.
   */
  get(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined {
    const selected = this.selection(scope)
    if (selected !== undefined && selected.executor === undefined) return undefined
    if (toolSet !== undefined && !this.admitted(toolSet, scope)) return undefined
    const registry = selected?.registry
    return registry?.bindings === undefined ? this.getBinding(name, scope, toolSet)
      : this.readRoot(() => registry.get(name, scope))
  }

  /**
   * List the selected root's directly callable entries.
   * @param scope - viewing Agent, or the unscoped catalog.
   * @param toolSet - step admission when rendering a step.
   * @returns visible direct entries in registry order.
   */
  getAll(scope?: ScopeKey, toolSet?: ResolvedToolSet): readonly ToolDefinition[] {
    const selection = this.selection(scope)
    if (selection !== undefined && selection.executor === undefined) return []
    if (toolSet !== undefined && !this.admitted(toolSet, scope)) return []
    const registry = selection?.registry
    return registry?.bindings === undefined ? this.definitions(scope, toolSet)
      : this.readRoot(() => resolveToolList(registry.getAll(scope)))
  }

  /**
   * Inspect a capability for guidance or presentation, including program bindings.
   * @param name - capability name.
   * @param scope - viewing Agent, or the unscoped catalog.
   * @param toolSet - step admission when rendering a step.
   * @returns visible definition, or undefined.
   */
  getBinding(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined {
    return toolSet === undefined ? this.view(scope, name).visible.get(name) : toolSet.view(scope, name).get(name)
  }

  /**
   * Resolve the definition a call may execute. With a step's admitted set, the
   * set decides; without one, conditional registrations are unavailable.
   * @param name - the tool name as registered.
   * @param scope - the calling agent; omitted = the global view.
   * @param toolSet - step admission, or omitted for a call outside a model step.
   * @returns the executable definition, or undefined when the call must fail as `UNKNOWN_TOOL`.
   */
  executable(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined {
    if (toolSet !== undefined) return toolSet.view(scope, name).get(name)
    const view = this.view(scope, name)
    return view.registrations.get(name)?.when === undefined ? view.visible.get(name) : undefined
  }

  /**
   * Resolve conditions once for this step without changing shared registrations.
   * Cancellation or a rejected condition publishes no partial selection. Removed
   * registrations cannot be restored by a late condition result.
   * @param context - preparing agent, captured model selection, and cancellation.
   * @returns the complete selection; the caller disposes it after its tool batch settles.
   */
  async resolve(context: ToolActivationContext): Promise<ResolvedToolSet> {
    const { agent, signal } = context
    signal.throwIfAborted()
    const owner = this.selection(agent)
    const view = this.view(agent)
    const admitted = new Map<string, ToolDefinition>()
    for (const [name, definition] of view.visible) {
      const registration = view.registrations.get(name)
      let enabled: boolean
      try {
        enabled = registration?.when === undefined || await registration.when(context)
      } catch (cause: unknown) {
        signal.throwIfAborted()
        throw new ToolActivationError(name, cause)
      }
      signal.throwIfAborted()
      if (enabled) admitted.set(name, definition)
    }
    let closed = false
    const selection = Object.freeze({
      dispose: () => {
        closed = true
        this.owners.delete(selection)
      },
      view: (scope: ScopeKey | undefined, target?: string): ReadonlyMap<string, ToolDefinition> => {
        const visible = new Map<string, ToolDefinition>()
        if (closed || scope !== agent || owner !== this.selection(agent)
          || (owner !== undefined && owner.executor === undefined)) return visible
        const current = this.view(agent, target)
        for (const [name, definition] of admitted) {
          if (current.visible.get(name) === definition
            && current.registrations.get(name) === view.registrations.get(name)) {
            visible.set(name, definition)
          }
        }
        return visible
      },
    })
    this.owners.set(selection, { owner, agent })
    return selection
  }

  /**
   * Read the visible capability definitions for descriptions and program bindings.
   * @param scope - viewing Agent or preset; omitted selects the global view.
   * @param toolSet - step admission; omit only to inspect registered definitions.
   * @returns definitions after scoped shadowing and restrictions, limited to the step's admission when given.
   */
  definitions(scope?: ScopeKey, toolSet?: ResolvedToolSet): readonly ToolDefinition[] {
    return toolSet === undefined ? [...this.view(scope).visible.values()] : [...toolSet.view(scope).values()]
  }

  /**
   * Project visible definitions onto the allowlisted model-facing schema fields,
   * excluding execution and presentation callbacks.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @param toolSet - step admission, or omitted for registered-definition inspection.
   * @returns one deep-cloned schema per visible tool.
   */
  schemas(scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolSchema[] {
    return this.definitions(scope, toolSet).map(definition => projectToolSchema(definition, true))
  }

  /**
   * Describe the model-facing tool input for one scope: the owning executor's
   * transport and wire schemas over the currently visible definitions.
   * @param scope - the viewing scope; omitted selects the deployment default.
   * @param toolSet - step admission, or omitted for registered-definition inspection.
   * @returns the executor's schemas and validation names; throws when no executor serves the scope.
   */
  describe(scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolModelInput {
    const executor = this.selectExecutor(scope)
    const description = executor.describe(this.definitions(scope, toolSet))
    return { ...description, knownNames: description.knownNames ?? [...this.view(scope).knownNames] }
  }

  /**
   * Install a registry whose direct entries receive the calling scope's tool batches.
   * @param registry - root that receives the scope's visible registrations as a live inclusion.
   * @param executor - custom scheduling or program support. Omit for direct native calls.
   * @returns the Cordis disposer for this selection.
   */
  setRoot(registry: ToolRegistry, executor?: ToolExecutor): Disposable<Promise<void>> {
    if (executor !== undefined) return this.mount(executor, registry)
    const pipeline = new ToolExecutionPipeline(this.ctx)
    return this.mount({
      describe: tools => ({ schemas: tools.map(tool => projectToolSchema(tool, false)) }),
      execute: input => executeToolBatch(input, pipeline, () => 10),
    }, registry)
  }

  /**
   * Provide the executor for the calling scope; an unscoped contribution is the deployment default.
   * Rendering any executor-owned section requires the viewing scope's selection to remain available.
   * @param executor - initialized provider owned by the contributing plugin.
   * @returns the effect disposer. Unloading leaves the selection unavailable until it is replaced.
   * @throws when an executor contributes prompt sections without access to `systemPrompt`.
   */
  setExecutor(executor: ToolExecutor): Disposable<Promise<void>> {
    return this.mount(executor, executor.registry)
  }

  private mount(executor: ToolExecutor, registry?: ToolRegistry): Disposable<Promise<void>> {
    const scope = scopeOf(this.ctx)
    const existing = scope === undefined ? this.root : this.scoped.get(scope)
    if (existing?.executor !== undefined) throw new Error('Only one tool executor may be registered in each scope')
    const record: Registration = { executor, cache: new WeakMap(), ...registry === undefined ? {} : { registry } }
    return this.ctx.effect(function* (this: ToolsService) {
      for (const section of executor.sections ?? []) {
        yield this.ctx.systemPrompt.section({
          name: section.name,
          order: section.order,
          ...section.interpolate === undefined ? {} : { interpolate: section.interpolate },
          text: ({ scope, toolSet }) => {
            if (this.selectExecutor(scope) !== executor) return ''
            return typeof section.text === 'function' ? section.text(this.definitions(scope, toolSet)) : section.text
          },
        })
      }
      const undo = registry === undefined ? undefined : this.readRoot(() => {
        const remove = this.includedRoots.has(registry) ? undefined : registry.include({
          get: (name, scope) => this.layerView(scope, name).visible.get(name),
          getAll: scope => [...this.layerView(scope).visible.values()],
        })
        try {
          resolveToolList(registry.getAll(scope))
        } catch (error: unknown) {
          remove?.()
          throw error
        }
        return remove
      })
      const select = (selection: Registration | undefined): void => {
        if (scope === undefined) this.root = selection
        else if (selection === undefined) this.scoped.delete(scope)
        else this.scoped.set(scope, selection)
      }
      select(record)
      let committed = false
      yield () => {
        if (committed) record.executor = undefined
        else {
          select(existing)
          undo?.()
        }
        this.ctx.emit('tools/change')
      }
      this.ctx.emit('tools/change')
      committed = true
      if (registry !== undefined) this.includedRoots.add(registry)
    }.bind(this), 'tools.setExecutor()')
  }

  /**
   * Resolve the nearest scoped provider, or the deployment default.
   * @param scope - Agent or preset scope; omitted selects only the root contribution.
   * @returns the selected executor; throws when it is missing or unloaded.
   */
  private selectExecutor(scope?: ScopeKey): ToolExecutor {
    const executor = this.selection(scope)?.executor
    if (executor === undefined) throw new ToolExecutorUnavailableError()
    return executor
  }

  private selection(scope?: ScopeKey): Registration | undefined {
    let record: Registration | undefined
    for (const key of scopeChainOf(scope)) {
      record = this.scoped.get(key)
      if (record !== undefined) break
    }
    return record ?? this.root
  }

  private admitted(toolSet: ResolvedToolSet, scope?: ScopeKey): boolean {
    const current = this.owners.get(toolSet)
    return current !== undefined && current.owner === this.selection(scope) && current.agent === scope
  }

  /**
   * Delegate a raw call batch to its Agent's provider or the deployment default.
   * Select at dispatch; accepted batches settle through that provider even if it unloads.
   * @param input - original calls, optional owning Agent, and optional logging step.
   * @returns the selected executor's settled batch; unavailable selections reject.
   */
  async execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    if (input.toolSet !== undefined && !this.admitted(input.toolSet, input.agent)) {
      throw new ToolExecutorUnavailableError()
    }
    return this.selectExecutor(input.agent).execute(input)
  }

  /**
   * Register a monotonic denial in the calling scope.
   * @param guard - evaluated after extensible pre-execute policy by the shared pipeline.
   * @returns the effect disposer that removes this guard.
   */
  guard(guard: ToolGuard): () => void {
    return this.guards.effect(this.ctx, layer => layer.guards.append(guard), { label: 'tools.guard()' })
  }

  /**
   * Check global and inherited guards after pre-execute policy and approval resolve.
   * @param exec - invocation whose guards are checked before dispatch.
   * @returns the first denial with its optional structured identity, or undefined when no guard denies.
   */
  async checkGuards(exec: ToolExecution): Promise<ToolGuardDenial | undefined> {
    for (const layer of [this.guards.global, ...this.guards.chainLayers(exec.agent)]) {
      for (const guard of layer.guards.values()) {
        const denial = await guard(exec)
        if (denial !== undefined) return typeof denial === 'string' ? { reason: denial } : denial
      }
    }
    return undefined
  }

}

export default ToolsService

export * from './contracts.ts'
export * from './executor.ts'
export * from './registry.ts'
export * from './native-registry.ts'
export * from './agent-tools.ts'
export * from './schema.ts'
export * from './json-schema.ts'
export * from './presentation.ts'
export { defineContentToolFixture, type ContentToolFixtureOptions } from './testing.ts'
export { ToolsService as ToolRuntime }
