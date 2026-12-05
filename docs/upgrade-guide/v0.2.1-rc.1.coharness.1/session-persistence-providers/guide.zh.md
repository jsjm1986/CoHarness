---
kind: upgrade-guide
description: Windows 会话写入者改用文件租约，直接访问持久化类改用命名导出。
---

# 升级会话持久化提供方

[English](guide.md) | 中文

## 变更

Windows 上的 JSONL 写入者使用文件共享限制打开 `session.lock`。旧写入者使用命名信号量，无法参与文件租约。会话沿用现有格式。

SQLite 和 Gateway 的默认导出用于挂载 Cordis 插件。直接创建实现或将它用作实例类型的代码应导入命名类。

## 迁移

1. Windows 上先停止使用同一 JSONL 根目录的所有旧版会话写入者，再启动新版写入者。回滚时先停止新版写入者。保留现有会话文件和目录。
2. 直接访问类时，从 `@deepseek-ai/dsh-session-persistence-sqlite` 导入 `SqliteSessionPersistence`，或从 `@deepseek-ai/dsh-session-persistence-gateway` 导入 `GatewaySessionPersistence`。`ctx.plugin()` 使用默认导出。
3. 启动更新后的 Runtime，打开现有会话，确认新事件在重启后仍可读取。
