# Agent Note: 快速本地 Git 钩子

Status: implemented

[English](2026-07-22-fast-local-git-hooks.md) | 中文

## 问题

agent（智能体）已经会运行能够覆盖自身改动的测试和检查，而提交、推送与 CI 可能分别重复其中范围越来越广的子集。因此，全量 pre-push 套件会拖慢每次推送，放大与当前改动无关的本地偶发失败，而且 CI 紧接着再次运行完整矩阵时不会提供新信号。

快速钩子仍需在工作离开本机之前拦下检查成本低且把握高的缺陷。暂存文件格式问题、空白错误、vendor 源码元数据缺失与仓库类型错误符合这条边界；单元测试套件、快照、文档检查、构建与包的 `hygiene` 检查则随改动范围而异，不符合这条边界。

## 决策

[lefthook.yml](../../../../lefthook.yml) 将两个钩子都保留为有界的本地检查点。Pre-commit 按顺序运行：暂存的 Markdown 与配对 sidecar 运行[双语配对](2026-07-02-bilingual-docs-and-pairing-gate.zh.md)索引检查——每个暂存路径都解析到所属 pair，落在配对语料之外的暂存文件会被跳过，因此只改正文、不改 sidecar 的提交无法绕过钩子；archived note 验证器守卫冻结文件；不加载项目的 [Oxlint](2026-07-29-oxlint-linter.zh.md) 配置验证改动过的 JavaScript 和 TypeScript 文件，应用带[一次有界重试](2026-08-09-oxlint-only-fix-workflow.zh.md)的安全修复，并重新暂存这些文件；第三方声明任务在其输入被暂存时重新生成[第三方声明](2026-07-30-generated-third-party-notices.zh.md)；`git diff --cached --check` 拒绝暂存 diff 中的空白错误，vendor manifest（元数据清单）守卫检查 vendor 源码元数据。Pre-push 先按可选的私有清单检查 HEAD，再对 worktree 运行与静态 CI 相同的 `verify-test-honesty` 脚本，最后运行 `pnpm run typecheck`。

Pre-commit 不运行类型分析、测试、快照、文档检查、构建、`hygiene` 或门禁调度器。测试清单覆盖 Git 已跟踪的 TypeScript 文件和未被忽略的未跟踪 TypeScript 文件，任一类套件为空时检查都会失败。检查器根据声明的项目及其引用解析编译入口，无需再加载一个 TypeScript 程序。管理端使用 Vitest 的默认发现规则，因此 `.test` 与 `.spec` 入口都需要编译项目收录。全仓套用这条规则会把示例动态导入的辅助文件也算作独立套件。桌面测试使用独立的 npm 项目，因此在根目录安装依赖时无需安装 Electron。与 Vitest 共用回放和网站测试的选择规则，让两项检查都能找到这些文件，推送时也无需启动测试运行器。可选运行的 `check:all` 包脚本独立于这些钩子，从 [scripts/run-gates.ts](../../../../scripts/run-gates.ts) 中选择 `check-all` 调度器清单；它是贡献者命令，而非对 agent 的指令。

agent 检查待推送的 diff，并仅运行一次能够覆盖其行为的最小范围测试和检查。CI 负责全量覆盖率门禁、构建产物检查与平台矩阵。只有在明确要求、诊断 CI，或涉及全仓库的改动无法由范围更窄的证据得到可信验证时，才完整运行一遍本地检查矩阵。

## 取代关系

本决策取代[并行 pre-push 门禁](2026-07-06-parallel-pre-push-gates.zh.md)中涉及本地钩子的部分，以及[以机械质量门禁代替文字规范](2026-06-11-quality-gates.zh.md)中关于钩子与 CI 对称性的部分。上述记录中关于 CI 调度器、包门禁与机械化强制执行的决策继续有效。

## 考虑过的替代方案

- **保留全量 pre-push 套件并优化其调度器**——能够最早提供全面信号，但仍会重复 agent 已选取的证据和 CI，且无关失败仍会阻塞推送。
- **完全移除 pre-push**——推送成本最低，但会失去 TypeScript 在多个提交之后提供的快速跨文件保证。
- **在 pre-commit 中保留类型检查**——更早捕获类型错误，但每次中间提交都要承担开销，而不是只在推送时运行一次；暂存文件 lint 已经覆盖提交本身的语法与风格边界。
- **将暂存文件 lint 设为仅检查模式**——避免钩子修改文件，但贡献者有意保留自动修复工作流；Oxlint 的一次有界重试和 Lefthook 的 `stage_fixed` 会保留该工作流，无需单独的格式化器，也无需重复执行 `git add`。

## 结果

即使编译产物仍然有效，pre-push 也要花时间检查源码。本地编辑会改变受检文件集合，因此 CI 会独立检查提交的版本。钩子耗时只作为开发观察数据和 PR（Pull Request）证据记录，不设置会受主机负载与缓存状态影响的计时测试。

从本地推送成功不再能证明仓库完整矩阵已通过。agent 必须选择相关的行为证据，评审人必须判断该选择是否与 diff 相符，CI 则对每个推送版本提供一次全面信号。
