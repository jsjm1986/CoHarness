---
description: "Select tools and instructions per SDK session with the same agent presets as the Web profile."
kind: "package-bundle"
---

# `@deepseek-ai/dsh-sdk-preset`

English | [中文](README.zh.md)

## Summary

Run `dsh --profile sdk-preset` to choose tools and instructions for each SDK session. The profile combines the [SDK server](../sdk-app/README.md) with the [agent preset registry](../../preset/agent-preset-registry/README.md). New sessions record their chosen preset. Resuming a session reuses the saved selection even after the default changes.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Select `profile: "sdk-preset"` in TypeScript or `profile="sdk-preset"` in Python. The launcher installs the same preset directory used by Web. The default is `standard`. Use a profile patch to select another installed preset for new sessions.

```yaml
- id: agent-preset-registry
  config:
    default: minimal
```

The latest `agent-preset/selected` event takes priority over the header. A session with neither uses the current default. An unknown preset stops creation or restoration. The separate `permissionMode` option controls the sandbox and approvals on resume.

The [profile patch](cordis.patch.yml) keeps persistence, MCP connections, memory and document access on the host. Gateway launches use the managed document provider. Local launches store documents under `DSH_HOME/documents`.

The `standard` and `ptc` presets own their document tool registrations. Loading the `office` skill enables all three operations from the following step. The root SDK registration is disabled for this profile.

-----

<a id="model-experience"></a>
## Model Experience

### Session tools

#### What the model sees

The `standard` preset offers file tools such as `read` and `write`. The `minimal` preset exposes a persistent shell. The `ptc` preset exposes `run_code`, while `cordis` adds runtime inspection.

#### Token effect

Only the active preset contributes its tool descriptions and instructions to the session.

#### KV Cache effect

Changing a preset’s instructions or tool schemas can invalidate a cached request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Saved presets must remain available.** Keep the preset and its plugin dependencies installed when moving a session to a different host.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
