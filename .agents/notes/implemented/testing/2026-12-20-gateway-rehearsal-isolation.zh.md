# Agent Note: 共享主机上的 Gateway 启动与接管测试

Status: implemented

[English](2026-12-20-gateway-rehearsal-isolation.md) | 中文

## 问题

隔离数据库无法预留 TCP 端口。运行中的 Gateway 可能已经占用默认范围内的第一个 Runtime 端口。即使备份中的数据行恢复成功，接管后的调度器也可能无法投递消息。

## 决策

[启动测试](../../../../gateway/tests/runtime-start-shutdown-postgres.spec.ts)与[个人策略测试](../../../../gateway/tests/runtime-personal-policy-postgres.spec.ts)通过 [fixture（测试前置数据）配置](../../../../gateway/tests/test-config.ts)各自选择起始端口。操作系统分配回环端口，监听器在启动前关闭。双用户 fixture 为第二个端口号留出空间。

[接管检查](../../../../gateway/tests/peer-backup-takeover-dispatch.ts)使用真实调度器和处于空闲状态的未归档本地会话。第二轮调度不得产生警告或重复消息。检查在释放资源前读取持久化的两个消息标识和调度见证记录。

## 考虑过的替代方案

换用另一段固定端口仍可能与并行测试冲突。停止现有服务会影响其他用户。仅检查恢复的数据行无法发现接管后的投递失败或重复投递。

## 影响

fixture 在另一个进程绑定前释放端口。其他监听器仍可能抢先占用，Runtime 会在启动时逐一检查分配的端口。投递检查仅覆盖未归档会话。已归档的会话和忙碌的智能体需另行测试调度行为。
