# Agent Note: 补齐 CI 浏览器矩阵、聚焦 Admin UI 依赖与静态优先 proof 门禁

Status: implemented

[English](2026-12-06-ci-browser-matrix-and-fast-slow-gating.md) | 中文

## 问题

三类反复出现的 CI 基础设施故障导致与产品回归无关的红灯，或在注定失败的提交上浪费昂贵运行器：（1）`web-verification` 仅安装 `chromium webkit`（缺少 `firefox`），`full-audit` 与 `web-snapshot-sweep` 仅安装 `chromium`，而 `admin-responsive-pages.e2e.ts` 与 `gateway-entry-pages.e2e.ts` 默认使用 `chromium,webkit,firefox`，且两条托管 `ubuntu-latest` 巡检未设置 `DSH_ADMIN_VIEWPORTS`，导致串行单测触及 180 秒超时；（2）`web-verification` 仅在 `web_groups` 包含 `settings` 时安装 `gateway/admin-ui` 依赖，在 `web_scenarios` 聚焦选择 `admin-*.e2e.ts` 或 `plugin-administration.e2e.ts` 时将其跳过，同时 `run-gates.ts` 未为不在 `sharedInputs` 中的 `admin-*.e2e.ts` 触发 `admin-build`；（3）`release-pack`、`vendor-pack`、`native-pack`、`sandbox-proof`、`provider-proof` 与 `pi-ai-proof` 仅依赖 `pr-scope`，即使 `node-24` 静态检查已失败仍继续消耗多系统运行器与真实 DeepSeek API 额度。此外，`runLoaderSmoke` 超时立即发送 `SIGKILL`，且报错未包含启动命令与终止信号。

## 决策

[CI 工作流](../../../../.github/workflows/ci.yml)现在在 `web-verification`、`full-audit` 与 `web-snapshot-sweep` 中统一安装 `chromium webkit firefox` 并刷新 `playwright-browsers` 缓存键，同时在托管 `full-audit` 与 `web-snapshot-sweep` 设置 `DSH_ADMIN_VIEWPORTS: '320,390,768,1280'`，确保三大浏览器引擎均在 180 秒单测预算内完成。`Install Admin browser dependencies` 与 [run-gates.ts](../../../../scripts/run-gates.ts) 现统一覆盖 `settings` 分组、`admin-*.e2e.ts` 与 `plugin-administration.e2e.ts` 聚焦场景。六项多系统与带密钥 proof 调用方（`release-pack`、`vendor-pack`、`native-pack`、`sandbox-proof`、`provider-proof`、`pi-ai-proof`）现改为 `needs: [pr-scope, node-24]`，与 `windows-native` 保持一致，同时在 `verify-pr-results.ts` 中保持所有必需检查强制通过。[runLoaderSmoke](../../../../packages/test-support/loader-smoke/src/index.ts) 改为先发送 `SIGTERM` 并在 500ms 后回退 `SIGKILL`，同时在超时错误中输出启动命令与信号。[ci-workflow.spec.ts](../../../../scripts/ci-workflow.spec.ts) 固定浏览器矩阵、Admin 依赖条件、视口环境变量与 proof 门禁约束。

## 考虑过的替代方案

**把 `full-audit` 与 `web-snapshot-sweep` 限制为仅跑 Chromium。** 合并后巡检的作用是在发布前捕获 Admin 与 Gateway 入口页在 WebKit 与 Firefox 上的回归，故否决。

**把 `node-24-coverage` 与 `node-24-consumers` 也串联在 `node-24` 之后。** 健康的 PR 将这些 Linux 车道与 `node-24` 并行执行以缩短关键路径；仅串联多系统打包、沙箱与真实 API proof 既不增加绿灯 PR 的关键路径耗时，又能避免在静态检查失败时浪费跨平台运行器与推理额度，故否决。

## 后果

主干合并后巡检与聚焦 Admin UI 的 PR 不再因缺少 Firefox／WebKit、缺少 `gateway/admin-ui` 依赖或托管 18 视口超时而误红；`node-24` 静态检查失败时立即阻止多系统与真实 API proof 浪费资源，同时为每个可合并 PR 完整保留全部必需验收检查；卡死的 Loader smoke 会报告命令、信号与刷出的标准输出／标准错误。
