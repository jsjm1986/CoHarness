# Agent Note: 启动恢复在真空填充导航下存活

Status: implemented

[English](2026-12-05-boot-recovery-navigation-supersession.md) | 中文

## Problem

在 personal 远程电脑离线时重载 web 客户端，进行中的启动恢复会被销毁：带 Retry 按钮的会话意图编辑器出现后消失，用户落在引导 Workspace 的默认会话中。扼杀链与时序无关——两条启动流无论如何交错，启动恢复都必败：

1. `installPersonalDirectory` 捕获 pool 当前导航 epoch，并将保存选择的恢复绑定到该信号（[personal-directory.ts](../../../../packages/client/runtime/src/client/personal-directory.ts)）。
2. `workspaces.startInitialSelection()` 提交基线恢复时，发现 `snapshot.current === undefined`，便以 `sessions.open(sessionId, { activate: false })` 填充真空。
3. `SessionRuntimePool.open` 与 per-runtime `SessionController.open` 都无条件调用 `beginNavigation()`，supersede 该 epoch——恢复的 `supersede` 监听器触发，清除恢复并隐藏意图编辑器。
4. 若 commit 先落地，被中止的 epoch 使恢复静默弃权：保存的远程会话根本不恢复。

该竞态由 `personal-navigation-resume.e2e.ts`（离线 Retry 按钮无法存活）与 `workbench.e2e.ts` 并发活动见证在 CI 负载下的 flake 暴露；失败路径与测试皆非暴露它们的改动系列所引入。

## Decision

真空填充永非导航意图：fallback open 执行时，要么无在飞操作（epoch supersession 毫无意义），要么有恢复在飞（supersession 是破坏性的）。`open()` 因此接受 `preserveNavigation: true` 跳过 epoch supersession，`workspaces/service.ts` 的两个启动 fallback 点传入它。用户手势与保留窗格恢复保持 supersede 行为，故明确选择仍照旧取消启动恢复。

无需跨服务仲裁：恢复总能存活至完成，其最终的 `sessions.open(saved)` 会 supersede 环境填充——personal 优先权从非破坏性中涌现，而非靠两条流的排序对抗。

## Alternatives considered

- **共享启动恢复声明的仲裁**：personal-directory 发布声明供 workspaces fallback  consult，结论时释放并重新评估真空。否决：为无行为收益而在两服务间耦合新的可观测量；恢复永久失败时其延迟路径能把用户搁浅在空白壳上；声明发布与 commit 评估之间的时序重新引入它要消除的竞态。
- **在信号层区分中止原因**（supersession 源自真空填充时重新武装恢复）：否决——用户导航中止与真空填充中止在信号层不可区分，该判别无从表达。
- **会话意图活动时跳过 fallback**：只修 personal 优先时序；commit 优先时序下恢复仍弃权，且检查本身与意图创建竞态。

## Consequences

- `contract/sessions.ts` 与 `contract/sessions-port.ts` 将该选项文档化为启动环境恢复专用；用户手势不得传入。runtime 中仅两个 `{ activate: false }` 调用点皆为启动 fallback，行为改动面恰好是启动真空填充。
- 同系列的测试卫生：`workbench.e2e.ts` 并发活动见证改为等待渲染态而非服务端帧轮询后的同步计数；`personal-navigation-resume.e2e.ts` 在 reload 边界清空 console 证据，使捕获的错误归属正确的页面生命周期。

## Verification

- 红绿验证：`workspaces-service.client.spec.ts` 新用例（"fills the startup vacuum without superseding the navigation a boot recovery shares"）在修复前失败、修复后通过；捕获的 epoch 信号在 fallback open 后保持未中止。
- 回归：`workspaces-service` 69/69，`personal-directory` + `session-pool` + `conversation-intents` 97/97。
- CI 证据链：web verification 历次尝试显示离线恢复见证以 `intents=0`（意图被创建后销毁）失败而非从未出现——吻合 supersede 机制而非恢复缺失。
