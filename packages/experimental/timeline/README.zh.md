---
description: "在会话中跟踪任务树、记录阻塞原因，并按需生成分时段报告。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-timeline

[English](README.md) | 中文

## 概述

在配置中加入[可选补丁](cordis.patch.yml)，然后在会话中运行 `/timeline`。右侧栏显示任务树和历史报告。在输入区的任务栏可暂停或恢复跟踪，暂停后仍保留已有记录。移除补丁即可关闭。

顶层任务使用主题的主要操作色。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
  - [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

补丁将 `reportsEnabled` 设为 `false`。开启报告后，即使侧栏隐藏，也可能产生额外模型请求。直接注册插件时默认开启报告。`intervalMs` 默认为 900000，`rollupFactors` 默认为 `[4, 4]`，分别生成 15 分钟、1 小时和 4 小时的报告。关闭定时报告后已保存的报告仍可查看。

-----

<a id="understand-the-implementation"></a>
## 了解实现

任务、依赖变化、讨论和报告都会写入会话日志。重启后可重建任务投影。`/timeline @path` 导入检查点，只有独立本地环境能用 `--continue` 继续导入的任务树。项目内写入会重新核对目标会话的权限。

-----

<a id="model-experience"></a>
## 模型体验

### 任务跟踪与报告

#### 模型收到的内容

智能体使用 `timeline_tree` 和 `timeline_tasks` 规划和更新工作，使用 `timeline_pull` 查找未完成工作，使用 `timeline_read` 查看计划，使用 `timeline_reply` 回复讨论。时间线提供当前计划、更新提醒，以及任务进入或退出 P0、用户删除任务树时的通知。开启**替代待办清单（推荐）**后，时间线取代待办工具。子智能体向拥有计划的智能体汇报结果。

#### Token 影响

任务规划使用对话中的常规模型调用。定时报告可使用会话选定的服务商和模型单独发起调用。这些调用会消耗额外的 Token。

#### KV Cache 影响

启用时间线会为后续请求添加工具和计划指引。首层报告复用最近一次符合条件的请求前缀。更高层发送需要汇总的已保存报告。草稿未通过校验时，时间线可以另发一次修正请求。会话日志保存报告请求，并通过序号引用复用的前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **计划归属** — 同一配置不能同时启用独立版 `@magolor/dsh-timeline`，Host 会拒绝重复的任务管理器。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护说明</summary>

无。

</details>
