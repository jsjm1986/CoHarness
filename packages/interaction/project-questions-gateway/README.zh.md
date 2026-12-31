---
description: "了解标准托管项目如何记录业务提问、采纳成员的答复，并在原会话中继续工作。"
kind: "package-reference"
---

# @deepseek-ai/dsh-project-questions-gateway

[English](README.md) | 中文

## 概述

标准共享项目可以在 Runtime 停止期间等待决定。成员通过 Gateway 作答。下次显式启动的 Runtime 在原根会话中采纳答复，并在原参与者和答题人当前权限的交集内继续工作。

## 目录

- [配置](#configuration)
- [恢复与模型输入](#recovery-and-model-input)
- [模型体验](#model-experience)
- [已知局限与延期工作](#known-limitations-and-deferred-work)

<a id="configuration"></a>
## 配置

通过包名 `@deepseek-ai/dsh-project-questions-gateway` 加载插件。包还提供清单以及 `locale/en.json` 和 `locale/zh.json` 两份语言资源。

托管项目的配置提供此插件、Gateway 会话写入器、会话控制器和执行授权服务。启动选项 `HGW_PROJECT_QUESTIONS=on` 为新发出的业务问题启用 `acceptNewQuestions`。关闭新题登记后，已登记的决定仍然有效，包括已收答、待采纳的决定。工具审批及既有的前台提问或计时提问继续由各自的答复入口处理。

| 配置项 | 默认值 | 用途 |
| --- | --- | --- |
| `pollIntervalMs` | `300000` | 两次核查漏发通知的最长间隔。 |
| `retryIntervalMs` | `1000` | 查询失败、写入未获确认，或续跑首次被拦截后的重试间隔。 |

<a id="recovery-and-model-input"></a>
## 恢复与模型输入

启动、重新连上认证的执行通知流或收到项目决定变更通知，都会查询同一份持久化待办记录。已停止的 Runtime 不接收通知。启动后，会话控制器先恢复原根会话和预设，再投递答复。插件通过 `project-questions/choices` 提供候选时，登记事件同时保存候选与未改动的原题。聊天卡片可以分别显示原名和双语说明，已登记的答复选项保持不变。

内容数据库在同一事务中采纳一个答复版本并写入署名用户消息。Runtime 只有在对应的原始批次写入成功后，才把这条消息发布到模型历史。此决定的专属轮次保留普通输入的排队顺序，多个决定属于同一份工作时合并各自已经验证的执行范围。后续的每次模型请求与工具调用均沿用各自的授权及审批检查。

如果本轮仍需成员澄清，下一道问题登记成功且对应工具返回成功后，由新问题等待答复。作答后继续执行时，所有此前参与者仍纳入权限检查。外部调用结果不明时，工作停住等待复核。

中断的模型请求可以根据已记录的输入续行。若权限检查终止关联轮次，原答复进入待复核状态，无法自动重启任务。续跑首次被拦截后及时重试，并再次核验原回执和执行权限。持续被拦截时，后续尝试由常规核对间隔和通知触发。成员停止 Agent 时，会话记录暂停。轮次停止后，有项目写权限的成员可以发送一条新消息来请求恢复。新消息留在队列中，由独立轮次处理。工具结果不明时仍需人工复核。

<a id="model-experience"></a>
## 模型体验

### 已采纳的项目答复

#### 模型看到的内容

`ask_user_question` 返回已登记的调用 ID 与决定 ID。采纳后，模型在一条已记录的用户消息中看到原题、答复与署名。

#### Token 影响

答复和署名各计入一次输入 token。等待答复和核查通知均不消耗模型 token。

#### KV Cache 影响

已采纳的答复追加到原有会话历史。项目启用或关闭新题登记时，工具描述随之改变。

## 已知局限与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 只有持有原根会话写入权的标准项目 Runtime 才能采纳答复。
- 执行范围未经验证，或外部工具结果未知时，工作需要先复核才可继续。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

[执行授权提供方](../../context/gateway-execution/README.zh.md)持有已认证的通知流。通知只触发持久化数据重读，不传送答复内容。

</details>
