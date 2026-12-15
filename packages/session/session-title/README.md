---
description: "Log-backed session title service and provider registry for the DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-title

English | [中文](README.zh.md)

Log-backed session titles with an immediate deterministic fallback and one optional asynchronous provider. Every accepted revision is a log-only `session/title` event; `foldSessionTitle()` and `ctx.sessionTitle.get()` select the latest valid event and return its event seq and timestamp. A `session/title` minted from injected context — envelope-prefixed text, or `messageSeqs` citing a non-human `user/message` — is legacy corruption: the fold and the `title` projection skip it and select the prior valid revision.

Only text blocks from human `user/message` events are eligible, and a text opening with a known injection envelope — runtime-context snapshots, shared-project attribution notices, goal wrap-ups, model-change notices — is excluded even when a legacy build logged the injection under the `user` source. The first eligible prompt schedules a fallback from its first words within the configured UTF-8 byte limit. Whitespace is normalized, terminal control sequences are removed, and truncation never splits a code point. Empty and non-text prompts wait for later eligible input. A session announced with an existing log receives one up-front fallback pass, so a restored session whose durable title is absent or skipped gains the title a fresh session would mint.

## Summary

Use `dsh-session-title` to give each session a client-visible title from the first eligible human message, an optional asynchronous generator, or an explicit user rename. Accepted titles persist through replay, resume, and paging. The title stays outside model input. Newer title requests supersede older work. `refresh()` explicitly regenerates a title with the configured length limits. Cancelling a queued fallback suppresses that caller’s write. Independent automatic and explicit requests can still supply the first title.

## Table of Contents

- [Service: `SessionTitleService` (ctx key: `sessionTitle`)](#service-sessiontitleservice-ctx-key-sessiontitle)
- [Configuration](#configuration)
- [Provider contract](#provider-contract)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="service-sessiontitleservice-ctx-key-sessiontitle"></a>
## Service: `SessionTitleService` (ctx key: `sessionTitle`)

- `get(session)` folds the latest accepted title from a live or replayed log.
- `refresh(session, signal?)` materializes the fallback when needed, then explicitly runs the registered provider over the current eligible messages. Provider errors and caller cancellation reject; cancellation does not roll back an already accepted fallback event.
- `rename(session, title, preserveForkNumber?)` accepts an explicit user title synchronously: it normalizes the text, supersedes in-flight automatic work, and appends a `session/title` event with the `user` source. A user-sourced latest title pins the session — later user messages schedule no automatic revision; an explicit `refresh` remains the deliberate unpin. For generated fork titles, `preserveForkNumber` reserves the UTF-8 bytes for a trailing parenthesized number before shortening the prefix. An unrepresentable number fails the rename.
- `register(provider)` installs the sole optional provider and returns its awaitable Cordis effect disposer. A second registration throws immediately; disposal aborts pending and active calls, waits for their settlement, and only then permits another provider to register.

Model and orchestration streams both trigger pending title revisions. Recognition uses the emitting LLM service's [exact request identity](../../llm/llm/README.md#understand-the-implementation), including isolated providers. The marked loop-built request must carry the pending human input and match the logged `request/header`, including when the route carries forward without a new header event. Automatic work runs independently of the reply and publishes a standalone log event. Persistence observes the event eagerly and drains at ordinary lifecycle checkpoints. Automatic failures warn and retain the latest title. New all-message revisions, provider disposal, session disposal, and explicit refresh abort older work. Concurrent refreshes reserve their revision before calling the provider. Overlapping fallback requests share one session-local append. Service teardown cancels queued work and joins active calls.

When the Runtime requires resource admission, the fallback title appears immediately. Once a turn has a recorded route, automatic title generation waits for its `turn/end`, including replies that produced visible text or closed their model stream. Explicit refresh calls the provider on demand.

Forks inherit title events in their seed unchanged. The first-prompt cadence does not automatically retitle a child; the all-messages cadence may append a new revision after the child receives a later human prompt.

<a id="configuration"></a>
## Configuration

All limits are required; the library supplies no defaults.

| Key | Contract |
|---|---|
| `fallbackMaxWords` | Positive maximum whitespace-delimited words in the deterministic fallback. |
| `fallbackMaxBytes` | Positive maximum UTF-8 bytes in the fallback; must not exceed `maxTitleBytes`. |
| `maxTitleBytes` | Positive maximum UTF-8 bytes accepted from any source. |

<a id="provider-contract"></a>
## Provider contract

A provider supplies a branded stable id, automatic mode (`first-prompt` or `all-prompts`), and `generate(request)`. The request carries the live session, all eligible messages through one fixed revision, the current logged main-request route when available, a deep-frozen `currentTitle` snapshot of the latest accepted title — including a fallback — captured immediately before the call, and cancellation. The provider decides whether and how to use the current title. The result identifies a non-empty title, unique ordered source-message seqs from that request, and the optional provider/model route used to generate it. The service normalizes and validates the result before it becomes durable.

See the [session-title data structures](../../../docs/subsystems/session-title.md) and [implemented decision](../../../.agents/notes/implemented/feature/2026-07-21-log-backed-session-titles.md).

<a id="model-experience"></a>
## Model Experience

### Session title state

#### What the model sees

Nothing. `session/title` is log-only and never enters the session surface, `deriveMessages()`, system prompt, tool schemas, or request prefix.

#### Token effect

The fallback and accepted provider revisions add zero tokens to the main agent request. An optional provider's separate auxiliary request is documented by that provider package.

#### KV Cache effect

None for the main request; title events do not change its reconstructed content or cache key.

## Known Limitations and Deferred Work

- Title deletion (unpinning back to automatic titles without an explicit `refresh`), search, and list indexing are outside this service.
- The provider registry deliberately accepts at most one implementation, so a deployment cannot compose competing title strategies without writing one provider that owns their precedence.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
