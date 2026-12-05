# Agent Note: 按实际归属管理后台权限与结算

Status: implemented

[English](2026-12-01-background-authority-and-settlement.md) | 中文

## 问题

从 HTTP 回调启动 Agent 轮次，会在请求退出后把调用者上下文带入排队工作。Webhook 路由也可能晚于负责回滚未完成派发的依赖结束。模型迭代器可能早于传输层的取消确认结束等待，留下未结算的许可。

## 决策

Agent 驱动器通过 `agent/background` 清除请求状态。受管会话引用从精确的准入记录确定作者，再核验其对目标会话和引用会话的当前权限。Webhook 提供方仅在派发准入期间保留已验证的身份，并在释放路由与依赖前等待已接纳的派发及回滚。

模型适配器可以在调用方停止等待后补交传输结束的证据。调用方遵守清理时限，保留尚未确认的许可信号。释放许可仅依据该次实际请求已结束的证据，包括迟到的取消确认。

## 考虑过的替代方案

在回调结束时令 HTTP 断言失效能约束交互调用，但无法确认另一条排队消息的作者。若在迭代器超时后立即释放许可，提供方仍可能传输内容，容量却已经计为空闲。

## 影响

PostgreSQL 测试验证准入作者的读取权限会随来源会话的可见性变化。Cordis 测试覆盖派发与回滚的归属。原生 fetch、DeepSeek 和 Pi/OpenAI 测试区分发起取消与传输确认。[Gateway Execution](../../../../packages/context/gateway-execution/README.zh.md)和 [LLM 流式子系统](../../../../docs/subsystems/llm-streaming.zh.md)记录服务规则。
