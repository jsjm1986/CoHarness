---
description: "Move the automatic-compaction position from the Web composer's context panel."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-compaction-threshold

English | [中文](README.zh.md)

## Summary

Open the context panel beside the Web composer and drag a slider to choose when older history is condensed. A tick on the usage bar follows the slider, and the panel states how long a reply can still be there. A position at or below the current usage asks first, because the next message would compact. People can return to the automatic position or keep the current one for new chats.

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

Mount it with the conversation UI and the Host's `dsh-compaction-threshold`. The standard Web composition includes both. The package has no configuration fields.

The slider covers the shares the current model supports and saves on release. Cancelling a confirmation, or a refused save, returns it to the position in effect. While a task runs, an earlier position waits for the task to end and the panel says so. Members without write access see a locked slider. A model whose context is too small shows the reason instead.

In a project conversation, a row in the transcript names the member who changed the position. Personal conversations add no row.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin fills `conversation.context.marker` and `conversation.context.control`, two slots the conversation UI declares inside its context panel. One session-scoped store holds the last Host answer and the selection in progress, so the tick and the slider agree while dragging. The Host computes every selectable position; the browser does no capacity arithmetic. Reads run when the panel opens, when the logged selection changes, and when the route's capacity changes; an older answer never replaces a newer one.

| Source | Responsibility |
|---|---|
| [index.ts](src/client/index.ts) | Slot entries, Host calls, answer ordering. |
| [PositionControl.tsx](src/client/PositionControl.tsx) | Slider, confirmation, personal default. |
| [PositionMarker.tsx](src/client/PositionMarker.tsx) | Tick on the usage bar. |
| [ThresholdChangeRow.tsx](src/client/ThresholdChangeRow.tsx) | Transcript row for shared conversations. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Compaction position service](../../compaction/compaction-threshold/README.md) — limits, storage, and authorization.
- [Conversation UI](../ui-conversation/README.md) — the context panel and its slots.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `compactionThreshold/select` and `compactionThreshold/saveDefault` calls the slider makes; the compaction backend owns the summary a position leads to.

#### KV Cache effect

None by itself; the compaction backend rewrites the history prefix when a compaction runs.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Shared links** — people who open a shared link see no compaction position.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
