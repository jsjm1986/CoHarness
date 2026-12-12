# Agent Note: 在宿主进程内测试 runner 与 Worker 入口

Status: implemented

[English](2026-12-12-in-process-runner-and-worker-tests.md) | 中文

## 问题

Vitest 导入子进程 runner 时，`import.meta.main` 为 false。单独启动的 Node 进程可以验证直接执行，但该进程的执行不计入宿主的 V8 覆盖率。浏览器 Worker 还需要父端口，PTC 宿主则需要能协调输出、取消与完成时序的子进程。

## 决策

[runner 入口](../../../../packages/subprocess/subprocess-local/src/bin.ts)将 Node 提供的主模块标志、进程和原有回调传给内部函数 `startRunnerEntry`。测试能验证两种启动方式分别由谁读取并移除选择器，[打包后的可执行文件](../architecture/2026-09-22-packaged-exe-worker-dispatch.zh.md)也可以自行提供选择器。

浏览器测试使用真实消息通道，由夹具执行浏览器操作。PTC 测试通过内存中的子进程通信夹具驱动宿主，覆盖截止时间和绑定错误描述。首条使输出超限的日志会同步结束求值。原生流与 RPC 都会依据求值结束状态丢弃迟到的输出，单独的溢出标志会重复记录这一状态。

## 考虑过的替代方案

**只依靠进程冒烟测试。** 这类测试能验证 Node 能否解析并启动 runner，但宿主的覆盖率无法反映导入回调与处理选择器的情况。

**在 runner 的公开导出中增加启动函数。** Node 已经决定主模块身份，这样做会让打包调用方额外依赖一套启动接口。

## 影响

模块加载时会多调用一次内部分派函数。测试在不调用平台启动器的情况下观察选择器移除、参数转发和失败报告。隔离目录中的源码启动测试继续核验真实 Node 入口。浏览器安装与原生进程归属仍需单独的集成验证。
