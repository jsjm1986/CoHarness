# Image generation

English | [中文](image-generation.zh.md)

Types and formats of `ctx.imageGeneration`. The [package README](../../packages/image/image-generation/README.md) covers setup and settings, and [generate_image](../../packages/image/tool-image-generation/README.md) covers the tool.

## Image models

An image model is a model entry with `kind: image-generation`. It belongs to a personal, project, or organization provider and follows that provider’s access rules. A runtime lists the ones it may call; a required access policy that is not loaded yields none.

```ts type-equiv
/** One image model the current runtime may call. */
interface ImageModelChoice {
  /** Provider route id. */
  readonly provider: string
  /** Provider name shown to people. */
  readonly providerName: string
  /** Model id sent to the provider. */
  readonly model: string
  /** Model name shown to people. */
  readonly modelName: string
  /** Whether the model accepts reference images. */
  readonly acceptsReferences: boolean
}
```

```ts type-equiv
/** Callable image models and the one a request without a choice uses. */
interface ImageModelCatalog {
  /** Callable models in provider order. */
  readonly models: readonly ImageModelChoice[]
  /** Model the next image uses, or null when the stored choice is unavailable or no model exists. */
  readonly current: ImageModelChoice | null
  /** Names of providers whose models could not be listed. */
  readonly failures: readonly string[]
}
```

## Requests

```ts type-equiv
/** Rendering effort requested from the provider; `auto` leaves the choice to it. */
type ImageQuality = 'auto' | 'low' | 'medium' | 'high'
```

```ts type-equiv
/** Output fields of one image request; an absent field is left out of the provider request. */
interface ImageOutputOptions {
  /** Pixels such as `1536x1024`, a ratio such as `16:9`, a tier such as `2K`, or a ratio with a tier. */
  readonly size?: string
  /** Rendering effort; absent or `auto` leaves the choice to the provider, and so does a format without this option. */
  readonly quality?: ImageQuality
  /** `transparent` asks for an image without a background. */
  readonly background?: 'transparent'
}
```

```ts type-equiv
/** One image to create or edit. */
interface GenerateImageRequest extends ImageOutputOptions {
  /** Complete description of the wanted image. */
  readonly prompt: string
  /** Images to edit or to follow; empty creates a new image. */
  readonly references: readonly ImageAttachmentRef[]
}
```

The service appends the prepared request to the session as `image/generation-request` before it is sent. The event holds no key and no image bytes.

```ts type-equiv
/** Exact secret-free provider request, recorded in the session log before dispatch. */
interface ImageGenerationRequest {
  /** Request format, which also decides where the reference images are placed. */
  readonly api: LlmImageApi
  /**
   * Endpoint URLs in the order they are tried. A later one is used only after
   * the previous one answered that the path does not exist.
   */
  readonly endpoints: readonly string[]
  /** Request fields in that format, without the reference images. */
  readonly body: Readonly<Record<string, unknown>>
  /** Reference images sent with the request, in order. */
  readonly references: readonly ImageAttachmentRef[]
}
```

```ts type-equiv
/** One image exactly as the provider returned it. */
interface GeneratedImage {
  readonly data: Uint8Array
  /** Media type read from the bytes, not from the provider's claim. */
  readonly mediaType: ImageMediaType
}
```

```ts type-equiv
/** A finished image and the model that produced it. */
interface GenerateImageResult extends GeneratedImage {
  readonly model: ImageModelChoice
}
```

## Request formats

`imageApi` on a model entry selects one of these formats. Without it the provider’s host decides, then the model name.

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

## Failures

A failed request rejects with an `LlmError`; nothing is retried and no other model is tried.

| Code | Meaning |
|---|---|
| `IMAGE_MODEL_UNAVAILABLE` | No image model is callable, or the selected one was withdrawn. |
| `IMAGE_REFERENCES_UNSUPPORTED` | The model or its format does not take these reference images. |
| `IMAGE_OPTION_UNSUPPORTED` | The size is not understood, or the format has no transparent background. |
| `IMAGE_GENERATION_EMPTY` | The provider answered without an image; the message repeats its reason. |
| `IMAGE_GENERATION_FAILED` | The provider refused or failed. |
| `IMAGE_DOWNLOAD_FAILED` | The image exists, but its address was refused or could not be reached. |

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctximagegeneration--imagegeneration"></a>

### `ctx.imageGeneration` — `ImageGeneration`

Owns the image-model choice and sends image requests through ordinary model policy.

```ts cordis-catalog
/**
 * List the image models this runtime may call and the one it uses by default.
 * @param signal - cancellation of the catalog reads.
 * @returns callable models, the current choice, and providers that failed to answer.
 */
@Remote('models') async models(signal: AbortSignal): Promise<ImageModelCatalog>

/**
 * Whether a request could reach an image model. A provider that fails to
 * answer counts, so a passing outage does not withdraw the capability.
 * @param signal - cancellation of the catalog reads.
 * @returns whether at least one image model is callable or unknown.
 */
async available(signal: AbortSignal): Promise<boolean>

/**
 * Create or edit one image with the current model. The request is recorded in
 * the session before it is sent and is never retried, because a provider may
 * charge for each attempt.
 * @param request - prompt, reference images, and output options that replace the configured defaults.
 * @param session - conversation that asks for the image and is charged for it.
 * @param signal - cancellation of the whole request.
 * @returns the image exactly as the provider produced it.
 * @throws {LlmError} when no model is available, the model cannot use reference images, or the provider fails.
 */
async generate(request: GenerateImageRequest, session: Session, signal: AbortSignal): Promise<GenerateImageResult>
```

Types: [Session](session.md)

Source: [`packages/image/image-generation/src/index.ts`](../../packages/image/image-generation/src/index.ts)
<!-- END GENERATED cordis-surface -->
