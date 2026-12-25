---
description: "Read one finalized assistant reply from Session storage in approved segments."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-read-aloud

English | [中文](README.zh.md)

## Summary

The `readAloud` Remote locates a stored assistant message, extracts its readable text and returns a playback plan. Browser requests identify segments by range. The Host alone supplies the text.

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

Use `follow()` for status and voice choices. Keep `authorize()` open for each approved cloud reply and pass the grant with each `synthesize()` call. For a fixed Host sentence, open `authorizeSample()` separately and pass its single-use grant to `sample()` for the confirmed language and voice.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The controller flushes a live Session and reads only finalized assistant text blocks from its log. It checks the stored message identity, sequence number, segment bounds and voice, then streams whole PCM frames.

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

- Fenced code, tables, tool calls and private reasoning are omitted. Only segments not yet requested can be prevented from reaching the service.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
