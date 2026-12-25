---
description: "面向与 SSH 子进程共享文件的消费方，说明远端文件系统语义。"
kind: "package-reference"
---

# @deepseek-ai/dsh-fs-ssh

[English](README.md) | 中文

## 概述

`dsh-fs-ssh` 在 SSH 辅助进程的文件系统中提供 `ctx.fs`。文件工具读写的文件与远端 Bash、终端、语言服务器和 Node 程序看到的文件一致。远端路径规范化、版本保护及原子修改使用辅助程序旁安装的本地文件系统实现。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

`writeBytes` 将最多 8 MiB 的原始数据编码为 base64，随解析后的策略和可选写入意图一同发送。超限请求在传输前由本地以 `FS_TOO_LARGE` 拒绝。

将本提供方与 [`dsh-ssh`](../ssh/README.zh.md) 及 `sandboxPolicy` 一同挂载，并使用配套 SSH 子进程与沙箱提供方执行程序。本提供方没有配置字段：连接身份和默认工作区属于 `dsh-ssh`，文件效果模式属于 `sandboxPolicy`。

`resolve()` 在远端主机上规范化路径。`processPath()` 与 `fileUrl()` 在同一个远端命名空间中标识文件，并不授予主机侧访问能力。文件 URL 对字面的百分号、反斜杠和换行进行编码，保留原文件名。`processPathFromHostPath()` 返回 `undefined`，因此需要已安装可执行文件或引导程序的消费方必须显式提供远端产物。

读取保留共享文件系统错误码。五个变更操作都会向辅助进程发送已解析的逐次调用策略；`patchText`、`deleteFile` 和 `moveFile` 使用 `fs.patch`、`fs.delete` 和 `fs.move`，防护和结果与本地提供方一致。传输丢失报告为 I/O 失败；变更可能已经提交，且不会自动重试。

-----

<a id="understand-the-implementation"></a>
## 理解实现

字节窗口与文本流接受 `expectedVersion`。远端提供方在读取时拒绝陈旧版本。目录列表将 `maxEntries` 传至远端枚举器，并保留远端文件系统提供的 `isLink` 标记。每次 `inspectPath()` 调用在一个请求中检查已授权路径的各个组件和目标元数据。

<details>
<summary>实现细节 — 点击展开</summary>

辅助程序复用 [`fs-local`](../../fs/fs-local/README.zh.md) 与 [`fs-sandbox`](../../fs/fs-sandbox/README.zh.md)，保留符号链接身份、陈旧版本拒绝、差异基线及发布语义。UTF-8 流在第一次拉取时预留远端迭代器，使用有界拉取请求，并在消费方提前停止时关闭迭代器。关闭或取消尚未读取的可迭代对象不会占用远端文本流名额。流准入和文件错误在迭代期间报告。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [文件系统子系统](../../../docs/subsystems/filesystem.zh.md) — 共享操作及错误含义。
- [SSH 连接](../ssh/README.zh.md) — 部署与断连行为。

-----

<a id="model-experience"></a>
## 模型体验

间接通过现有文件系统消费方产生影响，由它们展示远端路径及文件内容，并负责每个工具与提示。

#### KV Cache 影响

本提供方不贡献请求前缀内容。面向模型的工具与结果由消费方负责。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- 辅助程序将整段文本读取及单次字节窗口限制为 8 MiB。更大的读取需使用文本流或多个字节窗口；其他 JSON 传输也受连接消息大小上限约束。
- 远端文件 URL 是执行坐标，不是主机文件系统句柄或 Web 下载链接。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
