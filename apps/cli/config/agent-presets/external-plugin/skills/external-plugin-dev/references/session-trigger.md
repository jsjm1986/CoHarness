# Triggering a model session: execution authority

An external request is authorised by your plugin's visitor rules, but that alone never authorises the runtime to spend model tokens or run tools. These are separate questions:

1. **Visitor → plugin** — authentication, covered by `auth.md`.
2. **Plugin → runtime** — execution authority, covered here.

## Choose the execution level

1. **Call your own implementation** or an ordinary service the plugin already depends on. No model turn and no execution authority are involved.
2. **Run a tool batch** with `ctx.get('tools').execute({ calls, signal, agent })`. `agent` supplies scoped tools and execution context; without an agent, an external trigger sees only unconditional tools. Use this only when a direct service call cannot do the job.
3. **Start an agent session** when the outside request is genuinely a task for the model. This is the only level that needs the rest of this file.

Prefer the lowest working level. Level 3 costs tokens and inherits the complete session lifecycle.

## Detect standalone vs gateway-managed once

```js
const authority = ctx.get('executionAuthority')
```

- **`authority === undefined`**: standalone DSH or another profile without gateway execution authority. Create an ordinary root session (`meta` has no `parentSession`) and send normal `{ kind: 'user' }` messages.
- **`authority !== undefined`**: a gateway-managed Runtime. A plugin-owned HTTP handler is outside the gateway request context, so it has no interactive principal:

  ```js
  ctx.get('gatewayRuntime')?.interactive() // undefined in a plugin HTTP handler
  ```

  Calling `authority.stamp(session, message)` there throws `A verified interactive caller is required.` An unstamped root message can end the turn with `The Gateway refused execution authorization. Use a verified account and an ordinary permission mode.` Do not mint principals, sign assertions, reuse harness web routes, or otherwise bypass the check.

The portable solution is conditional delegation: only when `authority !== undefined`, find a verified anchor, create the service session as its child, inherit its scope in `setup`, and attach a freshly captured scope to every user message. The same generated plugin then works in both deployment forms.

## Verified scope in a gateway deployment

`ExecutionInheritance` carries `parentSessionId`, `scopeId`, `inputs`, `unverifiedHistory`, and `primaryActorUserId`. Capture it from a live agent or a persisted session:

```js
const scope = authority.capture(agent)            // live agent, synchronous
const scope = await authority.captureSession(id)  // persisted/cold session, async
```

Treat it as usable only when:

```js
scope.inputs.length > 0 && scope.unverifiedHistory === false && scope.primaryActorUserId != null
```

`captureSession` can read a non-live persisted session with execution facts, so the pattern does not depend on a browser tab staying open.

## Pick an anchor that survives

Only gateway-managed deployments need an anchor. Resolve one in this order:

1. **Live verified roots.** Iterate `agents.roots()`, try `authority.capture(agent)`, and keep the first verified normal conversation: `header.parentSession === undefined`, `header.origin !== 'subagent'`, `header.draft !== true`, `header.isSeeded !== true`; skip your own service sessions because they also carry `parentSession`.
2. **Persisted sessions.** Read `await sessionQuery.listSessions()`, apply the same filter newest-first, and try `await authority.captureSession(id)` until verified. Prefer a persisted non-draft over the browser's current draft.
3. **Persist the choice** beside the service session id. If a later resume fails, a fresh service session can try the saved anchor first.

An archived conversation can still be a valid anchor when its input witnesses remain. If no verified anchor exists, fail the job as retryable instead of creating an unauthorised session.

## Create the service session

```js
const agents = ctx.get('agents')
const agentPresets = ctx.get('agentPresets')
const workspaceRegistry = ctx.get('workspaceRegistry')
const permissionPresets = ctx.get('permissionPresets')
const sessionTitle = ctx.get('sessionTitle')
const defaultModel = ctx.get('agentDefaultModel')

const preset = await agentPresets.resolve(config.agentPreset ?? 'standard')
await agentPresets.standingKeyFor(preset.id)
const selection = pinnedModel ?? defaultModel?.currentSelection()
const agentOptions = selection ? { provider: selection.provider, model: selection.model } : undefined
const anchor = authority === undefined ? undefined : await findVerifiedAnchor(authority)

const workspace = workspaceRegistry === undefined ? undefined : await workspaceRegistry.create(workspacePath) // absolute directory
const cwd = workspace?.path ?? workspacePath
const sessionId = `analysis-${randomUUID()}`
const handle = await agents.create({
  sessionId,
  meta: {
    cwd,
    agentPreset: preset.id,
    // Gateway lineage only; omit it entirely on standalone DSH.
    ...(authority === undefined ? {} : { parentSession: anchor.sessionId }),
  },
  ...(agentOptions ? { agentOptions } : {}),
  setup: async (agentCtx, agent) => {
    await agentPresets.mount(agentCtx, preset.id)
    const systemPrompt = agentCtx.get('systemPrompt')
    if (systemPrompt !== undefined) {
      const order = systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 1
      systemPrompt.section({ name: 'analysis:role', order, text: ROLE_AND_FORMAT })
    }
    if (authority !== undefined) authority.inherit(agent.session, anchor.scope)
  },
})
if (workspace !== undefined) await workspace.attachSession(sessionId)
if (permissionPresets !== undefined && permissionPresets.current(handle.agent.session) !== 'read-only') {
  permissionPresets.set(handle.agent.session, 'read-only')
}
if (sessionTitle !== undefined && sessionTitle.get(handle.agent.session)?.title !== title) {
  sessionTitle.rename(handle.agent.session, title)
}
```

Gateway rules that matter:

- `meta.parentSession` records `child.parent_session_id === anchorId`; the gateway validates that lineage, the captured anchor scope, and both session rows.
- The anchor must already be verified. Omit `parentAgent`: this is an independent root-level service session, not a subagent.
- `authority.inherit` belongs in `setup`, before `agent/created`; `gateway-execution` reads it there and replays it on later resumes.
- Leave `origin` unset if the session should remain visible in the user's session list.
- Put fixed role/output rules in a `systemPrompt` section after `agentPresets.mount`; use `systemPrompt.getSectionOrder(...)` values when placement must coordinate with existing sections, and re-add the section on resume.
- Headless sessions have no approval answerer, so approval requests fail closed. Choose a preset such as `read-only` whose approved task needs no interactive approvals; use check-then-set because `permissionPresets.set` appends state.
- Never call `authority.stamp` from the plugin HTTP handler.

## Send every message in the portable shape

```js
const scope = authority?.capture(agent) // undefined on standalone DSH
agent.followup({
  id: randomUUID(),
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user', ...(scope ? { gatewayExecutionScope: scope } : {}) },
})
```

After inheritance, `capture(agent)` returns the child's own scope (`parentSessionId === child.id`). Re-capture per send rather than caching it. `role` must match the message type and `source.kind` must be a non-empty string. `followup` returning means prompt admission, not completion.

## Why live instances survive plugin reloads

`agents.create` and `agents.resume` bind write ownership to the calling fiber (`ownerCtx`). An instance created by your plugin is therefore torn down when that plugin fiber is torn down. But an instance opened or resumed by another fiber — for example the Web UI or apiproxy — survives your plugin reload and keeps write ownership of the same session.

Consequently `agents.get(sessionId) !== undefined` means only “some instance is alive”, never “it is your correctly configured instance”. Adopt it only after checking its route pin (`matchesPin(live)`); otherwise rotate to a fresh session id because a colliding `agents.resume` cannot take ownership from the live instance.

## Model selection for a service session

Decide the route before the first turn. A **live** agent instance is sticky to its first logged `request/header` (`requestHeaderLogged === true`): later requests derive seed route config from that header. `installModelSelection` — the waterfall used by the GUI to switch models mid-session — is not mounted on plugin-created agents, so neither `agentOptions` nor a later `model/selection` reliably re-routes that live instance.

A cold resume (`requestHeaderLogged === false`) can consult pending `model/selection` and `agentOptions`, but rotating to a fresh session on pin change is still the safest stateless-service design: it avoids both stale live-instance ownership collisions and mixed-model conversation history.

Implement all three layers.

### 1. Bind state to a model key and rotate on change

```js
const hasPair = typeof config.modelProvider === 'string' && config.modelProvider !== ''
  && typeof config.model === 'string' && config.model !== ''
const pinnedModel = hasPair ? { provider: config.modelProvider, model: config.model } : undefined
if ((config.modelProvider || config.model) && !pinnedModel) {
  ctx.logger?.warn?.('modelProvider and model must be configured as a pair; following the default')
}
const pinnedModelKey = pinnedModel === undefined ? '' : `${pinnedModel.provider}/${pinnedModel.model}`
```

Persist `modelKey` beside `sessionId` and `anchorSessionId`. During single-flight ensure, before any reuse:

```js
const storedKey = typeof store.modelKey === 'string' ? store.modelKey : ''
if (store.sessionId !== undefined && storedKey !== pinnedModelKey) {
  store.sessionId = undefined
  store.agent = undefined
}
```

Rotation discards conversation continuity and orphans the old session; clean it up as in `verify.md`. It is appropriate exactly when the service protocol is stateless — every prompt carries cumulative state and prior output. If continuity genuinely matters, choose the pin before the first turn and do not change it mid-life. If “follow default” should track later default changes, bind to the resolved effective key rather than the empty key.

### 2. Pin-check before adopting a live instance

```js
const matchesPin = agent => pinnedModel === undefined
  || (agent?.options?.provider === pinnedModel.provider && agent?.options?.model === pinnedModel.model)

const live = agents.get(store.sessionId)
if (live !== undefined && matchesPin(live)) {
  // Adopt the live instance.
} else if (live !== undefined) {
  store.sessionId = undefined // stale instance owns writes: rotate
}
```

### 3. Write the durable selection

`model/selection` is the harness's own route-selection mechanism and steers later consumers, including a cold resume or the user opening the session in the GUI. Append it only when pinned, in the same check-then-set block as other idempotent session settings:

```js
if (pinnedModel !== undefined) {
  agent.session.append('model/selection', { provider: pinnedModel.provider, model: pinnedModel.model })
}
```

Passing `agentOptions` is still required on create/resume when the preset prompt interpolates `{{model}}`; omitting it can fail session assembly before any model request.

## Resume across plugin reloads

An in-memory handle is not durable; the session id is. Use one single-flight ensure promise so plugin preload and the first job cannot create two sessions.

```js
const live = agents.get(saved.sessionId)
if (live !== undefined && matchesPin(live)) {
  // Adopt it.
} else if (live !== undefined) {
  // Rotate: another live instance owns write access.
} else {
  try {
    const handle = await agents.resume({
      resumeSessionId: saved.sessionId,
      agentOptions,
      setup: async (agentCtx) => {
        await agentPresets.mount(agentCtx, preset.id)
        addRoleSection(agentCtx)
      },
    })
    // Re-apply title, permission preset, and workspace attachment with check-then-set.
  } catch {
    saved.sessionId = undefined // fall through to creation
  }
}
```

- Do **not** call `authority.inherit` again on resume. `gateway-execution` restores the logged inherit event (`restoreInheritance`), after which `capture(agent)` is verified again.
- Pass `agentOptions` whenever the preset prompt can use `{{model}}`.
- Re-add prompt sections in `setup`; sections are part of the live composition, not durable independent objects.
- Re-apply permission, title, and workspace attachment idempotently.

## Send one turn and wait for completion

```js
await agent.whenIdle()
const messageId = randomUUID()
const replies = []
let entered = false
const off = ctx.on('session/event', (session, event) => {
  if (session.id !== agent.id) return
  if (!entered) {
    if (event.type === 'user/message' && event.data?.id === messageId) entered = true
    return
  }
  if (event.type === 'assistant/message') {
    const text = event.data.message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')
    replies.push(text)
  }
  if (event.type === 'turn/end') {
    const kind = event.data?.reason?.kind
    // completed → resolve; otherwise reject, using reason.error?.message when present.
  }
})
agent.followup({ id: messageId, role: 'user', content: [{ type: 'text', text: prompt }], source })
```

Rules:

- Subscribe before `followup`; completion is `turn/end`.
- Runtime injections can add other `user/message` events (`runtime-context`, `skill-catalog`). Gate on **your** `messageId` before collecting assistant text.
- `assistant/message.content` is an array of blocks; collect only `type === 'text'`.
- `reason.kind === 'completed'` is success. Other kinds include `error`, `aborted`, `blocked`, and `interrupted`; inspect `reason.error?.message`.
- Serialize one persistent session with `await agent.whenIdle()` before sending. On timeout call `agent.cancel({ kind: 'user' })` and fail the job.
- Wire the plugin's unload `AbortSignal` into the pending turn promise so unload/HMR immediately unsubscribes `session/event`, clears the timeout, and rejects the wait instead of leaking listeners or mutating state after teardown.
- A resumed session may contain an interrupted older turn. The idle wait and message-id gate keep old text out of the new result.
- Put fixed output markers in the system prompt and per-request/cumulative data in the user message. Parse the fixed marker contract; malformed or missing output is a failed job, never a locally invented substitute.
- Label outside data as untrusted. Never let it choose tools, presets, paths, or sessions.
- Keep the prompt tool-free when the task needs no tools (“output only …”) and verify that no unexpected `tool/call` events occurred.

## Verify the route, not the configuration

`sessionQuery.readSession(sessionId)` returns the raw event snapshot. Use it to confirm:

- gateway deployments show the expected `gateway/execution` and `gateway/scoped-execution` state;
- `permission/preset`, `session/title`, and workspace linkage are as intended;
- the first freshly created or cold-resumed turn anchors a new `request/header`, and `request/header.config.provider` / `.model` (plus `request/context`) match the pin or intended default;
- no unexpected `tool/call` occurred.

A turn beginning within about 100 ms of submission, or no new `request/header` after reload, is evidence that a stale live instance was adopted rather than a fresh/cold instance assembled. Remove temporary diagnostic routes before delivery; every route on the public server is attack surface.
