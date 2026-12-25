---
description: "通过 DeepSeek 语音接口逐段合成音频。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-text-to-speech-deepseek

[English](README.md) | 中文

## 概述

此可选服务为经过确认的朗读或试听提供 24 kHz 单声道 PCM 流，默认关闭。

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

通过[朗读组合包](../read-aloud-bundle/README.zh.md)启用 `text-to-speech-deepseek`，或在受信配置中设置 `enabled: true`。`deepseek-tts` 默认使用 `https://api.deepseek.com/v1/tools/tts`。`credentialRef` 默认为 `DEEPSEEK_API_KEY`。其他 HTTPS 服务需要单独配置凭据引用。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

每次请求指定已获准的文字、`voice_id`、PCM 输出格式，并关闭服务端 Markdown 过滤。Host 拒绝重定向并限制等待音频的空闲时间，仅返回分类错误，不返回上游响应正文。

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

- 服务提供 `stella` 和 `tide` 两种音色。每次请求最多接受 5,000 个 UTF-16 码元。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
