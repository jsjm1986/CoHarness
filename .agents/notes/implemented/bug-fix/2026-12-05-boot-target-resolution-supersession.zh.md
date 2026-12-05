# Agent Note：启动目标解析不得 supersede 连接前的导航

Status: implemented

[English](2026-12-05-boot-target-resolution-supersession.md) | 中文

## 问题

多电脑启动时，启动 Workspace 恢复静默地永不执行：页面落在目标电脑上，永远显示 "Choose workspace" 冷启动 hero，最新的历史 Session——history-first 启动策略的全部意义——从不打开。`schedule-management-states.e2e.ts` 将其暴露为 DONE 超时 flake，在 CI 负载下趋于确定性；本地三倍并行压力在 pre-fix 代码上以约六分之五的比率复现。

击杀链由压力复现的浏览器 console 仪表化捕获：

1. `workspaces.startInitialSelection()` 获取 pool 导航 epoch 并等待 Workspace/Session 基线。
2. 启动期 base 目标解析是渐进的：bootstrap 占位、连接层解析与握手描述作为三次独立的 `setBaseRuntimeTarget` 声明到达，其键不同（裸 `personal` owner 对 `personal:<runtimeId>`）。
3. 首次声明免费，但 `setBaseRuntimeTarget` 每次调用自我确立，于是第二次声明走进"后续变更 supersede 导航"分支并调用 `beginNavigation()`——在首次连接尚且存在之前。
4. epoch supersession 在初始选择机仍在等待时将其 abort；该机器按设计是单次性的，于是再无任何机制重跑恢复。

该 supersession 的存在意义是取消那些瞄准了已在足下改变身份的 runtime 的导航。首次连接之前没有任何 Session 能打开，故不存在需要保护的导航——连接前 bump 不保护任何东西，只杀等待中的启动机。

## 决策

`baseTargetEstablished` 现在只在 `handleConnected`——首次权威握手——中翻转，而非在 `setBaseRuntimeTarget` 内部。启动期渐进声明坍缩进确立前窗口，永不 supersede；连接存在后的真实目标变更仍完全照旧 supersede。语义即 base 目标在首次权威确认前系临时的。

独立地，`startInitialSelection` 的 reconcile 现在直接订阅 Session 列表。再评估触发此前依赖 Workspace 列表在 Session 更新时的转发重发布，而 failed-baseline 重试守卫早已比对 Session 快照——无订阅即死逻辑。

## 已考虑的替代方案

- **等待相 abort 后重新武装机器**：拒绝——重新武装要求 `beginNavigation()`，其本身 supersede 任何在飞导航——机器将反杀用户在飞导航。
- **等待相放弃 epoch**：拒绝——持有的 epoch 正是显式用户导航干净取消启动策略的机制；无它机器可在用户在飞导航之上开始自己的导航并把用户拽回。
- **在源头压制渐进声明**：拒绝——对启动架构动手术却无相对"定义 supersession 何时武装"的行为收益；各声明本身是合法的解析。

## 后果

- 首次 `handleConnected` 之前的 `setBaseRuntimeTarget` 调用永不 abort 导航，无论渐进解析到达多少次。
- 首次连接握手之后的目标变更照旧 supersede；凡是导航真正可能存在的场景，保护覆盖不变。
- `session-pool.client.spec.ts` 钉死双臂：渐进启动解析不 abort 启动意图，连接后变更 abort 之。
- 压力验证：pre-fix 约六分之五失败率的复现，在相同三倍并行负载下三取三通过。

## 验证

- `packages/client/runtime/tests/session-pool.client.spec.ts`——改写的目标变更测试钉死双臂（红绿：连接前细化臂在 pre-fix 代码上失败）。
- 回归：personal-directory、workspaces-service、reference-ownership 套件（118 测试）加 session-pool（52 测试）全绿；包 typecheck 净。
- 原失败的浏览器仪表化复现捕获了修复前的 abort 链与修复后的缺席。
