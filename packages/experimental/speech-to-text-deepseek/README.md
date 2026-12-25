---
description: "Recognize a confirmed recording with the DeepSeek speech API."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-speech-to-text-deepseek

English | [中文](README.zh.md)

## Summary

This optional Host provider submits a bounded WAV recording for cloud transcription. It stays off until enabled.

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

Enable `speech-to-text-deepseek` through the [voice bundle](../voice-input-bundle/README.md) or set `enabled: true` in a trusted composition. The default `deepseek-asr` endpoint is `https://api.deepseek.com/v1/tools/asr`. `credentialRef` names a Host secret and defaults to `DEEPSEEK_API_KEY`. For another HTTPS origin set `endpoint` and use a separate credential reference.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

Activation checks only credential availability. A call resolves its own key, rejects redirects and submits one multipart `file`. WAV duration, request bytes, response bytes and time are bounded. The Client receives the transcript or a classified failure. Updating the selected credential cancels pending uploads and discards late transcripts. A new recording resolves the replacement credential.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Voice input subsystem](../../../docs/subsystems/voice-input.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as recordings and preparation remain outside model requests; ordinary user submission owns any later text.

#### KV Cache effect

No direct effect; ordinary submission owns the message content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Language detection is automatic. A failed request never falls back to another provider.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
