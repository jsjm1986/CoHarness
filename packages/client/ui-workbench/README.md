---
description: "Cordis multi-session Workspace workbench UI"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-workbench

English | [中文](README.zh.md)

The Cordis browser plugin that presents up to four existing Workspace Sessions as one multi-pane conversation workbench. It owns the Workspace/session chooser and controls for pane selection, ordering, ratios, and mode switching; it consumes the `conversationViewport` capability and contributes toolbar, empty-state, and pane-header entries through ui-conversation's declared slots, plus a sidebar panel through ui-workspace's `sidebar.workspaces.workbench` hole.

On a multi-computer entry, All spaces searches the personal and project conversations already loaded in this tab. Choose a computer’s personal Runtime or a project to search its authorized pages. Unread locations stay idle, and a permission refresh removes previously displayed results until access is verified. A new pane uses the Workspace and initial history confirmed by its selected Runtime. Opening an existing conversation verifies it again. Project conversations can open while their computer resolves the project name, and each saved pane opens as soon as its own verification finishes.

The plugin never imports ConversationRoot, ChatView, InputBar, or another presentation implementation. The conversation slot owner renders each pane through an explicit SessionProvider, so every pane receives the ordinary Session standard kit, session-scoped stores, projections, and injected actions from the same object layer. Root-slot injected controls resolve the active pane at render time; a cached root injection never owns a fixed Session or runtime target. The layout menu’s open state belongs to the transient root chooser store, so movement between the Hero and Session header retains the user’s opening gesture; selection and explicit dismissal close it.

The chooser includes personal conversations from each authorized computer and project conversations under their existing membership rules. Personal history summaries are synchronized by already running Runtimes; browsing the directory does not start other Runtimes. Each personal creation captures an exact Runtime, and identical Session ids on different Runtimes remain separate. Single-computer presentation omits computer labels and keeps each entry-local Runtime choice separate.

Directory loading, failures and incomplete synchronization have distinct feedback. Waiting on an open or creation can be cancelled without cancelling Host tasks; accepted creations remain available after cancellation. The chooser renders conversations in batches while search covers all loaded authorized metadata. Legacy layouts retain unresolved references until the user confirms the original Runtime or explicitly removes only the pane reference.

## Summary

Use `dsh-client-ui-workbench` to present up to four existing Workspace sessions as one multi-pane conversation workbench, with a session chooser plus pane selection, ordering, ratio, and mode controls. Each pane renders through the ordinary conversation slot owner under an explicit session scope, so injected controls always resolve the active pane rather than a cached target.

Cross-runtime loading and creation share the current navigation intent. Selecting another pane, switching presentation or named layouts, or unloading the plugin prevents older responses from replacing the active pane. A completed Host creation remains in the catalog even when its navigation was superseded.

## Table of Contents

- [Composition](#composition)
- [View state](#view-state)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="composition"></a>
## Composition

Desktop handoff verifies the open resource still belongs to the same Runtime and Session workspace.

`apply()` waits for `conversationViewport` and registers the workbench controls through `ctx.slots.inject()`. The toolbar disables named layout actions the viewport does not support and requires a current layout for rename, duplicate and delete. The sidebar panel lists the staged panes with focus and close actions, offers Add and equalize-ratios actions bound to the same chooser store and viewport capability, exits back to single-session mode, and declares the `conversation.workbench.display` hole that ui-conversation fills with a compact display-preferences row. The provider owns a bounded Session stage set; removing this plugin releases additional history windows and leaves the ordinary current-session view available. The Gateway supplies an ACL-filtered account catalog, while each selected project runtime receives its own target-aware transport and principal assertion. In cloud Web, `workspace/resource-open` asks a preview consumer to accept an explicitly targeted file. The toolbar browses one Workspace directory at a time as a list of buttons, with native Tab, Enter, and Space navigation, and opens files in the shared right sidebar, bound to the initiating Session and runtime. The tab subscribes to resource metadata through the injected `keyedHooks.workspaceResource` source; each preview receives a plain `WorkspacePreviewResource` face — immutable `{status, value, error, accessDenied}` metadata plus bound `reload`/`revoke` callbacks — and never holds the registry. It reads version-guarded `workspaceFiles.read` pages and bounded Base64 windows for binary files.

When the local loopback Host offers desktop access, a binary fallback or a preview that exceeds the Host read limit lets the user locate the original file in the file manager. Only supported document extensions also offer to open a verified private copy in the default app. Hidden tabs keep no subscription or content reader; closing a tab releases its occurrence. Changed files require reload, transient reconnects retain content, and access denial hides it. No Session JSONL, persistence format, or Collaboration authorization semantics change.

A loaded preview keeps its last successful content during metadata reload and non-access failures. Failed metadata reload starts no content request; successful metadata reload authorizes one fresh, version-guarded read. A failed new-version read retains the change notice beside the previous content. Stream recovery and a failed HTTP request use distinct localized Reload labels without moving the document, and their complete alerts remain accessible from that action. An HTTP failure alone does not schedule a retry or claim automatic reconnection. Access denial clears the body, and hidden or closed tabs release their content. Reload stays on the resource's owning runtime. PDF and spreadsheet previews reuse their decoded read-only buffer when an authorized reread returns identical bytes, preserving their document model and canvas; changed bytes replace them. HTML reload still repackages its relative dependencies.

Markdown file links open the existing authorized file tab at the requested first line. Reopening another line of the same file updates navigation without creating a second resource. Link destinations do not change filesystem permissions.

A complete final text page keeps its content visible and disables Next, including when it exactly fills the Host line limit. Text previews leave equal space on both sides of the reading area and scroll long lines within it.

The file tab picks a preview body by extension. Markdown files (`md`, `markdown`) accumulate the same version-guarded text pages and render through `MarkdownText` without wrapping. A leading YAML frontmatter block, opened by `---` on the first line and closed by `---` or `...`, renders above the body as a key/value list through the package-local `client.frontmatter-fields.js` chunk; string values show their resolved text while other scalars, collections, and aliases keep their authored YAML, invalid YAML and non-mapping documents show the block verbatim, an empty block shows nothing, and an unterminated block remains Markdown. HTML files (`html`, `htm`) read the complete source as Base64 through `readFileBytes` in [`preview-readers.ts`](src/client/preview-readers.ts) — version-guarded `workspaceFiles.readBytes` windows bounded by the caller's complete-file limit — and `workspaceFileBytes` in [`contract/html/read-relative.ts`](src/client/contract/html/read-relative.ts) decodes it for packaging, which collects directly declared relative `.js` classic scripts, `.css` stylesheets, and recognized image files through the same authorized Session and runtime target. Dependency reads resolve inside the Session workspace with a fixed 4 MiB per-asset, 32 MiB total, and 64-asset bound enforced in [`contract/html/pack.ts`](src/client/contract/html/pack.ts); external, root-relative, module, and CSS-traversed references are never read. The packaged document runs in an opaque Blob iframe with exactly `sandbox="allow-scripts"`; replacing or unmounting the preview revokes the Blob URL. Invalid UTF-8, read failures, or exceeded limits fail the preview instead of publishing a partial package. PDF and remaining Office files keep their document bodies; other files keep text or the bounded Base64 window.

Spreadsheet files (`xlsx`, `xls`, `csv`, `tsv`) read complete authorized Base64 through the same bounded `readFileBytes` path — capped by the configured `excel.maxBytes` — and render read-only through a lazily loaded workbook viewer instead of requesting conversion. A disposable Worker parses the workbook under configured byte, cell-area, and timeout limits and preserves formulas with their cached results without recalculation; charts, images, shapes, and conditional formatting are reported as unsupported preview features. Parser limits come from the plugin `Config` (`excel.maxBytes`, `excel.maxCells`, `excel.timeoutMs`). Cell focus remains non-editable, so typing does not create uncommitted text in the grid or its accessibility tree. The formula field, sheet tabs and zoom controls have 44px touch targets. Tab controls are inset from the panel resize seam. The source version, reload, revocation, and hidden-tab lifecycle match the other file previews: late or stale reads are discarded and access denial clears content immediately. The Worker checks the combined expanded byte count of all XLSX parts before parsing the workbook. The default `excel.maxExpandedBytes` is 64 MiB.

Remaining Office files request authorized conversion through the same file tab. PDF.js renders visible pages in an owned Worker, with selectable text and missing-font notices. The notice scrolls with the pages and reserves room for its touch controls. Short previews reduce vertical padding around their header actions to leave room for reading and zooming. Hiding the reader releases its content and Worker. Returning to the same tab restores the page, position within that page, and zoom. Source changes require reload; revocation clears content immediately. Ordinary PDF reads retain the Workspace byte-window limit; converter limits govern Office inputs and outputs. See [document conversion](../../../docs/subsystems/office-kit.md) for engine and adaptation rules. Long documents scroll continuously through a window of up to 25 mounted pages. The reader retains up to twelve page bitmaps, preserving all nearby pages until they leave view and evicting the least recently viewed distant page first.

Other document views can reuse the root-scoped `document.pdf.preview` Factory with an account-bound `sourceUrl`, a scope/document/revision `documentKey`, and `maxBytes`. Each occurrence owns its bounded HTTP read, page and zoom preferences. Replacement or unmount cancels reading and rendering; failed reads offer explicit Retry without displaying the private address. Zero-byte documents show unsupported content without a request. The Factory shares the same lazy PDF renderer and zoom controls; callers retain authorization and download actions.

Opening a document or spreadsheet preview starts its selected viewer import alongside metadata loading. An Office preview also prepares one server-authorized conversion while its initial metadata is pending; the ordinary content reader adopts that result only when live metadata reports the same source version. A mismatch requires a version-pinned read. Metadata failure, read replacement, closing, or denial discards the preparation, and Reload remains version-pinned. Ordinary PDF and spreadsheet reads wait for live metadata. Viewer imports mount no content or Worker; those require successful authorized bytes admitted by metadata. Closing or revoking prevents late completion from mounting the body.

The PDF core keeps its Worker and license notices. Every embedded PDF and spreadsheet notice line is marked for preservation during minification. Version-matched CMaps, standard fonts, and image decoders remain complete in three data-only lazy chunks (`client.cmaps.js`, `client.fonts.js`, `client.wasm.js`); PDF.js requests load only the required groups through the existing module loader. When the Worker cannot instantiate a WebAssembly image decoder, it imports the matching JavaScript decoder from the same packaged group. Each document shares pending reads by group and receives fresh transferable bytes. Closing the document rejects pending resource reads immediately; a late code import cannot publish bytes or restart its Worker. Missing resources fail without external network fallbacks.

PDF, converted Office, and raster or SVG image previews share one zoom control offering **Fit width**, 25%, 50%, 100%, 150%, and 200% choices plus 25% incremental zoom across the 25%–400% fixed range. Fit width is the default and tracks pane resizing without upscaling content smaller than the pane; 100% means the PDF's 96-DPI page size or the image's intrinsic CSS-pixel size. On fine pointers the control starts hidden, slides up when the pointer enters the bottom 72 CSS pixels, and slides down after a 420 ms leave delay; hover, keyboard focus, an open menu, and an active gesture keep it visible, while touch devices and devices without hover keep a separate control row visible below the scrollport. The row reserves its own space and keeps 44-pixel targets clear of document text, including in short landscape panes. Chromium maps a macOS trackpad pinch to the same live, pointer-anchored path as Ctrl+wheel, and the settled preference stays in the tab-owned view across body remounts until the tab closes. Zooming in a PDF page margin keeps the same point on that page at the pointer’s height, even when earlier pages are represented by fixed spacers. The zoom viewport owns its own scrollport, so a fixed zoom can produce horizontal and vertical scrolling inside the preview while text and binary panes keep their existing scroller. A settled zoom redraws each visible PDF page at the device pixel ratio multiplied by the zoom, preserving the displayed bitmap until the replacement finishes; images stay on one `<img>` at their intrinsic aspect ratio, and SVG remains on the browser's vector path. Text, Markdown, HTML, and spreadsheet previews expose no zoom controls.

<a id="view-state"></a>
## View state

Pane headers use the browser entry’s shared deployment policy: computer identity appears in multi-computer mode and is hidden in single-computer mode, while each pane retains its own Runtime and Session.

Account-scoped version 2 records keep their explicit encoding version and remain outside the visible pane set until the complete catalog proves one runtime for each raw ID, including IDs whose text resembles a newer browser key. Ambiguous or inaccessible entries are removed from the restored selection; named layouts and valid panes remain. Restoration reads the owner’s current record when the catalog settles and acquires each runtime through pane adoption before choosing the saved active pane.

The conversation viewport stores mode, named layouts, Session ids, active panes, and manual ratios in one versioned `dsh.conversation.workbenches.v3.<principal>` record. The principal comes from verified Gateway identity or an explicit independent-Host declaration. Identity loss clears in-memory layouts and releases staged panes; another account cannot restore their names or selections. Session visibility is rechecked before staging. Legacy unscoped records can migrate only for the independent local operator after catalog validation; Gateway does not infer their owner. The same original Host ID can occupy separate panes in different runtimes. An identical runtime-qualified key focuses its existing pane; a fifth id is refused without replacing an existing pane.

Desktop keeps equal or ratio-adjusted columns in one full-height row, with a 280px minimum pane width and horizontal overflow inside the workbench. Separators support pointer, touch, and arrow-key resizing; each pane can be maximized or moved through its menu. The toolbar lets users select an existing conversation or create one in an explicitly chosen Workspace, reports failures, and requires an explicit replacement when the pane limit is reached. Users can return to the existing single-session mode. Narrow viewports render one active pane at a time while the other staged Session objects continue receiving their normal runtime updates. Closing a pane removes it from the workbench and never stops its Session.

Each pane uses one continuous conversation surface. Desktop presents a single identity row per pane and the selected Session’s title, view tabs, lineage navigation, preset metadata, and plugin controls in the shared Workbench toolbar. Short landscape toolbars omit repeated current-Session identity, whose complete title and location remain in the pane menu, and place view and layout actions on one row when space permits. Lineage and contributed tools remain available. Each header remains under its original Session provider, so focus changes hide its controls without changing their Session or callbacks. Pane actions appear for the selected pane, on header hover, or during keyboard focus. Touch and compact layouts keep More and Close visible beside identity and status; More includes collapse, maximize, and the complete title and location. Tabbed panes use their tab as the title and retain the inline Session tools. Narrow toolbars reserve space for capacity and actions; Add conversation keeps a labeled touch target when its text cannot fit. Empty outlets reserve no height, and populated controls wrap without clipping floating menus.

The conversation chooser excludes archived roots and inactive blank drafts. Personal rows use the same `workspace.list.archivedSessionIds` snapshot as the sidebar; project rows exclude archive-index entries, and opening a target rechecks its live Workspace archive set. An account catalog response is authoritative and is never supplemented with excluded local rows.

The catalog’s `personalComplete` flag distinguishes a verified personal directory from a temporarily unavailable one. Incomplete personal results preserve saved personal metadata without requesting the missing runtime; project membership rows remain authoritative. Legacy raw-ID migration waits for completeness across all possible owners. Layout edits and conversation creation from that layout remain disabled with an explanation and an explicit directory retry; ordinary single-conversation use and Workspace startup remain available. A failed account catalog never proves absence; only an explicitly independent Host may restore from its local directory. If the read fails before the Host handshake, restoration rechecks that decision when the description arrives.

An authorized catalog entry remains in the saved layout when its runtime is manually stopped or temporarily unreachable. An unloaded pane shows that state without conversation content; background restoration never requests an explicit start. The existing workspace start action and catalog refresh can restore it. Explicit authorization denial or a confirmed missing Session removes the pane, and account changes clear the active view.

Empty project choices retain their fixed computer from the authorized directory. The chooser shows that name only when the deployment exposes computer information, and first-conversation creation keeps the same project and computer target.

<a id="model-experience"></a>
## Model Experience

None, as browser-only pane controls register nothing model-facing; the existing conversation submission path owns all model-visible content.

#### KV Cache effect

None; the package never assembles or sends provider requests.

## Known Limitations and Deferred Work

- The workbench is limited to four root Sessions and does not yet expose nested split trees or cross-session context sharing.
- The catalog is metadata-only and loads conversation history lazily when a pane is selected; it does not preload every project runtime.
- The browser-local view state is not synchronized between devices or browser profiles.
- File tabs provide bounded text, Markdown, HTML, and image previews, with a Base64 fallback for other binary files. HTML packaging covers only directly declared relative classic scripts, stylesheets, and image `src` references; `srcset`, module imports, CSS `url()`/`@import`, and runtime `fetch` do not read Workspace files. Spreadsheet previews are read-only and omit workbook features the parser cannot preserve, such as charts, images, shapes, and conditional formatting; `doc`, `docx`, `ppt`, and `pptx` still rely on the conversion path. An editor and uploads through the tab are not implemented.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
