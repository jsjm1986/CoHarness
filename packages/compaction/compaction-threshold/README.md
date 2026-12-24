---
description: "Let people choose how full the context may get before older history is condensed, per conversation and as a personal default."
kind: "package-reference"
---

# @deepseek-ai/dsh-compaction-threshold

English | [中文](README.zh.md)

## Summary

`dsh-compaction-threshold` lets a person move the point where automatic compaction runs. The choice belongs to one conversation, is stored in its log as a share of the context window, and survives a model switch. A personal default covers conversations started later. Without a choice the compaction backend's own rule stays in charge, except where it would compact again almost immediately. Mount it once on the host plane beside the token meter; the Web app adds the slider.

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

```yaml
- id: compaction-threshold
  name: '@deepseek-ai/dsh-compaction-threshold'
```

The standard Web composition mounts it. `dsh-compaction-basic` reads it through `ctx.get('compactionThreshold')`, so a composition without this package keeps the backend's own trigger.

| Field | Default | Meaning |
|---|---|---|
| `fallbackRatio` | `0.7` | Window share used when the backend rule leaves less than `minConversationTokens`, or has no answer. |
| `maxRatio` | `0.85` | Largest selectable window share. |
| `minConversationTokens` | `48000` | Conversation growth that must fit between two compactions. It sets the smallest selectable share. |
| `minReplyTokens` | `32000` | Reply size that must still fit once the position is reached. |
| `summaryTokens` | `4096` | Summary size assumed when estimating the context left by a compaction. |

### What a position means

A selection compacts at `window × percent`, clamped to the current route's range. The smallest share leaves `minConversationTokens` above the size expected right after a compaction: system prompt, tools, retained recent conversation, and one summary. These estimates are scaled by what the provider counted for the latest request, because the estimator underprices text such as Chinese; the smallest share therefore rises in such a conversation. The largest share leaves room for a reply. A route that sends its output cap unchanged stops at `window − output cap`; one that fits its output into the window may go up to `maxRatio`, with shorter replies.

A window too small to satisfy both limits offers no selection and keeps the backend rule; one that only the provider's count shows to be too small compacts at the largest share. The automatic position is the backend rule unless it falls below the smallest share. It then moves to `fallbackRatio`, which is always later.

### When a selection applies

A later position applies to the next request. An earlier one waits until an open turn ends, so moving the slider never condenses a running task. In a project conversation the position is shared, anyone who can write may change it, and the event names the member. Projects store no personal default. A personal default is recorded in a conversation at its first step; conversations that have already started, and forks of them, keep what they had. Subagents start conversations of their own and follow the same default.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Compaction backends are mounted per agent preset, while Remote methods need one host service. The service therefore asks the agent's own backend through the scoped `compaction/facts` waterfall and combines the answer with the logged selection and the token meter's `contextBreakdown` and `contextPressure` projections. The backend calls `thresholdTokens()` with the same facts, so the slider and the trigger share one calculation.

| Source | Responsibility |
|---|---|
| [index.ts](src/index.ts) | Service, Remote methods, personal default, attribution. |
| [budget.ts](src/budget.ts) | Pure position arithmetic. |
| [projection.ts](src/projection.ts) | Active and waiting selection folded from the log. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Compaction reference](../../../docs/subsystems/compaction.md#selected-position) — events, facts, and Remote types.
- [compaction-basic](../compaction-basic/README.md) — the backend rule and what a compaction does.
- [Position control](../../client/ui-compaction-threshold/README.md) — the Web slider.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the compaction backend: the selected position changes when older history is replaced by a summary, and `dsh-compaction-basic` owns that summary and its checkpoint.

#### KV Cache effect

None by itself. A later position rewrites the history prefix less often, an earlier one more often.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Estimates** — the size after a compaction and the largest reply are heuristic. The provider's own count decides the actual reply room.
- **After the first request** — a conversation has no adjustable position until its first request names a route.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
