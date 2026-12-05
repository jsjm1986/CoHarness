# Agent Note: 补齐 CI Playwright 浏览器矩阵、定向 Admin UI 依赖与静态优先证明门控

Status: implemented

[English](2026-12-06-ci-browser-matrix-and-fast-slow-gating.md) | 中文

## Problem

三类反复出现的 CI 基础设施故障导致与产品回归无关的红灯，或在注定失败的提交上空烧昂贵 runner：（1）`web-verification` 仅安装 `chromium webkit`（缺少 `firefox`），`full-audit` 与 `web-snapshot-sweep` 仅安装 `chromium`，而 `admin-responsive-pages.e2e.ts` 与 `gateway-entry-pages.e2e.ts` 默认覆盖 `chromium,webkit,firefox`，且 `admin-responsive-pages.e2e.ts` 在单个 180 秒 `it()` 中串行跑完全部 18 个视口并为每个视口重复 `/login` 导航与密码哈希；（2）`web-verification` 仅在 `web_groups` 含 `settings` 时安装 `gateway/admin-ui` 依赖，在 `web_scenarios` 定向选中 `admin-*.e2e.ts` 或 `plugin-administration.e2e.ts` 时漏装依赖，且 `run-gates.ts` 在未命中 `sharedInputs` 的定向 `admin-*.e2e.ts` 场景下漏跑 `admin-build`；（3）`release-pack`、`vendor-pack`、`native-pack`、`sandbox-proof`、`provider-proof` 与 `pi-ai-proof` 仅依赖 `pr-scope`，即使 `node-24` 静态检查失败也照常消耗多系统 runner 与真实 DeepSeek API token。此外，`runLoaderSmoke` 对超时子进程直接发送 `SIGKILL`，且超时报错缺少启动命令与终止信号信息。

## Decision

[CI 工作流](../../../../.github/workflows/ci.yml) 现在在 `web-verification`、`full-audit` 与 `web-snapshot-sweep` 中统一安装 `chromium webkit firefox` 并刷新 `playwright-browsers` 缓存键，在 `full-audit` 与 `web-snapshot-sweep` 上保留全部 18 个 Admin 视口（不设置 `DSH_ADMIN_VIEWPORTS`）并将作业预算调整为 240 分钟，同时维持 `web-verification` 托管 PR 的既有收窄策略。[admin-responsive-pages.e2e.ts](../../../../apps/web/tests/admin-responsive-pages.e2e.ts) 将每个视口拆为独立 `it()`，在各视口隔离 context 间复用按浏览器认证一次的 `storageState`（避免每引擎重复 360 次 `/login`），并将页面默认超时设为 25 秒以适配高负载双核 runner。`Install Admin browser dependencies` 与 [run-gates.ts](../../../../scripts/run-gates.ts) 现在对 `settings` 分组、`admin-*.e2e.ts` 与 `plugin-administration.e2e.ts` 定向场景一致触发。上述六个多系统与真密钥证明调用方（`release-pack`、`vendor-pack`、`native-pack`、`sandbox-proof`、`provider-proof`、`pi-ai-proof`）统一声明 `needs: [pr-scope, node-24]`，与 `windows-native` 保持一致，同时在 `verify-pr-results.ts` 中保持所有必选检查强制生效。[runLoaderSmoke](../../../../packages/test-support/loader-smoke/src/index.ts) 超时后改为先发 `SIGTERM` 再经 500 毫秒回退 `SIGKILL`，并在超时错误中输出完整命令与信号。[ci-workflow.spec.ts](../../../../scripts/ci-workflow.spec.ts) 钉住浏览器矩阵、Admin 依赖条件、全量巡检不缩视口与证明门控。

## Alternatives considered

**将 `full-audit` 与 `web-snapshot-sweep` 缩窄为仅跑 Chromium 或仅跑 4 个 `DSH_ADMIN_VIEWPORTS` 宽度。** 否决，因为合并后巡检是未配置自托管或企业 runner 时唯一覆盖 WebKit、Firefox 与全部 18 个 Admin 视口宽度的 CI 车道；通过拆为逐视口 `it()` 与复用 `storageState` 即可消除 180 秒单测超时，无需舍弃任何视口或浏览器引擎。

**将 `node-24-coverage` 与 `node-24-consumers` 也串行挂在 `node-24` 之后。** 否决，因为健康 PR 的关键路径依赖这两条 Linux 车道与 `node-24` 并行执行；仅门控多系统打包、沙箱与真 API 证明可在不增加绿灯 PR 时延的前提下消除静态失败后的无效多系统与密钥消耗。

## Consequences

合并后 `master` 巡检与定向 Admin UI PR 不再因缺少 Firefox/WebKit 二进制、漏装 `gateway/admin-ui` 依赖或 18 视口堆叠超 180 秒而红灯，同时完整保留 3 引擎 × 18 视口覆盖；`node-24` 静态失败不再空烧多系统与真 API 证明，同时对所有可合并 PR 保持 100% 必选验收门禁；挂起 Loader 冒烟报错包含命令、信号与已刷新的 stdio 输出。
