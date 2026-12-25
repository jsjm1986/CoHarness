# Computer use

English | [中文](computer-use.zh.md)

Computer use lets a model observe and operate the local desktop through a configured provider. The shared DSH capability is called **computer use**; **Cua Driver** names the upstream implementation.

## Choose a provider

Mount [`dsh-computer-use`](../../packages/computer-use/computer-use/README.md) and one provider in the same composition. Both Cua Driver providers are experimental public npm packages and require explicit activation.

| Provider | Runtime |
|---|---|
| [Cua Driver MCP](../../packages/experimental/computer-use-cua-driver-mcp/README.md) | An already installed `cua-driver` executable connected through MCP |
| [Cua Driver native](../../packages/experimental/computer-use-cua-driver-native/README.md) | The platform-native runtime installed with the npm dependency |

Each provider supplies its upstream tool catalog. The shared service reserves one named provider and rejects a second registration, including the same name. Providers route actual effects through its deployment authorization callback; tool schemas and driver operations remain provider-owned. The model cannot select a provider.

The [single-window pilot](../../packages/experimental/cua-window/README.md) takes the same exclusive provider slot. It requires a pinned native helper and approved applications. The private Web preview has its own switch and never adds images to Session history.

## Lifetime and desktop sharing

A provider retains its registration while it shuts down its tools and owned resources. Startup failure releases the attempted registration. The MCP provider keeps its registration during reconnects.

One registered provider does not reserve a desktop for a Session. Callers coordinate complete observe, act, and verify workflows across Sessions and separate DSH processes. A cancelled call cannot undo input that the desktop already received. Gateway runtimes mount a provider only when the node declares an interactive desktop ([managed desktop](../../gateway/deploy/README.md)); managed operations then require an active desktop policy and a live Agent, missing policy fails closed, while independent local compositions retain operator authority. The policy cancellation reaches the driver and prevents late results from being published.

The optional confirmation controller on `computerUseAuthorization` handles current-user reads and explicit gestures through the [Session API](../../packages/host/apiproxy/README.md). The gesture records an application rather than reserving the desktop: the first driver operation acquires the lease, competing conversations queue in arrival order, and an unused application expires after the deployment's idle TTL. The [Gateway execution provider](../../packages/context/gateway-execution/README.md) owns live-root inheritance, qualification checks and root workflow leases, and announces each root's application, queue position or hold through `computer-use/activity`. Browser consumers import the confirmation value from `dsh-computer-use/types` without Host service declarations.

When a deployment enables preview, the account that started the task watches the window frames the Agent already observed, in a floating window that follows the conversation's desktop activity: it offers the application while the Agent waits for one, shows the queue position while waiting, and shows the picture while held. Frames never enter Session history or storage, viewing is audited once per workflow per viewer, and other participants see the occupancy without a picture.

Deployments can publish a separate `computerUseEnvironment` limitation without reserving a provider. A configured provider owns its actual availability; the environment fallback is informational. The [computer-use package](../../packages/computer-use/computer-use/README.md) defines the shared lookup used by driver execution and Host metadata.

## Results and platform requirements

Tools use the normal execution pipeline and Session log. Image-capable model routes with an attachment store receive durable screenshots; unsupported image routes receive the existing MCP image diagnostic. Provider READMEs own installation, permission, and platform limitations.

The [decision record](../../.agents/notes/implemented/architecture/2026-09-12-computer-use-provider-registration.md) explains the registration-only service and the two Cua Driver integrations.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxcomputeruse--computeruseregistry"></a>

### `ctx.computerUse` — `ComputerUseRegistry`

Owns one optional provider registration in the shared computer-use service.

```ts cordis-catalog
/**
 * Execute a driver call under the deployment's desktop policy.
 * Managed runtimes never recover local desktop authority when their policy unloads.
 * @param execution - actual tool caller and cancellation.
 * @param operation - native or MCP operation after authorization.
 * @returns the authorized driver result.
 */
async run<T>(execution: ToolExecution, operation: (signal: AbortSignal) => Promise<T>): Promise<T>

/**
 * Reserve the sole provider slot until the contribution is disposed.
 * A second registration fails even when it repeats the current name. Providers
 * must stop their tools and await owned work before releasing this registration.
 * @param name - provider-owned name used in registration diagnostics.
 * @param options - provider limitation or optional authenticated window preview.
 * @returns the effect disposer for this exact registration.
 */
register(name: ComputerUseProviderName, options?: { unavailableReason?: ComputerUseUnavailableReason; preview?: WindowPreview }): () => Promise<void>
```

Types: [ToolExecution](tools.md)

Source: [`packages/computer-use/computer-use/src/index.ts`](../../packages/computer-use/computer-use/src/index.ts)

<a id="ctxcomputeruseauthorization--computeruseauthorization"></a>

### `ctx.computerUseAuthorization` — `ComputerUseAuthorization`

The desktop policy owns authorization and the lease for the complete driver call.

```ts cordis-catalog
/**
 * Deliver one frame while the conversation already holds the desktop. Viewing neither
 * requests nor extends the lease, and a failed or abandoned view leaves the workflow running.
 * @param agent - live member of the conversation being watched.
 * @param viewer - account whose viewing is recorded.
 * @param signal - lifetime of the authorized request.
 * @param operation - read one window; its signal also carries lease loss.
 * @returns the frame, or undefined when there is none or the conversation no longer holds the desktop.
 */
preview?<T>(agent: Agent, viewer: number, signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T | undefined>): Promise<T | undefined>

/**
 * Resolve the conversation whose application and lease cover an Agent.
 * @param agent - live root or descendant.
 * @returns the root that owns desktop state.
 */
root?(agent: Agent): Agent

/**
 * Read the conversation's desktop phase without contacting the coordinator.
 * @param agent - live root or descendant.
 * @param userId - reading account; a request for an application is shown only to its participants.
 * @returns the phase, or undefined while the desktop is neither requested nor held.
 */
activity?(agent: Agent, userId: number): DesktopActivity | undefined

/**
 * Verify the actual actor, then hold desktop authority until the call settles.
 * @param execution - exact tool execution, including its live Agent and cancellation.
 * @param operation - driver effect; the supplied signal also carries revocation and lease loss.
 * @returns the result only while the grant remains valid; cleanup is awaited on rejection.
 */
run<T>(execution: ToolExecution, operation: (signal: AbortSignal) => Promise<T>): Promise<T>
```

Types: [Agent](core.md) · [ToolExecution](tools.md)

Source: [`packages/computer-use/computer-use/src/index.ts`](../../packages/computer-use/computer-use/src/index.ts)

<a id="ctxcomputeruseenvironment--computeruseenvironment"></a>

### `ctx.computerUseEnvironment` — `ComputerUseEnvironment`

A known limitation used only while no desktop provider is registered.

Source: [`packages/computer-use/computer-use/src/index.ts`](../../packages/computer-use/computer-use/src/index.ts)

<a id="computer-use-events"></a>

### `computer-use/*` events

<a id="computer-useactivity--emit"></a>

#### `computer-use/activity` — emit

A conversation's desktop phase or window picture changed. Readers fetch the current state under their own authority; the event carries no desktop data.

```ts cordis-catalog
/**
 * A conversation's desktop phase or window picture changed. Readers fetch the
 * current state under their own authority; the event carries no desktop data.
 * @mode emit
 * @param sessionId - root Session that owns the desktop workflow.
 */
'computer-use/activity'(sessionId: SessionId): void
```

Types: [SessionId](core.md)

Source: [`packages/computer-use/computer-use/src/types.ts`](../../packages/computer-use/computer-use/src/types.ts)
<!-- END GENERATED cordis-surface -->
