---
description: "Choose an image model and send one governed image request in the format its provider serves."
kind: "package-reference"
---

# @deepseek-ai/dsh-image-generation

English | [中文](README.zh.md)

## Summary

`dsh-image-generation` provides `ctx.imageGeneration`: the image models a runtime may call, the default choice, and one request per image. Image models come from the ordinary model settings, so a personal model stays with its owner, and a company model reaches the people, roles, and projects an administrator grants it to. The package supports the formats of the major image providers and recognizes the right one from the endpoint and model name. Requests use the model route's key, access policy, resource budget, and usage records.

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
- id: image-generation
  name: '@deepseek-ai/dsh-image-generation'
```

Add an image model under Settings > Models, or in the administrator's model management, and set its purpose to image generation. The first callable image model is used until someone selects one. A selected model that is withdrawn stops image generation with an explanation; another model never replaces it silently.

| Field | Default | Meaning |
|---|---|---|
| `route.provider`, `route.model` | first callable model | Selected image model. |
| `size` | provider's choice | Pixels (`1536x1024`), a ratio (`16:9`), a tier (`2K`), or a ratio with a tier (`16:9 2K`). |
| `quality` | `auto` | `low`, `medium`, `high`, or the provider's choice. |
| `maxResponseBytes` | 64 MiB | Largest provider reply, and largest separately hosted image. |
| `pollIntervalMs` | `1000` | Pause between status reads of a provider that works in the background. |

The first three fields are personal settings. In a project they belong to the project, and only its managers may change them.

### Request formats

| Format | Recognized automatically for | Reference images |
|---|---|---|
| `openai-images` | Every route not listed below: GPT Image, DALL·E, Zhipu CogView and GLM-Image, most gateways | Form upload to `images/edits` |
| `openai-chat` | Gemini image models on a gateway | Message content |
| `openai-responses` | A chat model on an `openai-responses` route, which calls the image tool | Message content |
| `google` | Google's own host, and `google-generative-ai` routes | Inline data |
| `openrouter` | `openrouter.ai` | `input_references` |
| `seedream` | Volcengine Ark and BytePlus | `image` |
| `dashscope` | Alibaba Cloud Model Studio: Qwen-Image, Wan | Message content |
| `minimax` | MiniMax | One character reference |
| `siliconflow` | SiliconFlow | Up to three |
| `xai` | xAI | JSON to `images/edits` |
| `flux` | Black Forest Labs, collected from a job | Up to eight |

A model entry may set `imageApi` to one of these names when a gateway needs another format. A size is converted to what the format accepts: exact pixels stay exact where pixels are allowed, and otherwise become the nearest ratio and tier. A quality the format does not have is left out. A transparent background or too many reference images fail before anything is sent, because dropping them would change the result.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`generate()` prepares the `image-generation` model operation, appends the secret-free request to the session as `image/generation-request`, and runs it. The model adapter owns endpoint and key; `prepareImageRequest()` owns the transport. An image request is never repeated, because a provider may charge for each attempt. Only HTTP 404, HTTP 405 or an HTTP 200 response with both an HTML media type and an HTML document prefix selects the next base URL. A generic media type alone never triggers another submission. Status reads and downloads are free and are repeated a few times.

A provider may host the finished image elsewhere. That file is fetched without the key, and only from a public address or the endpoint's own origin. Local proxy tools that answer DNS from `198.18.0.0/15` are accepted for HTTPS, where the certificate proves the host. A FLUX job is collected only from the origin that accepted it or another HTTPS host of FLUX's own domain.

| Source | Responsibility |
|---|---|
| [index.ts](src/index.ts) | Service, settings section, model catalog. |
| [request.ts](src/request.ts) | Transport, job collection, errors, usage. |
| [apis/](src/apis/index.ts) | One definition per request format, and the automatic choice. |
| [hosted-image.ts](src/hosted-image.ts) | Download rules. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Image generation reference](../../../docs/subsystems/image-generation.md) — types, events, and service methods.
- [generate_image](../tool-image-generation/README.md) — the tool the model calls.
- [pi-ai adapter](../../llm/llm-pi-ai/README.md) — model entries, endpoints, and keys.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-image-generation`: this service sends the prompt that tool received and returns the image it shows.

#### KV Cache effect

None by itself.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Previews and masks** — partial previews and painted selections are not supported. An edit describes the change in words.
- **DashScope** — only models served by the synchronous multimodal endpoint work: Qwen-Image 2.0, Qwen-Image Edit, and Wan 2.6 or later.
- **Older builds** — a session that contains `image/generation-request` cannot be opened by a build without this package.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
