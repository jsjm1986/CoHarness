---
description: "Control paced reply playback and voice samples in the browser."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-read-aloud

English | [中文](README.zh.md)

## Summary

The optional Web plugin contributes a Read aloud action below finalized replies and a voice selector in Plugins.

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

Select Read aloud, check the destination and confirm sending this reply. Select Stop reading to close the stream and discard queued audio. The voice selector offers a separate confirmation to play a fixed sample.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The action owns one player. Starting another reading or sample replaces it. The Client requests another segment only as playback approaches the buffer threshold. Session exit and plugin disposal abort outstanding work.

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

- Playback requires Web Audio and a user gesture. A new reading always requires fresh cloud approval.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
