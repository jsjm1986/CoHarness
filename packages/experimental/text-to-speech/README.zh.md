---
description: "选择可用音色并以流式方式合成音频。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-text-to-speech

[English](README.md) | 中文

## 概述

`ctx.textToSpeech` 将文本交给具名服务，负责就绪状态更新和当前音色偏好。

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

将 `defaultProvider` 设为已注册的标识。`text-to-speech` 设置区保存通过 `configure()` 选择的音色。保存的音色不可用时，下次朗读采用服务提供的首个音色。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

`resolve()` 检查文本上限并固定服务及音色。`synthesize()` 持有音频流，直到用户停止朗读或服务卸载。注销服务会终止当前调用，并拒绝使用先前的解析结果。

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

- 服务必须输出小端 16 位有符号单声道 PCM 并声明采样率。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
