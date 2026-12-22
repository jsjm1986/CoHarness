---
description: "Client module system for the web GUI: the host composes the boot graph and serves plugin bundles, and the browser loads them lazily, for users and maintainers composing or debugging client plugins."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-modules

English | [中文](README.zh.md)

## Summary

`dsh-client-modules` turns a plugin package's `dsh.client` declaration into a loadable browser bundle: the host half scans enabled Loader entries and composes the boot graph, an available Web carrier serves each bundle over `/plugins`, and a shell-owned carrier dispatches the same exact bundle responses through `fetchBundle()`. The browser half loads those bundles lazily on demand. Plugin bundles execute lazily — running a bundle only registers a factory, and module side effects run at materialization — so nothing runs until a plugin is first used. Everything here is browser-kernel machinery; the model never sees it.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

This shell runs in a shared document. A Loader entry requesting `__unstable_enable_client_isolation` or a boot row declaring `isolation` fails before evaluation. Omit the field or use null for the shared document.

A bundle can expose `meta().stylesheets` keyed by source path. Styles are installed as the module is evaluated and deduplicated by plugin and path across chunks. The loader removes owned styles on invalidation and rolls back a failed evaluation. Older bundles that insert their own tagged styles remain loadable. Ownership tags do not sandbox plugin code.

Use [`DshClientManifest`](../../util/package-manifest/README.md) for the declaration type. Client-modules validates the JSON and owns the normalized boot graph.

Use it when you compose or build a browser client plugin: the package turns a package's `dsh.client` declaration into a loadable browser bundle with no per-plugin wiring. It activates with the web composition; the shell boots it before any plugin runs.

### Declaring a client plugin

A browser plugin package declares `dsh.client` in its `package.json` with `platform: 'web'`, exports a `./client` bundle, and lists any non-baseline module requests under `dsh.client.external`. The host half turns each declaration into a served bundle under `/plugins`, ordered so dynamic providers load before their consumers.

### What the browser loads

Application combo scripts carry each plugin's `client.js` entry and register its factory once. The factory runs at first import. A source `import()` split by tsdown compiles to `require.async("./client.<name>.js", { deps })`, prefetching hinted sibling chunks in parallel and waiting for each chunk's declared `deps` before materialization. Rows that share a combo URL share one in-flight script task. HMR switches a changed row to its revisioned one-resource combo URL. `<id>/client` and the bare id resolve to the same exports, including platform seed modules.

The `/plugins/<package>/assets/<path>` route and `fetchBundle()` stream images and fonts published by an active client package through its `"./assets/*": "./lib/assets/*"` export, with immutable cache headers, `ETag`/`If-None-Match` 304 responses, `x-content-type-options: nosniff`, and `content-security-policy: script-src 'none'` on SVG responses. Bundles resolve asset references synchronously through `require.asset` and stylesheet `context.asset`, delegating to `ClientModuleCreateOptions.resolveAsset` when supplied.

The `applicationBatchGroups` config gives selected required application packages separate startup responses. Ungrouped required entries share a response sequence. Active members retain their graph order within each group, and each sequence splits at the 3 KiB URL limit. Bootstrap packages, empty groups, malformed package names and repeated membership fail configuration validation. Separate responses preserve shared batch revisions across profiles. The [Inspector bundle](../../experimental/inspector-profile/README.md) declares a group. [The startup transport decision](../../../.agents/notes/implemented/architecture/2026-10-26-client-startup-transport-groups.md) describes cache ownership.

`dsh.client.optional: true` defers an independent application plugin's entry. Omitted declarations, bootstrap entries, and the transitive `inject` and `external` dependencies of required packages stay on the startup path. The Host publishes one batch per optional entry without a preload. After renderer mount, each optional entry has a low-priority, bounded arrival outside required graph reconciliation. A changed graph, explicit retry or page disposal cancels superseded arrivals. Download and activation failures appear in the sidebar Plugins page and can be retried. The Host logs a missing optional bundle and serves the remaining graph. Callers sharing a bundle may cancel independently. The transport stops when its last waiter cancels or its document closes.

### Live plugin composition

An open Web page follows the Host's complete module graph through the HMR transport. Enabling an ordinary plugin adds its Loader entry; disabling it removes the entry and waits for its asynchronous effects before evicting unused modules and styles. Re-enabling loads one instance with its styles. Other Loader contributors and shared modules still needed by active entries remain loaded. The sidebar Plugins page shows page-local synchronization failures, including unavailable required services, and offers retry without changing Host enablement. The notice for a plugin clears when the page's desired revision activates.

### Host release changes

Every graph carries the Host release identity as `release`: this package's `version`, which releases share with the CLI, and the source `commit` that the Node build fixes into the built Host artifact independently of its launch environment. Two releases are equal only when both fields are. A page applies graphs and rebuilt frames only while the connected Host serves the release the page booted from, so every module the page runs belongs to that release; when the Host returns to it, the usual revision comparison replaces exactly the changed modules. While the Host serves another release, the page applies nothing from it, keeps its current plugins running, and publishes `ctx.modules.entries.releaseChange` with the page's boot release, the Host's previous release, and its current release; only a page reload loads the other release. `dismissRelease()` withdraws the announcement and keeps the page quiet for that Host release until another one appears; it remembers only the last dismissed release, in page memory. Retrying failed plugins on the sidebar Plugins page does not load the other release either: the retry requests the boot release's artifacts, which a Host serving another release no longer has, so it ends in a download failure.

### Sharing modules

The shell seeds a frozen module table (`PLATFORM_MODULES`: React, Cordis, and static UI libraries); every dynamic bundle resolves its externals against exactly that baseline. An `immediately: true` entry registration may also declare `provides` to supply additional module ids in the browser module table without adding separate boot rows. `dsh.client.external` adds only exact non-baseline requests, each answered by the dynamic package row it names, a `provides` entry, or an exact static-table key. Type-only imports are erased and create no request. Composition rejects malformed requests, missing suppliers, self-requests, and synchronous request cycles.

### Build requirements

The host serves built client bundles, so `pnpm run build` must have produced each `lib/client.js` before launch; a missing bundle fails activation loudly with one build instruction and a package/path list. Source launch maps host imports to TypeScript source but still consumes the built client export.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the module system is built; observable behavior is covered in [Use this package](#use-this-package).

### Design concept

The package has two sides: the Node half is the composition and serving side (`ctx.clientModules`, `ClientModuleRegistry`), the browser half is the loading side (`ctx.modules`, `ClientModuleSystem`). The wire between them is the boot graph — `WebBootEntry` rows injected as `window.__DSH_BOOT__`, with `<` escaped so plugin-controlled strings cannot break out of the script element. The vendored Loader's only consumption point is `EntryTree.import`, so the module system is the single replacement for "how plugin code arrives".

### Lazy-CJS model

Executing a plugin bundle only registers its factory; every module-body side effect (CSS injection included) lives in the factory closure and runs at materialization (`factory(require)` → exports, memoized in `loadCache`). A factory that requires another registered-but-unmaterialized module materializes it recursively; require cycles throw because factory-form CJS cannot deliver partial exports. Resolution checks the platform seed table, memoized records, boot-graph rows, and registered factories in that order; anything else throws. The synchronous `require` uses the same order without asynchronous graph-row loading and records observed edges into the module record. Its `require.async` operation returns a Promise and fetches a compiler-generated package-local chunk before materializing that chunk once. This protocol supports self-contained chunks only: entry and chunk outputs cannot synchronously require another relative `client*.js` output. If a factory throws, cleanup removes only its newly inserted styles. Previously loaded entries and chunks keep their styles until package teardown.

<a id="incremental-composition"></a>
### Incremental composition

The Node half scans incrementally per package — no full-rescan path. Every `internal/plugin` emission marks the fiber's entry name dirty; a microtask flush reconciles each dirty name against the live loader entries, and the activation pass seeds the same dirty set and flushes synchronously, so first scan and steady state share one implementation. Package metadata is cached per Loader specifier and owning-tree base URL until restart, while the resolved manifest package name identifies the browser module. Distinct active Loader sources resolving to one package name are rejected; removing the conflict promotes the remaining source without requiring its fiber to restart. Bundle content changes reach the graph only through `rebuilt()` (the HMR hook).

The Node half snapshots each `client.js` entry before publication and creates combo descriptors without building response bodies. Graph rows and batch descriptors carry document-relative `plugins/combo.js??...&rev=...` references — a mounted shell resolves them under the document base — while the response table and route keep matching the absolute `/plugins/combo.js??...` key; the `combo.js` filename places the path under CDN static-extension caching, and each phase is partitioned before the absolute map-form URL exceeds 3 KiB. A script body is combined once on its first `GET` and ends with a `/plugins/combo.js??...&rev=...` source-map trailer that resolves against the script's own `/plugins/` directory. The corresponding map files are read, validated, and combined separately on the first map `GET`; `HEAD` materializes neither body.

For a managed Gateway request, an executable combo can acknowledge an exact SHA-256 of its published identity bytes with a bodyless response. The regular script response handles a digest mismatch. Debug maps and lazy chunks use the ordinary serving path.

The compiler writes a versioned chunk revision table before the existing `dsh-client-artifact=v1` footer after all outputs are complete. The Host reads that table from the entry snapshot without scanning or preloading siblings. An exact `/plugins/<package>/client.<name>.js?rev=<rev>` request reads and caches the script; its first `GET` verifies the executable bytes against the published chunk revision. Rows with a table use each chunk's executable revision for its URL and filename-relative `client.<name>.js.map?rev=<rev>` trailer, so an entry-only edit preserves unchanged viewer resources. The route also accepts the current owner revision for legacy Clients. Hosts or artifacts without a table keep owner-revision chunk URLs. Unpublished chunks, stale revisions and additional query parameters return 404; mismatched on-disk executable bytes fail loudly without publication. A failed chunk body removes only its own response plan, allowing a later explicit request to revalidate restored bytes without automatic retries; successful bodies remain cached. Maps remain uncomputed until their own URL is requested, and every combo or chunk map is Indexed Source Map v3 with an authored section when available or an identity section otherwise.

Initial publication and HMR derive marked entries' revisions from captured entry bytes and their footer, so entry-only and chunk-only code changes both advance the owning plugin revision. Identical executable output retains its revision across copies, rebuilds and Host restarts. Unmarked third-party artifacts retain the mtime, ctime and size policy; malformed reserved stamps or tables fail activation. HMR skips unchanged metadata without reading content and refreshes the baseline without publishing when marked bytes remain identical. Debug map bytes do not participate in executable identity, and per-chunk revisions exclude standalone generated debug trailer lines. Recognized URLs contain no whitespace, quotes, backticks, backslashes or asterisks; other tails remain verbatim, preserving directive-like strings and executable line separators. Combo revisions derive from the ordered row revisions. Advertised combo responses and requested chunk responses remain immutable across unrelated graph recomposition.

The browser uses a chunk table only for its matching owner revision. A rebuilt frame without a full graph withdraws the previous table and uses owner-revision URLs until the next graph supplies current chunk identities. Each in-flight chunk owns one settlement shared by all waiters; after owner invalidation, the next generation waits for that settlement before accepting another factory for the same chunk. Obsolete settlement discards its factory once, and resumed callers never remove a newer factory or materialized exports.

An on-demand chunk resolves `require('./client.js')` to its own already materialized plugin entry. The compiler can keep shared code in that entry. It rejects synchronous references that would require an additional sibling chunk.

Every materialized script or map body precompresses in the background into Brotli and gzip variants and answers `Accept-Encoding` with `vary: accept-encoding`; an encoding failure only logs while identity and any ready coding keep serving. An unknown resource or revision returns 404.

### Boot manifest injection

The bundle route follows the injected `webServer` lifetime: it registers when the service is ready and is removed and re-registered when that service is replaced. Module composition and `fetchBundle()` remain available without a Web server.

The Host contributes structured index rows for the `window.__ModuleLoader__` queue facade, preloads for required application combos, parser-blocking bootstrap combo scripts, and the boot graph. A Web carrier renders those rows into its index response, and a shell-owned carrier can render them without a Web server. The facade's `create()` materializes the modules bundle, delegates construction to `createClientModuleSystem`, and switches the facade to live registration. The shell installs the returned system as the Loader's `internal`. The modules plugin publishes that instance as `ctx.modules` within its Cordis tree.

A shell that executes a batch early supplies its outcome under the original graph URL. A batch that ran is not fetched again; the system requests missing factories by their single-resource URLs. A failed early download counts as the first batch attempt, leaving one retry at the original URL before single-resource recovery. Across compatible Runtime documents, a changed or removed module also invalidates cached exports and styles of its transitive consumers. An application batch containing a retained factory loads its missing entries individually.

### Entry ownership

`ClientEntries` owns startup, deferred activation, full-graph updates, retries, and code reloads over one Loader. A local generation prevents an older download from mounting after its desired entry or code changes. Snapshots of the same targets share the pending load. While the Host serves another release, retries use the last applied graph. Arrivals following graph updates use single-resource URLs to avoid duplicate factory registration. Factories retain their artifact revision before an entry exists. Graph updates discard stale unowned factories, their styles, and failed arrival targets before importing consumers. Cleanup retains declared and observed transitive module requests from every remaining Loader entry. Its observable status has no runtime library import because the modules bootstrap materializes before platform seeds are available.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Node half: `ClientModuleRegistry`, scan, artifact snapshots, optional combo route, structured index rows |
| [`src/client/index.ts`](src/client/index.ts) | Browser half: bootstrap export, `ctx.modules` enrollment |
| [`src/client/system.ts`](src/client/system.ts) | `ClientModuleSystem`: load/materialize/invalidate machinery |
| [`src/client/entries.ts`](src/client/entries.ts) | Page entry reconciliation, retries and code replacement |
| [`src/client/entry-lifecycle.ts`](src/client/entry-lifecycle.ts) | Loader fiber teardown through the registry and owned-style cleanup |
| [`src/client/manifest.ts`](src/client/manifest.ts) | Wire types, boot-manifest parsing, and the `dsh.client` declaration parser |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these when the module contract is not enough: the subsystem reference, the shell that boots the tree, and the client authoring rules behind the graph.

- [Client modules subsystem](../../../docs/subsystems/client-modules.md) — the web plugin table, `WebBootGraph` wire, and the bundle route.
- [Web boot kernel](../web/README.md) — the shell that creates the module system and boots the plugin tree.
- [Client HMR driver](../hmr/README.md) — the reload chain that drives `invalidate`/`prefetch` on rebuilt bundles.
- [Client authoring rules](../AGENTS.md#shared-modules-and-the-module-graph) — the shared-module baseline and `dsh.client.external` semantics.
- [Client group map](../README.md) — the browser half this package belongs to.

-----

<a id="model-experience"></a>
## Model Experience

None, as the module loader is browser-side kernel machinery that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

These limits define what the module system does not do. They are current package constraints, not a task backlog.

- **Legacy artifact revisions** — unmarked artifacts identify filesystem generations, so metadata-only changes can reload them. Changes invisible in mtime, ctime and size cannot be detected by the watcher.
- **Flat module graph by design** — every bundle is one module node whose edges point only at table leaves; the interface (`loadCache`/`edges`/`invalidate`) already supports a general module graph, so the externalization granularity can change without an interface change.
- **Bootstrap and code replacement limits** — the page retains its modules bootstrap and static platform identities. Removing or replacing the bootstrap requires a page reload; live replacement requests report a page-local error while retaining its fiber and exports; replacing package code and all existing consumers is outside ordinary enable/disable synchronization.
- **Lazy delivery retains requested bodies** — the Host holds each bundle and lazy response plan; a script or map body and its compressed variants remain cached after its first `GET`, and HMR additionally retains one prior startup generation. Memory grows only for response bodies that clients request while preserving one-generation race tolerance.
- **An unrequested prior-generation map reads the current map file** — a retained prior-generation response keeps its lazy body, which reads the map file at materialization rather than at publish. If HMR rebuilds a map before the retained prior URL receives its first map `GET`, that response uses the current authored map with the prior bundle offsets; requesting the map before the rebuild fixes that URL's response.
- **Host release detection rides the graph stream** — a page learns another Host release only from a graph frame. When a restarting Host answers `/plugins/events` with a non-200 status before registering the route, the browser closes that stream for good, and the page neither updates plugins nor detects a release change until it reloads.
- **Source launch has no build step for the Host half** — a Host started from TypeScript source reads the commit that `pnpm run dev:web` places in its environment; a source launch without it publishes the version alone.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
