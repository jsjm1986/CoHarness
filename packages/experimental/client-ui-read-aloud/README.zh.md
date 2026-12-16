---
description: "在浏览器中控制回复朗读节奏和音色试听。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-read-aloud

[English](README.md) | 中文

## 概述

此可选 Web 插件在已完成的回复下方添加朗读按钮，并在插件页提供音色选择器。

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

点击朗读，检查接收地址并确认发送当前回复。点击停止朗读即可关闭连接并丢弃缓冲音频。音色选择器提供单独确认的固定示例试听。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

界面共享一个播放器。开始新的朗读或试听会替换当前播放。缓冲时长降至阈值附近时 Client 才请求下一段。离开会话或卸载插件会取消未完成的任务。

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

- 播放需要浏览器支持 Web Audio 并由用户操作触发。每次重新朗读都要再次确认云端传输。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
