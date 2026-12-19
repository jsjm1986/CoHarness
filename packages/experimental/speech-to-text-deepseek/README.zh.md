---
description: "使用 DeepSeek 语音接口识别已确认的单次录音。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-speech-to-text-deepseek

[English](README.md) | 中文

## 概述

此可选 Host 服务只将符合限制的 WAV 录音提交到云端转写，默认关闭。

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

通过[语音组合包](../voice-input-bundle/README.zh.md)启用 `speech-to-text-deepseek`，或在受信配置中设置 `enabled: true`。`deepseek-asr` 默认使用 `https://api.deepseek.com/v1/tools/asr`。`credentialRef` 引用 Host 凭据，默认为 `DEEPSEEK_API_KEY`。使用其他 HTTPS 服务时请设置 `endpoint` 并单独配置凭据引用。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

激活时仅检查凭据可用性。每次调用单独解析密钥，拒绝重定向，并通过表单的 `file` 字段提交录音。录音时长、请求字节数、响应字节数及耗时均受限制。Client 接收转写文字或分类错误。更新所选凭据会取消上传并丢弃迟到的转写结果。新录音会重新解析凭据。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[语音输入子系统](../../../docs/subsystems/voice-input.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无，因为录音与准备不进入模型请求；之后的文字由普通用户提交拥有。

#### KV 缓存影响

没有直接影响；普通提交拥有消息内容。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 服务自动检测语言。请求失败后不会将录音转交其他服务。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
