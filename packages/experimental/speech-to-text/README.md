---
description: "Named experimental transcription providers and cancellation ownership."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-speech-to-text

English | [中文](README.zh.md)

## Summary

This Service Definition selects named speech recognizers through `ctx.speechToText`. Consumers resolve their request before execution; providers register independently.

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

Cloud providers advertise their destination and credential availability. The Remote ties each approved recording to `providerLifetime(id)` so replacing a provider under the same id also cancels it. The [cloud recognizer](../speech-to-text-deepseek/README.md) registers only when explicitly enabled.

Load through the [voice input bundle](../voice-input-bundle/README.md), or compose the service with a provider and consumer. `defaultProvider` is required and selects an exact registered id; the bundle supplies `sensevoice-local`. `language` supplies the omitted language hint. A missing or duplicate provider fails explicitly. The selected provider's `location` tells you whether it processes audio on the host (`host-local`) or in the cloud (`cloud`).

Providers advertise preparation origins through `downloadSources`. `prepare(id, options)` forwards an optional `downloadSource` for one task; the provider validates the choice and refuses source changes during active preparation. Omission retains provider policy. Source choices are not persisted recognition preferences.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

`resolve()` pins the provider instance, recording, and language for the request. If that registration is withdrawn or replaced, `transcribe()` rejects the request. The service passes the recording only to the selected recognizer and never falls back to another one.

`defaultProvider` and `language` are volatile Config fields acting as composition defaults: `configure()` merges the supplied fields into the `speech-to-text` section through the `settings` service, and the running instance reads the registered scope's resolved values without remounting. `configure()` fails without `settings`, and rejects a language unsupported by the selected provider before saving. Providers advertise accepted language hints through `languages`; `resolve()` validates the selected hint before transcription. Provider-owned preparation is observed through complete `SpeechSnapshot` values; closing an observer never cancels preparation.

The selection scope follows the current optional Settings provider. Withdrawal restores live composition defaults and refuses preference writes; replacement binds the new provider’s persisted values and file. Readiness observers receive both transitions without restarting the speech registry or recognizers. Saving checks the binding again after persistence; a provider change rejects the acknowledgement even when the original file write already committed. Committed data stays in that file.

Provider withdrawal removes routing immediately and cancels accepted recordings. Concurrent disposer calls share one completion; registry shutdown also joins providers already removed from routing. Subscription cleanup failures are reported after accepted work settles.

The `./wave` helper validates canonical 16 kHz mono PCM16 WAV for the Remote consumer and the native recognition process. Both reject inconsistent headers and lengths before decoding samples.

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

- Only complete-recording transcription is supported. Streaming recognition and speech synthesis have no service methods.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
