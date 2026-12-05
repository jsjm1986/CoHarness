---
kind: upgrade-guide
description: "自定义 Settings 提供方通过生命周期钩子初始化和清理资源。"
---

# 升级自定义 Settings 提供方

English | [中文](guide.md)

## 变更

`SettingsProvider` 管理 Cordis 服务发布，并在关闭提供方资源前等待已进入持久化的写入完成。重写了 `[Service.init]` 的自定义子类需将资源初始化和清理移到提供方钩子。

## 迁移

1. 将 `yield* super[Service.init]()` 之后的初始化移到 `protected start(): Promise<void>`，并将对应的清理移到 `protected close(): Promise<void>`。
2. 对共享存储重写 `withWriteTransaction(operation)`。获取写锁后读取并发布最新文档，等待 `operation()` 完成后释放锁。回调内会调用 `persist(ns, section)`。
3. 同时挂载提供方和依赖插件，再卸载提供方。验证共享写入会保留独立字段，并验证已进入持久化的写入在存储关闭前完成。现有设置文件无需迁移。
