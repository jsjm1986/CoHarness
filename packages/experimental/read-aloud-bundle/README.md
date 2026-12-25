---
description: "Enable independent, opt-in cloud reading of assistant replies."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-read-aloud-bundle

English | [中文](README.zh.md)

## Summary

This optional Web bundle adds the synthesis registry, a cloud provider, the Host controller and browser controls. Installation alone sends no text.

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

An administrator sets `COHARNESS_CLOUD_READ_ALOUD=1` and configures the Host credential. Optional `COHARNESS_CLOUD_READ_ALOUD_ENDPOINT` and `COHARNESS_CLOUD_READ_ALOUD_CREDENTIAL_REF` choose a compatible HTTPS endpoint and a separate credential reference. Enable Read aloud in Plugins and confirm each reply or sample. Dictation has its own switch and approval.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The `cordis.patch.yml` rows select `deepseek-tts` and mount the [provider](../text-to-speech-deepseek/README.md), controller and Web action. The service stores voice preferences independently of the Session log.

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

- Already requested segments and samples may incur charges.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
