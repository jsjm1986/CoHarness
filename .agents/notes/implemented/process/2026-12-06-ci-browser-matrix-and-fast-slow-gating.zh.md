# Agent Note: 补齐 CI Playwright 浏览器矩阵、定向 Admin UI 依赖与静态优先证明门控

Status: implemented

[English](2026-12-06-ci-browser-matrix-and-fast-slow-gating.md) | 中文

## Problem

三类反复出现的 CI 基础设施故障导致与产品回归无关的红灯，或在注定失败的提交上空烧昂贵 runner：（1）`web-verification` 仅安装 `chromium webkit`（缺少 `firefox`），`full-audit` 与 `web-snapshot-sweep` 仅安装 `chromium`，而 `admin-responsive-pages.e2e.ts` 与 `gateway-entry-pages.e2e.ts` 默认覆盖 `chromium,webkit,firefox`，且 `admin-responsive-pages.e2e.ts` 在单个 180 秒 `it()` 中串行跑完全部 18 个视口并为每个视口重复 `/login` 导航与密码哈希；（2）`web-verification` 仅在 `web_groups` 含 `settings` 时安装 `gateway/admin-ui` 依赖，在 `web_scenarios` 定向选中 `admin-*.e2e.ts` 或 `plugin-administration.e2e.ts` 时漏装依赖，且 `run-gates.ts` 在未命中 `sharedInputs` 的定向 `admin-*.e2e.ts` 场景下漏跑 `admin-build`；（3）`release-pack`、`vendor-pack`、`native-pack`、`sandbox-proof`、`provider-proof` 与 `pi-ai-proof` 仅依赖 `pr-scope`，即使 `node-24` 静态检查失败也照常消耗多系统 runner 与真实 DeepSeek API token。此外，`runLoaderSmoke` 对超时子进程直接发送 `SIGKILL`，且超时报错缺少启动命令与终止信号信息。

## Decision

[CI 工作流](../../../../.github/workflows/ci.yml) 在 `web-verification`、`full-audit` 与 `web-snapshot-sweep` 中安装 `chromium webkit firefox` 并共用 `playwright-browsers` 缓存键（由 `web-snapshot-sweep` 在 `master` 上回填），而在 `web-admin-sweep` 中仅安装 `${{ matrix.engine }}`，在 `full-audit`、`web-snapshot-sweep` 与 `web-admin-sweep` 上保留全部 18 个 Admin 视口（不设置 `DSH_ADMIN_VIEWPORTS`），以 `failure() || cancelled()` 保留超时取消时的浏览器证据，为 PR 作业配置显式 `timeout-minutes`，同时维持 `web-verification` 托管 PR 的既有收窄策略。合并后、夜间定时与手动 `workflow_dispatch`（`suite: web-sweep`）按引擎并行拆分：`web-snapshot-sweep` 带 `DSH_ADMIN_ENGINES=chromium` 运行 `check:ci:consumers`，`web-admin-sweep` 并行运行 `[webkit, firefox]` 矩阵覆盖 `admin-responsive-pages.e2e.ts` 与 `gateway-entry-pages.e2e.ts`，在不将三引擎串行塞进单台运行器的前提下完整保留 3 引擎 × 18 视口覆盖。夜间 `schedule`（`CI-nightly`）与手动 `workflow_dispatch`（`CI-dispatch-<suite>-<ref>`）使用独立并发组，避免定时任务或手动触发取消正在运行的 `master` 推送。[scripts/ci-pr-scope.ts](../../../../scripts/ci-pr-scope.ts) 将已注册的浏览器场景（`apps/web/tests/*.e2e.ts` / `*.snapshot.ts`）与已提交的 web 黄金文件（`apps/web/tests/snapshots/**`）判定为 `vitest.config.ts` 覆盖率／兼容／Windows 车道不可达，在保留 `static` 与 `web-verification` 的同时输出步骤摘要提示跨引擎变更合并前手动触发 `web-sweep`，让 `.spec` 单测、共享辅助模块与模型可见文档继续走全量运行时验证，并移除已废弃的 shadow 期辅助函数（`previousConsumerSelection`、`unionConsumerSelection`）。[scripts/verify-pr-results.ts](../../../../scripts/verify-pr-results.ts) 将 `node-24-bench` 与 `pr-scope`、`node-24`、`web-verification` 一同纳入必选集，允许 `runExpensive` 为 false 时独立运行 `focused`/`full` 浏览器快照，同时拒绝无 `runExpensive` 支撑的 `scoped` 快照，并以端到端往返单测覆盖所有 PR 范围分类。[admin-responsive-pages.e2e.ts](../../../../apps/web/tests/admin-responsive-pages.e2e.ts) 通过隔离槽位并发跑各视口并复用每槽位已认证 `storageState`，页面默认超时设为 25 秒以适配高负载双核 runner。`Install Admin browser dependencies` 与 [run-gates.ts](../../../../scripts/run-gates.ts) 对 `settings` 分组、`admin-*.e2e.ts` 与 `plugin-administration.e2e.ts` 定向场景一致触发。上述六个多系统与真密钥证明调用方（`release-pack`、`vendor-pack`、`native-pack`、`sandbox-proof`、`provider-proof`、`pi-ai-proof`）统一声明 `needs: [pr-scope, node-24]`，与 `windows-native` 保持一致，同时在 `verify-pr-results.ts` 中保持所有必选检查强制生效。[runLoaderSmoke](../../../../packages/test-support/loader-smoke/src/index.ts) 超时后先发 `SIGTERM` 再经 500 毫秒回退 `SIGKILL`，并在超时错误中输出完整命令与信号。[ci-workflow.spec.ts](../../../../scripts/ci-workflow.spec.ts) 钉住浏览器矩阵、并行引擎巡检、`schedule` 与 `workflow_dispatch` 并发隔离、Admin 依赖条件、全量巡检不缩视口、`failure() || cancelled()` 证据上传与证明门控。

## Alternatives considered

**将 `full-audit` 与 `web-snapshot-sweep` 缩窄为仅跑 Chromium 或仅跑 4 个 `DSH_ADMIN_VIEWPORTS` 宽度。** 否决，因为合并后巡检是未配置自托管或企业 runner 时唯一覆盖 WebKit、Firefox 与全部 18 个 Admin 视口宽度的 CI 车道；通过拆为逐视口 `it()` 与复用 `storageState` 即可消除 180 秒单测超时，无需舍弃任何视口或浏览器引擎。

**将 `node-24-coverage` 与 `node-24-consumers` 也串行挂在 `node-24` 之后。** 否决，因为健康 PR 的关键路径依赖这两条 Linux 车道与 `node-24` 并行执行；仅门控多系统打包、沙箱与真 API 证明可在不增加绿灯 PR 时延的前提下消除静态失败后的无效多系统与密钥消耗。

## Consequences

合并后 `master` 巡检与定向 Admin UI PR 不再因缺少 Firefox/WebKit 二进制、漏装 `gateway/admin-ui` 依赖或 18 视口堆叠超 180 秒而红灯，同时完整保留 3 引擎 × 18 视口覆盖；`node-24` 静态失败不再空烧多系统与真 API 证明，同时对所有可合并 PR 保持 100% 必选验收门禁；挂起 Loader 冒烟报错包含命令、信号与已刷新的 stdio 输出。
