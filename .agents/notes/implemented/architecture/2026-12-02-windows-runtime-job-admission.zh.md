# Agent Note：Windows Runtime 启动前必须持有专用 Job

状态：已实现

[English](2026-12-02-windows-runtime-job-admission.md) | 中文

## 问题

Windows 监督进程退出后，以父 PID 查询进程表无法证明子进程属于哪个代次，也无法核对其父进程已经退出的孙进程。据此回收容量可能导致 Runtime 代次重叠。[原 Windows 所有权决策](2026-11-12-windows-runtime-job-ownership.zh.md)记录了进程身份和原生验证的理由。

## 决策

本地预留在监督进程启动前绑定私有、不可变的 Job 身份。Windows 监督进程先加入关闭即终止的命名 Job，再发布端点或创建子进程。Job 分配失败时，启动在任何 Runtime 工作开始前中止。显式 Gateway 启动器只接受 `local` 或 `systemd`，以便在启动时拒绝拼写错误的 systemd 配置。

恢复操作重新取得确切的分配租约并检查命名 Job。Job 不存在或其中已无进程可确认退出。查询或终止失败时保留代次以供重试。强制停止使用命名内核对象。

## 备选方案

**Job 分配失败时清扫后代。** 父 PID 快照无法恢复丢失的祖先关系，也无法在整个终止过程中持有观测到的进程对象。启动工作前取得隔离证据。

## 影响

Windows 服务或计划任务必须允许分配嵌套 Job。同次系统启动中，已发布端点但缺少 Job 证据的记录保留 Runtime 容量，直到验证宿主机已经重启。参见[升级指南](../../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/local-runtime-native-ownership/guide.zh.md)。

## 验证

[控制器测试](../../../../gateway/tests/local-runtime-native-control.spec.ts)使用真实日志和注入的 Job 观察器，验证终止失败后保留占用、确认退出后重试，以及旧记录在不同的内核启动期退休。[原生测试](../../../../gateway/tests/local-runtime-win32-job.spec.ts)在 Windows 上检查重新打开和终止命名 Job。
