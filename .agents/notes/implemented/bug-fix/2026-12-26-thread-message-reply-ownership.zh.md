# Agent Note: 将跨对话回信绑定到原任务

Status: implemented

[English](2026-12-26-thread-message-reply-ownership.md) | 中文

## Problem

两位成员可以向同一调度对话询问不同订单。把两条请求插入同一轮会混合执行身份，Gateway 随后无法把回信归给其中任何一人。取消后，模型还可能继续处理旧任务，把结论交给最近的发起人。

## Decision

保留[目标收件箱](../feature/2026-12-21-thread-messaging.zh.md)，每条任务或追问单独开一轮。[回信路由](../../../../packages/session/thread-messaging/src/tool.ts)通过消息头中的短地址选定回执，完整签名仍绑定路线、步骤和正文。新指令会关闭旧地址。发起人在同一轮汇总多方回报时，在下一条指令到来前可分别追问。

仅当整轮都属于同一发起人时，[Host](../../../../packages/host/apiproxy/src/prompt-watches.ts) 才允许回报打断等待。[目录守卫](../../../../plugins/dsh-directory-guard/src/dsh-adapter.ts)将跨对话任务限制在读取授权项目文件、回信和等待回报的范围内，避免命令读取无关对话的存储文件。成员直接下达指令时沿用原有工具权限。

断线后，仅当最新一轮单独领取一条已认证输入、在任何执行步骤开始前被钩子中止时，才可重新鉴权并再次受理相同请求。已记录执行步骤、用户取消或后续活动都会阻止重放。

## Alternatives considered

把混合轮次的权限归给首位发起人，会让其他人借用该成员身份执行操作。接受任意旧签名地址可能令已中断的订单重新生效。重试所有中断轮次可能重复执行已经完成的工作。

## Consequences

[真实模型回归](../../../../gateway/tests/fixtures/live-project-thread-messages.mjs)在两端历史中核对原发起人、工单号和计算结果，覆盖路由和示例计算。签名无法保证生成内容的事实准确性。等待上一任务结束可能延迟后续请求。
