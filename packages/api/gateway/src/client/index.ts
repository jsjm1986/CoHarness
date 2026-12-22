/**
 * Client projection of generated Typert Remote descriptors. Contributions
 * install traced `remote.<namespace>` services; no JavaScript Proxy
 * participates in method lookup, invocation, or type exposure.
 */

import { ConnectionRpcStreamInterrupted, interactionsUnavailableError } from '@deepseek-ai/dsh-client-connection/client'
import { RemoteStreamCarrierError } from './stream-error.ts'
import { RemoteStream, type RemoteStreamOptions } from './remote-stream.ts'
export { RemoteStream, type RemoteStreamOptions, type RemoteStreamItem } from './remote-stream.ts'
export { RemoteSnapshotStream, type RemoteSnapshotStreamOptions } from './snapshot-stream.ts'
export { RemoteStreamCarrierError } from './stream-error.ts'

import { Service } from '@deepseek-ai/cordis'
import type { Context, Events, Fiber } from '@deepseek-ai/cordis'
import type { ConnectionHandle, ConnectionRuntimeTarget, SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type {
  InvocationDescriptor,
  TypertClientEventListener,
  TypertClientRemote,
  RemoteFailure,
  RemoteResult,
  TypertCodec,
  TypertDisposer,
  TypertRemoteContribution,
  TypertRemoteEvent,
} from '@deepseek-ai/dsh-typert-protocol'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'

interface MountToken {
  active: boolean
  readonly abort: AbortController
}

interface ScopedProjection {
  readonly context: string
  readonly wire: string
  readonly parameterIndex?: number
}

interface DirectMethod {
  readonly descriptor: InvocationDescriptor
  readonly token: MountToken
}

interface ScopedMethod extends DirectMethod {
  readonly projection: ScopedProjection
}

interface RemoteMethodRecord {
  direct?: DirectMethod
  scoped?: ScopedMethod
}

interface BoundContextIdentity {
  readonly value: unknown
}

interface RemoteNamespaceHandle {
  readonly service: RemoteNamespaceService
  readonly dispose: TypertDisposer
}

interface BoundRemote {
  readonly ctx: Context
  readonly facade: ClientRemote
}

interface BoundRemoteOwner {
  readonly remotes: Set<BoundRemote>
}

interface BoundRemoteScope {
  readonly fiber: Fiber
  readonly targets: Map<ConnectionHandle, BoundRemote>
}

/** Typed Remote service augmented by generated direct namespaces. */
export interface ClientRemote extends TypertClientRemote {
  /**
   * Capture one Runtime for calls without a Session address and for its events.
   * Constructing the facade performs no request and starts no Runtime. A call
   * naming another Runtime's Session is refused rather than retargeted.
   * @param target - authorized Runtime descriptor; omission retains the captured target, or bootstrap for an unbound service.
   * @returns a facade whose subscriptions belong to the calling fiber.
   */
  $forTarget(target?: ConnectionRuntimeTarget): ClientRemote
  /**
   * Supervise a read stream using its owning Connection's readiness.
   * @param options - domain opener and terminal outcome handling.
   * @returns a cancellable single-consumer stream; mutations are never replayed.
   */
  $stream<Item>(options: RemoteStreamOptions<Item>): RemoteStream<Item>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Generated Remote namespaces selected by the Client assembly. */
    remote: ClientRemote
  }
}

/** Required Client services: the Typert registry and the existing Connection carrier. */
export const inject = ['typert', 'connection']

/**
 * Install the typed Client Remote service.
 * @param ctx - Client Cordis root.
 */
export function apply(ctx: Context): void {
  new ClientRemoteService(ctx)
}

/** One subscribed listener after `$on` erased its per-event argument list. */
type RemoteEventListener = (...args: never[]) => void

/**
 * One subscription, identified by the registration rather than by its listener:
 * two fibers may subscribe the same function object to the same event, and each
 * disposer must retire only its own registration.
 */
interface RemoteEventSubscription {
  readonly event: string
  readonly listener: RemoteEventListener
  readonly connection?: ConnectionHandle
}

const CORDIS_EVENT_PREFIX = 'cordis/'
const RESCOPED_CORDIS_EVENT_PREFIX = '@deepseek-ai/cordis/'
const CORDIS_COMPAT_EVENT_SUFFIXES: ReadonlySet<string> = new Set([
  'request-run',
  'request-run-resolved',
  'dynamic-package',
  'dynamic-retract',
  'inspect-query',
  'inspect-query-resolved',
])

function remoteEventNames(event: string): readonly string[] {
  if (event.startsWith(CORDIS_EVENT_PREFIX)) {
    const suffix = event.slice(CORDIS_EVENT_PREFIX.length)
    if (CORDIS_COMPAT_EVENT_SUFFIXES.has(suffix)) {
      return [event, RESCOPED_CORDIS_EVENT_PREFIX + suffix]
    }
  }
  if (event.startsWith(RESCOPED_CORDIS_EVENT_PREFIX)) {
    const suffix = event.slice(RESCOPED_CORDIS_EVENT_PREFIX.length)
    if (CORDIS_COMPAT_EVENT_SUFFIXES.has(suffix)) {
      return [event, CORDIS_EVENT_PREFIX + suffix]
    }
  }
  return [event]
}

class ClientRemoteService extends Service implements TypertClientRemote {
  private readonly ownerCtx: Context
  private readonly targetTag = Symbol('client-remote-target')
  private readonly captureTag = Symbol('client-remote-scope')
  private readonly boundTargets = new Map<Fiber, BoundRemoteOwner>()
  private readonly namespaces = new Map<string, RemoteNamespaceHandle>()
  private readonly subscriptions: RemoteEventSubscription[] = []
  private readonly mutations = new Map<string, Promise<void>>()

  constructor(ctx: Context) {
    super(ctx, 'remote')
    this.ownerCtx = ctx
    ctx.effect(() => () => { this.subscriptions.length = 0 }, 'api-gateway.client.subscriptions')
  }

  $forTarget(target?: ConnectionRuntimeTarget): ClientRemote {
    const connection = this.ownerCtx.get('connection') as ConnectionHandle
    const caller = this.ctx
    const selected = target === undefined ? this.boundConnection(caller) ?? connection : connection.forTarget?.(target)
    if (selected === undefined) throw new Error('Remote target transport is unavailable')
    let owner = this.boundTargets.get(caller.fiber)
    if (owner === undefined) {
      owner = { remotes: new Set() }
      this.boundTargets.set(caller.fiber, owner)
      caller.effect(() => () => { this.boundTargets.delete(caller.fiber) }, 'client Remote: captured Runtime facades')
    }
    const inherited = Reflect.get(caller, this.captureTag) as BoundRemoteScope | undefined
    const scope = inherited?.fiber === caller.fiber ? inherited : { fiber: caller.fiber, targets: new Map<ConnectionHandle, BoundRemote>() }
    const targets = scope.targets
    const found = targets.get(selected)
    if (found !== undefined) return found.facade
    const ctx = caller.extend({ [this.targetTag]: selected, [this.captureTag]: scope })
    // An ordinary facade keeps its captured context when Cordis traces a
    // service method's return value back to the original caller.
    const facade = Object.create(null) as ClientRemote
    Object.assign(facade, {
      $forTarget: (next?: ConnectionRuntimeTarget) => ctx.remote.$forTarget(next),
      $mount: (contribution: TypertRemoteContribution) => ctx.remote.$mount(contribution),
      $on: <Event extends TypertRemoteEvent>(event: Event, listener: TypertClientEventListener<Event>) => ctx.remote.$on(event, listener),
      $dispatch: (event: string, args: readonly unknown[]) => { ctx.remote.$dispatch(event, args) },
      $stream: <Item>(options: RemoteStreamOptions<Item>) => ctx.remote.$stream(options),
    })
    const bound = { ctx, facade }
    targets.set(selected, bound)
    owner.remotes.add(bound)
    for (const name of this.namespaces.keys()) this.bindNamespace(bound, name)
    return facade
  }

  private bindNamespace(bound: BoundRemote, name: string): void {
    if (Object.hasOwn(bound.facade, name)) return
    Object.defineProperty(bound.facade, name, {
      enumerable: true,
      get: (): unknown => bound.ctx.get(remoteServiceKey(name)),
    })
  }

  private boundConnection(ctx: Context): ConnectionHandle | undefined {
    return Reflect.get(ctx, this.targetTag) as ConnectionHandle | undefined
  }

  private selectConnection(ctx: Context, sessionId?: SessionId): ConnectionHandle {
    const connection = this.ownerCtx.get('connection') as ConnectionHandle
    const bound = this.boundConnection(ctx)
    const selected = sessionId === undefined ? undefined : connection.forSession?.(sessionId)
    if (bound !== undefined && selected !== undefined && bound !== selected) {
      throw new Error('Remote Session belongs to another Runtime')
    }
    return bound ?? selected ?? connection
  }

  $stream<Item>(options: RemoteStreamOptions<Item>): RemoteStream<Item> {
    const target = this.selectConnection(this.ctx, options.sessionId)
    return new RemoteStream({ generation: {
      getSnapshot: () => target.state.getSnapshot() === 'connected' ? target : undefined,
      subscribe: listener => target.state.subscribe(listener),
    } }, options)
  }

  async $mount(contribution: TypertRemoteContribution): ReturnType<TypertClientRemote['$mount']> {
    const callerCtx = this.ctx
    const namespaces = contribution.descriptors.map(descriptor => descriptor.namespace)
    return await this.enqueue(namespaces, async () => {
      this.validateContribution(contribution)
      const ready = Promise.withResolvers<TypertDisposer>()
      const install = () => this.installContribution(contribution)
      const release = (dispose: TypertDisposer) => this.enqueue(namespaces, dispose)
      const owned = callerCtx.effect(function* () {
        yield callerCtx.typert.remotes.register(contribution)
        ready.resolve(install())
        yield async () => {
          const dispose = await ready.promise.catch(() => undefined)
          if (dispose !== undefined) await release(dispose)
        }
      }, `api-gateway.client.$mount(${JSON.stringify(contribution.package)})`)
      try { await ready.promise }
      catch (error: unknown) { await owned(); throw error }
      return async () => { await owned() }
    })
  }

  $on<Event extends TypertRemoteEvent>(
    event: Event,
    listener: Events[Event],
  ): ReturnType<TypertClientRemote['$on']> {
    // A 'none' connection never receives forwarded events server-side; let the
    // subscriber learn that at subscription instead of waiting for silence.
    // The ordered table erases the argument list this signature pins per event;
    // `$dispatch` restores it from the frame carrying that same event family.
    const caller = this.ctx
    const sessionId = this.ownerCtx.typert.contexts.getClient('agent')?.identity(caller)
    const connection = this.boundConnection(caller)
      ?? (typeof sessionId === 'string' ? this.selectConnection(caller, sessionId as SessionId) : undefined)
    const mode = (connection ?? this.ownerCtx.get('connection') as ConnectionHandle | undefined)?.interactions
    if (mode === 'none') throw interactionsUnavailableError()
    const subscription: RemoteEventSubscription = { event, listener, ...(connection === undefined ? {} : { connection }) }
    const owned = this.ctx.effect(() => {
      this.subscriptions.push(subscription)
      return () => {
        const at = this.subscriptions.indexOf(subscription)
        /* v8 ignore next -- listener */
        if (at >= 0) this.subscriptions.splice(at, 1)
      }
    }, `api-gateway.client.$on(${JSON.stringify(event)})`)
    return () => { void owned() }
  }

  /**
   * Deliver one forwarded event in registration order, isolating a listener
   * that fails either synchronously or by rejecting a returned promise; see
   * {@link TypertClientRemote.$dispatch} for the caller contract.
   */
  $dispatch(event: string, args: readonly unknown[]): void {
    const connection = this.selectConnection(this.ctx)
    const acceptedNames = new Set(remoteEventNames(event))
    const aliasCountsByListener = new Map<RemoteEventListener, Map<string, number>>()
    // Snapshot: a listener may subscribe or dispose during delivery, and this
    // round's recipients are the ones registered when the frame arrived.
    for (const { event: subscriptionEvent, listener, connection: source } of [...this.subscriptions]) {
      if (source !== undefined && source !== connection) continue
      if (!acceptedNames.has(subscriptionEvent)) continue
      if (acceptedNames.size > 1) {
        const counts = aliasCountsByListener.get(listener) ?? new Map<string, number>()
        const occurrence = (counts.get(subscriptionEvent) ?? 0) + 1
        counts.set(subscriptionEvent, occurrence)
        aliasCountsByListener.set(listener, counts)
        const paired = [...acceptedNames]
          .filter(name => name !== subscriptionEvent)
          .some(name => (counts.get(name) ?? 0) >= occurrence)
        if (paired) continue
      }
      const report = (error: unknown): void => {
        console.error(`client api: Remote event ${JSON.stringify(event)} listener threw:`, error)
      }
      try {
        /* oxlint-disable-next-line typescript/no-confusing-void-expression --
         * The declared return is void, so nobody awaits an async listener; the
         * runtime value is still a promise, and reading it is the only way to
         * keep its rejection inside this containment instead of surfacing as an
         * unhandled one. */
        const settled: unknown = listener(...args as never[])
        if (settled instanceof Promise) settled.catch(report)
      } catch (error) {
        report(error)
      }
    }
  }

  private enqueue<T>(namespaces: readonly string[], operation: () => T | Promise<T>): Promise<T> {
    const keys = [...new Set(namespaces)].sort()
    const previous = keys.map(key => this.mutations.get(key) ?? Promise.resolve())
    const gate = Promise.withResolvers<void>()
    for (const key of keys) this.mutations.set(key, gate.promise)
    const run = Promise.all(previous).then(operation)
    const finish = (): void => {
      for (const key of keys) {
        if (this.mutations.get(key) === gate.promise) this.mutations.delete(key)
      }
      gate.resolve()
    }
    void run.then(finish, finish)
    return run
  }

  private async installContribution(contribution: TypertRemoteContribution): Promise<TypertDisposer> {
    const installed: TypertDisposer[] = []
    const touchedNamespaces = new Set<RemoteNamespaceService>()
    try {
      for (const descriptor of contribution.descriptors) {
        installed.push(await this.install(descriptor, touchedNamespaces))
      }
      for (const namespace of touchedNamespaces) namespace.publishMethods()
    } catch (error) {
      for (const dispose of installed.reverse()) await dispose()
      throw error
    }
    return async () => {
      for (const dispose of installed.reverse()) await dispose()
    }
  }

  private validateContribution(contribution: TypertRemoteContribution): void {
    const direct = new Map<string, Set<string>>()
    const scoped = new Map<string, Set<string>>()
    const add = (
      table: Map<string, Set<string>>,
      descriptor: InvocationDescriptor,
      kind: 'direct' | 'scoped',
    ): void => {
      const methods = table.get(descriptor.namespace) ?? new Set<string>()
      if (methods.has(descriptor.method)) {
        throw new Error(`client api: contribution repeats ${kind} method ${endpointOf(descriptor)}`)
      }
      methods.add(descriptor.method)
      table.set(descriptor.namespace, methods)
      const namespace = this.namespaces.get(descriptor.namespace)?.service
      if (namespace?.has(kind, descriptor.method) === true) {
        throw new Error(`client api: ${kind} method ${endpointOf(descriptor)} is already mounted`)
      }
    }
    for (const descriptor of contribution.descriptors) {
      requireStrictInputs(descriptor)
      if (descriptor.invocation.kind === 'direct') add(direct, descriptor, 'direct')
      if (scopedProjection(descriptor) !== undefined) add(scoped, descriptor, 'scoped')
    }
    const namespaces = new Set([...direct.keys(), ...scoped.keys()])
    for (const namespace of namespaces) {
      const service = this.namespaces.get(namespace)?.service
      if (service === undefined) {
        if (namespace in this) {
          throw new Error(`client api: namespace ${JSON.stringify(namespace)} conflicts with the Remote service`)
        }
        const serviceKey = remoteServiceKey(namespace)
        const property = this.ownerCtx.reflect.props[serviceKey]
        if (property?.type === 'accessor' || this.ownerCtx.get(serviceKey) !== undefined) {
          throw new Error(`client api: namespace ${JSON.stringify(namespace)} conflicts with an existing Remote namespace`)
        }
      }
      for (const method of new Set([...(direct.get(namespace) ?? []), ...(scoped.get(namespace) ?? [])])) {
        if (service === undefined) RemoteNamespaceService.assertMethodAvailable(namespace, method)
        else service.assertMethodAvailable(method)
      }
    }
  }

  private async install(
    descriptor: InvocationDescriptor,
    touchedNamespaces: Set<RemoteNamespaceService>,
  ): Promise<TypertDisposer> {
    const token: MountToken = { active: true, abort: new AbortController() }
    const installed: TypertDisposer[] = []
    try {
      if (descriptor.invocation.kind === 'direct') {
        installed.push(await this.installDirect(descriptor, token, touchedNamespaces))
      }
      const projection = scopedProjection(descriptor)
      if (projection !== undefined) {
        installed.push(await this.installScoped(descriptor, projection, token, touchedNamespaces))
      }
    } catch (error) {
      token.active = false
      token.abort.abort()
      for (const dispose of installed.reverse()) await dispose()
      throw error
    }
    return async () => {
      /* v8 ignore next -- Cordis effect disposers are idempotent and invoke this cleanup at most once. */
      if (!token.active) return
      token.active = false
      token.abort.abort()
      for (const dispose of installed.reverse()) await dispose()
    }
  }

  private async installDirect(
    descriptor: InvocationDescriptor,
    token: MountToken,
    touchedNamespaces: Set<RemoteNamespaceService>,
  ): Promise<TypertDisposer> {
    const namespace = await this.namespace(descriptor.namespace)
    try {
      namespace.service.installDirect(descriptor, token)
      touchedNamespaces.add(namespace.service)
    } catch (error) {
      await this.disposeNamespace(descriptor.namespace, namespace)
      throw error
    }
    return async () => {
      namespace.service.remove('direct', descriptor.method, token)
      await this.disposeNamespace(descriptor.namespace, namespace)
    }
  }

  private async installScoped(
    descriptor: InvocationDescriptor,
    projection: ScopedProjection,
    token: MountToken,
    touchedNamespaces: Set<RemoteNamespaceService>,
  ): Promise<TypertDisposer> {
    const namespace = await this.namespace(descriptor.namespace)
    try {
      namespace.service.installScoped(descriptor, projection, token)
      touchedNamespaces.add(namespace.service)
    } catch (error) {
      await this.disposeNamespace(descriptor.namespace, namespace)
      throw error
    }
    return async () => {
      namespace.service.remove('scoped', descriptor.method, token)
      await this.disposeNamespace(descriptor.namespace, namespace)
    }
  }

  private async namespace(name: string): Promise<RemoteNamespaceHandle> {
    let namespace = this.namespaces.get(name)
    if (namespace !== undefined) return namespace
    let service: RemoteNamespaceService | undefined
    const fiber = this.ownerCtx.plugin({
      name: remoteServiceKey(name),
      apply: (ctx: Context) => {
        service = new RemoteNamespaceService(
          ctx,
          name,
          (direct, scoped, caller, args) => this.invokeMethod(direct, scoped, caller, args),
        )
      },
    })
    try {
      await fiber
    } catch (error) {
      await fiber.dispose()
      throw error
    }
    /* v8 ignore next -- a settled namespace fiber synchronously constructs its Service. */
    if (service === undefined) throw new Error(`client api: namespace ${JSON.stringify(name)} did not start`)
    namespace = { service, dispose: fiber.dispose }
    this.namespaces.set(name, namespace)
    for (const owner of this.boundTargets.values()) {
      for (const bound of owner.remotes) this.bindNamespace(bound, name)
    }
    return namespace
  }

  private async disposeNamespace(name: string, namespace: RemoteNamespaceHandle): Promise<void> {
    if (!namespace.service.empty || this.namespaces.get(name) !== namespace) return
    this.namespaces.delete(name)
    await namespace.dispose()
  }

  private invokeMethod(
    direct: DirectMethod | undefined,
    scoped: ScopedMethod | undefined,
    callerCtx: Context,
    values: readonly unknown[],
  ): Promise<RemoteResult<unknown> | AsyncIterable<unknown>> {
    if (scoped !== undefined) {
      const binder = this.ownerCtx.typert.contexts.getClient(scoped.projection.context)
      const identity = binder?.identity(callerCtx)
      if (identity !== undefined) {
        return this.invoke(
          scoped.descriptor,
          scoped.projection,
          scoped.token,
          callerCtx,
          values,
          { value: identity },
        )
      }
    }
    if (direct !== undefined) {
      return this.invoke(direct.descriptor, undefined, direct.token, callerCtx, values)
    }
    if (scoped !== undefined) {
      return this.invoke(scoped.descriptor, scoped.projection, scoped.token, callerCtx, values)
    }
    throw new Error('client api: Remote method is no longer mounted')
  }

  private async invoke(
    descriptor: InvocationDescriptor,
    projection: ScopedProjection | undefined,
    token: MountToken,
    callerCtx: Context,
    values: readonly unknown[],
    boundIdentity?: BoundContextIdentity,
  ): Promise<RemoteResult<unknown> | AsyncIterable<unknown>> {
    const endpoint = endpointOf(descriptor)
    if (!token.active) return withdrawn(endpoint)
    const business = descriptor.parameters.filter((_parameter, index) => index !== projection?.parameterIndex)
    const expected = business.length
    let minimum = expected
    while (minimum > 0 && business[minimum - 1]?.acceptsUndefined === true) minimum--
    const hasCallerSignal = descriptor.cancellation !== undefined && values.length === expected + 1
    if ((values.length < minimum || values.length > expected) && !hasCallerSignal) {
      const count = minimum === expected ? String(expected) : `${String(minimum)}–${String(expected)}`
      const contract = descriptor.cancellation === undefined
        ? `${count} argument(s)`
        : `${count} business argument(s) plus an optional AbortSignal`
      throw new Error(
        `client api: ${endpoint} expected ${contract}, got ${String(values.length)}`,
      )
    }
    const args = Object.create(null) as Record<string, unknown>
    if (projection !== undefined) {
      const binder = boundIdentity === undefined
        ? this.ownerCtx.typert.contexts.getClient(projection.context)
        : undefined
      if (boundIdentity === undefined && binder === undefined) {
        throw new Error(`client api: ${endpoint} has no Client Context binder for ${JSON.stringify(projection.context)}`)
      }
      const identity = boundIdentity === undefined
        ? binder?.identity(callerCtx)
        : boundIdentity.value
      if (identity === undefined) {
        throw new Error(`client api: ${endpoint} requires a ${JSON.stringify(projection.context)} Context`)
      }
      args[projection.wire] = identity
    }
    let valueIndex = 0
    descriptor.parameters.forEach((parameter, parameterIndex) => {
      if (parameterIndex === projection?.parameterIndex) return
      const value = values[valueIndex]
      if (value !== undefined) args[parameter.wire] = value
      valueIndex += 1
    })
    const connection = this.ownerCtx.get('connection') as ConnectionHandle | undefined
    if (connection === undefined) throw new Error(`client api: ${endpoint} has no active Connection`)
    const scope = projection ?? descriptor.scope
    const sessionId = connection.sessionForRemote?.(endpoint, args)
      ?? (scope?.context === 'agent' ? args[scope.wire]
        : descriptor.namespace === 'terminal' ? args.sessionId : undefined)
      ?? this.ownerCtx.typert.contexts.getClient('agent')?.identity(callerCtx)
    const targetConnection = this.selectConnection(callerCtx, typeof sessionId === 'string' ? sessionId as SessionId : undefined)
    const wireArgs = connection.mapRemoteArguments?.(endpoint, args, scope?.context === 'agent' ? scope.wire : undefined) ?? args
    const callerSignal = hasCallerSignal ? values[expected] as AbortSignal | undefined : undefined
    const signal = callerSignal === undefined
      ? token.abort.signal
      : AbortSignal.any([token.abort.signal, callerSignal])
    if (descriptor.mode === 'stream') {
      return (async function* () {
        if (targetConnection.rpc.stream === undefined) throw new Error('This Connection does not support Remote streams')
        try {
          for await (const result of targetConnection.rpc.stream('/api', endpoint, { args: wireArgs }, signal)) {
            signal.throwIfAborted()
            if (!result.ok) throw rebuiltFailure(result.error)
            yield result.value
          }
        } catch (error) {
          if (signal.aborted) throw cancelledFailure(endpoint, error).error
          if (error instanceof ConnectionRpcStreamInterrupted) throw new RemoteStreamCarrierError(error.message, { cause: error })
          throw error
        }
      })()
    }
    try {
      const result = await targetConnection.rpc.call('/api', endpoint, { args: wireArgs }, signal)
      if (!mountActive(token)) return withdrawn(endpoint)
      if (!result.ok) return { ok: false, error: rebuiltFailure(result.error) }
      return { ok: true, value: result.value }
    } catch (error) {
      // Carrier throws (offline, abort, a rejected result payload) are outcomes
      // of the call, not assembly faults, so they join the same error branch.
      // A caller-aborted call is a cancellation even when the local throw wins
      // the race against the wire round-trip, so it gets the same code the
      // Host would have produced.
      if (signal.aborted) return cancelledFailure(endpoint, error)
      return carrierFailure(endpoint, error)
    }
  }
}

type InvokeRemote = (
  direct: DirectMethod | undefined,
  scoped: ScopedMethod | undefined,
  callerCtx: Context,
  args: readonly unknown[],
) => Promise<RemoteResult<unknown> | AsyncIterable<unknown>>

class RemoteNamespaceService extends Service {
  private readonly methods = new Map<string, RemoteMethodRecord>()
  private readonly namespace: string
  // Injecting fibers remain pending until one complete contribution commits.
  private methodsPublished = false

  static assertMethodAvailable(namespace: string, method: string): void {
    if (REMOTE_NAMESPACE_FIELDS.has(method) || method in RemoteNamespaceService.prototype) {
      throw new Error(`client api: method ${JSON.stringify(`${namespace}/${method}`)} conflicts with its namespace service`)
    }
  }

  constructor(
    ctx: Context,
    name: string,
    private readonly invokeRemote: InvokeRemote,
  ) {
    super(ctx, remoteServiceKey(name))
    this.namespace = name
  }

  [Service.check](): boolean {
    return this.methodsPublished
  }

  publishMethods(): void {
    if (this.methodsPublished) return
    this.methodsPublished = true
    this.ctx.reflect.notify([this.name])
  }

  assertMethodAvailable(method: string): void {
    RemoteNamespaceService.assertMethodAvailable(this.namespace, method)
    if (method in this && !this.methods.has(method)) {
      throw new Error(`client api: method ${JSON.stringify(`${this.namespace}/${method}`)} conflicts with its namespace service`)
    }
  }

  get empty(): boolean {
    return this.methods.size === 0
  }

  has(kind: 'direct' | 'scoped', method: string): boolean {
    return this.methods.get(method)?.[kind] !== undefined
  }

  installDirect(descriptor: InvocationDescriptor, token: MountToken): void {
    this.install(descriptor.method, 'direct', { descriptor, token })
  }

  installScoped(descriptor: InvocationDescriptor, projection: ScopedProjection, token: MountToken): void {
    this.install(descriptor.method, 'scoped', { descriptor, projection, token })
  }

  private install(method: string, kind: 'direct', value: DirectMethod): void
  private install(method: string, kind: 'scoped', value: ScopedMethod): void
  private install(method: string, kind: 'direct' | 'scoped', value: DirectMethod | ScopedMethod): void {
    this.assertMethodAvailable(method)
    let record = this.methods.get(method)
    const fresh = record === undefined
    record ??= {}
    if (fresh) {
      Object.defineProperty(this, method, {
        configurable: true,
        enumerable: true,
        get: function (this: RemoteNamespaceService): (
          ...args: unknown[]
        ) => Promise<RemoteResult<unknown> | AsyncIterable<unknown>> | AsyncIterable<unknown> {
          const callerCtx = this.ctx
          const current = this.methods.get(method)
          const direct = current?.direct
          const scoped = current?.scoped
          const invoke = this.invokeRemote
          return (...args: unknown[]) => {
            if ((direct ?? scoped)?.descriptor.mode !== 'stream') return invoke(direct, scoped, callerCtx, args)
            return (async function* () {
              const result = await invoke(direct, scoped, callerCtx, args)
              if (Symbol.asyncIterator in result) yield* result
              // Stream dispatch returns only an iterator or a withdrawn failure.
              else throw (result as Extract<RemoteResult<never>, { ok: false }>).error
            })()
          }
        },
      })
      this.methods.set(method, record)
    }
    if (kind === 'direct') record.direct = value
    else record.scoped = value as ScopedMethod
  }

  remove(kind: 'direct' | 'scoped', method: string, token: MountToken): void {
    const record = this.methods.get(method)
    const current = record?.[kind]
    /* v8 ignore next -- duplicate live variants are rejected before installation, so no newer token can replace this one. */
    if (record === undefined || current?.token !== token) return
    if (kind === 'direct') delete record.direct
    else delete record.scoped
    if (record.direct !== undefined || record.scoped !== undefined) return
    this.methods.delete(method)
    Reflect.deleteProperty(this, method)
  }
}

const REMOTE_NAMESPACE_FIELDS = new Set([
  'ctx',
  'empty',
  'invokeRemote',
  'methods',
  'methodsPublished',
  'name',
  'namespace',
])

function remoteServiceKey(namespace: string): string {
  return `remote.${namespace}`
}

function endpointOf(descriptor: Pick<InvocationDescriptor, 'namespace' | 'method'>): string {
  return `${descriptor.namespace}/${descriptor.method}`
}

function mountActive(token: MountToken): boolean {
  return token.active
}

function scopedProjection(descriptor: InvocationDescriptor): ScopedProjection | undefined {
  if (descriptor.invocation.kind === 'context') {
    return {
      context: descriptor.invocation.context,
      wire: descriptor.invocation.wire,
    }
  }
  if (descriptor.scope === undefined) return undefined
  const lookupParameters = descriptor.parameters
    .map((parameter, index) => ({ parameter, index }))
    .filter(candidate => candidate.parameter.source === 'lookup')
  const selected = lookupParameters.length === 1 ? lookupParameters[0] : undefined
  if (selected === undefined
    || selected.parameter.wire !== descriptor.scope.wire
    || selected.parameter.lookup !== descriptor.scope.context) {
    throw new Error(
      `client api: generated Remote ${endpointOf(descriptor)} scope must select its only lookup parameter`,
    )
  }
  return {
    context: descriptor.scope.context,
    wire: descriptor.scope.wire,
    parameterIndex: selected.index,
  }
}

function requireStrictInputs(descriptor: InvocationDescriptor): void {
  const endpoint = endpointOf(descriptor)
  for (const parameter of descriptor.parameters) {
    requireStrictCodec(parameter.codec, endpoint, parameter.wire)
  }
  if (descriptor.invocation.kind === 'context') {
    requireStrictCodec(descriptor.invocation.codec, endpoint, descriptor.invocation.wire)
  }
}

function requireStrictCodec(codec: TypertCodec, endpoint: string, field: string): void {
  if (codec.mode !== 'strict') {
    throw new Error(`client api: generated Remote ${endpoint} field ${JSON.stringify(field)} has no strict codec`)
  }
}

/** The namespace retired before or during the call, so no request outcome exists. */
function withdrawn(endpoint: string): Extract<RemoteResult<never>, { readonly ok: false }> {
  return internalFailure(`client api: Remote method ${endpoint} is no longer mounted`)
}

/**
 * The error branch a carrier throw (offline, transport fault) folds into: `gateway/internal` naming the endpoint and
 * the thrown message. Exported so a stand-in for this face folds identically.
 * @param endpoint - `<namespace>/<method>` that was called.
 * @param error - what the carrier threw.
 * @returns the failed result.
 */
export function carrierFailure(endpoint: string, error: unknown): Extract<RemoteResult<never>, { readonly ok: false }> {
  return internalFailure(`client api: ${endpoint} failed: ${error instanceof Error ? error.message : String(error)}`)
}

/**
 * The error branch a call aborted by its caller folds into: `gateway/cancelled` with the carrier's throw as `cause`.
 * @param endpoint - `<namespace>/<method>` that was called.
 * @param cause - what the carrier threw when the signal aborted.
 * @returns the failed result.
 */
export function cancelledFailure(endpoint: string, cause: unknown): Extract<RemoteResult<never>, { readonly ok: false }> {
  return {
    ok: false,
    error: new RemoteError('gateway/cancelled', `client api: Remote invocation "${endpoint}" was aborted`, {}, { cause }),
  }
}

function internalFailure(message: string): Extract<RemoteResult<never>, { readonly ok: false }> {
  return { ok: false, error: new RemoteError('gateway/internal', message, {}) }
}

/**
 * Whether a caught value is a Remote failure this face delivered or threw.
 * The one consumer-facing discrimination point: marked instances carry their
 * Host code; anything else is a local fault the caller should let crash.
 * @param error - a caught value.
 * @returns true when the value narrows to RemoteFailure.
 */
export function isRemoteFailure(error: unknown): error is RemoteFailure {
  return remoteErrorOf(error) !== undefined
}

/**
 * Rebuild the wire failure as a local RemoteError instance so the error branch
 * carries a real Error and `throw result.error` keeps throw semantics. The code
 * is passed through verbatim without runtime validation: a code outside this
 * Client's merged map still surfaces as-is, so a newer Host stays readable.
 * Exported so a stand-in for this face folds identically.
 * @param error - the wire failure `{ code, message, details }` from a `!ok` envelope.
 * @returns the rebuilt Remote failure.
 */
export function rebuiltFailure(error: { code: string; message: string; details: object }): RemoteFailure {
  return new RemoteError(error.code as never, error.message, error.details as never)
}
