---
description: "让模型在对话中生成和修改图片，并保存原始文件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-image-generation

[English](README.md) | 中文

## 概述

`dsh-tool-image-generation` 注册 `generate_image`。模型描述想要的图片，可以指定对话中的图片或文件来修改或参考，并收到成品图和它的 id。图片随对话保存；`save_path` 还会把服务商的原始数据写入新文件。只有当前运行环境能调用生图模型时，才向模型提供该工具。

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
- id: tool-image-generation
  name: '@deepseek-ai/dsh-tool-image-generation'
```

在每个允许生图的 agent preset 中挂载它，并在 host 层挂载 `dsh-image-generation`。自带的 preset 已经包含它。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `timeoutMs` | `300000` | 单次调用的协作式时限。 |
| `maxReferences` | `5` | 单次调用的参考图数量上限。 |

| 参数 | 行为 |
|---|---|
| `prompt` | 图片或改动的完整描述。 |
| `reference_images` | 本对话的图片 id（`sha256:...`，至少八位）或图片文件路径，按顺序。 |
| `size`、`quality` | 在本次调用中替换配置的默认值。 |
| `transparent_background` | 模型的接口格式没有该选项时会被拒绝。 |
| `save_path` | 保存原图的新文件。扩展名跟随真实格式，不会覆盖已有文件。 |

参数、参考图和写入权限都在付费请求之前检查。之后如果保存失败，图片仍留在对话中，结果会说明原因。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

文件访问与其他文件工具一样，经过 `ctx.fs` 和 `fs/authorize-target` 策略。只有当前对话展示过的图片，其 id 才会被接受，因此调用无法读取其他对话的附件。

| 源文件 | 职责 |
|---|---|
| [index.ts](src/index.ts) | 工具定义、存储、保存。 |
| [references.ts](src/references.ts) | 参考图。 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [图片生成服务](../image-generation/README.zh.md)——模型选择和接口格式。
- [工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-image-generation)——准确的 schema。
- [Web 界面](../../client/ui-image-generation/README.zh.md)——图片如何展示。

-----

<a id="model-experience"></a>
## 模型体验

### 工具 schema

#### 模型看到的内容

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-image-generation)中的 `generate_image` 定义，仅在有生图模型可用的步骤中出现。

#### Token 影响

每次请求一份工具定义。

#### KV Cache 影响

添加第一个或收回最后一个生图模型会改变工具列表，使缓存前缀重写一次。

### 工具结果

#### 模型看到的内容

第一行写明生图模型、媒体类型、像素尺寸和图片 id；设置了 `save_path` 时，第二行写明保存的文件。图片本身以图片块跟在后面。不支持图片输入的模型收到文字和附件占位符。

##### 图片结果

```markdown
Generated with <model>: image/png, 1024x1024 px, image id sha256:....
Original file: <path> (the extension names the real format, image/png; do not rename it).
```

#### Token 影响

每次调用一张图片和一两行文字。

#### KV Cache 影响

无；结果只会追加。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **每次调用一张图片**——多个变体需要分别调用，这些调用可以同时进行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

无。

</details>
