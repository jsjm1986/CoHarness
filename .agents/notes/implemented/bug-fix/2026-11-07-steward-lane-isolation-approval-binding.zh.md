# Agent Note: Steward 读通道隔离与按语句绑定的审批

Status: implemented

[English](2026-11-07-steward-lane-isolation-approval-binding.md) | 中文

## 问题

`StewardQueryService` 从共享网关连接池借出语句连接，因此一条读分类的语句仍可破坏部署：`READ ONLY` 阻止写入但挡不住 `set_config`（会话级 GUC 在 COMMIT 后残留在池化连接上）、`pg_terminate_backend`/`pg_cancel_backend`（信号可触达其他后端）、`pg_advisory_lock`（会话级锁跨 COMMIT 存活）、文件读取、`dblink` 或 `pg_sleep`。一条成功语句会把被污染的连接还给所有网关功能共用的连接池。另一方面，`verifyApproval` 只校验审批 *id*：没有任何机制把授权绑定到操作员预览过的那条语句，同 runtime 内任何拿到该 id 的代码都能在 TTL 内用 `allowed-once` 执行任意写。

## 决策

读取与预览使用受限的组织登录。连接复用前执行重置，失败的连接会丢弃。获批写入使用单独的执行连接池，并匹配耐久维护中枢工具调用、执行方式和 SQL 原文。[Runtime 权限决策](2026-12-01-recheck-runtime-authority-at-use.zh.md)记录按组织约束的权限。

## 备选方案

**在归还时重置共享客户端。** 全局清洗池化连接能保护所有借用方，但 steward 通道是唯一执行对抗性 SQL 的调用者；隔离它保住共享池的快路径并缩小审计面。

**新列持久化已批准语句。** `conversation_interaction_responses` 已记录 `call_id`，会话日志也已存有精确参数——复用持久化数据免去了本身可能被攻击的平行载荷，也不需要迁移。

## 影响

每次尝试都记入审计。耐久工具调用必须包含 Runtime 申请执行的 SQL。
