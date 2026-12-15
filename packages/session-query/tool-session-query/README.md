---
description: "Workspace-authorized model-facing session history search, trace, and event read tools"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-session-query

English | [中文](README.zh.md)

Workspace-authorized model tools over `ctx.sessionQuery`. The tools read history through the unified interface. Handoff uses the host’s `@deepseek-ai/dsh-compaction` peer to recognize checkpoint messages. The package registers `session_search`, `session_event_search`, `session_trace`, `session_event_trace`, `session_handoff`, and `session_event_read`; the `standard` agent preset mounts it.

## Summary

The `standard` preset adds guidance and six read-only `ctx.sessionQuery` tools to each request. Searches exclude the caller’s session and request narrower queries at the limit. Results are cursor-free text. Cross-session reads require identical `cwd` values. With `collaboration`, a bound participant must list the target in `readableSessionIds`. Base and Web set `session-query-sqlite` to `openAt: never`. Exact reads and lineage traces remain available. Full-text search returns `SESSION_QUERY_SEARCH_DISABLED` until a later layer selects `first-search` or `startup`.

## Table of Contents

- [Configuration](#configuration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="configuration"></a>
## Configuration

| Key | Default | Meaning |
|---|---:|---|
| `maxSearchResults` | `100` | Maximum authorized non-self hits collected across internal provider pages |
| `searchTimeoutMs` | `30000` | Cooperative deadline attached to both full-text search tools |
| `handoffChars` | `24000` | Character budget for one handoff briefing's local tail |
| `handoffExtraction` | `true` | Whether an auxiliary model may compress the surface into a capsule |
| `handoffExtractChars` | `60000` | Serialized-conversation cap beyond which extraction is skipped |
| `handoffTimeoutMs` | `120000` | Cooperative deadline for one handoff call, extraction included |

The caller comes exclusively from `ToolExecution.exec.agent`. Cross-session access requires exact equality between the target and caller session `cwd` values; a caller without `cwd` can inspect only itself. When a `collaboration` service is composed, cross-session ids must additionally appear in the participant-readable set answered by one batched `collaboration.capture().readableSessionIds` call per operation stage; a `capture()` failure — an ambient turn with no bound request principal — authorizes only the caller's own session.

After all asynchronous reads, each operation rechecks the current readability of every cross-session id it discloses in one batch; revocation rejects the complete result without returning already-read content. Handoff also checks immediately before auxiliary-model extraction and after it completes. An operation that starts with collaboration also refuses cross-session output if that provider disappears before the final check. Self access and compositions without collaboration keep their existing rules.

Search never exposes provider cursors, offsets, page sizes, or a model-controlled limit. Because one search consumes generation-bound provider cursors internally, both search tools execute exclusively with sibling tool calls; the three exact trace/read tools opt into parallel execution. Every exact executor passes its unchanged execution signal through authorization and the service trace/read, so cancellation waits for cooperative persistence cleanup and retains the signal's exact reason. Timestamps at the tool boundary require an explicit `Z` or numeric offset and become inclusive epoch-millisecond filters.

`session_search` always omits the caller session. Requested parent ids are deduplicated and checked against caller-workspace authority — and the readable set when collaboration is composed — before FTS; only authorized ids reach the provider, while missing, cross-workspace, and unreadable guesses behave identically and the root marker remains independently ORed. A current-session `session_event_search` stops immediately before the step that invoked it, so the active assistant output and logged tool call cannot match themselves. Direct targets are authorized before trace, event, or title reads. Lineage output replaces unauthorized ancestor and descendant boundaries with markers that contain no hidden session id; in a shared project workspace the same masking covers members' sessions the caller cannot read. `session_handoff` briefs the end of an authorized session's current surface: it projects direct user and assistant conversation, keeps compact checkpoints, and either returns a character-bounded local tail or, when an `llm` service and a routing target resolve, a single auxiliary-model capsule covering goal, decisions, files, state, and next step; a nonempty capsule requires a normal `stop` finish. Provider errors, provider cancellation, output-token exhaustion, tool-call finishes, a missing finish, empty extraction, an oversized surface, a missing service, and a disabled switch all fall back to the local tail. Caller cancellation and the handoff deadline still terminate the operation; authorization revalidates before disclosure. The local budget includes role labels, line breaks and the omission notice. When a complete entry and notice cannot fit, a leading ellipsis marks the retained suffix of the latest message.

Each auxiliary extraction appends a log-only `session/handoff-llm-request` to the calling Session before opening its model stream. It retains the authorized source Session, requested provider/model and complete input messages with source text preserved literally. Provider defaults resolve inside the existing stream; the input record does not claim a provider-specific HTTP body. A request-input logging failure returns the local tail without model dispatch. The new required event follows the [handoff input upgrade guide](../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/session-handoff-input/guide.md).

Every trusted `ctx.sessionQuery` call crosses one model-boundary sanitizer. Caller cancellation is checked first and preserved exactly. Available corpus and provider diagnostics, including safely inspectable nested causes, are logged internally on a best-effort basis; unprintable failures use a fixed log placeholder. Diagnostic formatting and error classification are independently guarded, so an unprintable cause cannot escape or prevent a safely classified outer error, while unsafe classification or logging falls back to the fixed `SESSION_QUERY_TOOL_FAILED` code and message. Local argument-validation and authorization errors retain their precise tool-owned messages.

The package deliberately performs no byte or character truncation and does not import a spill backend. Deployments that need bounded inline output mount `@deepseek-ai/dsh-spill-policy`, which can replace the rendered text after execution while retaining the complete result.

Cross-session reads retain the [application authorization requirement](../../context/collaboration/README.md#application-authorization) while a provider is unavailable.

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

The model receives one fixed prior-history guidance section.

##### Prior-history guidance

```markdown
Use session_search to find relevant work from prior sessions, or session_event_search to search earlier events in one session. Search results are cursor-free and workspace-scoped. Follow a useful hit with session_trace, session_event_trace, or session_event_read when you need lineage, relationships, or exact data.
```

#### Token effect

One fixed concise section is present on each request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while the plugin and guidance text are unchanged.

### Tool schemas

#### What the model sees

The model sees the generated [`session_search`, `session_event_search`, `session_trace`, `session_event_trace`, `session_handoff`, and `session_event_read` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-session-query). Search filters add fixed schema tokens, while cursors, workspace paths, output pagination, and model-controlled result limits remain absent.

#### Token effect

Six fixed read-only schemas are sent on each request while visible.

#### KV Cache effect

Prefix-stable while tool visibility and definitions are unchanged.

### Tool results

#### What the model sees

Each successful call emits one plain-text block. Search results include titles and best-match excerpts; traces include all authorized relationships; event reads include unabridged target JSON. The generic spill policy may replace oversized inline text with its preview, opaque locator, and retrieval hint.

#### Token effect

Results are data-dependent and remain in logged tool history until compaction; `maxSearchResults` bounds search-hit count.

#### KV Cache effect

Append-only result text follows the reusable request prefix and does not invalidate earlier cache entries.

## Known Limitations and Deferred Work

- Search returns at most the deployment cap and asks the model to narrow its query when more matches exist; it offers no continuation token.
- Workspace identity is conservative exact-string `cwd` equality, so symlink-equivalent paths do not share authority.
- Custom compositions without the generic spill policy accept complete trace and event payloads inline.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
