---
description: "通过带认证的 Web Remote 提供有界临时转写。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-api-speech-to-text

[English](README.md) | 中文

## 概述

`speech` Remote 将浏览器录音连接至 `ctx.speechToText`，提供 Provider 发现以及本地、云端两种完整录音转写调用。控制器将编码、格式、大小和时长校验错误归为 `speech/invalid-audio`，将提供方选择和转写错误归为 `speech/transcription-failed`。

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

本地识别使用 `transcribe()`。云听写先用确认过的 Session、提供方和目的地址打开 `authorize()` 流。保持该流连接，将一次性授权传给 `transcribeCloud()`。更换提供方、更新凭据或失去 Session 读取权限都会使授权失效。

与语音服务定义和 Typert 组合。`maxAudioBytes` 与 `maxDurationSeconds` 限制接收的录音。浏览器 UI 启用时挂载本包生成的 `/remote` 贡献。

`prepare(providerId, { downloadSource })` 将公布的一个下载源转发给提供方，省略时保留其配置策略。目录通过 `downloadSources` 提供选择器选项。提供方拒绝不可用的源，以及对进行中任务的源变更。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

`catalog()` 暴露 Provider 标识、默认选择与录音限制。`transcribe()` 在解析指定 Provider 前校验规范 base64 与 16 kHz 单声道 PCM16 WAV。现有网关负责认证和取消传输。音频是临时数据，不成为 Session 事件或附件；只有用户之后的普通提交才记录识别文字。

`follow()` 推送包含准备状态和当前偏好的完整目录。`prepare()` 启动或加入 Host 任务；`cancelPreparation()` 显式取消任务。`configure()` 持久化传入的偏好字段。观察连接断开不会取消准备。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[语音输入子系统](../../../docs/subsystems/voice-input.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

录音和准备过程不进入模型请求。转写完成时不会自动发送消息。只有用户另行提交后，转写文字才会成为普通消息的一部分。

#### KV 缓存影响

转写本身不直接影响 KV 缓存。用户提交转写文字后，系统按普通消息处理。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 不提供文件上传、持久化转写历史或流式协议。Base64 会增加传输开销；录音受公布的限制约束。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
