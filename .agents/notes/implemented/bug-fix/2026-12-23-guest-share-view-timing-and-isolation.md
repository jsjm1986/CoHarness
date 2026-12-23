# Agent Note: Guest share view timing, isolation, and noise

Status: implemented

English | [中文](2026-12-23-guest-share-view-timing-and-isolation.zh.md)

## Problem

An external guest opening `/?dshShare=…` hit three chained defects. First, a timing crash unmounted the entire overlay: the share-context resolution called `ctx.sessions.open()` before `session.list` had landed, `manager.select()` threw `sessions.select: unknown session` synchronously, the slot `ErrorBoundary` swallowed the throw and permanently unmounted `SessionShareOverlay`, whose effect cleanup then removed `html[data-dsh-share-view]` — banner and auto-open vanished together. Second, the sidebar-isolation selectors in `SessionShareBanner.module.css` matched `[data-sidebar-collapsed]` and `[role='navigation']`, but the real sidebar root is `[data-sidebar-root]` and a desktop-width frame carries no collapsed attribute, so the workspace column stayed visible to anonymous guests. Third, the anonymous share view issued authenticated requests it can never satisfy — `/account/api/preferences`, `agentPresets.list`, `dynamicCordisRunner.inventory` every four seconds, and startup `settings.describe` — producing a persistent "Retry loading Agent presets" error and 401/403 noise. The gateway share whitelist (`SHARE_ALLOWED_*` in `gateway/src/proxy.ts`) is the security boundary and was not to be relaxed; the client had to stop asking.

## Decision

The open-session sequencing lives in [share-open.ts](../../../../packages/client/ui-collaboration/src/client/share-open.ts) as `pinSharedSessionOpen(sessions, sessionId)`, wired in the ui-collaboration plugin entry with `ctx.effect` cleanup. Instead of opening at share-context resolution time, it subscribes to `ctx.sessions.list` and opens the target only once a row whose bare id matches the shared session appears, resolving runtime-qualified keys through the same comparison; it re-pins whenever the list republishes and selection drifts, so a late list landing or a re-pull can never strand the viewer. `open()` failure is contained inside the watcher and never reaches the overlay.

Isolation is pure CSS keyed on `html[data-dsh-share-view='true']`: the application frame receives `padding-top: 40px` for the fixed countdown bar, the grid collapses to a single `minmax(0, 1fr)` column, and the sidebar root, sidebar column, details column, drawer toggle, workspace rows, and `[data-side='sidebar'|'details']` handles are hidden. [AppFrame.tsx](../../../../packages/client/ui-layout/src/client/AppFrame.tsx) carries the marker attributes (`data-app-frame`, `data-sidebar-column`, `data-details-column`, `data-sidebar-drawer-toggle`) the selectors target, so the match no longer depends on accidental attribute overlap.

Noise elimination keys on the `dshShare` query parameter at each call site rather than weakening any server rule: `account-preferences` resolves describe/mutate in memory against local defaults mirroring `ACCOUNT_PREFERENCE_DEFAULTS`; the agent-preset seat store short-circuits to an empty loaded state; the cordis runtime inventory returns `[]` without polling; and the settings describe mirror is constructed with memory persistence when the share view (or rescue model) is active. The gateway whitelist and the 10/10 penetration matrix are unchanged.

Regression coverage in `session-shares.client.spec.tsx` drives the exact failure ordering — share context resolved before the list lands — and asserts the pin, the runtime-qualified key resolution, and re-pinning on selection drift.

## Alternatives considered

**Retrying `open()` on a timer.** A blind retry loop re-opens the timing question it claims to solve — how often, until when — and still throws synchronously through the overlay boundary on every early attempt. Subscribing to the list is the authoritative signal: the session either is in `byId` or it is not.

**Hiding the sidebar with imperative DOM surgery.** Walking the frame to remove nodes fights the layout system's own reconciliation and breaks the moment the frame re-renders. Attribute-keyed CSS hides the same surfaces declaratively and survives re-renders for free.

**Serving preference/preset/inventory responses to share viewers.** Widening `SHARE_ALLOWED_*` would have silenced the errors without client changes, but every added path is attack surface an anonymous token can reach; the guest experience does not need any of these resources, so the correct fix is not asking.

## Consequences

The guest view pays one list subscription for the lifetime of the page — negligible beside the streams it already carries. The CSS depends on marker attributes staying in place; the markers are part of the layout contract now, and removing one re-opens guest visibility of owner surfaces. Share-view preference state is session-local, so a guest's settings writes evaporate on reload — correct for an anonymous viewer, but a deliberate behavior difference from the authenticated app.
