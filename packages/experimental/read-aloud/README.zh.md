---
description: "分段朗读会话存储中经过用户确认的已完成助手回复。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-read-aloud

[English](README.md) | 中文

## 概述

`readAloud` Remote 查找已存助手消息，提取适合朗读的文字并返回播放计划。浏览器按范围请求各段，文本由 Host 提供。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

通过 `follow()` 观察状态和音色。每条获准云端朗读的回复都需要保持 `authorize()` 连接，并在每次 `synthesize()` 调用时携带授权。试听需要另行打开 `authorizeSample()`，并将一次性授权传给 `sample()`，按确认的语言和音色朗读 Host 预设句子。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

控制器刷新活跃会话，仅从日志读取已完成的助手文本块。它检查已存消息的标识、序号、分段范围和音色，随后输出完整 PCM 音频帧。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[朗读子系统](../../../docs/subsystems/read-aloud.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无，因为语音操作不增加模型输入。

#### KV 缓存影响

请求前缀不变。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 朗读省略围栏代码、表格、工具调用和内部推理。停止播放只能阻止尚未发出的请求。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
