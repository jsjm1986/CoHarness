---
description: "按需独立启用助手回复的云端朗读。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-read-aloud-bundle

[English](README.md) | 中文

## 概述

此可选 Web 组合包提供合成服务注册表、云端服务、Host 控制器和浏览器控件。仅安装不会发送任何文字。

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

管理员设置 `COHARNESS_CLOUD_READ_ALOUD=1` 并配置 Host 凭据。可通过 `COHARNESS_CLOUD_READ_ALOUD_ENDPOINT` 和 `COHARNESS_CLOUD_READ_ALOUD_CREDENTIAL_REF` 指定兼容的 HTTPS 地址与独立凭据引用。在插件页开启语音朗读，每条回复和每次试听均需确认。听写有独立的开关和授权。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

`cordis.patch.yml` 选择 `deepseek-tts`，挂载[合成服务](../text-to-speech-deepseek/README.zh.md)、控制器和 Web 操作。音色偏好独立于会话日志保存。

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

- 已请求的段落与试听都可能产生费用。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
