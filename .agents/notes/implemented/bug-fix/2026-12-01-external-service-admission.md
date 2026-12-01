# Agent Note: Retain authorization through external service admission

Status: implemented

English | [中文](2026-12-01-external-service-admission.zh.md)

## Problem

SSH connection configuration depends on grants that can change while the request waits for a target row. A Steward approval authorizes a statement whose full text may matter even when most of it is unchanged. DeepSeek Web responses can arrive incrementally without a declared size.

## Decision

Gateway retains the organization, account, computer permission, project assignment, qualification and share rows while reading SSH connection configuration. Target administration and project owner sharing keep their own existing eligibility rules. Steward SQL approvals include the exact statement submitted to the tool. DeepSeek Web transports use the shared bounded JSON reader for successful and error responses.

Streamable HTTP MCP checks the resolved endpoint scheme, keeps redirects on the same origin, and caps decoded input before SDK parsing. An open GET event stream has a per-event budget. Image admission checks decoded length against the attachment store’s limits before allocating image bytes. LSP caps the UTF-8 result of static configuration fanout before allocating the response array, while preserving the same framed receive limit.

Web provider removal stops selection, cancels in-flight operations, and waits for that provider to settle. Direct Web fetch can keep already validated IPv4 addresses if the DNS64 probe fails. IPv6 candidates require completed prefix discovery. Managed project fetches bind proxy CONNECT to a validated address while retaining origin Host and TLS verification. The pinned CONNECT dispatcher observes Undici's tunnel upgrade to detect establishment and forwards transport failures. A launch policy can delegate target validation to an exact operator-approved proxy origin.

## Alternatives considered

**Use an earlier authorization snapshot.** A request can wait behind a revocation. Locking the rows that authorize release makes concurrent decisions serialize with that release.

**Check the size advertised by the provider.** A streaming response can omit that size or exceed it. The shared reader counts bytes and stops accepting input at the configured service limit.

## Consequences

Configuration release checks the grants for the serving computer. Steward approvals retain the same execution rule and show the whole statement. Oversize Web responses use the provider's existing failure result. Browser model discovery uses one signal for its configured deadline and client disconnect. Database credential preparation and provider response handling share that signal; the provider request closes when the browser leaves or the deadline expires.
