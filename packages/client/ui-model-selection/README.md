---
description: "Model selection: the /model popupSelect over session.models / session.selectModel"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-model-selection

English | [中文](README.zh.md)

Model selection plugin, browser half: TWO entries over ONE per-session directory owned by `ModelDirectoryResolver` (`ctx.modelDirectories`). For ordinary sessions, the `/model` popupSelect contribution (registered through `ctx.commandUi`) and the composer's named `conversation.input.model` seat both load the session's advisory directory through `session.models` and submit through `session.selectModel` via the same `ModelDirectory` instance. The compact composer trigger opens a two-level Model/Effort menu: models stay provider-grouped, while the selected exact model supplies its adapter-owned effort names and default. The menu renders model names, disclosed input capability labels, and effort names; catalog descriptions remain available to other consumers. `/model` applies the selected model's default effort, and the composer can then choose any advertised effort.

The menu identifies each option by the provider and model as a pair. Failed provider rows show the error and cannot be selected. Each model row shows the capability the catalog disclosed: `Supports images` or `Text only`; an omitted modality declaration remains unlabelled rather than guessed. If the Host refuses a text-only target because the session contains images, both entries show an actionable localized message that names the target and explains that a new text-only conversation is required to change modality; the current selection and image history remain unchanged.

The Host-reported provider/model/reasoning `ModelSelection` is the single selection fact, but it is echoed only when the exact provider/model pair remains in the advertised groups; an absent catalog row leaves the routable selection intact while the trigger prompts `Select model`, no stale row is synthesized, and no Effort row is shown until the user picks an advertised model. The directory keeps a selection `pending` until it settles or the connection resets. Refreshing the catalog during a write preserves its busy state and cannot clear a subsequent rejection. Both entries share one outstanding write. A connection reset discards the old projection and loads the selection restored by the Host. Provider-local metadata failures list inline while usable groups stay selectable, and selection failures retain the prior selection and directory.

On `deepseek-official` and `deepseek-account`, the picker offers `off` only when the model declares it as the default. A session already set to `off` keeps that value and its label. Other providers show every effort reported by the model.

A failed HTTP delivery or response decode ends the current loading or selection indicator. The composer picker uses the active interface language for catalog-load failures and unconfirmed selections, including failures after the user switches languages. A failed initial directory read follows the bounded mount retry schedule. Selection writes are never retried automatically: the Host may have committed a choice before its response was lost, so reopening the picker reads the actual selection. Known catalog data stays visible, and a late failure after a newer operation, reset, or scope disposal cannot replace the current state.

When the Host reports that no adapter serves the session's route (`session.models.routable`), this plugin raises a composer block through `ctx.conversation.blocks` and the input goes inert with this plugin's own copy; recovering clears it without a reload. It follows `routable` and nothing else: a `null` — before the first load, or after one failed — never blocks, or a slow Host would lock a working composer, and catalog membership never blocks either, because a route serving a model it stopped advertising is missing from the groups yet perfectly usable. The trigger's own `Select model` fallback still covers that case, which is display, not a gate.

Directories are per-session, resolved lazily through `ctx.modelDirectories.directoryFor(sessionId)`, and release their subscriptions and composer block when either the Session scope or the model-selection plugin unloads. Unloading cancels catalog reads. A model selection already submitted to the Host can still receive its acknowledgement. Addressed subagent sessions expose neither entry, and their directory rejects loads, selections, and reconnect refreshes, because ordinary Agent-bound model RPCs would activate persisted child history outside the direct-parent continuation path.

Every resident directory refetches directly on forwarded `llm/adapters-updated` and `settings/document-updated` owner events. Provider topology, provider catalogs, and the default selection therefore converge without the Host or client runtime deriving a separate model-change alias. On compact viewports the composer opens its shared Session Settings sheet at the model section; its reasoning section uses the same directory. Compositions without that sheet retain the standalone phone menu and its back row. The narrow composer keeps an icon-only model trigger beside its neighboring controls, with a 44px touch target on compact screens and coarse pointers; its accessible name and title retain the full selection. In Session Settings the arrow keys highlight search results, Enter selects the highlighted model, and Tab moves through the controls, including that result. Rejected model and effort changes show a localized toast.

Desktop popups render under the document body, align above the trigger, and stay inside the viewport when the page scrolls, resizes, or changes panes. Arrow keys enter at the first or last row and wrap. A drilled pane focuses its selected value, falling back to the first available row or the trigger. Tab activates the focused row; Shift+Tab and Escape return to the parent pane before closing and restoring trigger focus. Retry controls and a closed menu retain native Tab traversal. While a selection from either entry is pending, the trigger shows a spinner in place of its chevron and each row carrying the submitted value shows one in place of its check; a rejected selection leaves the menu open and keeps the prior selection. A selection acknowledgment can close only the popup that submitted it. Losing availability or locking the control closes the popup without reviving it on recovery. When no model row is available, Tab reaches Retry if shown and otherwise continues through the page.

Compact and touch toolbars show the model glyph. Its accessible name and title identify the selected model.

The `/client` exports are the plugin body (`apply`/`inject`), `ModelDirectoryResolver`, `ModelDirectory` with its state fields, and the seat's injected face type.

The model picker uses the shared multilingual search index. Filtering changes the visible choices without changing the saved model or provider.

## Summary

The Web GUI lets users switch the model and reasoning effort for an existing session through either the `/model` popup or the composer's model control. Both surfaces present the same provider-grouped choices, and the selected model determines the available effort names and default. A complete selection applies to the next request; a running step keeps the model and effort it started with. If no adapter can serve the session's route, the composer remains disabled until routing becomes available.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

Each directory reads, selects and observes models through its Session’s Runtime connection. A model or settings change and a reconnect refresh only directories on that Runtime. Missing alternate transports fail explicitly instead of reading the bootstrap catalog.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `session.selectModel` selection both entries submit: the Host snapshots the complete `ModelSelection` at the next prompt-assembly boundary and owns the model-visible effect, while a running step keeps its assembled selection.

#### KV Cache effect

Switching the route can reduce or invalidate provider-side cache reuse for subsequent requests; the prompt prefix itself is untouched.

## Known Limitations and Deferred Work

- **No create-time or addressed-subagent selection** — both entries require an existing ordinary session's Agent; there is no draft-phase model choice to fold into session creation, and subagent continuation deliberately exposes no independent model-selection contract.
- **Directory names are presentation-only** — selection and persistence use provider/model/effort ids; a provider whose catalog or exact-model metadata lookup fails lists as an unselectable failure row until reload.
- **No arbitrary effort input** — the composer offers only the exact model's adapter-advertised levels; an adapter without reasoning metadata leaves the Effort row absent.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
