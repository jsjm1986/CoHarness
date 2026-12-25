# Agent Note: 共享主机上的 Gateway 启动、恢复与清理测试

Status: implemented

[English](2026-12-20-gateway-rehearsal-isolation.md) | 中文

## 问题

隔离数据库无法预留 TCP 端口。运行中的 Gateway 可能已经占用默认范围内的第一个 Runtime 端口。即使备份中的数据行恢复成功，接管后的调度器也可能无法投递消息。

## 决策

[启动测试](../../../../gateway/tests/runtime-start-shutdown-postgres.spec.ts)与[个人策略测试](../../../../gateway/tests/runtime-personal-policy-postgres.spec.ts)通过 [fixture（测试前置数据）配置](../../../../gateway/tests/test-config.ts)各自选择起始端口。操作系统分配回环端口，监听器在启动前关闭。双用户 fixture 为第二个端口号留出空间。

[接管检查](../../../../gateway/tests/peer-backup-takeover-dispatch.ts)使用真实调度器和处于空闲状态的未归档本地会话。第二轮调度不得产生警告或重复消息。检查在释放资源前读取持久化的两个消息标识和调度见证记录。

[对端备份测试](../../../../gateway/tests/peer-backup-postgres.spec.ts)为每项检查独立登记接收端。审批和历史记录检查保留常规的 30 秒时限。真实备份和离线恢复各有截止时间，加上准备与关闭所需时间，合计可能超过常规时限。因此，源端丢失演练与轮换演练共用两分钟的单项时限。两项演练都需要 Restic。

[Windows 测试脚本](../../../../gateway/tests/fixtures/windows-agent-task-arguments.ps1)用一次性标识生成三个专用任务名和一个目录。[清理脚本](../../../../gateway/tests/fixtures/windows-agent-task-cleanup.ps1)先停止看门狗，等待任务及其子进程退出，再删除目录。异步释放最多等待 15 秒。若脚本已报告创建成功但留下了目录，父进程可以再次清理。原始失败仍会导致测试失败。

## 考虑过的替代方案

换用另一段固定端口仍可能与并行测试冲突。停止现有服务会影响其他用户。仅检查恢复的数据行无法发现接管后的投递失败或重复投递。

放宽整套测试的时限会掩盖治理检查的耗时问题。固定休眠无法确认任务已经停止或文件句柄已经关闭。重试整项测试可能掩盖卸载失败。

## 影响

fixture 在另一个进程绑定前释放端口。其他监听器仍可能抢先占用，Runtime 会在启动时逐一检查分配的端口。投递检查仅覆盖未归档会话。已归档的会话和忙碌的智能体需另行测试调度行为。
