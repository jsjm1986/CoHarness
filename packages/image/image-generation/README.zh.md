---
description: "选择生图模型，并按服务商支持的格式发送一次受管控的图片请求。"
kind: "package-reference"
---

# @deepseek-ai/dsh-image-generation

[English](README.md) | 中文

## 概述

`dsh-image-generation` 提供 `ctx.imageGeneration`：当前运行环境可以调用的生图模型、默认选择，以及每张图片一次的请求。生图模型来自普通的模型设置，因此个人模型只归本人使用，公司模型由管理员授权给用户、角色和项目。本包支持主流生图服务商的接口格式，并根据接口地址和模型名自动识别。请求沿用模型路由的密钥、访问策略、资源预算和用量记录。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

```yaml
- id: image-generation
  name: '@deepseek-ai/dsh-image-generation'
```

在“设置 > 模型”或管理员的模型管理中添加生图模型，并把用途设为“生成图片”。没有人选择时使用第一个可以调用的生图模型。选中的模型被收回后，生图会停止并说明原因，不会悄悄换成其他模型。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `route.provider`、`route.model` | 第一个可调用的模型 | 选中的生图模型。 |
| `size` | 由服务商决定 | 像素（`1536x1024`）、比例（`16:9`）、清晰度（`2K`），或比例加清晰度（`16:9 2K`）。 |
| `quality` | `auto` | `low`、`medium`、`high`，或由服务商决定。 |
| `maxResponseBytes` | 64 MiB | 服务商响应的上限，也是单独托管图片的上限。 |
| `pollIntervalMs` | `1000` | 对后台出图的服务商，两次查询状态之间的间隔。 |

前三个字段是个人设置。在项目中它们属于项目，只有项目管理者可以修改。

### 接口格式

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

中转站需要其他格式时，可以在模型条目中把 `imageApi` 设为上面的名称。尺寸会换算成该格式接受的写法：允许像素时保留准确像素，否则取最接近的比例和清晰度。格式没有的质量选项会省略。透明背景或过多的参考图会在发送前报错，因为省略它们会改变结果。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

`generate()` 准备 `image-generation` 模型操作，把不含密钥的请求以 `image/generation-request` 写入会话，然后执行。模型适配器负责接口地址和密钥，`prepareImageRequest()` 负责传输。图片请求从不重发，因为服务商可能按次收费。只有 HTTP 404、405 或同时具有 HTML 媒体类型和 HTML 文档开头的 HTTP 200 响应，才会触发尝试下一个 base URL。仅返回通用媒体类型不会触发重新提交。查询状态和下载不收费，会重试几次。

服务商可能把成品图放在别处。下载该文件时不带密钥，并且只接受公网地址或接口自身的来源。本地代理工具用 `198.18.0.0/15` 应答 DNS 时，仅对 HTTPS 放行，因为证书可以证明对方主机。FLUX 任务只向接受任务的来源或 FLUX 自有域名下的其他 HTTPS 主机领取。

| 源文件 | 职责 |
|---|---|
| [index.ts](src/index.ts) | 服务、设置分区、模型目录。 |
| [request.ts](src/request.ts) | 传输、任务领取、错误、用量。 |
| [apis/](src/apis/index.ts) | 每种接口格式一份定义，以及自动选择。 |
| [hosted-image.ts](src/hosted-image.ts) | 下载规则。 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [图片生成参考](../../../docs/subsystems/image-generation.zh.md)——类型、事件和服务方法。
- [generate_image](../tool-image-generation/README.zh.md)——模型调用的工具。
- [pi-ai 适配器](../../llm/llm-pi-ai/README.zh.md)——模型条目、接口地址和密钥。

-----

<a id="model-experience"></a>
## 模型体验

通过 `dsh-tool-image-generation` 间接影响：本服务发送该工具收到的提示词，并返回它展示的图片。

#### KV Cache 影响

自身没有影响。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **预览与涂抹**——不支持逐步清晰的预览和涂抹选区。修改图片时用文字描述改动。
- **DashScope**——只支持同步多模态接口提供的模型：Qwen-Image 2.0、Qwen-Image Edit，以及万相 2.6 及以上版本。
- **旧版本**——没有本包的版本无法打开含有 `image/generation-request` 的会话。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

无。

</details>
