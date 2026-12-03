# Agent Note: Keep translation admission tied to committed Session data

Status: implemented

English | [中文](2026-12-03-durable-translation-lookup-and-reasoning-budgets.zh.md)

## Problem

Translating successive fragments repeatedly reads a growing Session history. A character limit on each request also leaves the number of paid requests for one reasoning block unbounded.

## Decision

A saved translation belongs to its exact provider, languages, source text and recipe in a durable Session. An index starts from committed request/result pairs and advances through appends verified through the live writer. A revision change outside these writes requires rereading the current source. Each live Session owns its index, and the translator keeps at most one cold Session index. Size limits govern retention while allowing a complete lookup on a cache miss. An incremental reader can request proof that the previous committed bytes still form the prefix. JSONL tracks digests for at most two such Sessions. A missing or changed prefix requires a new lookup against the committed log.

An expanded reasoning block accounts for its entire source, number of fragments and attempted translation calls, including retries and streaming edits. Once a limit is reached it shows the complete original. Already dispatched requests may have reached the selected service. Host-wide admission bounds parallel calls across readers; canceling a waiting disclosure frees its place. The native translation provider counts incoming UTF-8 text across stream fragments and preserves the first response-limit or HTTP failure if transport cleanup also fails.

## Alternatives considered

An event count alone cannot distinguish a same-length replacement. A browser-local concurrency limit also allows separate readers to consume provider capacity independently.

## Consequences

External changes can require a full read. Saved translations remain readable when the index reaches its capacity. Dismissing a panel leaves already admitted work charged to its Host slot until it settles.

## Verification

[Storage regressions](../../../../packages/experimental/translator/tests/storage.spec.ts) exercise durable reuse, changed sources and independent concurrent fragments. [Reasoning tests](../../../../packages/experimental/client-ui-cot-translation/tests/translation.client.spec.ts) cover complete input and changes during a pending request.
