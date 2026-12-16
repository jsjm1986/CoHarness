---
description: "Select an available voice and stream synthesized audio."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-text-to-speech

English | [中文](README.zh.md)

## Summary

`ctx.textToSpeech` routes text to a named provider. It owns availability updates and the current voice preference.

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

Set `defaultProvider` to a registered id. The `text-to-speech` settings section stores the voice selected through `configure()`. If the saved voice is unavailable, the next reading uses the first voice offered.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

`resolve()` checks the text limit and captures the exact provider and voice. `synthesize()` owns the stream until the listener stops or the provider leaves. Withdrawal ends active calls and rejects stale resolutions.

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

- Providers must emit signed 16-bit little-endian mono PCM and advertise their sample rate.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
