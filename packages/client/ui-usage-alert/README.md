---
description: "Gateway usage-quota alerts in the global Harness shell overlay"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-usage-alert

English | [中文](README.zh.md)

Gateway quota warnings in the global Web shell. The browser plugin contributes one `shell.overlay` entry. Its apply-side callback reads the authenticated same-origin `/account/api/usage` summary once on mount through the shared streaming 16 MiB response budget; the presentation component displays only durable natural-month 80%/100% crossings already computed by the gateway. Removing the overlay cancels its pending read. The shell omits the advisory if the read fails or the response contains an invalid month, metric, threshold, or timestamp.

## Summary

Use `dsh-client-ui-usage-alert` for Gateway quota warnings in the Web shell. One `shell.overlay` entry reads the authenticated `/account/api/usage` summary on mount and displays the durable natural-month 80%/100% crossings already computed by the gateway; a failed advisory read leaves the shell unchanged.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

None, as the browser-side quota warning projection registers nothing model-facing.

#### KV Cache effect

None; the package never assembles or sends provider requests.

## Known Limitations and Deferred Work

- **Mount-time refresh only** — a threshold crossed while one tab remains open appears after the next page load; the gateway remains the durable alert owner.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
