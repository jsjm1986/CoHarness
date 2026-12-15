# Agent Note: Forge 每次恢复等待只接收一个决定

Status: implemented

[English](2026-12-14-forge-restoration-decision.md) | 中文

## Problem

在 [Forge 面板](../../../../packages/experimental/client-ui-forge/README.zh.md)中，恢复工作树或返回项目都能让等待中的消息继续处理。等待决定的 Promise 结算后、等待任务恢复前，第二次调用仍可能找到同一个等待槽。执行方只能收到第一个决定，第二个调用方会一直等待一项不会启动的工作。

## Decision

等待槽在接收决定或收到取消时同步停止接收新工作。只有已接收的工作才会获得完成通知。控制器对其他请求沿用已有的维护任务检查。

## Alternatives considered

**共用第一个请求的完成通知。** 两次请求可能选择不同的操作。共用通知会把一次操作的成功误报为另一次也成功。

## Consequences

Agent 仍持有等待任务时，重叠调用会收到 `forgePanel/session-busy`。操作失败会向原调用方报告错误。如果 Agent 仍在等待，系统会开放新的等待槽，调用方需要明确重试。
