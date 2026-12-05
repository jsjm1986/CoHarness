# Agent Note：Windows 本地运行时 Job 所有权与 PID 复用围栏

状态：已实现

[English](2026-11-12-windows-runtime-job-ownership.md) | 中文

## 问题

Windows 没有 POSIX 进程组，受监督的运行时进程树一直依赖 `taskkill /PID <groupPid> /T /F`，仅以内核启动 UUID 作为围栏。同一启动期内被复用的 PID 仍指向一个存活进程，过期的清理可能向无关进程树发信号；监督进程以任何方式死亡都会遗留其运行时孤儿树。

## 决策

Windows 本地 Runtime 进程树由内核 Job Object 持有。[专用 Job 准入](2026-12-02-windows-runtime-job-admission.zh.md)定义启动和恢复行为。旧记录仍读取与 `groupPid` 成对出现的 `groupStartedAt`。日志将这两个字段与分配凭据一同保持为不可变。

## 备选方案

**共享的挂起进程启动。** `packages/subprocess/win32-process` 使用调用方提供的 OS 句柄创建挂起的子进程。采用它需要替换 Node `spawn` 持有的 `stdio[3]` 凭据管道。监督进程加入 Job 后，Node 启动的子进程可继承相同约束。

**只检查进程创建时刻。** 创建时刻能区分先后使用同一 PID 的进程，无法证明监督进程退出后是否有后代继续存活。

## 影响

`scripts/ci-pr-proofs.ts` 将 Windows Runtime 所有权和节点私有文件改动映射到 `proof_native_windows`。原生 Windows 和 Wine 各有独立的验证范围。

## 验证

旧创建时刻路径的首次原生执行发生在生产节点，暴露出 FILETIME 缓冲区越界读取。[原生测试车道](../process/2026-11-15-gateway-windows-native-spec-lane.zh.md)保留了教训。[本地所有权测试](../../../../gateway/tests/local-runtime-win32-job.spec.ts)分别验证旧记录字段搭配及在 Windows 中重新打开命名 Job。
