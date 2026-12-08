---
kind: upgrade-guide
description: "缺少可验证进程所有权的旧本地 Runtime 分配需要确认宿主机已重启。"
---

# 升级本地 Runtime 后代所有权

[English](guide.md) | 中文

## 变化

Linux 用户级 systemd 管理器可用时，新本地分配会在私有所有权预留中记录 `nativeRange=linux-slice`。Runtime、探测 scope、pipe 与 PTY scope、SDK 子进程及其后代均保留在该 nonce 专属的 slice 中。容量释放要求整个范围为空。用户级管理器不可用时保留不确定占用；管理器恢复可用后可继续清理。监督进程失效后，恢复控制器可停止精确 slice，无需向从磁盘读取的数字 PID 发送信号。

Windows 新本地分配记录 `nativeRange=windows-job`，要求在创建任何 Runtime 进程前持有关闭即终止的专用 Job。宿主 Job 的策略禁止分配时，启动会失败。已发布监督进程却缺少专用 Job 证据的旧 Windows 分配会保留占用，直到确认内核已重新启动。同次系统启动中重启 Gateway 进程仍会保留该代次的占用。

具备可用每用户 `launchd` coalition 的 macOS 新本地分配会记录 `nativeRange=darwin-coalition` 及不可变的内核 64 位 `darwinCoalitionId`。监督进程运行在瞬态 `user/<uid>` `Background` 任务（`AbandonProcessGroup=false`）中，将 Runtime 及 `setsid()` 或重新托管的后代收容在同一内核 coalition 内。恢复会在同次启动中自动卸载瞬态标签并终止剩余 coalition 成员，无需重启宿主机。参见 [macOS coalition 决策](../../../../.agents/notes/implemented/architecture/2026-12-08-macos-darwin-coalition-runtime-ownership.zh.md)。

macOS 和 Linux 仅按组管理的分配需要原监督进程留下停机记录，并确认进程组已消失。缺少该记录时，重启 Gateway 仍保留分配占用，保存阶段为 `stopped` 的旧记录同样适用。确认宿主机已重启后结算该代次。原生所有权不会增加文件系统隔离。已发布 Session 代际和 PostgreSQL 数据库结构不变。

后备 POSIX 终端清理会拒绝不完整或未经确认的进程表观察，并保留已知后代身份，包括根进程退出之后。先恢复进程表访问，再重试清理，然后才可回收容量。自定义 POSIX 检查器仅在进程表读取完整时声明 `complete: true`。Windows 直接检查各进程身份，并拒绝身份不可读或进程枚举失败；恢复查询权限后再重试清理。参见[观察决策](../../../../.agents/notes/implemented/bug-fix/2026-10-29-incomplete-process-group-observation.zh.md)。

## 迁移

1. 一同升级 Gateway、受管电脑进程及匹配的本地子进程提供方。保留节点本地控制记录与锁。旧控制读取者会拒绝原生所有权元数据，无法恢复这些分配。
2. 通过原所有者排空已有本地分配。在包含旧进程组记录的 macOS 或 Linux 主机上安排一次完整的宿主机重启，并保留控制目录。启动后在管理端重试受影响的停止操作，确认状态为「已停止」，再启动替代实例或继续恢复。
3. 在用户级管理器可用的 Linux 主机上构建工作区消费者，再从 `gateway/` 执行 `npm run test:built-local-native-supervision`。无密钥场景使用编译 Gateway、真实 Loader、pipe、PTY 与 SDK 进程启动器。验证 Gateway 故障恢复、后代存活期间保留占用、所有者失效后的清理，以及独立分配之间的隔离。参见[监督决策](../../../../.agents/notes/implemented/architecture/2026-10-25-local-runtime-supervisor.zh.md)。
4. 在 Windows 上完成正在进行的工作，并为升级安排一次完整的电脑重启。重启时保留控制记录。使用允许分配嵌套 Job 的服务或计划任务启动新版 Gateway。在管理端启动一个新的 Runtime 并确认它进入就绪状态，再停止它并确认它进入已停止状态。如果出现 Job 分配错误，应调整服务或计划任务的宿主策略，使其允许专用 Job。
