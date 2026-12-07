# Agent Note: 修复 macOS x64 Python wheel 目标版本、PTC 控制通道写屏障、混合浏览器测试作用域与 PyPI Action 固定

Status: implemented

[English](2026-12-07-ci-master-macos-wheel-ptc-write-barrier-and-scope-polish.md) | 中文

## 问题

仍有四处 CI 与运行时问题导致 `master` 保持红灯或使常规 PR 退回全量门禁：

1. `ci-master.yml` 在 `python runtime / macOS and Linux ARM64 / node24-macos-x64` 失败，原因是 `sherpa-onnx-darwin-x64@1.13.8` 内置的 `sherpa-onnx.node` 编译目标为 Mach-O `minos 15.0`，而 Python 运行时 wheel 声明支持 `macosx_14_0_x86_64`。
2. `packages/ptc-runtime/ptc-runtime-node/tests/persistent.spec.ts` 在 Windows 上当一次评估紧接上一次评估响应进入同步死循环时间歇性丢失 `'before stop'` 日志：在 Windows 重叠命名管道（`uv_pipe_t`）上，上一次 `stream.write` 的完成回调可能尚未执行（`WritableState.writing === true`）而下一次 `run()` 已到达，导致后续 `console.log()` 被滞留在 Node 用户态写缓冲中直到 `while (true) {}` 锁死子进程事件循环；同时 `abort` 用例中旁路文件 `entered-loop` 也与 `handle.control` 存在竞态。
3. 同时修改受限运行时/UI 包（如 `packages/client/ui-goal/src/**`）及其在 `apps/web/tests/` 下已注册的浏览器场景或已提交 golden 的 PR 会退回 `coverageMode: 'full'`，尽管 `vitest.config.ts` 从不加载 `.e2e.ts` 场景或 `apps/web/tests/snapshots/**`。
4. `.github/workflows/python-release.yml` 在拥有 `id-token: write` 权限的发布作业中通过可变分支引用 `pypa/gh-action-pypi-publish@release/v1`。

## 决策

1. 在 `packages/experimental/speech-to-text-sensevoice/package.json` 与 `pnpm-lock.yaml` 中将 `sherpa-onnx-node` 从 `1.13.8` 升级到 `2.0.3`，保留 `OfflineRecognizer`/`Vad` 接口、Apache-2.0 许可、`manylinux_2_28` glibc 上限（`<= GLIBC_2.17`）以及 `macosx_14_0` 部署目标（`darwin-x64` `minos 10.14`/`10.15`，`darwin-arm64` `minos 11.0`）。
2. 在 `packages/ptc-runtime/ptc-runtime-node/src/rpc.ts` 中导出带 `whenWritableIdle()` 屏障的 `createProcessRpcChannel`，并在 `packages/ptc-runtime/ptc-runtime-node/src/process.ts` 的 `run()` 入口等待其空闲，确保每次评估都从空闲的控制流开始；在 `persistent.spec.ts` 中按控制通道日志到达同步 `abort` 触发，并在 `persistent-process.spec.ts` 中补充进程内确定性回归测试。
3. 在 `scripts/ci-pr-scope.ts` 的受限包判定中，当存在至少一个受限包文件变更时将 `isWebBrowserScenarioOrGoldenPath(path, policy)` 视为覆盖率中性路径，同时对 `.spec.ts` 单测、共享测试辅助模块、未注册 `.e2e.ts` 文件与 `AGENTS.md` 继续保持 `coverageMode: 'full'`，并补充经过 `requiredPrJobs` 的往返测试。
4. 在 `.github/workflows/python-release.yml` 中将 `pypa/gh-action-pypi-publish` 固定到提交 SHA `7245906fb61fa33a13554f9d5fb856fe61758086`（`v1.14.3`），并在 `scripts/ci-workflow.spec.ts` 中强制校验 40 位提交 SHA。

## 考虑过的替代方案

将 macOS wheel 标签提升至 `macosx_15_0_x86_64`、降级 `sherpa-onnx-node` 或从运行时 wheel 中剔除语音插件都会牺牲 macOS 14 Intel 兼容性或削减功能，而升级至 `sherpa-onnx-node@2.0.3` 可完整保留全部能力。

仅提高 `persistent.spec.ts` 的 `timeoutMs` 而不增加 `process.ts` 的 `whenWritableIdle()` 屏障，仍无法解决 Windows IOCP 先交付下一次 `run` 请求再完成前一次 `WriteFile` 回调时日志永久滞留 `WritableState.buffered` 的问题。

## 影响

`ci-master.yml` 现可在保留 SenseVoice 能力的前提下按 `macosx_14_0_x86_64` 构建并校验 `node24-macos-x64`；持久化 Node PTC 评估在执行同步用户代码前始终冲刷完前序控制写；附带更新浏览器场景或 golden 的 UI PR 可保持 scoped V8 覆盖率且不损失浏览器验证；PyPI OIDC 发布改用不可变提交 SHA。
