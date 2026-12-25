# 图片生成

[English](image-generation.md) | 中文

`ctx.imageGeneration` 的类型和接口格式。设置方法见[包 README](../../packages/image/image-generation/README.zh.md)，工具见 [generate_image](../../packages/image/tool-image-generation/README.zh.md)。

## 生图模型

生图模型是带有 `kind: image-generation` 的模型条目。它属于个人、项目或组织的服务商，并遵循该服务商的访问规则。运行环境只列出自己可以调用的模型；必需的访问策略尚未加载时，列表为空。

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

## 请求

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

服务在发送之前把准备好的请求以 `image/generation-request` 写入会话。该事件不含密钥，也不含图片数据。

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

## 接口格式

模型条目上的 `imageApi` 选择其中一种格式。没有设置时，先看服务商的地址，再看模型名。

| 格式 | 自动识别的范围 | 参考图 |
|---|---|---|
| `openai-images` | 下面没有列出的所有路由：GPT Image、DALL·E、智谱 CogView 和 GLM-Image、多数中转站 | 以表单上传到 `images/edits` |
| `openai-chat` | 中转站上的 Gemini 生图模型 | 消息内容 |
| `openai-responses` | `openai-responses` 路由上的对话模型，由它调用生图工具 | 消息内容 |
| `google` | Google 官方地址，以及 `google-generative-ai` 路由 | 内联数据 |
| `openrouter` | `openrouter.ai` | `input_references` |
| `seedream` | 火山方舟和 BytePlus | `image` |
| `dashscope` | 阿里云百炼：Qwen-Image、万相 | 消息内容 |
| `minimax` | MiniMax | 一张人物参考图 |
| `siliconflow` | 硅基流动 | 最多三张 |
| `xai` | xAI | 以 JSON 发到 `images/edits` |
| `flux` | Black Forest Labs，结果从任务中领取 | 最多八张 |

## 失败

请求失败时以 `LlmError` 拒绝；不会重试，也不会改用其他模型。

| 代码 | 含义 |
|---|---|
| `IMAGE_MODEL_UNAVAILABLE` | 没有可调用的生图模型，或选中的模型已被收回。 |
| `IMAGE_REFERENCES_UNSUPPORTED` | 模型或其格式不接受这些参考图。 |
| `IMAGE_OPTION_UNSUPPORTED` | 无法识别尺寸，或该格式没有透明背景。 |
| `IMAGE_GENERATION_EMPTY` | 服务商的回复中没有图片；错误信息会带上它给出的原因。 |
| `IMAGE_GENERATION_FAILED` | 服务商拒绝或失败。 |
| `IMAGE_DOWNLOAD_FAILED` | 图片已生成，但它的地址被拒绝或无法访问。 |

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [Session](session.zh.md)

Source: [`packages/image/image-generation/src/index.ts`](../../packages/image/image-generation/src/index.ts)
<!-- END GENERATED cordis-surface -->
