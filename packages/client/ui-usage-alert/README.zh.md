---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-usage-alert

[English](README.md) | 中文

全局 Web shell 中的网关额度提醒。浏览器插件向 `shell.overlay` 贡献一个条目；apply 侧回调在挂载时通过共用的 16 MiB 流式响应上限读取一次经过认证的同源 `/account/api/usage` 汇总，展示组件只呈现网关已经计算并持久化的自然月 80%/100% 阈值事件。移除提醒组件会取消尚未完成的读取。读取失败或响应中的月份、指标、阈值、时间戳格式无效时，外壳会略过这次提醒。

## 概述

使用 `dsh-client-ui-usage-alert` 在 Web 外壳中显示 Gateway 配额告警。一个 `shell.overlay` 条目在挂载时读取已认证的 `/account/api/usage` 摘要，并展示网关已算出的自然月 80%/100% 跨越；告警读取失败时外壳保持不变。

## 目录

- [模型体验](#model-experience)
- [已知局限与延后工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## 模型体验

没有直接影响；浏览器侧配额告警投影不注册任何模型可见内容。

#### KV Cache 影响

无；本包从不组装或发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知局限与延后工作

- **仅挂载时刷新**——标签页保持打开期间跨过的阈值会在下次页面加载后出现；网关始终是持久提醒的所有者。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

<a id="model-experience"></a>
