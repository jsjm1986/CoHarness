---
description: "Input trigger pipeline: '/' and '@' detection, candidate menu, pick routing to registered sources"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-input-trigger

English | [中文](README.zh.md)

Input trigger pipeline plugin: `/` and `@` detection under the caret (word-boundary + guard-tier rules), the grouped candidate menu, and pick routing to registered sources. `ctx.inputTriggers` owns the source roster and resolves one `InputTriggerController` per session scope (`sessionOf`); the conversation wiring layer drives `track`/`arbitrate`/`onSpace`/`adjudicate` on the controller. The same controller exposes `toggleSource` for a chrome launcher to open exactly one registered source over a synthetic selection span; the resulting candidates still use the ordinary menu, keyboard arbitration, pick callback, and scoped input mutations. Sources receive a `ClientSessionContext` projection per call — sessions are always agent-backed, so the projection is the session identity alone. A source is warmed in every session controller it can reach: the roster present at scope birth warms during controller construction, and a source registered later is warmed into every live controller by the registration itself. Sources whose `lexicon` roll changes after warm implement `subscribeLexicon(session, listener)`; the controller re-polls on each notification and publishes the aggregation through its `lexicon` snapshot store. The pipeline is command-agnostic: space/enter adjudication polls the optional `matchSpace`/`matchEnter` hooks in registration order and the first non-undefined answer wins. Enter adjudication also carries a `SubmitEnvelope` (the composer's image-attachment count) so a source can refuse a submission it cannot consume whole; a `CommandClaim` declares `images: true` when its command accepts composer images, and its `submit` then receives the serialized payloads as a third argument. The first candidate request for each menu carries `opening: true`, even when the query already contains text. Filtering and lexicon notifications keep the current menu open.

Layering: `src/core/` is the pure core — `detectTrigger`, `menuReduce`/`seedGroups`/`MENU_CLOSED`, `exactMatch`, zero React/DOM/cordis; `src/client/service.ts` is the shell wiring the core to the menu snapshot store, the per-hit candidate fetch (generation-gated, `AbortSignal`-superseded, failed sources drop silently with a console record), and the three pick paths. `ReferenceInsert.appearance` optionally identifies a `session`, `file`, or `folder` display without changing its serialized `ref`; the consuming composer owns the glyph and color. `src/types.ts` and the two `contract.ts` files are the frozen cross-package contract; changes require main-thread arbitration.

While a candidate refresh is pending, the menu keeps any stale highlight from being submitted: Enter and Tab are consumed until the highlighted group settles. Tab settles the highlighted completion — a `drill` row descends, an ordinary row picks — and passes untouched only without a highlight, preserving native focus traversal. Escape and Shift+Tab leave the menu without settling. A dismissal sticks to its hit: Escape, Shift+Tab, a pointer dismissal, and a settling pick each record the token identity, so restoring the caret cannot reopen a closed menu; a new query or another token re-arms it.

Sources may publish a synchronous breadcrumb header. A directory candidate can be settled as an atomic folder reference with Enter/click, or explicitly drilled with Tab, the chevron, or a breadcrumb; drill replaces the token text and re-tracks the menu at the new directory without losing the source-owned header.

Touch input keeps candidate rows, folder chevrons, and breadcrumbs at least 44 CSS pixels tall, including wide landscape viewports. Folder chevrons and breadcrumbs also retain a 44-pixel minimum width. Keyboard shortcut hints stay hidden for coarse pointers, including on highlighted rows; the folder chevron remains available.

Compact candidate rows show the full title above any alias and source description. Long titles wrap while source descriptions occupy a separate secondary line; folder browsing retains its independent touch target.

In short landscape windows, the menu uses a fixed sheet above the bottom safe area so the conversation scrollport cannot clip its breadcrumbs or candidates. Typing, pointer selection, and outside dismissal keep the same behavior.

MenuView renders the menu store into the `conversation.input.overlay` slot (list kind, session scope) and renders null while closed. Typed triggers seed every source registered for that trigger; a programmatic launcher seeds only its requested source and publishes the source name through the controller's `launcher` snapshot store until the menu closes or typed tracking resumes. Groups sort by the optional `InputTriggerSource.order` (lower first, default 0, ties keep registration order) under title rows localized through the `inputTriggers.menu` locale namespace (an unknown source shows its raw name). `showGroupTitle: false` suppresses that row through pending and ready states, while a ready group whose candidates declare sections uses those section rows in place of the source title. The list height clamps to the space above the composer, and a pointer down outside both the menu and the surrounding composer card dismisses it. On compact viewports the menu becomes a fixed phone sheet using the shared `--dsw-mobile-sheet-*` geometry; focus remains in the textarea and the same mousedown pick and dismissal rules apply. The slot is owned by ui-conversation's composer entry (anchor, children declaration, lifecycle); its SlotMap type merge lives in this package's `src/client/slots.ts` because the dependency direction (ui-conversation → ui-input-trigger) admits no reverse type import. Combobox pattern: focus stays in the textarea, rows pick on mousedown, the highlight rides `aria-activedescendant`. Only a primary mouse press selects an option or navigates the breadcrumb and directory controls. Slash detection treats Unicode letters and numbers outside the basic multilingual plane as word characters. A failed source drops out for that query. Refining the query retries it while keeping the other groups visible.

The `/client` exports are the plugin body (`apply`/`inject`), `InputTriggerService`, `MenuViewInjected`, and the contract types. MenuView itself is internal — the slot registration closes over it.

## Summary

When users type `/` or `@` at the caret in the Web GUI, this package opens a grouped menu for slash commands, file references, and session references. It supports keyboard and pointer selection, including drill-down choices and launchers that open a single candidate group over the current selection. A pick either invokes a command flow or inserts a reference for the consuming input surface to handle. The package affects browser presentation only; it does not assemble or send model requests.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

None, as the trigger pipeline is browser presentation only — picks produce command claims and reference inserts whose model-visible consequences are owned by the consuming host and input-machine packages.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Global source layer only** — session-scope source registration (per-session shadowing, ScopedLayers-alike) is designed but not enabled; the ledger tracks the trigger condition (a real per-session source need).
- **Extension icons are display-only** — built-in `file`, `folder`, and `session` values use shared glyphs; sources may also provide a shared icon component, while arbitrary strings remain text-compatible.
- **Overlay SlotMap merge home is split from slot ownership** — the sole `conversation.input.overlay` merge lives here, while ui-conversation owns its anchor, children declaration, and lifecycle because the dependency direction is ui-conversation → ui-input-trigger.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
