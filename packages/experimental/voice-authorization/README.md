---
description: "Bind a temporary cloud voice grant to its approving participant and action."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-voice-authorization

English | [中文](README.zh.md)

## Summary

Host controllers create independent `VoiceGrants` instances for dictation and playback. A live Client stream holds one operation. Grants are neither persisted nor sent to the speech provider.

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

Issue a grant only for the confirmed origin and active provider. Use `claim()` immediately before each recording upload or segment request. The Host checks the current participant and Session access on each claim.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

An approval ends with its stream, credential generation, provider registration or participant lifetime. Changing the credential invalidates pending transfers. A custom origin cannot receive the default DeepSeek credential.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Voice input subsystem](../../../docs/subsystems/voice-input.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as voice operations add no model input.

#### KV Cache effect

No change to the request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Revocation cannot recall an already submitted recording or text segment.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
