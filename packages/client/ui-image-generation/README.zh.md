---
description: "在对话中展示生成的图片，并在设置中选择生图模型。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-image-generation

[English](README.md) | 中文

## 概述

Web 应用把生成的图片直接显示在回复中。服务商出图期间有一行显示进度，完成的图片可以放大查看、下载，或保存到“我的文档”。在“模型”页面的服务商列表下方，可以选择生图模型、默认尺寸和质量。“插件”页面显示同一份表单，并带有关闭图片生成的开关。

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

与对话界面和 Host 的 `dsh-image-generation` 一起挂载。标准 Web 组合已包含两者。本包没有配置字段。

模型列表包含本人的生图模型和授权给本人的模型。在项目中列出的是项目的模型，不管理该项目的成员只能查看表单。选中的模型不再可用时仍会显示并加以标注。Host 没有运行图片生成时，表单不会出现。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

Turn 结束后工具行会折叠，因此图片也显示在回复操作的上方。一个会话级 store 记录回复已经展示了哪些调用，这些调用的工具行保持折叠，每张图片只出现一次。图片通过对话的会话授权 URL 加载。

“插件”页面的条目使用 Host 行 `image-generation` 的 id，因此页面会加上该行的状态和开关。

| 源文件 | 职责 |
|---|---|
| [GenerateImageRow.tsx](src/client/GenerateImageRow.tsx) | 工具行。 |
| [TurnImages.tsx](src/client/TurnImages.tsx) | 已结束 Turn 的图片。 |
| [ImageModelSettings.tsx](src/client/ImageModelSettings.tsx) | 模型选择和默认值。 |

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [图片生成服务](../../image/image-generation/README.zh.md)——设置和接口格式。
- [模型设置](../ui-settings-models/README.zh.md)——在哪里添加生图模型。

-----

<a id="model-experience"></a>
## 模型体验

无。本包只显示设置和已生成的图片；工具及其结果由 `dsh-tool-image-generation` 负责。

#### KV Cache 影响

无。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **在 `run_code` 中生成的图片**——显示在该调用的详情里，不在回复上方。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

无。

</details>
