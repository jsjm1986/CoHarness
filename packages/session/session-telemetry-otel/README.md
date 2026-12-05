---
description: "OpenTelemetry backend for the DeepSeek Harness telemetry seam: hands captured session records to the OTel JS SDK's log pipeline"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-telemetry-otel

English | [中文](README.zh.md)

The OpenTelemetry backend for [Session telemetry](../session-telemetry/) exports session history after recorded feedback. The upload uses the OTel JS SDK with a byte- and count-bounded processor and OTLP/HTTP exporter. The logger scope is `@deepseek-ai/dsh-session-telemetry-otel`. Each batch includes `service.name` and `service.version` from `APP_IDENTITY`, plus the anonymous `user.id` stored in `$DSH_HOME/.anonymous-user-id`. Deleting that file resets the identifier.

## Summary

`dsh-session-telemetry-otel` exports session records through the OTel JS SDK only after new explicit feedback, for all users and providers, including `deepseek-official`. `FEEDBACK_ONLY` releases the canonical prefix through that feedback, including context; later records wait for the next explicit feedback. `DISABLED` constructs no transport. The bounded queue can finish an authorized upload without another user interaction or model call. Deployments own their redaction rules.

## Table of Contents

- [Config](#config)
- [What leaves the machine](#what-leaves-the-machine)
- [Field mapping](#field-mapping)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="config"></a>
## Config

```yaml
- id: session-telemetry-otel
  name: '@deepseek-ai/dsh-session-telemetry-otel'
  config:
    mode: FEEDBACK_ONLY       # plugin default; the base bundle selects DISABLED
    shutdownTimeoutMillis: 3000 # optional; defaults to 3000
    exporter:                # passed verbatim to the SDK's OTLP/HTTP log exporter
      url: https://collector.example.com/v1/logs
      headers:
        authorization: !!js `Bearer ${process.env.OTLP_TOKEN}`
    maxRequestBytes: 4000000 # optional; uncompressed request ceiling, never above 4,000,000
    processor: {}            # optional; count/queue/cadence/watchdog knobs of the bounded processor
```

| `mode` | Behavior |
|---|---|
| `FEEDBACK_ONLY` | Plugin default. Recording or updating Session feedback projects and redacts the canonical log through that event. Later records stay local until further feedback. |
| `DISABLED` | Base-bundle default. Feedback stays in the local Session log. The service creates no OTel transport. |

TypeScript uses `SessionTelemetryMode.FEEDBACK_ONLY` and `SessionTelemetryMode.DISABLED`. Serialized Cordis configuration uses the corresponding strings.

A canonical `feedback/record`, `feedback/message-put`, or `feedback/message-delete` appended to the current Session authorizes the upload. For message feedback, the payload must identify that Session. Inherited feedback and events emitted independently of the canonical log cannot authorize an upload. Public `ctx.sessionTelemetry.emit()` calls are discarded.

The service reports `feedback-only` or `disabled` through the [Session telemetry sharing status](../session-telemetry/README.md#the-sharing-disclosure) for the feedback acknowledgement.

`exporter.url` is required in `FEEDBACK_ONLY`, has no default, and must parse as `http(s)`; it is optional and unused in `DISABLED`. In uploading modes, `shutdownTimeoutMillis` is a positive finite DSH-owned outer deadline that defaults to 3000 ms. `maxRequestBytes` bounds each OTLP request in uncompressed UTF-8 bytes, envelope included, and may lower but never exceed the collector ceiling of 4,000,000; every `processor` knob (`maxQueueSize`, `maxExportBatchSize`, `scheduledDelayMillis`, `exportTimeoutMillis`) must be a positive integer no greater than 2,147,483,647, and `maxExportBatchSize` must not exceed `maxQueueSize` — all of these fail at plugin load. The processor measures each record once through the SDK's own request serializer and packs requests greedily under the byte and count limits; a single oversized record is diagnosed once through `ctx.logger.warn` and dropped rather than truncated, never blocking later records, and a full queue rejects new records the same way. One HTTP request owns the transport slot until settlement: `processor.exportTimeoutMillis` is a watchdog warning, not an abort. Both SDK option blocks pass through whole except self-observability metering (`selfObsMeterProvider`, which has no owning MeterProvider) and `exporter.httpAgentOptions`, which this package wraps so every transport agent is tracked for shutdown teardown; every other `OTLPExporterNodeConfigBase` field (`headers`, `timeoutMillis`, `compression`, `keepAlive`, …) reaches the exporter, and transport retry and socket behavior under sustained failure remain the SDK exporter's. The processor logs a failed exporter flush and continues draining later queued batches. During shutdown the provider awaits the drain plus `exporter.forceFlush()`, which can remain pending when the transport never obtains a socket; if it does not settle by `shutdownTimeoutMillis`, the queued records are dropped, the contained shutdown failure is logged through the coordinator, and application teardown continues. Either way — deadline or clean completion — every tracked transport agent is then destroyed, so a hung in-flight request fails instead of lingering and the idle keepAlive sockets the SDK's no-op transport shutdown leaves behind cannot hold the process open.

<a id="what-leaves-the-machine"></a>
## What leaves the machine

In uploading modes, records carry the complete `event.data` as the seam's `session-telemetry/record` waterfall returns it — user and assistant message content, tool arguments and results (command output, file contents), the full system prompt and tool schemas (`request/header`), todo text, compaction summaries, hook `stderrSummary`, feedback text, and the session `cwd` (a local path). The seam ships no redaction rules: with no `session-telemetry/record` listener mounted, that is the raw captured copy, so a deployment exporting beyond a trusted boundary mounts its own rules (see [the seam README](../session-telemetry/README.md#the-redact-waterfall)). Feedback triggers replay with the mounted redaction rules. The backend retains no telemetry copy before feedback. Provider credentials never appear regardless: adapter API keys are constructor parameters, not session events, so they are structurally absent from the log and therefore from telemetry. `DISABLED` does not construct the SDK pipeline or hand any capture to a backend.

<a id="field-mapping"></a>
## Field mapping

Seam record → SDK log record: `time` → `timestamp`/`observedTimestamp`; `severity` → `severityNumber`/`severityText` (INFO 9 / WARN 13 / ERROR 17); `body` → the structured log body; `attributes` verbatim. Receivers dedupe on `(session.id, event.seq)` and alert on severity. Feedback releases a bounded prefix, so the absence of a `shutdown` record does not indicate a crash. Feedback can release inherited events in the Session’s own stream. The `session.parent_id` and `session.seed_length` attributes identify the inherited prefix. A resumed local log may contain synthetic closers that were never exported; the wire stream stays faithful to records actually handed to the SDK.

<a id="model-experience"></a>
## Model Experience

None, as the backend forwards seam records into the OTel SDK pipeline and registers nothing model-facing.

#### KV Cache effect

None; the package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Upstream experimental tree** — `@opentelemetry/sdk-logs` is still published from the upstream experimental tree; SDK API churn lands here and only here — the seam contract does not move.

- **Live-collector behavior belongs to the SDK exporter** — authentication, TLS, throttling, and other real OTLP deployment behavior follow the upstream SDK rather than a package-owned compatibility layer.
- **Feedback-time snapshot** — `FEEDBACK_ONLY` retains no telemetry-owned copy before feedback. It reads and redacts the current canonical log when feedback is recorded; a crash before feedback uploads nothing, and policy changes before feedback affect what that replay exports.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
