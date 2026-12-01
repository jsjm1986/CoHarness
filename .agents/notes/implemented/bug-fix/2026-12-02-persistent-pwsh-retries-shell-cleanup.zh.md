# Agent Note: 持久 PowerShell 重试清理 shell

Status: implemented

[English](2026-12-02-persistent-pwsh-retries-shell-cleanup.md) | 中文

## 问题

关闭终端失败后，后端会话仍处于活动状态。如果持久 PowerShell 工具在关闭成功前启动新的 shell，插件卸载时使用的终端 ID 会被覆盖，第一个 shell 及其后台任务可能继续运行。

## 决策

工具开始清理 shell 时停止复用该 shell，并保留终端 ID，直到关闭成功。后续调用先重试清理，再启动新的 shell。终端服务合并对同一个会话的并发关闭请求，包括 agent 或工具卸载时发起的关闭。工具在发布新 shell 前注销旧的缓存 effect。

## 考虑过的替代方案

**关闭失败后复用同一个 shell。** 终端后端可能在发送信号或停止接收输入后遇到故障，因此报告关闭失败无法证明 shell 还能接收命令。

**启动新的 shell，依赖 agent 卸载。** 工具可能早于 agent 卸载。保留终端 ID 使工具在自身生命周期内仍可关闭该 shell。

## 影响

关闭持续失败时，下一次调用会收到清理错误。重试成功时，该调用可以启动新的 shell。即使工具卸载时报告关闭失败，[终端服务](../../../../packages/terminal/terminal/README.zh.md)仍负责在拥有者退出时清理终端会话。
