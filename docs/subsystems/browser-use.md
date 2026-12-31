# Browser use

English | [中文](browser-use.zh.md)

Browser use lets a model inspect and operate web pages through a configured backend. DSH owns the task loop; the provider supplies browser operations and keeps browser state across turns of one live Session.

Gateway enables [Browser Use](../../packages/browser-use/tool-browser-profile/README.md) by default in personal and project Runtimes. For public pages, `agent-browser` opens a temporary Chromium browser for one root session. For saved logins, eligible conversations queue for the same profile. Only the user can return control after a takeover. The standalone providers below manage their own browser lifetimes. Choose **Ask agent** in the [sidebar browser](../../packages/client/ui-sidebar-browser/README.md) to start from the selected tab in this chat. **Entire browser** includes the other tabs, windows and popups of that authorized browser. Choose **Current page only** to keep the instruction on one tab. Queued requests continue in order. When you return control, the agent checks the page and skips completed actions. If the agent needs to click or press Enter or Space later in this turn, you can allow that action once. If you already submitted or are unsure, decline to end the turn.

## Choose a provider

Mount [`dsh-browser-use`](../../packages/browser-use/browser-use/README.md) and one provider in the same composition. The providers are experimental public npm packages and require explicit activation. Their initial browser engine is Chromium.

| Provider | Integration |
|---|---|
| [Playwright MCP](../../packages/experimental/browser-use-playwright-mcp/README.md) | Playwright's browser-control MCP tools |
| [Chrome DevTools MCP](../../packages/experimental/browser-use-chrome-devtools-mcp/README.md) | Chrome DevTools inspection and control through MCP |
| [Stagehand](../../packages/experimental/browser-use-stagehand-native/README.md) | Native browser operations with AI-assisted actions, observation, and extraction |

The shared service registers only a name and rejects any second provider, including another instance with the same name. It has no common browser-operation methods, browser resources, or model-controlled selector. Provider configuration in a profile or preset selects launch or attachment for that activation.

## Session ownership

A launched browser belongs to the exact live Agent and Session that uses it. Calls across turns reuse that browser. Disposing the Session runtime closes its launched resources; reloading or forking a Session starts fresh browser state. Browser profiles and login state are not restored from the Session log.

An attached browser remains externally owned. The provider reserves it for one Session within that provider instance, preserves its existing browser state, and rejects simultaneous attachment by another Session. Teardown disconnects and leaves the external browser running. Separate DSH processes and other clients remain outside this reservation.

Provider shutdown stops tool admission and waits for owned work and resource cleanup before releasing the shared provider registration. Cancellation cannot undo a browser action already delivered. A provider whose initialization rollback fails transfers its remaining cleanup through `ResourceAcquisitionCleanupError` from the shared runtime library. The resource manager preserves the failed owner and reservation until that cleanup confirms shutdown.

## MCP initialization

An MCP provider initializes one client for each live Agent created after the provider loads. The existing serial `agent/created` event awaits connection and discovery before creation or resume completes and queued input runs. The client remains with the Session across turns. Startup failure or cancellation rejects creation or resume and triggers client cleanup.

If an attachment is busy, that activation continues without the browser and does not retry on later turns. After release, a newly created or resumed activation can acquire it. Loading or reloading the provider does not adopt already active Sessions; the [shared runtime](../../packages/experimental/browser-use-runtime/README.md) owns these initialization rules.

## Tools and recorded results

Provider tools use the normal DSH execution pipeline and Session log. The providers own their tool schemas, result rendering, image support, configuration, and upstream limitations; the shared service adds no model-visible content. Stagehand's AI-assisted operations use an independently configured registered model route while DSH retains the task loop. Each public SDK client-model callback runs through normal host model admission, current authorization, provider credentials, and usage middleware. Exact auxiliary inputs are recorded before dispatch, with images stored as durable references; returned SDK data and metadata remain ordinary logged tool results. The [native provider reference](../../packages/experimental/browser-use-stagehand-native/README.md) defines output validation and accounting limits.

Browser MCP connections also expose [resources and server instructions](mcp.md). Resource calls addressed to a browser server use its Session queue and reject other Sessions; server instructions are assembled only for its owning Session.

The [decision record](../../.agents/notes/implemented/architecture/2026-09-12-browser-use-provider-registration.md) explains the registration-only service and per-Session ownership.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxbrowserprofiles--browserprofiles-abstract-seam"></a>

### `ctx.browserProfiles` — `BrowserProfiles` (abstract seam)

Capability seam for managed persistent browser profiles and exclusive human-agent collaboration leases.

```ts cordis-catalog
/**
 * List managed browser profiles authorized for the caller's Runtime and session.
 * @param sessionId - root conversation session identifier.
 * @param signal - optional cancellation signal.
 * @returns authorized profile metadata without cookies or secrets.
 */
abstract list(sessionId: SessionId, signal?: AbortSignal): Promise<readonly AuthorizedBrowserProfile[]>

/**
 * Acquire or reuse the exclusive lease for one profile.
 * Agent tickets wait for FIFO promotion without exposing the holder's screen. A manual wait retains its place.
 * Interrupting a call can withdraw only a ticket that the Gateway reports as new to that call.
 * @param profileId - target managed browser profile identifier.
 * @param sessionId - root conversation session identifier.
 * @param reason - optional human-readable purpose for audit attribution.
 * @param signal - optional cancellation signal.
 * @returns the acquired lease or the selected identity and its FIFO queue position.
 */
abstract acquire( profileId: BrowserProfileId, sessionId: SessionId, reason?: string, signal?: AbortSignal, ): Promise<BrowserProfileAcquireResult>

/**
 * Operate an authorized browser. A human takeover pauses the call until explicit return. A lost lease fails the call.
 * @param profileId - authorized browser identity.
 * @param sessionId - root conversation holding the lease.
 * @param operation - single navigation, observation or interaction.
 * @param signal - optional cancellation signal.
 * @param readerId - session receiving the page when an agent shares its parent’s lease. Defaults to the lease holder.
 * @returns untrusted page text, or a skipped action after takeover (returned control or missing approval).
 */
abstract act(profileId: BrowserProfileId, sessionId: SessionId, operation: BrowserOperation, signal?: AbortSignal, readerId?: SessionId): Promise<string | { readonly kind: 'returned' | 'stopped' }>

/**
 * Hand control to a human. Only the authenticated sidebar can return it.
 * @param profileId - target managed browser profile identifier.
 * @param sessionId - root conversation session identifier.
 * @param reason - optional handoff explanation (e.g. login/2FA/CAPTCHA needed).
 * @param signal - optional cancellation signal.
 * @returns the original lease after explicit return. Cancellation leaves the human in control.
 */
abstract handoff( profileId: BrowserProfileId, sessionId: SessionId, reason?: string, signal?: AbortSignal, ): Promise<BrowserProfileLease>

/**
 * Release the caller's active lease on a profile so queued sessions can proceed.
 * @param profileId - target managed browser profile identifier.
 * @param sessionId - root conversation session identifier.
 * @param reason - optional release reason.
 * @param signal - optional cancellation signal.
 * @returns release receipt.
 */
abstract release( profileId: BrowserProfileId, sessionId: SessionId, reason?: string, signal?: AbortSignal, ): Promise<BrowserProfileReleaseResult>

/**
 * Remove the caller's session from the wait queue for a profile.
 * @param profileId - target managed browser profile identifier.
 * @param sessionId - root conversation session identifier.
 * @param signal - optional cancellation signal.
 * @returns true if a queued entry was cancelled.
 */
abstract cancelQueue( profileId: BrowserProfileId, sessionId: SessionId, signal?: AbortSignal, ): Promise<boolean>
```

Types: [SessionId](core.md)

Source: [`packages/browser-use/browser-profile/src/index.ts`](../../packages/browser-use/browser-profile/src/index.ts)

<a id="ctxbrowseruse--browseruseregistry"></a>

### `ctx.browserUse` — `BrowserUseRegistry`

Owns one optional provider registration in the shared browser-use service.

```ts cordis-catalog
/**
 * Reserve the sole provider slot until the contribution is disposed.
 * A second registration fails even when it repeats the current name. Providers
 * must stop their tools and await owned work before releasing this registration.
 * @param name - provider-owned name used in registration diagnostics.
 * @returns the effect disposer for this exact registration.
 */
register(name: BrowserUseProviderName): () => Promise<void>
```

Source: [`packages/browser-use/browser-use/src/index.ts`](../../packages/browser-use/browser-use/src/index.ts)
<!-- END GENERATED cordis-surface -->
