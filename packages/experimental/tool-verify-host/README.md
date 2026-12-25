---
description: "Run a fixed administrator-defined task with selected Session changes on a dedicated verification host."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-tool-verify-host

English | [中文](README.zh.md)

## Summary

`verify_on_host` submits selected changes for a single foreground check. The tool is disabled by default. It requires dedicated verification authorization, a registered host and an interactive user.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Enable the plugin only in a managed deployment with workspace change tracking, interactive approval and sandbox policy. Return to the Session’s original project root before selecting changes. Supply a positive `target_id`, a configured `task`, changed relative paths in `files` and an optional `timeoutMs`. Check the first connection prompt. For every run, review the repository commit, temporary directory, exact arguments, file names, byte counts, SHA-256 digests and deletions before approving.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The Host calls `verificationAuthorization.resolveForTool()` for every operation. It verifies the dedicated machine identity, snapshots eligible Session changes, checks them again after approval and applies the approved bytes to a temporary copy. It requires full file sandbox enforcement and closes the connection after cleanup. The Session working directory and ordinary SSH selection remain unchanged. The transfer stays bound to the SSH connection that described the commit. Replacing the connection or the workspace review provider during selection invalidates the check. The optional authorization service must remain present while the tool is registered.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[SSH transport](../../ssh/ssh/README.md)

-----

<a id="model-experience"></a>
## Model Experience

### Dedicated verification

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-experimental-tool-verify-host) describes `verify_on_host`. Results carry success, process status and bounded output with a truncation flag.

#### Token effect

The tool schema is present while enabled and authorized. Arguments, exit status, output and failures enter normal tool history.

#### KV Cache effect

Tool availability changes the schema prefix. Each call appends to existing history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The verification machine needs a Linux sandbox with full enforcement through bubblewrap or Landlock. Partial enforcement, including macOS Seatbelt, cannot run a verification.
- Use a dedicated verification account without production credentials. File sandboxing restricts writes. It does not isolate reads or network access. The administrator must restrict networking and access to sensitive files on the verification machine.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
