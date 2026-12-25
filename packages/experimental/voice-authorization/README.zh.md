---
description: "将临时云语音授权绑定到确认操作的参与者及操作类型。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-voice-authorization

[English](README.md) | 中文

## 概述

Host 控制器为听写和朗读分别创建 `VoiceGrants` 实例。每条 Client 授权流对应一次操作。授权不持久化，也不传给语音服务。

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

仅为用户确认的地址和当前服务签发授权。每次上传录音或请求分段前调用 `claim()`，Host 会再次校验参与者和会话权限。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

授权会随连接、凭据代次、服务注册或参与者权限的终止失效。更改凭据会取消未完成的传输。自定义地址无法使用默认 DeepSeek 凭据。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[语音输入子系统](../../../docs/subsystems/voice-input.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无，因为语音操作不增加模型输入。

#### KV 缓存影响

请求前缀不变。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 撤销授权无法收回已经提交的录音或文字。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
