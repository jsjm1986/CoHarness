---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-spill-local

[English](README.md) | 中文

[`@deepseek-ai/dsh-spill`](../spill) 存储 seam 的**本地文件系统**实现。它注册为 `ctx.spillStore`，将工具产生的过大文本持久化到私有的会话级文件；定位信息是文件路径，取回指引会告诉模型对该路径使用 `read` 或 `grep`。

## 概述

`dsh-spill-local` 把调用方的超大文本保存到宿主文件系统中私有的会话级文件，并以该文件路径作为定位信息返回，同时给出告诉模型读取或搜索它的取回指引。只要组合需要在 agent（智能体）运行所在的同一台机器上进行 spill 存储，就挂载它。文件对当前用户私有、名称不可预测，且每个会话的文件归入稳定的目录，因此共享根目录既不会泄露输出，也不会被预置的符号链接重定向。配置选择根目录与启动清理保留期；预览与 spill 决策由其他包负责。

## 目录

- [存储布局](#storage-layout)
- [配置](#config)
- [启动清扫](#startup-cleanup)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="storage-layout"></a>
## 存储布局

文件存放在 `<root>/session-<hash>/​<random>-<safeName>`：

- **`root`**：使用配置中的 `root`（解析为绝对路径）；如果省略，则在操作系统临时目录下延迟创建每实例私有（0700）目录。可预测且任何用户均可读取的根目录会让其他本地用户读取 spill 工具输出，或在其中预置符号链接。
- **`session-<hash>`**：截短的 `sha256(sessionId)` 前缀，用于将同一会话的 spill 文件归在一起，以便未来的清理操作可按会话删除。
- **`<random>-<safeName>`**：不可预测的十六进制前缀（防止在共享根目录中预置符号链接），加上经过清理的调用方 `suggestedName`，使其成为单个安全路径段（防路径遍历；与 JSONL 持久化后端的 `encodeSegment` 一致）。写入操作采用排他方式，且权限仅限所有者（`open(path, 'wx', 0o600)`）：如果路径已经存在，无论是否为符号链接，操作都会失败，因此预置的目标无法重定向写入。

<a id="config"></a>
## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `root` | 私有 0700 临时目录 | spill 文件的根目录。设置后可将这些文件保存在已知位置。 |
| `cleanupPeriodDays` | `30` | 文件达到该天数后，一次性的启动清扫方可删除它；`0` 表示关闭清扫。 |

`saveText` 在发生真实存储故障（权限、ENOSPC）时返回拒绝；spill 策略会按尽力而为原则处理该拒绝，并保留内联结果。词汇见 seam README，设计见[工具输出 spill Agent Note](../../../.agents/notes/implemented/architecture/2026-07-08-tool-output-spill-files.zh.md)。后端在创建目录或文件前将最终文件名、字节数和读取提示交给可选的检查函数。

<a id="startup-cleanup"></a>
## 启动清扫

激活后执行一次尽力清扫，释放时等待其结束。清扫检查配置根和操作系统临时目录下已退出进程的默认根，删除早于保留期限的普通文件。新建默认根名称包含所属进程，进程存活时保留，进程退出后可清理空根。旧版根中的文件仍按保留期限清理，无法确定所有者时保留根目录。并发写入可在原根下重建 Session 子目录。

清扫解析文件系统身份，从不跟随或删除符号链接，并跳过无关条目。在 POSIX 上，它只接纳由当前用户拥有、组和其他用户不可写、且沿祖先路径不会被替换的根目录和会话目录；`/tmp` 这类可写的 sticky 临时目录是允许的。不安全的路径会产生一条警告并保持原样。文件系统与警告接收器的失败都被包含在内，因此清扫不会让激活或并发的 spill 写入失败。保留期的决策记录在[启动清扫 Agent Note](../../../.agents/notes/implemented/feature/2026-09-14-spill-local-startup-cleanup.zh.md)。

<a id="model-experience"></a>
## 模型体验

间接地，通过把已保存文件路径与 read/grep 取回指引渲染给模型的 spill 消费方。

#### KV Cache 影响

无直接失效；请求前缀变更由上述消费方负责。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **不提供会话生命周期删除**：spill 文件在所属会话结束后会一直保留，直到按时间的启动清扫回收它，因为已持久化、已恢复和 fork 后的会话可能仍在引用某个路径；从不重启的进程也从不清扫。
- **定位信息需要与其位于同一文件系统的消费方**：远程或虚拟部署需要另一个 `SpillStore` 后端，其定位信息和取回指引在该环境中有明确含义。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
