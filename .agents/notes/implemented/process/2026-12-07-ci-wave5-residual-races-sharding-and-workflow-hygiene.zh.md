# Agent Note：清零残余 CI 竞态、并行分片 Windows 覆盖率与 Chromium 巡检并收紧工作流卫生

状态：implemented

[English](2026-12-07-ci-wave5-residual-races-sharding-and-workflow-hygiene.md) | 中文

## 问题

在恢复 `master` 绿灯后的端到端复审中，发现仍有若干残余测试或存储竞态、两个基础设施脆弱点以及若干 CI 作用域与工作流卫生缺口：

1. `packages/storage/storage-json/src/atomic.ts` 直接调用 `rename(tmp, path)` 而未重试 Windows 瞬时共享冲突（`EPERM`、`EACCES`、`EBUSY`）。在 `packages/session/session-projection-cache/tests/fixtures.spec.ts` 高频轮询 `readFile()` 等并发读取下，一次失败的 `rename()` 会导致 `SessionProjectionCache.flushSoft()` 在 `markClean()` 之后永久吞掉重写，使 Windows 上的 `fixtures.spec.ts` 卡满 12 分钟后失败。
2. `apps/cli/tests/profiles/web/tests/web-failure-matrix.expected.e2e.ts` 使用非原子 `writeFileSync()` 写入 `config.url`，导致 `serves(true)` 在字节落盘前读到空文件并抛出 `Missing Web URL`。
3. `packages/experimental/inspector/tests/debugger.e2e.ts` 在 `Debugger.resume` 返回后立即求值 `globalThis.__inspectorBreakpointResult`，与 Host 主线程退出 `breakpointProbe(41)` 并定义该全局属性存在竞态。
4. `apps/web/tests/markdown-inline-code-links.e2e.ts` 即使在 Playwright `1.63.0`（`chromium-1243`）上仍会在 CI CPU 争用下丢失 `Shift+click` 弹窗 `page` 事件，证明依赖 `chromium-1237` 已根治的假设不成立。
5. `gateway/tests/project-model-read-postgres.spec.ts` 在 282 个测试并发争用时 60 秒即强杀完整的 Gateway + PostgreSQL `tsx` 子进程且不输出 `stdout`、`stderr` 或 `signal`；`apps/web/tests/activity-responsive-state.ts` 与 `project-handoff.e2e.ts` 在侧边栏会话树完成 Host 水合前即触发活动搜索；`packages/experimental/speech-to-text-sensevoice/tests/worker.spec.ts` 及同类子进程/文件系统测试在 V8 覆盖率负载下仍使用 Vitest 默认 1 秒 `vi.waitFor` 超时（或 25–100 ms 过紧空闲计时器）等待真实子进程；`scripts/primary-runtime/prepare.ts` 与 `scripts/build-exe-for-python-sdk.ts` 缺少对远端瞬时连接超时（`UND_ERR_CONNECT_TIMEOUT`）的有界重试；`packages/client/ui-sidebar/src/client/SidebarRoot.tsx` 在显隐桌面指针滚动条时未过滤 `pointerType === 'touch'`。
6. 单机 `web-snapshot-sweep` 耗时约 117 分钟，单机 `windows-native` 在 4 核 `windows-2025` VM 上并发跑 4 个 Vitest 覆盖率分区（耗时约 94 分钟且触发 hosted runner 心跳失联）；纯原生 `apps/android-shell/**` 修改仍触发全量 Node 与 Windows 通道；21 个二级工作流 job 缺少 `timeout-minutes`；`build-exe-for-ssh-helper.yml` 仍固定 `actions/cache@v4`；`sandbox.yml` 与 `landlock-run.yml` 无条件取消 `master` push 运行。

## 决策

1. 在 `packages/storage/storage-json/src/atomic.ts` 中通过 `renameOverTarget()` 为 Windows 共享冲突（`EPERM`、`EACCES`、`EBUSY`）增加有界退避重试，并在 `packages/storage/storage-json/tests/atomic.spec.ts` 补充确定性单元测试。
2. 在 `web-failure-matrix.expected.e2e.ts` 中改为 `.tmp` + `renameSync()` 原子写入 `config.url` 并等待非空内容；在 `debug-host.ts` 输出显式 `resumed-complete` 并在 `debugger.e2e.ts` 同时等待 `Debugger.resumed` 与该行输出；在 `markdown-inline-code-links.e2e.ts` 中等待链接布局稳定并恢复有界 3 次 `Shift+click` 弹窗重试；在 `openActivitySession()` 中等待侧边栏会话项完成水合并在 `project-handoff.e2e.ts` 等待首帧加载；将 `speech-to-text-sensevoice/tests/worker.spec.ts` 中默认 1 秒的 `vi.waitFor` 轮询改为事件驱动的 `worker.subscribe` 等待，并将 `speech-to-text-sensevoice`、`gateway`、`browser-use-runtime`、`browser-use-stagehand-native`、`gateway-execution`、`agent-preset-registry` 与 `ssh` 中其余真实子进程 `vi.waitFor` 超时统一放宽至 10–15 秒；将 `project-model-read-postgres.spec.ts` 子进程超时放宽至 120 秒并在失败时输出完整进程诊断。
3. 在 `scripts/primary-runtime/prepare.ts` 的 `downloadPrimaryRuntimeAsset()` 和 `scripts/build-exe-for-python-sdk.ts` 的 `@yao-pkg/pkg` 调用中增加瞬时网络错误有界重试，并在 `SidebarRoot.tsx` 的滚动条指针监听中忽略 `event.pointerType === 'touch'`。
4. 通过 `scripts/run-web-snapshots.ts` 与 `web-snapshot-sweep-shards` 将 `web-snapshot-sweep` 拆分为 3 个并行 Chromium 分片（`DSH_WEB_SHARD=1/3..3/3`）；通过 `windows-native-coverage`（`DSH_COVERAGE_SHARD=1/2..2/2`，每台 4 核 VM 仅跑 2 个分区）将 `windows-native` 覆盖率拆分为 2 个并行 Windows 分片，并由 `windows-native`（`DSH_COVERAGE_MERGE_ONLY=1`）先对照权威测试清单校验各分片清单的不重不漏，再执行合并后的单文件 100% V8 阈值校验。
5. 在 `scripts/ci-pr-scope.ts` 的 `nodeLanesUnreachable` 中排除非清单类 `apps/android-shell/**` 路径，将 `build-exe-for-ssh-helper.yml` 升级到 `actions/cache@v6.1.0`，将 `sandbox.yml` 与 `landlock-run.yml` 设为 `cancel-in-progress: ${{ github.event_name != 'push' }}`，为所有二级工作流 job 补齐显式 `timeout-minutes`，并在 `scripts/ci-workflow.spec.ts` 固化这些工作流不变量。

## 备选方案

仅调高单机 `windows-native` 或 `web-snapshot-sweep` 超时而不拆分，无法缩短接近 2 小时的主干墙钟，也无法消除 4 核 Windows VM 的心跳饿死风险。分片覆盖率如果不做清单完整性校验，分片间 `.coverage-times.json` 缓存漂移可能静默漏跑测试；合并前强制核对分片清单与 `vitest list` 严格等价可杜绝静默漏跑。若各运行器按本机耗时缓存跨机器分配文件，Node 版本或缓存条目不一致时仍可能重复或遗漏测试。[分布式覆盖率](../../../../docs/testing.zh.md)先确定测试归属，再使用耗时数据。

若将 `apps/android-shell/package.json` 也视为 Node 不可达，会跳过 `@capacitor/android` 变更时的 Node 桥接测试（`scripts/android-bridge-fixture.ts` 读取该资产）；将 `DEPENDENCY_PATH` 排除在 Android 快捷路径之外可确保依赖清单变更继续触发完整校验。

## 影响

上述残余竞态均在对应存储、同步或超时层得到根治；`master` 的浏览器巡检与 Windows 原生覆盖率改为可验证完整性的并行分片，单机耗时与负载减半；纯原生 Android PR 不再空跑无关的 Node 与 Windows 通道；全部工作流 job 均具备由 `scripts/ci-workflow.spec.ts` 守护的显式超时与并发边界。
