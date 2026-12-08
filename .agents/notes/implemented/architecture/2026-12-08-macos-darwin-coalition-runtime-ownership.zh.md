# Agent Note: macOS launchd 与 XNU coalition 运行时所有权

Status: implemented

[English](2026-12-08-macos-darwin-coalition-runtime-ownership.md) | 中文

## 问题

此前 macOS 上的本地 Runtime 监督仅能回退到 POSIX 进程组（`nativeRange=undefined`），参见[本地运行时监督](2026-10-25-local-runtime-supervisor.zh.md)。由于任意后代进程都可以调用 `setsid()` 逃离 POSIX 进程组，非优雅监督进程死亡后的空进程组无法证明所有后代已退出。同次启动恢复因此通过 `LOCAL_RUNTIME_REBOOT_REQUIRED` 保留 Runtime 容量直至整机重启。此外，跨重启被取代的旧代次记录会在 `local-runtime-supervisors/` 中无限累积。

## 决策

在 macOS 上运行时，[LocalLauncher](../../../../gateway/src/launcher.ts) 通过 [local-runtime-darwin.ts](../../../../gateway/src/local-runtime-darwin.ts) 探测无特权每用户 `launchd` 瞬态 `Background` 任务（`user/<uid>`，设置 `AbandonProcessGroup=false`），并确认内核为其分配了可通过 `<libproc.h>` `proc_pidinfo(PROC_PIDCOALITIONINFO)` 读取的独立 64 位 XNU 资源 coalition ID。该探测每个 `LocalLauncher` 实例仅执行一次。

探测成功后，预留记录写入 `nativeRange=darwin-coalition`。启动器写入独占 `0o600` 临时 plist，将按 nonce 派生的标签 `com.deepseek.dsh.runtime.<去掉连字符的 nonce>` 引导至 `user/<uid>`，并在引导成功后立即删除该 plist 文件。Runtime 凭据绝不进入 plist：监督进程读取并立即删除一次性 `0o600` 引导令牌文件，通过私有回环 HTTP 服务拉取引导负载，并在启动器释放后接管该代次的 POSIX `flock` 租约。在启动直接 Runtime 之前，监督进程读取自身内核 coalition ID，确认与 Gateway 的 coalition ID 不同，并在进入 `starting` 阶段时持久化不可变的 `darwinCoalitionId`。

XNU 资源 coalition 归属会在 `fork`、`exec`、`setsid()` 以及重新托管至 PID 1 后继续继承。[LocalRuntimeControl](../../../../gateway/src/local-runtime-control.ts) 同时观测 `launchd` 服务状态（`launchctl print`，按大括号深度解析以避免嵌套 coalition 状态行误导顶层服务状态）与全 UID 进程表的 coalition 成员（`proc_listpids(PROC_UID_ONLY)` 加 `PROC_PIDCOALITIONINFO`）。任何不可读进程行均按 fail-closed 拒绝；遇到 `ESRCH` 时通过 `sysctl(KERN_PROC_PID)` 检查，仅当连续两次扫描确认其为扫描前已死亡的 `SZOMB` 僵尸进程时才跳过，从而封闭先 fork 后退出的竞态窗口。

强制恢复会卸载瞬态 `launchd` 服务，并在每次发信号前再次核验 64 位 coalition ID 后向所有存活成员发送 `SIGKILL`，既不信任磁盘上的数字 PID，也无需重启宿主机。`launchd` Mach IPC 被阻止的宿主仍保留既有 POSIX 进程组回退路径，同时 `killOwnedGroup()` 现在会先确保已写入 `phase=stopping` 再记录 `posixGroupStop`。每个 `LocalLauncher` 实例在解析内核启动 UUID 后执行一次 `pruneSupersededPreviousBootRecords`，在非阻塞独占租约下优先删除 `.json` 以清理被同一 Runtime 更高代次严格取代的旧启动记录，同时完整保留所有当前启动记录及每个 Runtime 的最高代次记录。

## 考虑过的替代方案

**管理员强制退役覆盖操作。** 依赖人工核对进程来绕过 `LOCAL_RUNTIME_REBOOT_REQUIRED` 会削弱 fail-closed 容量记账保证，且每次监督进程非优雅死亡后仍需人工介入恢复。

**按 PPID 树遍历或 POSIX 进程组发信号。** 双 fork 加 `setsid()` 后代会同时脱离父进程链和 POSIX 进程组，且 PID 复用可能导致清理信号误伤无关进程。

**特权 LaunchDaemon 或独立 XPC 守护进程。** 需要 root 安装与额外签名打包成本；无特权 `launchctl bootstrap user/<uid>` 配合 `LimitLoadToSessionType=Background` 即可同时在桌面 GUI 和无头 SSH 会话中工作。

## 后果

macOS 上的新本地分配实现了与 Linux `linux-slice` 和 Windows `windows-job` 等价的自动后代收容与同次启动零人工恢复。既有仅按组管理的旧记录在退役前仍保持原有重启要求。macOS 本机五次编译启动器样本测得 HTTP 就绪中位数为 211.1 ms、确认停机中位数为 101.2 ms（与此前 POSIX 进程组基线 224.97 ms 持平或略快），一次性探测耗时约 18 ms，coalition 扫描耗时约 0.6 ms。[launch-stamp.ts](../../../../gateway/src/launch-stamp.ts) 将 `local-runtime-darwin` 与其余本地监督模块一并纳入启动指纹摘要。

## 验证

[local-runtime-darwin.spec.ts](../../../../gateway/tests/local-runtime-darwin.spec.ts) 验证了 plist XML 转义、按深度解析 `launchctl print`、真实 macOS 下监督进程 `SIGKILL` 后对 `setsid()` 双 fork 逃逸孙进程的免重启自动恢复、并发 coalition 隔离以及调用方自身 coalition 保护。[local-runtime-owner.spec.ts](../../../../gateway/tests/local-runtime-owner.spec.ts)、[local-runtime-native-control.spec.ts](../../../../gateway/tests/local-runtime-native-control.spec.ts)、[local-runtime-launcher.spec.ts](../../../../gateway/tests/local-runtime-launcher.spec.ts) 以及编译产物 `test:built-local-supervision` 验证了不可变 `darwinCoalitionId`、被取代旧启动记录自动清理、Gateway `SIGKILL` 恢复以及零残留 `launchd` 服务。
