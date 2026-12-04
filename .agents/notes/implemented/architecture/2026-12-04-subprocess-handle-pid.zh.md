# Agent Note：SubprocessHandle 直接暴露子进程 pid

状态：已实现

[English](2026-12-04-subprocess-handle-pid.md) | 中文

## 问题

子进程能力未曾提供获知子进程 pid 的途径。需要 pid 的消费方——例如验证原生终止确实作用于属主命令——被迫发明 stdout 握手：子进程把 `process.pid` 写入管道，父进程在进程退出与管道数据之间竞速。在 Windows 上该握手双向不健全：spawn 事件并不构成执行握手（nodejs/node#37782），且管道字节是尽力投递通道，托管运行器负载可将其延迟压过任何就绪期限，即使子进程始终存活。面向消费方的能力不得依赖平台不予保证投递的通道。

## 决策

`SubprocessHandle` 以必需成员发布 `readonly pid: number | undefined`，对齐 Node 的 `ChildProcess.pid`。本地 provider 经托管进程启动绑定透传子进程 pid；SSH provider 报告 `undefined`——远程进程号在本地进程空间无语义，诚实的 `undefined` 胜于一个可能被调用方误当本地可 signaling pid 的数字。测试改用句柄属性断言就绪，不再经管道往返。

## 备选方案

- **保留 stdout 握手并放宽期限。** 否决：管道通道本身即不受保障的依赖；拉伸期限并不制造保障，且子进程写入的 pid 可能在父进程已然需要之后才到达。
- **可选成员（`pid?: number`）。** 否决：仓库惯例要求能力成员为必需并联合 `undefined`，迫使实现者显式决断而非静默省略，与既有 `control` 成员一致。
- **仅在本地 provider 的具体类型上暴露 pid。** 否决：每个消费方将被迫在类型化边界窄化或强转，而激发本次变更的测试消费的正是能力接口本身。

## 影响

每个 `SubprocessHandle` 实现与测试字面量均需显式声明其 pid 立场。消费方获得同步、零分配的就绪事实，不再依赖 stdio 接线。Windows 原生终止测试不再携带管道投递竞态，消除了整 lanes 级重试代价的托管运行器特有失败类。

## 验证

`packages/subprocess/subprocess-local/tests/native-control-deadlines.spec.ts` 直读 `handle.pid` 并本地通过；`tsconfig.host.json` 全量类型检查覆盖工作区内全部实现与测试字面量。
