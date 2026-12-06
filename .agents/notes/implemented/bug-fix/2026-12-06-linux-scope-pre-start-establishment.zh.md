# Agent Note: 在判定 Linux 作用域已退出前要求已启动证据

Status: implemented

[English](2026-12-06-linux-scope-pre-start-establishment.md) | 中文

## 问题

在 Linux 用户态 systemd 宿主上，[linux-scope.ts](../../../../packages/subprocess/subprocess-local/src/linux-scope.ts) 中的 `SystemdScopeOwner.waitForExit()` 可能在 `systemd-run --user --scope` 刚启动时立即轮询 `systemctl --user show`（例如 `SshConnection.start()` 在拉起子进程后立即挂接 `child.waitForExit()`）。两个启动前时间窗口会导致 `rangeActive()` 在子进程仍存活时过早判定作用域已退出并释放其 `ResourceBudget` 租约：（1）当 `establishment === 'pending'` 时发起的缺席查询（`LoadState=not-found` 或缺席 stderr）在途期间，bootstrap 消费了 `requestPath`，查询返回后 `observeRequestConsumption()` 将该过期的建立前缺席结果误判为建立后退出；（2）systemd 的 `StartTransientUnit` 会先以 `LoadState=loaded` 与 `ActiveState=inactive`（`SCOPE_DEAD`）加载瞬态 `.scope` 单元，再异步排队 `JOB_START` 并由 `scope_start()` 切至 `ActiveState=active`，因此在直接启动器仍运行时读到 `LoadState=loaded` + `ActiveState=inactive` 会导致 `rangeActive()` 直接标记已建立并返回 `false`。

## 决策

在 [linux-scope.ts](../../../../packages/subprocess/subprocess-local/src/linux-scope.ts) 中，在执行 `systemctl --user show` 前先快照 `establishedBeforeQuery`，并将缺席响应（`LoadState=not-found` / 缺席 stderr）以及 `LoadState=loaded` 且 `ActiveState=inactive` 的响应统一交由 `inactiveUnit(establishedBeforeQuery)` 处理。仅当 `requestPath` 已被消费或 `systemctl` 观测到已启动/终态非 `inactive` 状态（`active`、`activating`、`reloading`、`deactivating` 或 `failed`）时，作用域才转入 `established`。当 `establishedBeforeQuery` 为 `false` 时，`inactiveUnit` 仅在直接启动器已退出且 `requestPath` 仍未被消费的情况下判定退出；否则保留 `killFailure` 或继续轮询，直至作用域进入运行态或启动器退出。

## 考虑过的替代方案

**在 `SshConnection` 中等待 `child.done` 后再调用 `waitForExit()`。** 拒绝：`SubprocessHandle.waitForExit()` 属于公共子进程契约，任何提前挂接退出观测的调用方（包括 `SshConnection` 及后续长生命周期传输）都依赖 `waitForExit()` 绝不在直接进程仍在启动或运行时报告已退出。

**只要 `requestPath` 仍存在就将 `LoadState=loaded` + `ActiveState=inactive` 视为终态。** 拒绝：`systemd-run --user --scope` 在 `JOB_START` 完成前不会执行负责消费 `requestPath` 的 bootstrap，因此在 `StartTransientUnit` 启动前的 `SCOPE_DEAD` 窗口内 `requestPath` 必然仍存在。

## 影响

`SystemdScopeOwner.waitForExit()` 在作用域创建前以及 `StartTransientUnit` 启动前两个窗口内均不会提前释放存活受管作用域的资源租约；同时，当直接启动器在 bootstrap 消费请求前就退出时，作用域仍会立即收敛而不挂起。

## 验证

[linux-scope.spec.ts](../../../../packages/subprocess/subprocess-local/tests/linux-scope.spec.ts) 中的单元回归覆盖 `unloaded`、`missing` 与 `loaded-inactive` 三种建立前查询在途期间的请求消费、启动前 `loaded-inactive` 持续等待至 `active` -> `inactive`，以及直接启动器未消费退出时的立即收敛，并在 [linux-scope.ts](../../../../packages/subprocess/subprocess-local/src/linux-scope.ts) 上保持 100% 单文件 V8 覆盖率。
