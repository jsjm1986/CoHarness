---
description: "Let the model create and edit images in a conversation and save the original file."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-image-generation

English | [中文](README.zh.md)

## Summary

`dsh-tool-image-generation` registers `generate_image`. The model describes a picture, optionally names images from the conversation or files to edit or follow, and receives the finished image beside its id. The image is stored with the conversation; `save_path` also writes the provider's original bytes to a new file. The tool is offered only while the runtime can call an image model.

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

```yaml
- id: tool-image-generation
  name: '@deepseek-ai/dsh-tool-image-generation'
```

Mount it in each agent preset that may create images, beside a host-level `dsh-image-generation`. The shipped presets include it.

| Field | Default | Meaning |
|---|---|---|
| `timeoutMs` | `300000` | Cooperative time limit of one call. |
| `maxReferences` | `5` | Largest number of reference images in one call. |

| Argument | Behavior |
|---|---|
| `prompt` | Complete description of the image, or of the change. |
| `reference_images` | Image ids of this conversation (`sha256:...`, at least eight digits) or image file paths, in order. |
| `size`, `quality` | Replace the configured defaults for this call. |
| `transparent_background` | Refused for a model whose format has no such option. |
| `save_path` | New file for the original. The extension follows the real format, and an existing file is never replaced. |

Arguments, reference images, and write access are checked before the paid request. If saving fails afterwards, the image stays in the conversation and the result states the reason.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

File access goes through `ctx.fs` and the `fs/authorize-target` policy, like the other file tools. An image id is accepted only when the current conversation shows that image, so a call cannot read another conversation's attachments.

| Source | Responsibility |
|---|---|
| [index.ts](src/index.ts) | Tool definition, storage, saving. |
| [references.ts](src/references.ts) | Reference images. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Image generation service](../image-generation/README.md) — model choice and request formats.
- [Tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-image-generation) — exact schema.
- [Web UI](../../client/ui-image-generation/README.md) — how the image is shown.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The `generate_image` definition in the [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-image-generation), in steps where an image model is available.

#### Token effect

One tool definition per request.

#### KV Cache effect

Adding the first image model, or withdrawing the last one, changes the tool list and rewrites the cached prefix once.

### Tool result

#### What the model sees

One line names the image model, media type, pixel size, and image id; a second names the saved file when `save_path` was set. The image itself follows as an image block. A model without image input receives the text and the attachment placeholder.

##### Image result

```markdown
Generated with <model>: image/png, 1024x1024 px, image id sha256:....
Original file: <path> (the extension names the real format, image/png; do not rename it).
```

#### Token effect

One image and one or two lines per call.

#### KV Cache effect

None; results are appended.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **One image per call** — variants need separate calls, which may run at the same time.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
