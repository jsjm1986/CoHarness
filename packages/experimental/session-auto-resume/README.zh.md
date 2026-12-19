---
description: "仅在用户确认或能证明首条输入尚未执行时恢复中断的会话。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-session-auto-resume

[English](README.md) | 中文

## 概述

独立的本地 Host 可以在启动时显示恢复卡片。默认配置不加载此插件。在 Web 配置中加入[补丁](cordis.patch.yml)即可启用，移除补丁即可停止记录和恢复。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
  - [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

`policy` 和 `unsettledPolicy` 默认均为 `ask`。选择 `off` 可清除对应标记，选择 `resume` 可在正常关闭后自动恢复符合条件的会话。默认启动稳定期为 60 秒，同时最多恢复两个会话，卡片最多为十个会话提供逐项选择。可用 `settleMs`、`concurrency` 和 `selectionLimit` 调整。

-----

<a id="understand-the-implementation"></a>
## 了解实现

只有在首次模型请求前关闭，Host 才记录消息 ID。自动恢复会再次核对已落盘轮次，先持久化这次许可已被消耗，再把继续消息入队。已有请求、工具调用、崩溃或未知事件都需要人工决定。手动继续前请先核对外部操作的结果。恢复标记消失后停止投递。在记录恢复尝试期间，会话日志有变更时需重新确认。

-----

<a id="model-experience"></a>
## 模型体验

### 继续请求

#### 模型看到的内容

服务继续的每个会话，在 agent-loop 恢复关闭被中断的回合并为其未完成的工具调用写入错误结果后，收到一条来源为 `{ kind: 'session-auto-resume' }` 的 `user/message`。

##### 继续消息

```markdown
The Harness was restarted while you were working in this session. The user wants you to continue the previous work. Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue from where you stopped. Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.
```

#### Token 影响

这条消息为恢复的会话增加约 80 个输入 token，并开始一个新回合，该回合的请求像其他回合一样发送全部保留的历史。

#### KV Cache 影响

这条消息追加在已有历史之后，前缀仍可复用；如果配置发生变化，恢复后的 Agent 的系统提示和工具可能与被中断的进程不同，从该处起复用失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **受管运行环境** — 启用协作或执行授权的 Host 不提供恢复。继承历史的会话、SSH 会话和子智能体不能自动续跑。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护说明</summary>

无。

</details>
