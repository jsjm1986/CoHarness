---
description: "Build-static first-party Session format codec and adjacent migration assembly for persistence readers."
kind: "package-library"
---

# @deepseek-ai/dsh-session-format-catalog

English | [中文](README.zh.md)

## Summary

`dsh-session-format-catalog` assembles the released Session readers and adjacent migrations through the [current writer format](../../../docs/session-format-status.md). Persistence readers use this static inventory before plugins mount. It supports released JSONL, CoHarness historical JSONL and decoded database rows, validates restored data, and refuses unsupported formats.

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

### When to use it

Import this library from persistence and test-support readers that need the complete first-party released-format inventory before any feature plugin mounts. Feature compositions do not register or reorder its entries.

### Entry point

`dsh-session-format-catalog` gives persistence one deterministic Session format reader without consulting mounted plugins. It assembles codecs and adjacent edges from the earliest supported format through the [current writer format](../../../docs/session-format-status.md), checks the complete gap-free chain at module initialization, and exposes physical dispatch, header-only classification, single-pass row restoration, and current record encoding through `sessionFormatCatalog`. Backends that store decoded headers and event rows instead of released JSONL (SQLite, Gateway/PostgreSQL, detached coordinator reads) use `sessionLogicalFormatCatalog`, which projects stored metadata onto the released requirements, normalizes the declared CoHarness v2 database dialect, and runs the same released edges and current-artifact validation.

CoHarness JSONL persistence uses `coharnessJsonlFormatCatalog`. Its declared v0–v3 framing retains header `seedLength`, optional `draft`, and packed Assistant chunks. The generated inventory still owns every adjacent edge and the current encoder; the reader selects the historical dialect without changing the stored version. Released `isSeeded` headers and current generations retain native admission. Unknown source fields, contradictory cuts, missing message identity, and future versions are refused.

```text
const descriptor = sessionFormatCatalog.readHeader(physicalHeader)
const catalog = createSessionFormatCatalogWithChildren(childFacts)
const restore = catalog.createRestore(physicalHeader, { recovery: 'recoverable', validation: 'transformed' })
for (const row of physicalRows) restore.decodeRow(row)
const current = restore.finish()
const headerRecord = sessionFormatCatalog.encodeCurrentHeader(current.header, current.inheritedEventCount)
const eventRecords = current.events.map(sessionFormatCatalog.encodeCurrentEvent)
```

Import `sessionFormatCatalog` from the package root. JSONL and fixture readers create one restore, push each parsed physical row through `decodeRow()`, and call `finish()` once. Writers serialize the returned current artifact through `encodeCurrentHeader()` and `encodeCurrentEvent()`. Listing calls `readHeader()` and never opens event bodies. Database providers call `sessionLogicalFormatCatalog.readHeader()` on stored metadata and stream decoded events through `createStream()`; `migrate()` and `migrateHeader()` cover the detached forms.

Production historical reads select `{ recovery: 'recoverable', validation: 'transformed' }`. Worker and fixture verification select `{ recovery: 'strict', validation: 'current' }`. Transformed validation runs the released-current rules after migration but deliberately skips installed semantic validation for input that is already current.

The [V2 to V3 migration](../session-format-v2-to-v3/README.md#header-and-presets) changes the historical preset `code` to `ptc` in the header and selection events. Sessions created at V3 or later keep custom presets named `code`.

In CoHarness V2, an attachment occupies a source position just like its message. If a turn ends before the first step, its closing event precedes the next turn. Buffered messages retain their order after the first system message. For nested forks, the last inherited marker identifies the cut and must agree with any declared count. Earlier inherited markers stay in the history.

The catalog contains all supported historical readers directly. A profile cannot add, remove, or reorder an edge by mounting a feature plugin. Its peer dependency on `dsh-session` supplies the installed current event vocabulary and current restoration rules, while historical edge validators remain frozen. The browser-safe `./message-projections` export assembles current plugin-owned interpreters for detached constructors and surface folds; it does not mount recovery listeners.

`createSessionFormatCatalogWithChildren(childFacts)` binds explicit child evidence to V6→V7 during assembly; CoHarness JSONL readers use `createCoharnessJsonlFormatCatalogWithChildren(childFacts)` so legacy v0–v3 sources keep dialect admission on the same bound edge. See the [catalog-completion specification](../session-format-v6-to-v7/README.md). `historicalSessionFormatCatalog` restores V0–V6 with the released codecs and the CoHarness dialect to collect child prerequisites without recursively completing their catalogs. Isolated transcript replay explicitly supplies an empty array; persistence must collect the complete available direct-child set. Keep the supplied evidence unchanged for the catalog's lifetime. Each restore owns independent stage state. The static `sessionFormatCatalog` and `coharnessJsonlFormatCatalog` support header and native current-format reads; historical body reads require a child-bound catalog.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

[`src/generated.ts`](src/generated.ts) is the static owner of codec and edge ordering. [`src/current.ts`](src/current.ts) delegates final header, envelope, message, surface, seed, and current request-header validation to the installed Session semantics. [`src/logical.ts`](src/logical.ts) compiles the same released edges for decoded stored input and routes the v2 edge through [`src/coharness-v2-dialect.ts`](src/coharness-v2-dialect.ts), which owns only the CoHarness ordering and normalization policy while reusing the released stage's admission and transformation primitives. The low-level constructor rejects duplicate codecs, duplicate edges, gaps, and entries beyond the current version before any Session read can begin.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Migration machinery](../session-format/README.md) — catalog construction and dispatch behavior.
- [Released v0 to v1 edge](../session-format-v0-to-v1/README.md) — codec and validator ownership.
- [Released v1 to v2 edge](../session-format-v1-to-v2/README.md) — Assistant stream embedding and cardinality-changing reference remapping.
- [Released V2 to V3 specification](../session-format-v2-to-v3/README.md#v2-to-v3-specification) — transformations, preservation, and refusal.
- [V3 to V4 specification](../session-format-v3-to-v4/README.md#v3-to-v4-specification) — conversion, reference remapping, and delivery-generation validation.
- [JSONL persistence](../session-persistence-jsonl/README.md) — immutable generation naming and exclusive publication.

-----

<a id="model-experience"></a>
## Model Experience

### Catalog dispatch

#### What the model sees

Nothing directly. The catalog only restores the `SessionEvent` history consumed by request reconstruction.

#### Token effect

Zero direct tokens.

#### KV Cache effect

No direct effect; restored history determines cache identity in its consumer.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **First-party build inventory only** — external migration ownership and distribution are not supported.
- **Generated ordering is closed** — runtime plugin registration cannot supply a missing historical edge.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
