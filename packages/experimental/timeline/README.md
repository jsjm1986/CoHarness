---
description: "Track a task tree, record blockers, and optionally summarize elapsed intervals in a Session."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-timeline

English | [中文](README.zh.md)

## Summary

Add [the optional patch](cordis.patch.yml) to a profile and open `/timeline` in a Session. The right sidebar shows the task tree and report history. Use the composer strip to pause or resume tracking. A pause preserves earlier work. Remove the patch to turn the feature off.

Top-level tasks use the theme’s primary action color.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
  - [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The patch sets `reportsEnabled` to `false`. Turning reports on allows extra model requests, even when the sidebar is hidden. A direct plugin registration defaults to reports on. The default `intervalMs` is 900000 and `rollupFactors` is `[4, 4]`, producing periods of 15 minutes, one hour and four hours. Disabling scheduled reports preserves saved reports.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

Tasks, dependency changes, discussions and reports are Session facts. The task projection can be rebuilt after a restart. `/timeline @path` imports a checkpoint. Only an independent local runtime can continue an imported tree with `--continue`. Project writes require fresh permission for the destination Session.

-----

<a id="model-experience"></a>
## Model Experience

### Task tracking and reports

#### What the model sees

The agent uses `timeline_tree` and `timeline_tasks` to plan and update work. It uses `timeline_pull` to find unfinished work, `timeline_read` to inspect the plan, and `timeline_reply` to answer a discussion. Timeline supplies the current plan, reminders after missed updates, and notices when a task enters or leaves P0 or when you delete a task tree. If **Replace Todo tools** is on, Timeline takes the place of Todo. Workers report their results to the agent that owns the plan.

#### Token effect

Task planning uses the conversation’s normal model calls. Timed reports can use separate calls to the session’s selected provider and model. These calls use additional tokens.

#### KV Cache effect

Enabling Timeline adds tools and planning guidance to subsequent requests. The first report level reuses the latest eligible request prefix. Higher levels send the saved reports they summarize. If a draft fails validation, Timeline can send one separate repair request. The Session log stores the report request and references any reused prefix by sequence.

## Known Limitations and Deferred Work

- **Planning owner** — Do not enable the separate `@magolor/dsh-timeline` implementation in the same profile. The Host rejects competing task owners.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
