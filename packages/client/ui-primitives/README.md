---
description: "Pure React atoms for the dsh web UI: controls, icons, markdown, and JSON inspectors (zero cordis)"
kind: "package-library"
---

# @deepseek-ai/dsh-client-ui-primitives

English | [中文](README.zh.md)

Pure React atoms (zero cordis): StateDot, DisclosureRow, ic_ds_* icons, Button/Pill/Menu/Modal/Input/Switch, the `ConnectionIndicator` recovery control, the `MobileSheetBackdrop` phone-sheet dismissal surface, the Toast transient banner, the OnboardingSurface first-run takeover (body-portaled mask + opaque stage that holds `#root` inert for exactly its own lifetime), the markdown family (MarkdownText/JsonBlock), the shared `ImageLightbox` image modal, the `PathLabel` single-line file path (subdued directories, a primary filename, the complete path on hover; fitting text aligns left while overflow clips and fades at the left edge to preserve the filename suffix, re-measured on path and size changes), the `InlineEditor` autofocused multi-line draft editor (grows with its text and width up to six lines, then scrolls; Enter saves, Shift+Enter breaks the line, Enter during IME composition does nothing, Escape cancels), the read-only JsonTree inspector, the `useMediaQuery` viewport hook for portal presenters, the `useAnchoredMaxHeight` hook that clamps a bottom-anchored overlay to the viewport space above its anchor (re-measured on resize, scroll, and a caller-supplied dependency), the `useAnchoredPosition` hook that holds a fixed-position floating panel under its anchor (measure, offset, clamp inside the viewport margin, re-placed on capture-phase scroll, window resize, and the panel's own size changes), and `useDismissOnOutsidePointer` with an optional portaled-panel ref. Code and Read blocks defer syntax highlighting until they enter the viewport, then keep the grammar active for the rest of that mount. Streaming code blocks tokenize only the newly completed lines and retain bounded React line groups; settling an unchanged fence reuses the streamed tree. The `CommandText` selectable single-line command or argument text keeps its line verbatim and scrolls horizontally, entering the Tab order as a named group from its localized `label` only while it overflows. TerminalBlock, DiffBlock, ReadBlock, SearchBlock, and WebBlock complete the atom set. `rankByName` is the `/` menu's shared candidate ranker for the command and skill sources: the query must be a case-insensitive ordered subsequence of the name; prefix hits rank first, then alignment score, then source order ([ranking decision](../../../.agents/notes/implemented/feature/2026-08-04-web-slash-command-fuzzy-discovery.md)). `projectUserText` projects sent user text into inline plain runs and reference chips for the message bubble and the command-input echo: `@` tokens decorate by session-label, file, or folder shape, while a `/name` token decorates only when the caller supplies the names the step resolved, and slash chips render in the code face at the consumer's size, and the `SecretText` credential-masked run with a per-value reveal control that `projectUserText` emits for recognized keys, tokens, and address passwords (masking never alters the logged text). `formatCompactTokens` formats narrow token counts with K and M suffixes or caller-provided localized units.

`Button` separates emphasis from size. The `soft` variant gives routine toolbar entries a neutral fill and primary text, with themed hover and pressed fills. `size="toolbar"` uses the shared 32px height, 13/20 typography, 6px icon gap, 12px horizontal padding, and 8px control radius; coarse pointers and compact layouts retain 44px targets with 14/22 typography. `primary` remains the stronger confirmation or submission treatment. Existing `md` and `sm` sizes retain their geometry.

`Menu` primary lists use their anchor placement on desktop. An optional `header` stays above the scrolling item viewport and an optional `footer` stays pinned below it; `listClassName` lets a consumer set list-level geometry such as a product-specific height cap. Below 768px, menus become safe-area phone sheets using `--dsw-mobile-sheet-*`, with a shared scrim and drag affordance; scrollable menus keep their header and footer outside the item scrollport, their rows remain selectable menu items, and outside-dismiss plus Escape behavior stay the same. `Modal` uses the same sheet presentation and keeps keyboard focus inside its dialog while it is open. Portal presenters should use `useMediaQuery('(max-width: 767px)')` when their information hierarchy needs a mobile-only branch; in-frame components should continue to use the shell's `data-viewport` stamp. The shared modal focus loop includes inline menu content and yields traversal only to menus portaled outside the dialog. Menus and trigger-owned popovers dismiss when an owning region becomes hidden, including keyboard-driven pane changes; dismissal leaves focus on the new target. An open menu yields when a foreground modal takes focus and never restores focus behind that modal.

## Summary

Use `dsh-client-ui-primitives` to build web-client controls and render agent output with shared React UI. It includes standard controls, icons, anchored overlays, and renderers for Markdown with TeX, terminal output, file reads, diffs, search, web retrieval, and JSON. The renderers handle untrusted model output by dropping raw HTML, restricting links, and parsing ANSI escape sequences. The components import no Cordis runtime; callers supply localized labels, and theme-facing colors use `--dsw-*` design tokens.

## Table of Contents

- [Controls and dialogs](#controls-and-dialogs)
- [Hover cards](#hover-cards)
- [Toast](#toast)
- [Markdown rendering](#markdown-rendering)
- [Terminal output](#terminal-output)
- [Read rendering](#read-rendering)
- [Diff rendering](#diff-rendering)
- [Search results](#search-results)
- [Web retrieval](#web-retrieval)
- [JSON inspection](#json-inspection)
- [Compatibility](#compatibility)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="controls-and-dialogs"></a>
## Controls and dialogs

`DisclosureRow` keeps nested actions independent of expansion and names its icon-only disclosure. Its coarse-pointer targets retain 44 pixels at tablet and landscape widths as well as compact layouts. `InlineEditor` leaves Enter and Escape to the input method during composition; `SegmentedControl` also ignores composition and modified navigation keys.

`Input` and both `SegmentedTabs` variants keep at least 44px touch targets on coarse pointers and compact viewports. Input text uses 16px to avoid automatic phone zoom, and its focus outline remains visible in forced-colors mode. Enabled inputs retain a visible border in both themes; disabled inputs use the subdued separator color. Placeholders use the secondary text color at full opacity in both themes, preserving readable instructions across browser defaults. Menu shortcut hints and code-language labels use the same readable text color.

Interactive pills, connection recovery, code-card actions, and block expand controls also retain 44px touch targets on wide touch screens. Forced colors preserve selected pills, code-card edges, recovery controls and credential-mask characters. Inline credential reveal controls retain the surrounding text layout.

`Menu` keeps 44px rows on coarse pointers in its default, dense and compact variants; density only changes their typography and spacing.

`MenuSurface` uses an opaque theme background in Web browsers so underlying content cannot interfere with menu text. Native macOS windows retain their translucent material and separate backing; forced colors use the system canvas and border colors.

Success, warning, and danger tags use the primary text color over their status tint. Connection recovery labels use the same readable foreground while their icons and backgrounds retain the state colors.

`Switch` distinguishes its off state with a secondary-label-colored track edge and thumb. Thumb position also identifies the state; disabled controls retain their native disabled behavior and reduced opacity. Forced colors use system borders and thumb colors.

`Modal` and `ImageLightbox` include their padding inside the shared visual-viewport height so phone keyboards do not cover their bottom edge. Default Modal titles and close controls stay above the scrolling description and body; `contentClassName` styles that body scrollport, and the footer stays below it. Titles and descriptions wrap unbroken text. Short viewports reduce spacing; when the layer's inner visible height is at most 200px, the whole card scrolls so fixed controls cannot squeeze the body away. `headless` callers retain their own layout and scroll ownership. Initial focus inside `Modal` uses `data-modal-autofocus`; React `autoFocus` would replace the invoking control before return focus is captured. `ImageLightbox` retains its original focus owner for the entire mount, including when its close callback changes.

`pinShortChrome` keeps the header and footer of reading and review dialogs outside the scrollport at visible heights of 180–320px. At lower heights the whole card scrolls.

`useModalLayer` isolates sibling subtrees outside the dialog's ancestor path and shares nested keyboard ownership between `Modal` and `ImageLightbox`. Background controls leave keyboard and assistive-technology navigation; foreground menus keep their own traversal. Closing a lower dialog first preserves isolation and transfers return focus to the surviving original invoker. Forced colors provide visible system-color edges for menus, switches, segmented selection, and editor/Markdown focus; mobile inline editors are at least 44px tall with 16px text.

`RiskConfirmation` uses `Modal.overlayClassName` to place phone confirmations above their owning Session settings sheet and backdrop. Cancelling restores focus to the sheet's invoking option.

<a id="hover-cards"></a>
## Hover cards

`Tooltip` stays readable while its anchor has keyboard focus or the pointer is over either the anchor or its bubble. Pointer-leave grace permits crossing the anchor gap. Escape dismisses ordinary and informational tooltips without moving focus; composition keys remain with the input method. Action tooltips stay suppressed on hoverless touch input, while `openOnClick` allows informational tips to be pinned by a tap.

`HoverCard` keeps its portaled preview reachable across the anchor gap with a pointer-leave grace. A consumer may also pass `copyText`: the card then exposes button semantics for pointer and keyboard activation, includes that value after the `copyLabel` prefix in its accessible name, writes the exact value through the package clipboard helper, and temporarily replaces its content with `copiedLabel` only after the host accepts the write. A non-collapsed text selection intersecting the card suppresses pointer-click activation, while success feedback retains the original card height and clears when the card closes or after one second. Escape dismisses an open card. With `keyboardAnchor`, a focusable anchor opens its copy card on keyboard focus, Tab enters it before continuing through the page, and Escape from the card restores focus to the anchor. `copyLabel` and `copiedLabel` are label props because this zero-cordis atom cannot read the application locale; omitting `copyText` preserves the read/select-only card. Historical rationale: [the archived hover-card copy note](../../../.agents/notes/archived/feature/2026-07-31-hover-card-click-copy.md).

<a id="toast"></a>
## Toast

`Toast` is the transient top banner: it slides in, holds at full opacity for three seconds, fades over one second, then calls `onDone` so the owner can unmount it. Successful messages use polite `role="status"`; other messages use `role="alert"`, with an optional leading icon slot and takes its copy as a required prop (zero-cordis: the owner localizes). It body-portals with `pointer-events: none`, sits 120px from the viewport top, and centers horizontally over the optional `anchor` element (re-measured on window resizes) — the composer passes its card so the banner centers over the chat column rather than the whole window — falling back to the viewport center without one. Re-showing the same message requires a remount — owners key the element by a per-show sequence so an identical repeated message restarts the hold-and-fade cycle instead of silently reusing the faded banner. Under `prefers-reduced-motion: reduce` the slide-in is dropped and only the delayed fade remains. It layers above the ui-attachment image lightbox so a failure reported during a preview stays readable.

Inline actions use the banner's inverted text color and a persistent underline; hovering strengthens the underline without reducing text opacity.

<a id="markdown-rendering"></a>
## Markdown rendering

`MarkdownText` renders GFM and `$…$`, `$$…$$`, `\(…\)`, and `\[…\]` TeX math from untrusted assistant output through React elements, with math typeset by KaTeX and trusted commands disabled; block-level same-line `$$…$$` is display math, including `\tag{}`. A narrow micromark extension lets asterisk strong emphasis ending in punctuation close before adjacent CJK text, where prose normally omits the whitespace CommonMark requires; single-asterisk emphasis, non-CJK adjacency, escapes, code, and math retain upstream parsing. It omits raw HTML, keeps unsupported links inert and gives HTTP(S) links safe external-link attributes, and renders absolute HTTP(S) images without a referrer. When the owner passes a `pathImages` vocabulary, image destinations that decode to local media paths rewrite to displayable URLs on settled renders only (the same streaming gate as file mentions); without a vocabulary, or when the vocabulary declines a destination, local paths, `file:` URLs, and unsupported schemes retain their alt text. A load or decode failure replaces the image with its authored alt text, or the original destination when alt is empty; `fileImages` additionally supplies a localized failure prefix, and a changed source gets a fresh image instance. Inline code whose complete value is an absolute HTTP(S) URL keeps its code styling and gains the same safe external anchor; commands, partial URLs, other schemes, and fenced code remain inert. An optional `fileMentions` resolver lets the owning view link inline code that names a real file: the token keeps code styling and gains a button wired to the resolved opener, with the resolver's accessible label and full-path `title`. The renderer never guesses at what looks like a path — an unresolved token stays inert, mentions apply to settled renders only (the streaming cache must not bake in handlers that could go stale), and a token inside an anchor stays inert because a button cannot nest there. Streaming Markdown caches all but the last two blocks. A top-level code fence beginning in column one can extend its literal text and source range as chunks arrive. GFM resolves possible closing delimiters and text replacements ([mechanism and DOM-parity contract](../../../.agents/notes/implemented/architecture/2026-08-06-web-markdown-incremental-ast-renderer.md)). `MessageText` remains the literal-text primitive for user-authored content. `extractMarkdownPlainText` removes Markdown presentation markup for compact labels while preserving raw HTML as literal text. Element spacing, responsive images, tables, links, and inline code use the same `--dsw-alias-markdown-*` / `--dsw-font-markdown-*` tokens as deepsuite `@deepseek/md`. Fenced blocks render through `CodeBlock` (language banner, copy control, shiki for the registered grammars). On compact viewports, the code, read, search, terminal, diff, web, and JSON cards use a single dense chrome row or inset while copy and disclosure controls retain their 44px touch target; long content remains internally scrollable and empty fenced bodies do not reserve a blank code gutter. TeX source remains readable while the math renderer loads or when loading fails.

The left and right arrow keys scroll a focused wide table. MathML supplies the accessible expression while TeX annotations preserve the formula source as hidden metadata.

`MarkdownDelegateProvider` supplies owner callbacks for ordinary HTTP(S) activation and settled file links. Modified web-link activation retains native navigation. Local destinations decode percent escapes and optional `#L24` or `#L24-L30` fragments; unsupported schemes, malformed line ranges, and network-share paths do not become local-file actions. The file callback owns authorization and rendering; without it, file destinations remain plain text. Cached streaming web links observe the current delegate rather than retaining a previous Session callback. `ImageLightbox` is the shared original-image modal with focus restoration and Escape dismissal. Standalone Markdown image buttons reserve at least 24px per dimension, or 44px for coarse pointers, while keeping small images at their intrinsic size; the lightbox close control also remains 44px for coarse pointers at wide viewport sizes. `HoverCard.inline` keeps a file link in the text flow and uses the shared menu material, keyboard-visible focus, and placement above or below the anchor without covering it; Escape closes an open thumbnail even when focus is elsewhere. `fileImages` supplies a decoded-path resolver and complete image labels: settled image links to supported image files gain hover previews, and standalone local images gain a lightbox activation control. Image-only anchors retain their single navigation target. The parser recovers only complete, unescaped, standalone local image references with bare spaces and an unambiguous supported image suffix; code and ambiguous destinations remain literal.

`MarkdownText` also accepts `variant="compact"` for secondary text such as reasoning. It keeps the same complete, sanitized Markdown and incremental parser, with tighter heading, list, code and table spacing. Code banners stay in normal flow so they cannot cover a containing disclosure’s sticky collapse control.

`CodeBlock.toolbarLabels` enables the shared code-card header and spacing. `ReadBlock` and `DiffBlock` use the same header: secondary-colored language text, copy and wrap icons, and hover or keyboard-focus tooltips. Missing or unsupported languages use the owner’s localized code-block title; mixed-language diffs use that title too. Code cards share typography and content insets. Read gutters fit the largest returned line number, and diff fills cover the full scrollable row; the diff expand button keeps the width of its label. The wrap toggle keeps a fixed accessible name and exposes its state through `aria-pressed`; its tooltip describes the next action. Wrapping is local to each mounted card and never changes copied text; code fences start wrapped, while reads and diffs preserve source columns until wrapping is enabled. Compact Markdown omits this toolbar. With `toolbarLabels`, source previews can pass `wrap` to follow their owner’s preference and show only the language and copy icon; owner CSS retains the source layout.

The plain `CodeBlock` copy button also keeps a 44px touch target on coarse pointers; its banner grows with the control and text.

<a id="terminal-output"></a>
## Terminal output

`TerminalBlock` renders a shell command as a terminal surface: one prompt row per line of the command (the shortened `cwd` label on the first row only, since the view knows one working directory and a `cd` moves later lines elsewhere, then that line), the command's output, a status pill for a non-zero exit code or a terminating signal, and a copy control that writes the raw `output` prop. A run-state `StateDot` marks the call once, on the first row, out of flow in a gutter the card reserves as its own left padding, so the dot sits inside the card box yet left of the prompt text. It reaches three of `StateDot`'s states — the chase while `running`, red for the same exit status that renders the pill, green otherwise — so a card states whether its command is still running rather than leaving that to be inferred from the presence of output; it carries one visually hidden text label because `StateDot` is `aria-hidden`. One dot regardless of line count is deliberate: the exit status is the whole call's, so a dot per line would claim a per-line outcome the view does not carry. Each command line renders through `CommandText`: `white-space: pre` with horizontal scrolling, so repeated spaces, tabs, and an indented continuation stay verbatim and selectable, and the line enters the Tab order as a named group carrying the localized `commandLine(line)` label only while it overflows — fitting text adds no Tab stop, and size, text, and font changes re-measure overflow without losing the scroll position. Left and Right Arrow scroll a focused command line. A host that wraps commands instead of scrolling rebinds `--dsl-terminal-command-whitespace` to `pre-wrap`. ANSI escape sequences are parsed with `anser` (bundled into this package's browser artifact) into React spans; cursor movements replay into a per-line column buffer before inert controls are stripped, since carriage return and backspace only MOVE the cursor: `100%` + CR + `OK` alone shows `OK0%`, while the `\x1b[K` a spinner writes with its redraw erases the tail so `100%\r\x1b[KOK` shows `OK`. Erase-in-line is honored in all three parameter forms, the cursor advances by terminal columns (8-column tab stops, two for emoji and CJK, none for a combining mark), and SGR state is normalized per cell as a terminal stores it, threading across lines and closing at the state the line ended in; basic-16 foreground colors map onto `--dsw-*` tokens, while 256-palette and truecolor values pass through as literal rgb. Output keeps `white-space: pre` with horizontal scrolling, so column-aligned output holds its alignment instead of soft-wrapping, and collapses to a head slice plus a tail slice past `maxLines` (default 16) behind an expand button. Rationale: [the web terminal card note](../../../.agents/notes/implemented/feature/2026-07-28-web-terminal-card.md).

`running` keeps any received output visible while retaining the running indicator; an empty running command shows only its prompt. Copy becomes available after settlement. An explicit `exitCode: null` displays the localized no-exit-code status and never indicates success; a signal takes precedence. The omitted exit-code case retains its existing presentation.

Copy and output-expansion controls retain a 44-pixel touch target on coarse pointers at every viewport width, including landscape and tablet layouts.

<a id="read-rendering"></a>
## Read rendering

`ReadBlock` renders a returned file window as a line-numbered, syntax-highlighted code surface: a bold path (or presenter-supplied title) banner with a copy control, then the content lines with their file line numbers in a gutter (a windowed read keeps the file's own numbering, so a read past an offset starts above 1). A `totalLines` exceeding the window count draws a `showing N of M` note, and the body collapses to a head slice plus a tail slice past `maxLines` (default 16, the TerminalBlock split arithmetic) behind an expand button. Collapsed row preparation visits only the visible head and tail; expansion and copying use the complete returned window. Highlighting runs through the same shiki path as `CodeBlock`, is deferred until the block first enters the viewport, and retains grammar context across collapsed lines. Rationale: [the web read card note](../../../.agents/notes/implemented/feature/2026-07-30-web-read-card.md).

<a id="diff-rendering"></a>
## Diff rendering

`DiffBlock` renders file changes with neutral shared context and separate removed (`- `, error token) and added (`+ `, success token) rows. Its bounded comparison keeps three context lines around each change; when the 256-edit budget is exceeded, it displays the complete old and new fragments as a replacement. The `└ +A -R · N file(s)` footer counts the displayed additions and removals independently of collapse state. A create (`oldText: null`) has no removed side. Each file has a bold path header, and `⋯` separates further hunks of the same file. Lines retain indentation with horizontal scrolling; past `maxLines` (default 16), the body shows head and tail slices with an expand control. Copy includes the complete prefixed diff with neutral context and path headers. Geometry and clipboard placement follow [the web diff card note](../../../.agents/notes/implemented/feature/2026-07-30-web-diff-card.md); the [bounded comparison and terminal status note](../../../.agents/notes/implemented/bug-fix/2026-09-22-bounded-diff-and-terminal-state.md) records the comparison and status decisions.

`diffTotals` supplies collapsed summaries with the same bounded comparison and line-terminator rule as the expanded card.

<a id="search-results"></a>
## Search results

`SearchBlock` renders a completed search, one component for both kinds (discriminated by `kind`). A `matches` (grep) shows each file as a bold path header with its `lineNumber: line` rows, the per-file group collapsible; a `paths` (glob) shows a flat path list. Both flatten to one row list the height cap slices head/tail over (default 16, the TerminalBlock split arithmetic), and neither soft-wraps — a long match line or path scrolls horizontally instead of folding. The banner summary folds the pre-cap total in when the tool capped the result (`显示 X / 共 N 处匹配 · K 个文件` for grep, `显示 X / 共 N 个路径` for glob), so the card never presents a capped result as complete; a copy control writes the whole structured result regardless of the cap or which groups are collapsed. Geometry mirrors CodeBlock/TerminalBlock. Rationale: [the web search card note](../../../.agents/notes/implemented/feature/2026-07-30-web-search-card.md).

<a id="web-retrieval"></a>
## Web retrieval

`WebBlock` renders a completed web retrieval, one component for both kinds of the `web` render intent (discriminated by `kind`). A `search` shows an optional provider answer (through `MarkdownText`) above an ordered citation list: each source is a safe external link labelled by its title, or its hostname, falling back to the raw URL when the URL does not parse or has no hostname (a `file:`/`data:` URL) so a label is never blank; its snippet and publication date render below it. Only http(s) URLs become anchors (`target`/`rel` set) — the http(s) subset of the allowlist `MarkdownText` applies to untrusted links (it also permits `mailto:`, excluded here); any other URL renders as plain text. The whole list renders in one fixed-height scroll container (`max-height: 320px`, `overflow-y: auto`), so a list taller than that scrolls vertically in place instead of growing the card; `<li value>` pins each source's citation number, contiguous from 1, rather than leaving it to the `<ol>`'s implicit count. When a search legitimately returns no answer and no sources, the card shows an explicit empty-state note rather than a blank `<ol>` (the chat row does not surface the raw result content). A `fetch` shows a compact summary: the linked final URL and its HTTP status. Both mark a capped retrieval. Rationale: [the web result card note](../../../.agents/notes/implemented/feature/2026-07-30-web-result-card-frontend.md) and [the source scroll note](../../../.agents/notes/implemented/feature/2026-08-03-web-search-source-scroll.md).

<a id="json-inspection"></a>
## JSON inspection

`JsonTree` renders read-only JSON with keyboard navigation and value, JSON, and property-path copying. Arrow keys visit scalar and expandable rows; Enter or Space toggles a container. Row focus and touch reveal separate default-copy and copy-options buttons. Shift+F10 or the menu key opens the same choices, and Escape returns focus to the copy-options button. The top-level bracket exposes whole-document copying, including empty objects; its target stays compact and reachable independently of the data's horizontal scroll width, with a 44-pixel minimum on touch. Collapsed previews show at most four object fields or five array entries at each of two preview levels; deeper containers show an ellipsis without reading their child values. Expanding a container exposes every entry, and copying includes the complete selected value regardless of its preview. Narrow previews can set `--json-tree-inline-size`, `--json-tree-white-space`, and `--json-tree-overflow-wrap` to wrap values within the available width.

<a id="compatibility"></a>
## Compatibility

`useMediaQuery` shares one native listener per query and falls back to `addListener`/`removeListener` for older WebViews. `holdInert` uses native `HTMLElement.inert` when available and also keeps `aria-hidden` plus tab stops safe while an overlay owns the page. Element-local reference counts allow out-of-order release; the last owner restores the original inert, ARIA and tab-stop state. Theme styles define a `100vh` viewport fallback before the layout plugin publishes its visual-viewport height. `relativeTime` buckets a dated moment into a compact unit-plus-magnitude pair so every surface dating a session agrees; the words stay in each plugin's own dictionary.

`ComputerBadge` presents a quiet computer icon and name. Passive identity adds no button, card background or keyboard stop; explicit details or actions add a portaled menu. Callers supply verified resource ownership, and menu actions retain their captured target. Menus stay inside their containing dialog so modal focus includes their rows. Interactive controls retain the shared touch target; passive labels truncate with a full accessible name and tooltip.

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Streaming defers cross-boundary reference resolution** — a reference-style link or footnote whose definition sits on the other side of the incremental freeze boundary renders as literal text while the reply streams; the settled full parse at finalize resolves it. Inline links and references resolved within one parse are unaffected.
- **Glyph-level icons are redrawn approximations** — the fish logo (and the sparkle held by ui-conversation) come from font glyphs whose vector geometry is not exportable from the local design data; hand-authored recreations stand in until an exact export path exists.
- **Pill and Input have no design source** — both atoms are self-defined; the sidebar search field and view-tab strip that resemble them are consumer-owned compositions, not these atoms.
- **No `Active` StateDot variant** — the supported states are done, warning, ongoing, and error.
- **User-facing copy localizes through label props, defaulting to the original Chinese literals** — the atoms are zero-cordis and cannot reach `ctx.locale`, so `HoverCard` (`copyLabel`/`copiedLabel`), `TerminalBlock` (`labels`), `CommandText` (`label`), `JsonTree` (`labels`), `CodeBlock` (`copyLabel`/`copiedLabel`), `MarkdownText` (`codeLabels`), `JsonBlock` (`truncatedLabel`), `ConnectionBanner` (`label`), and `Modal` (`closeLabel`) take their copy as optional props. Localized plugins pass dictionary-driven labels from their own `t` seat; a consumer that passes nothing gets those defaults. `WebBlock` does not yet follow this pattern: its source-list and fetch truncation notes and its empty-search note stay inline Chinese, pending the same label-prop treatment.
- **`TerminalBlock` is not a terminal emulator** — it renders settled or still-running command output, not an interactive session: SGR color and attributes are honored, and so are the in-line cursor movements a progress line uses — carriage return, backspace, erase-in-line, tab stops and character width. Absolute cursor positioning, screen clearing, and alternate-screen sequences are stripped. Basic-16 magenta and cyan have no token equivalent and stay literal rgb.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
