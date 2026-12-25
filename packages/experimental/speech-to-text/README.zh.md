---
description: "具名实验性转写 Provider 及取消操作的所有权。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-speech-to-text

[English](README.md) | 中文

## 概述

此服务定义通过 `ctx.speechToText` 选择具名语音识别器。消费者先解析请求再执行，Provider 独立注册。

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

云端识别器公布目的地址和凭据可用状态。Remote 将每次获批的录音绑定到 `providerLifetime(id)`，即使新提供方使用同一 id，替换也会取消操作。[云端识别器](../speech-to-text-deepseek/README.zh.md)需要显式启用才会注册。

通过[语音输入 Bundle](../voice-input-bundle/README.zh.md)加载，或组合此服务、Provider 与消费者。`defaultProvider` 为必填项，选择确切的注册 id；Bundle 提供 `sensevoice-local`。`language` 提供省略的语言提示。缺失或重复的 Provider 会明确报错。音频处理位置取决于所选提供方。其 `location` 为 `host-local` 时在宿主机上处理，为 `cloud` 时在云端处理。

提供方通过 `downloadSources` 公布准备阶段可用的源。`prepare(id, options)` 为单次任务转发可选的 `downloadSource`；提供方校验选择，并拒绝在准备期间改源。省略时沿用提供方策略。下载源选择不属于持久化的识别偏好。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

`resolve()` 捕获 Provider 实例、录音和语言。`transcribe()` 拒绝已撤销或替换的注册。注册的清理函数先拒绝新请求，再取消已接收的请求并等待 Provider 完成；Provider 必须响应取消。服务只将录音交给选定的识别器，不会回退到其他识别器。

`defaultProvider` 与 `language` 是 volatile Config 字段，作为组合默认值：`configure()` 通过 `settings` 服务把传入的字段合并进 `speech-to-text` 用户分区，运行中的实例读取注册 scope 的解析值即可生效，无需重挂载。没有 `settings` 时 `configure()` 失败，并在保存前拒绝所选 Provider 不支持的语言。Provider 通过 `languages` 公布支持的语言提示；`resolve()` 在转写前校验所选提示。观察者通过完整 `SpeechSnapshot` 接收 Provider 拥有的准备状态；关闭观察者不会取消准备。

选择作用域随当前可选 Settings 提供方绑定。提供方撤回时恢复实时组合默认值并拒绝偏好写入；替换后绑定新提供方持久化的值与文件。就绪状态观察者会收到两次变化，语音注册表和识别器无需重启。 保存会在持久化完成后再次检查绑定；提供方变化时拒绝确认，即使原文件写入已经提交。已提交的数据仍保留在原文件中。

提供方撤回会立即移除路由并取消已接纳的录音。并发注销共享同一次完成结果；注册表关闭也会等待已从路由移除的提供方。订阅清理失败会在已接纳任务结束后报告。

`./wave` 辅助函数为 Remote 消费者与原生识别进程校验规范的 16 kHz 单声道 PCM16 WAV。两者均在解码采样前拒绝不一致的头部和长度。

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

- 仅支持完整录音转写。服务没有流式识别或语音合成方法。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
