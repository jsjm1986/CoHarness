---
description: "Show generated images in the conversation and choose the image model in settings."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-image-generation

English | [中文](README.zh.md)

## Summary

The Web app shows a generated image directly in the reply. A row reports progress while the provider works, the finished image opens at full size, and it can be downloaded or saved to My Documents. Below the provider list on the Models page, people choose the image model, the default size, and the quality. The Plugins page shows the same form with the switch that turns image generation off.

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

Mount it with the conversation UI and the Host's `dsh-image-generation`. The standard Web composition includes both. The package has no configuration fields.

The model list contains the person's own image models and those granted to them. In a project it contains the project's models, and members who do not manage the project see the form read-only. A selected model that is no longer available stays visible and is marked. While the Host does not run image generation, the form is absent.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

A finished Turn folds its tool rows, so the images also appear above the reply actions. One session-scoped store records which calls the reply shows; their rows then stay collapsed, and each image appears once. Images load through the conversation's session-authorized URLs.

The Plugins entry uses the id of the Host row `image-generation`, so the page adds that row's state and switch.

| Source | Responsibility |
|---|---|
| [GenerateImageRow.tsx](src/client/GenerateImageRow.tsx) | Tool row. |
| [TurnImages.tsx](src/client/TurnImages.tsx) | Images of a finished Turn. |
| [ImageModelSettings.tsx](src/client/ImageModelSettings.tsx) | Model choice and defaults. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Image generation service](../../image/image-generation/README.md) — settings and request formats.
- [Models settings](../ui-settings-models/README.md) — where image models are added.

-----

<a id="model-experience"></a>
## Model Experience

None, as this package only displays settings and finished images; `dsh-tool-image-generation` owns the tool and its results.

#### KV Cache effect

None.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Images created inside `run_code`** — they appear in the call's details, not above the reply.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
