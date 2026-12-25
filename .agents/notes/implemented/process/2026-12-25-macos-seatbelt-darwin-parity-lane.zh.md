# Agent Note: macOS Seatbelt 聚焦 Darwin 兼容测试与高负载抖动单测修复

Status: implemented

[English](2026-12-25-macos-seatbelt-darwin-parity-lane.md) | 中文

## 问题

Pull Request 中的 `sandbox-proof / seatbelt` 作业原本运行在 `macos-latest`（Apple Silicon arm64）上，在跑完 1 分钟的 Seatbelt 内核隔离 e2e 后继续执行全仓单测清单（`pnpm run check:ci:unit`，53,000+ 条用例在 3-vCPU 托管机器上耗时 35–50 分钟）。在 GitHub 托管 `macos-latest` 容量紧张时，该作业反复在排队满 15 分钟后被取消（`steps: 0`），进而卡住 `DeepSeek prerequisites` 与 `provider-proof / e2e`。此外，三条浏览器与客户端测试在高负载并发下偶发抖动：`markdown-math.client.spec.ts` 断言 3 秒墙钟耗时，易被同机其他 worker 抢占 CPU 触发误报；`voice-input.client.spec.tsx` 的 `findByRole('status')` 会抢先命中授权审批流关闭前的初始权限提示文案；`lab-sidechat.e2e.ts` 在重命名保存后、按钮尚未从 `[disabled]` 恢复前就拍下了侧边对话弹窗 ARIA 快照。

## 决策

1. **将 `seatbelt` 从 `macos-latest` 切换至 `macos-15-intel`：** macOS Seatbelt（`sandbox-exec`）及 `/tmp` → `/private/tmp` 路径规范化与 CPU 架构无关。固定到 `macos-15-intel` 可避开拥堵的 `macos-latest` arm64 池（将其留给必须使用 arm64 的原生产物构建）。
2. **用确定性 Darwin 兼容扫描替代全仓单测重跑（`scripts/darwin-parity-tests.ts` 与 `pnpm run check:ci:darwin-unit`）：** 该车道固定运行操作系统集成包（`sandbox`、`shell`、`subprocess`、`fs`、`terminal`、`native-command`、`open-in-app`、`directory-picker-*`、`userdoc-local`）的全部单测，并自动扫描纳入 `packages/` 与 `apps/` 下所有包含 `darwin`、`sandbox-exec`、`seatbelt` 或 `/private/tmp` 标记的 `.spec.{ts,tsx}` 文件。其余平台无关单测继续由 Ubuntu 与 Windows 覆盖率车道覆盖。
3. **从根因修复三条高负载抖动测试：** `voice-input.client.spec.tsx` 先等待终态文本 `findByText(zh.cloudRevoked, { exact: false })` 再断言 status 区域；`markdown-math.client.spec.ts` 改为通过 `process.cpuUsage()` 统计当前独立 worker 进程的 CPU 耗时，并尊重 `DSH_COVERAGE_TEST_TIMEOUT_MS` 车道超时预算，不再将其截断为 30 秒；`lab-sidechat.e2e.ts` 在拍下 ARIA 快照前等待 `Rename` 与 `New side conversation` 按钮重新变为可用状态。

## 考虑过的备选方案

**继续在 `macos-latest` 上跑完整的 `pnpm run check:ci:unit`。** 放弃：在稀缺 macOS 虚拟机上花 35–50 分钟重复跑 2,400+ 个平台无关单测，既未增加 Darwin 分支覆盖，又频繁触发 15 分钟排队取消，拉长 PR 合并周期。

**人工维护一份静态的 macOS 单测文件路径列表。** 放弃：后续新增含 `process.platform === 'darwin'` 分支的单测若忘记登记会被静默漏掉。

**将线上运行 Gateway 的 `mac-mini` 挂为自托管 GitHub Actions runner。** 放弃：公开仓库工作流不得运行在承载生产 Gateway 的主机上，否则破坏主机隔离与资源边界。

## 影响

`sandbox-proof / seatbelt` 在 `macos-15-intel` 上数分钟内即可完成真实 Seatbelt 内核隔离及全部操作系统集成与 Darwin 分支单测验证，后续新增的 Darwin 分支单测也会被 `discoverDarwinParityTests` 自动纳入。平台无关单测继续由 Ubuntu 与 Windows 覆盖率车道保障，三条浏览器/客户端测试改为等待确定态或统计进程 CPU 耗时，不再受 CI 进程调度抢占或状态节点竞态影响。
