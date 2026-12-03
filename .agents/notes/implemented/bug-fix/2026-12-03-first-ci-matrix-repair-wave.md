# Agent Note: Repair the latent defects surfaced by the first CI matrix run

Status: implemented

English | [中文](2026-12-03-first-ci-matrix-repair-wave.zh.md)

## Problem

The integrated product line was verified locally through the repository vitest suite, but several CI lanes execute surfaces that suite never covers: the gateway's own vitest project, the admin UI project, the performance benchmark workers, the real-Windows native specs, and the sandbox seatbelt end-to-end proofs. The first matrix execution on the integration pull request therefore surfaced latent defects that no environment had ever exercised:

- The Windows owner-store fixtures created their state directory with a plain `mkdir`, which is a permission no-op on Windows; the directory inherited the runner's broadly granted temporary-directory ACL, and the fail-closed privacy probe correctly refused it. The passing sibling spec demonstrates the intended pattern of tightening the directory ACL before acquisition.
- The Windows Job recovery spec asserted the exact argument array of a child-process `message` event, but Windows Node emits the send-handle argument explicitly (as `undefined`) where POSIX omits it.
- The administrator instance-control revocation probes posted a body carrying an `actorUserId` noise field. The strict generation schema of the runtime-management endpoints rejects any non-empty body that is not exactly `{generation}`, so stop and restart failed validation with 400 before the service-level admission re-verification that produces the expected 403; start never parses the body and therefore already passed. The schema rejection is deliberate fail-closed hardening: instance control never honors body-supplied attribution, and the endpoints always act on the session-authenticated actor.
- The SpacesInventory admin UI spec mocked `../language.ts` with only `adminLanguage`, omitting the `translateCopy` export that the presentation layer imports, so the module graph failed to load.
- The bash-sandbox seatbelt end-to-end expectations pinned `enforcement: 'full'`, contradicting the deliberate static classification of seatbelt as `partial` — external services can act with their own authority outside the process profile — which the sibling sandbox-local end-to-end already asserts correctly.
- The terminal I/O benchmark worker constructed its session configuration literally, so fields added to the production schema after the worker was written (`maxProtocolBufferBytes`, `promptTailGraceMs`) were `undefined`, collapsing the protocol buffer guard; and the driver emitted megabytes synchronously in one event-loop turn, which no real transport can do, defeating the watermark backpressure that a real pipe honors.
- The alignment matrix rows for `packages/test-support/llm-mock-server` and `packages/typert/loader` still declared `tracked` sovereignty after the Wave 6 serialization adaptations made them `adapted` in the authoritative manifest.

## Decision

Align each harness with the deliberate product behavior it measures, never the reverse. Windows fixtures tighten the owner directory ACL through the same `tightenPrivateFileAcl` the passing sibling spec uses, with `mode: 0o700` retained for POSIX. The Job spec asserts the message content rather than the platform-dependent argument arity. The revocation probes post an empty body so the request reaches the service-level admission re-verification they exist to prove. The language mock spreads the real module and overrides only `adminLanguage`, making it robust against future export additions. The seatbelt expectations assert `partial`, matching the documented classification. The benchmark worker mirrors every schema-materialized field explicitly and drives the stream the way a kernel pipe does — at most one 64 KiB pipe buffer per event-loop turn — so backpressure engages realistically. The matrix rows are corrected to the sovereignty the manifest already declares.

## Alternatives considered

Reordering validation after authority re-verification in the instance endpoints was rejected: input validation before authorization is secure because nothing executes, and complicating the endpoint ordering to satisfy a malformed probe would weaken the fail-closed schema contract for no security gain. Bundling the schemastery-resolved configuration into the benchmark worker was rejected because the plain-Node worker cannot resolve the vendored package; the explicit literal is the honest constraint, and its drift risk fails loud in the worker rather than silently.

## Consequences

The gateway lanes, the admin UI lane, the static lane, the seatbelt proof, and the Windows native specs carry first-time green coverage. The terminal I/O benchmark worker's endpoint invariants are aligned with the semantics the bounded-output design actually guarantees: the durable read path fills its byte cap exactly and must carry truncation evidence, while the per-operation viewport is bounded and non-empty but its exact fill and truncation flag are timing-accidental, because settlement during a backpressure pause is a genuine quiet-stream state that freezes the capture window wherever it stands. Whether idle inference should additionally treat a backpressure-paused stream as non-quiet remains an open semantic question for the performance-line owner. The repository vitest suite remains the wrong place to look for these surfaces; only the matrix exercises them.

## Verification

`tests/admin-api.spec.ts` revocation probes pass 3/3 locally; `tests/local-runtime-native-control.spec.ts` passes 5/5 on POSIX with the tightened fixture; the SpacesInventory spec passes 4/4; the bash-sandbox seatbelt end-to-end passes 5/5 on macOS; `verify-upgrade-records` reports every row conforming. The benchmark worker's five-MiB mode passes with real measurements after the transport repair. Windows-only paths are verified by the matrix itself.
