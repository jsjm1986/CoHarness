# Agent Note: Adopt every parameter a model listing discloses

Status: implemented

English | [中文](2026-12-24-disclosed-model-parameters.zh.md)

## Problem

[Fetching models from a provider](../architecture/2026-08-04-draft-provider-endpoint-interrogation.md) adopted an id, a name, and capacities found under a few field names. Many gateways also state image input and reasoning levels, or put the capacities under other names or nested objects. A person importing models therefore had to look up and type parameters that the reply already contained, and a model left on the route's fallback capacities compacted or overflowed at the wrong size.

## Decision

[`dsh-llm`'s discovery helper](../../../../packages/llm/llm/src/discovery.ts) reads the context window, output cap, input types, and reasoning levels of every listed model. It matches field names without regard to case, `_`, or `-`, at the top level and inside the objects gateways are known to nest them under. A parameter the listing does not state stays absent. Nothing is inferred from a model id.

Four values need a rule beyond copying:

- An output cap that is not below the context window is omitted. It restates the shared window, and adopting it would reserve the whole window for the reply.
- A relay that lists several upstream routes for one model reports the smallest capacity and only the levels every route accepts, because it may choose any of them.
- An `off` level is never reported. Declaring one changes what a request that names no effort sends.
- Levels of an Anthropic model that refuses `thinking: { type: 'enabled' }` are omitted, because a hand-declared route sends that form.

`google-generative-ai` joins the supported listing protocols. It uses `x-goog-api-key` and keeps the models that support `generateContent`.

The [Models page](../../../../packages/client/ui-settings-models/README.md) shows what each candidate disclosed and names what it did not. On a hand-declared route, fetching again fills only the blank fields of a configured model. A switch controls whether a model offers reasoning levels. A listing that states reasoning support without levels leaves the switch off, because some relays publish each level as a separate model name and accept no level parameter.

## Alternatives considered

**Infer parameters from the model id or a bundled table.** It would fill more fields, but relays rename models and lower their limits. A wrong output cap or image declaration fails in the middle of a conversation, while a blank field uses a visible fallback.

**Overwrite configured rows with each fetch.** The listing would always win, including over a limit the person lowered on purpose.

**Turn reasoning on whenever a listing says the model reasons.** A route without a level parameter would then offer a choice that has no effect or makes the request fail.

## Consequences

A gateway that publishes its parameters needs no manual entry, and Gateway's organization and project routes gain the same fields through the shared helper. Alias tables require maintenance when a gateway introduces another name; an unknown name leaves the field blank instead of guessing. Discovery still reads one page and runs only when a person asks for it.

## Testing

`packages/llm/llm/tests/discovery.spec.ts` covers the listing formats, aliases, relay routes, and omitted values. `packages/llm/llm-pi-ai/tests/discovery.spec.ts` covers catalog models. `packages/client/ui-settings-models/tests/provider-form.client.spec.tsx` covers adoption, blank filling, and the reasoning switch. `apps/web/tests/models-settings.e2e.ts` records the picker for a relay listing.
