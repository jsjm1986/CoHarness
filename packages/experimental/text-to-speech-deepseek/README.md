---
description: "Synthesize individual text segments with the DeepSeek speech API."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-text-to-speech-deepseek

English | [中文](README.zh.md)

## Summary

This optional provider streams 24 kHz mono PCM for a confirmed reading or sample. It stays off until enabled.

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

Enable `text-to-speech-deepseek` through the [read-aloud bundle](../read-aloud-bundle/README.md) or set `enabled: true` in a trusted composition. The default `deepseek-tts` endpoint is `https://api.deepseek.com/v1/tools/tts`. `credentialRef` defaults to `DEEPSEEK_API_KEY`. A different HTTPS origin requires a separate credential reference.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

Each request specifies the approved text, `voice_id`, PCM output and disabled server Markdown filtering. The Host rejects redirects and limits idle time while waiting for audio. It returns classified errors without the upstream response body.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Read-aloud subsystem](../../../docs/subsystems/read-aloud.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as voice operations add no model input.

#### KV Cache effect

No change to the request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The provider offers `stella` and `tide`. Each call accepts up to 5,000 UTF-16 code units.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
