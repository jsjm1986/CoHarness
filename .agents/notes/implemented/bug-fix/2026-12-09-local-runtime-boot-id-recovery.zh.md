# Agent Note：本地 Runtime 重启恢复的持久化启动标识

Status: implemented

[English](2026-12-09-local-runtime-boot-id-recovery.md) | 中文

## 问题

已就绪的本地 Runtime 代次只能通过 `local-runtime-supervisors` 下的节点本地所有者记录退役。该记录也是这一代次启动时内核启动 UUID 的唯一副本。记录丢失后，Gateway 会一直返回 `503 INSTANCE_UNAVAILABLE`，主机重启后也是如此，重启主机无法恢复该 Runtime。触发原因之一是 `pruneSupersededPreviousBootRecords`：它只比较代次号。数据库恢复后，残留的早期启动高代次记录会使它删除仍在运行的低代次记录。另外，使用 `darwin-coalition` 所有权的 macOS 主机不返回 `exited` promise，因此崩溃的 Runtime 在数据库中会一直保持 `ready`，直到下一次存活探测。

## 决策

[迁移 156](../../../../gateway/deploy/postgres/migrations/156_instance_boot_id.sql) 新增 `harness.instances.boot_id`，SQLite schema 12 新增 `instances.boot_id`。[InstanceManager](../../../../gateway/src/instances.ts) 在占用代次前通过 `Launcher.kernelBootId` 读取主机启动 UUID。`beginStart` 在同一条语句中写入该值，`markStopped` 将其清空。重新挂接幸存实例时，会把 `bootIdOf` 传给 [LocalRuntimeControl](../../../../gateway/src/local-runtime-control.ts)。所有者记录缺失时，只有记录的启动 UUID 合法且不同于当前启动，`isAlive` 与 `terminate` 才判定该代次已退役。此时先写入取消栅栏，且不访问任何端点。同一次启动内缺失记录、启动 UUID 缺失或格式错误、锁 inode 被替换时，仍按失败关闭处理。

[pruneSupersededPreviousBootRecords](../../../../gateway/src/local-runtime-owner.ts) 只删除阶段为 `stopped` 的早期启动记录，并为每个 Runtime 保留最高代次记录和最近修改的记录。在 macOS 上，[watchLocalOwnerExit](../../../../gateway/src/launcher.ts) 观察被追踪的 launchd 进程，包括 Gateway 重启后重新挂接的进程。阶段改变或记录丢失时请求确认终止。无关进程退出导致进程扫描不完整时，在现有停止期限内重试。

启动超时且所有者记录缺失时，保留该代次占用，直到持久化启动标识证明主机已重启，或 PostgreSQL 确认已进入 `stopping` 的这一代从未获得分配准入。停止转换阻止后续准入。可能已经启动的分配即使超过就绪期限，也需要进程终止证据。管理端诊断指出缺失的记录，并根据已记录的启动标识提示相应的恢复操作。

## 考虑过的替代方案

**用 `started_at` 与主机启动时间比较。** 墙钟时间会随 NTP 与手动调整变化，不能证明进程已停止。

**从数据库重建所有者记录。** 所有者记录绑定锁 inode 与能力令牌，数据库不保存这两项。重建的记录会声称拥有并不存在的证据。

**仅按修改时间清理。** 恢复操作可能改写时间戳。同时保留最高代次与最新记录，在两种排序下都偏保守。

## 影响

本变更之前启动的代次没有 `boot_id`，在下一次启动前保持原有的失败关闭行为。治理重建清单将 `boot_id` 标记为 `ephemeral`，重建时不会恢复该值。每个 `darwin-coalition` Runtime 每 250 ms 增加一次所有者记录读取。

## 验证

[local-runtime-reboot.spec.ts](../../../../gateway/tests/local-runtime-reboot.spec.ts) 覆盖跨启动退役缺失的记录，以及同一次启动、未知启动和 inode 被替换时的失败关闭处理。[local-runtime-owner.spec.ts](../../../../gateway/tests/local-runtime-owner.spec.ts) 覆盖保留未退役记录、恢复后的低代次记录和最新记录。[instances.spec.ts](../../../../gateway/tests/instances.spec.ts) 运行真实 `LocalLauncher`，验证后台协调在同一次启动内保留无法确认退出的代次，并在验证重启后恢复新的 Runtime。该文件的崩溃用例覆盖 macOS 上的即时失败发布。[所有者恢复记录测试](../../../../gateway/tests/recovered-owner-liveness-transcript.spec.ts) 检查管理端响应和 PostgreSQL 对超时启动的分配准入。
