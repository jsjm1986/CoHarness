# Agent Note: Image generation through configured models

Status: implemented

English | [中文](2026-12-24-image-generation.zh.md)

## Problem

A conversation could read images but not create them. Third-party plugins fill the gap with their own provider list, keys, and settings, so a deployment cannot grant an image model to a role, keep its key on the server, or see its usage. The major providers also disagree on the request: GPT Image, Gemini, Seedream, Qwen-Image, MiniMax, SiliconFlow, Grok, and FLUX name sizes, reference images, and results differently, and some gateways serve one provider's model through another provider's format.

## Decision

An image model is an ordinary model entry with `kind: image-generation`. Personal, project, and organization providers, access grants, credentials, and the administrator's catalog therefore apply without a second implementation. `ctx.llm.listModels()` returns one kind at a time, so an image model never reaches a conversation selector, and a conversation request for one is refused.

Three packages own the feature: the [service](../../../../packages/image/image-generation/README.md), the [tool](../../../../packages/image/tool-image-generation/README.md), and the [Web UI](../../../../packages/client/ui-image-generation/README.md). The request is a [model operation](../architecture/2026-10-24-prepared-model-operations.md), so admission, resource budget, usage, and billing follow the route that serves it.

The request format is a property of the model, not of the route protocol. Eleven definitions share one transport. Without an explicit `imageApi`, the provider's own host decides, then the model name, and the OpenAI Images API is the fallback. People enter one kind of size; each definition converts it to what its provider accepts.

A request is sent once. Providers may charge for each attempt, so only an answer that proves the path does not exist moves on to the next address. Reading a job's status and downloading a finished file are free and are repeated.

A selected model that disappears stops generation with an explanation. Choosing another one silently could move a conversation from a company key to a personal one, or the other way round.

Listings from most gateways state only ids. An image model taken for a chat model fails on its first request, so discovery recognizes the known image families by name when a listing states no modalities. This is the one exception to the rule in [disclosed model parameters](2026-12-24-disclosed-model-parameters.md) that nothing is read from an id; limits and reasoning levels still come only from the listing.

## Alternatives considered

**One separate settings page for image providers.** It is simpler to build, but it needs its own keys, grants, project rules, and usage records, and every later change to provider ownership would have to be made twice.

**Only the OpenAI Images API.** Gateways can translate, but Google, Alibaba Cloud, MiniMax, and FLUX do not serve it themselves, and a person with a key from one of them could not use it.

**Try formats until one works.** A wrong format can still be accepted and charged, and its error replaces the useful one.

**Use the provider's image tool inside the chat request.** It exists only for some chat models, ties the image model to the conversation model, and bypasses the administrator's grant for the image model.

## Consequences

Every deployment that has a key from a supported provider can create images, and administrators manage image models where they manage chat models. Provider formats change; a new or changed one is a single definition plus its test row. `image/generation-request` is a required session event, so a build without this feature refuses a session that contains one.

Local proxy tools answer DNS with addresses from `198.18.0.0/15`. The download of a hosted image accepts them for HTTPS, where the certificate proves the host; the web tools keep refusing them.

## Verification

`packages/image/image-generation/tests/request-formats.spec.ts` drives every format over HTTP. `packages/llm/llm-pi-ai/tests/image-operation.spec.ts` covers the model route. Tool, UI, Gateway, and policy tests cover references, saving, the single display of an image, ownership, and access. `apps/web/tests/image-generation.e2e.ts` adds a personal image model in the assembled application, creates an image, edits it, and turns the plugin's model choice. Real requests to Zhipu's `cogview-3-flash` finished with a hosted image. They exposed that its `quality` accepts only its own two values. On the test computer a proxy tool closed the connection to that file's host, so its download through this feature remains unverified; the file itself, fetched outside the proxy, was a valid JPEG. The other providers' formats follow their documentation and were not exercised with real keys.
