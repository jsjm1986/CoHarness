# 测试策略

[English](testing.md) | 中文

本文说明测试层级与证据要求。命令见 [AGENTS.md](../AGENTS.md)，设计动机见链接的 Agent Notes。

## 层级

- **Gateway 插件测试**（`pnpm run test:plugins`）运行与 Runtime CI 相同的源码测试套件。插件变更也会触发 Gateway 集成检查（[详情](../.agents/notes/implemented/testing/2026-09-17-required-gateway-plugin-tests.zh.md)）。

- **单元测试**（`pnpm run test`）：Vitest 运行位于所属代码旁的包／示例 `tests/**` 与 `scripts/**/*.spec.ts`。每个注册表需要 HMR（热模块替换）安全测试：释放贡献内容的 fiber 并断言清理完成。优先覆盖边界情况、失败、顺序、竞态与永久回归；见 `packages/core/agent-loop/tests/contract-regressions.spec.ts`。
- **覆盖率门禁**（`pnpm run test:coverage`）：[覆盖率策略](../scripts/coverage-policy.ts)要求 `packages/*/*/src` 中入选的每个文件达到 100%。策略排除指定路径、[已登记的缺口](../scripts/coverage-baseline.ts)，以及受平台或缺少 `pwsh` 等工具限制的文件。分区执行在替换 `coverage/` 前会独占锁定工作树。同一工作树内请依次执行。
- **无密钥 e2e**（`pnpm run test:e2e:keyless`）：无密钥 Loader／进程集成套件（`scripts/keyless-e2e-suites.ts`），在无密钥 CI 中与 `test:expected` 和 `built-bin-smoke` 并行运行（[层级拆分](../.agents/notes/implemented/testing/2026-12-06-separate-keyless-e2e-from-provider-proof.zh.md)）。
- **真实 API e2e**（`pnpm run test:e2e`）：带密钥的真实提供方测试（DeepSeek、`EXA_API_KEY`、`PERPLEXITY_API_KEY` 等），缺密钥时自动跳过并排除无密钥套件（[真实 API e2e](../.agents/notes/implemented/testing/2026-06-19-real-api-e2e-ci.zh.md)）。
- **快照**（`pnpm run test:snapshot`）：无密钥预期输出覆盖传输约定与呈现；持久化日志固定组装后的后端行为。ACP 启动自动化服务器示例、回放录制会话，并对归一化 JSON-RPC 与重新持久化的日志执行 diff（[ACP 快照 Agent Note](../.agents/notes/implemented/testing/2026-06-19-acp-snapshot-tests.zh.md)）；headless 场景通过未导出的 JSONL 测试 driver 启动各自显式的示例组装，`apps/cli` 负责产品 CLI（命令行界面）`dsh --profile headless` 的验收。transcript（文本记录）变化时使用 `test:snapshot:record`，回放输入仍有效时使用 `test:snapshot:refresh`；请审查每一处 JSONL 与预期差异。一个 ACP 场景（`text-turn`）固定完整的系统提示词与工具 schema 内容；其他 fixture（测试前置数据）将其 token 化，因此修改只会扰动一行（[pinned-header Agent Note](../.agents/notes/archived/testing/2026-07-06-pin-request-header-content-in-one-scenario.md)）。
- **Web 浏览器快照**（`pnpm run test:web`；始终存在的 `web verification` PR 检查）：Chromium 将回放后的浏览器输出与 `apps/web/tests/snapshots/` 比较。CI 强制只读的 `DSH_SNAPSHOT=replay`，record/refresh 留在本地，每处 golden diff 都须评审（[web e2e 车道](../.agents/notes/implemented/testing/2026-07-24-web-gui-browser-e2e-lane.zh.md)、[CI 门禁决策](../.agents/notes/implemented/testing/2026-07-30-web-browser-snapshot-ci-gate.zh.md)、[分层验证决策](../.agents/notes/implemented/testing/2026-09-11-web-verification-tiering.zh.md)）。`scripts/ci-pr-scope.ts` 依据 `scripts/web-test-policy.json` 为每个 PR 选择 `skip`/`scoped`/`focused`/`full` 层级；无法分类的路径与未映射的浏览器渲染包回退到 `full`。`test:web` 会[先构建](../.agents/notes/implemented/bug-fix/2026-07-28-themed-scrollbars-and-reserved-gutter.zh.md)以交付插件 CSS。

已提交的 Session JSONL 使用规范的压缩行格式。无密钥快照根据 `session` 头识别夹具。[临时迁移工具](../scripts/migrate-packed-session-fixtures.ts) 可重写旧格式。

`run-gates` 保留每个子进程标准输出和标准错误合计最后 64 KiB，并报告省略的字节数。`DSH_GATE_VERBOSE=1` 可实时输出完整日志。

## spec 如何执行

分叉（fork）worker 并发执行 spec。覆盖率按分区并行运行。自托管运行器共享主机和卷。被隔离的只有进程：端口、可预测路径、外部命名空间与被继承的子进程都不在隔离范围内。每个获取的资源都必须经清理释放；一个只有单独运行才能通过的 spec 是缺陷，而非不稳定的运行器。[dsh-ci-test-reliability](../.agents/skills/dsh-ci-test-reliability/SKILL.md) 负责分配、恢复、同步、超时预算、平台与清理规则；其[故障诊断工作流](../.agents/skills/dsh-ci-test-reliability/references/ci-flake-diagnosis.md)用于对概率性失败进行分类。

分布式覆盖率先分配 spec，再均衡各运行器内的分区。

## 带密钥策略：推理（inference）在这里很便宜

手动 [DeepSeek 运行](../.github/workflows/e2e.yml)和必需 PR 证明需要 `DEEPSEEK_API_KEY_EXTERNAL`；其他自动运行还需要 `DSH_REAL_API_E2E_ENABLED=true`。手动运行不会启用定时计划。Fork 无法满足必需证明。

我们是 DeepSeek，不要吝惜真实 API 测试。无密钥测试只能证明底层通路；只有带密钥运行才能证明 agent（智能体）能对接真实模型正常工作。覆盖文件写入提示词、包含多个轮次的对话、工具使用和流中取消。价值最高的是**冒烟测试**：启动真实示例、发送一条提示词，并检查外部世界；它们能捕获 mock 无法发现的「单元测试全绿、产品却坏了」问题（[事故复盘 0001](postmortem/0001-acp-default-export-drops-inject.zh.md)）。自动跳过让无密钥 CI 和无密钥贡献者不受阻塞；它不是成本信号。每个示例都提供无密钥和带密钥冒烟测试（[examples/AGENTS.md](../examples/AGENTS.md)）。

## 优先使用真实实现而非 mock

只 mock 开销高或不确定的边界（LLM（大语言模型）适配器、网络、时钟）；下游一切保持真实。手写替身只能证明桥接层在搬运字节，不能证明交付的工具行为符合断言。桥接工具调用测试将脚本化 mock 模型与真实工具和执行器配合使用：`makeBridgeHarness({ withBash: true })` 接入 `dsh-bash-local` 与 `dsh-tool-bash`，然后运行 `echo`。

恢复测试按步骤区分分片前与分片后的失败，并证明失败分片不会派生出消息或工具副作用。覆盖耗尽、取消、策略组合、持久化、状态、协议计数、传输空闲超时，以及交付的 Loader 组合。

## 验证外部世界，而非自我报告

e2e 断言应重新运行命令或从外部重新读取文件；对 agent 自身输出做关键词探测会让作弊的 agent 通过。断言未修改的文件逐字节一致。e2e 测试自行管理资源：在测试中创建 harness，在 `afterEach` 中 dispose（即使失败或超时也要释放）；共享 fixture 放在普通的 `tests/harness.ts` 中，绝不放在另一个 `*.e2e.ts` 中（导入 spec 会重新注册其 `describe`）。

## 测试真实入口路径

- 产品可见的插件必须有一个非单元的真实组合测试。手动构建的 `ctx.plugin(...)` 套件不够：通过 Loader 和 app/process 启动仅用于测试的 `cordis.yml`，只 mock 外部服务或非确定性输入，断言模型可见的请求/日志、持久状态或用户可见输出。不要把 opt-in 选项混入交付默认值。
- 一个守卫只有在回归真的能让它失败时才有效。对于没有 `inject` 的插件（bundle/组合插件），Loader 冒烟测试在默认导出替换必需的具名导出时仍然绿着——需要添加显式的 `expect('default' in mod).toBe(false)` 加 `unwrapExports` 往返断言，并先证明回归变红再回退。
- 「真实入口路径」指已发布的产物：包的 `bin` 所运行的是构建后的 `lib/bin.js`，并由普通 `node` 执行，从而暴露 tsx 会掩盖的失败（结算竞态、模块解析、被吞掉的加载失败）。同样的规则适用于非 index 运行时入口（worker-thread 的同级文件 `lib/worker.cjs`），也适用于多个 bundle 共享的单例模块（`packages/sdk/server/tests/built-scope-carrier.e2e.ts`）。保持构建产物冒烟测试绿色（`packages/examples/*/tests/built-bin.e2e.ts`、`packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts`），并断言真正缺失的配置以非零状态退出。

## 测试解析：仅限源码

- 每个 vitest 配置都将 vite-tsconfig-paths 指向 `tsconfig.base.json`；工作区包的裸导入解析到 `src`（[布局](development.zh.md#typescript-project-layout)），绝不会经由包的 `exports` 解析到构建后的 `lib/`，陈旧产物会加载第二份模块单例。构建产物只在显式指定时使用：以 `lib` 模式运行的子进程，以及下文的构建产物冒烟测试。

## 测试子进程启动模式

- CI 与已有构建产物的测试通道通过共享双模式启动器，从构建后的 `lib/` 运行每个示例或 Cordis 配置子进程；不要手写 `--import tsx`。
- 跳过 Cordis 的协议与操作系统 fixture 直接通过 Node 运行可擦除 `.ts`，不经过 tsx 或根路径映射。
- 只有测试对象本身是源码路径解析时，才可以选择 `src`；在测试中写明这一约定。

## 何时需要快照测试

每项非平凡的模型可见、协议可见或人类可见变更，都必须在同一 PR 中，通过可运行示例所属的快照套件添加或更新无密钥场景。包测试、e2e 断言、mock 与仅测试组合、PR 理由都不能取代组装后的 transcript；必要时应扩展 harness。ACP 自动化场景使用 `examples/<name>/tests/snapshots/`，即基于 [`dsh-session-snapshot`](../packages/test-support/session-snapshot/README.zh.md) 套件工厂的场景表（`examples/acp-agent` 为主套件）；`examples/headless-agent` 拥有内部规范事件 JSONL 快照与回放 fixture。`pwsh-tool-turn` ACP 场景启动真实 `pwsh`，在无 `pwsh` 的主机上跳过。已完成的交互式终端旅程使用 `apps/cli/tests/snapshots/` 下由 JSONL 驱动的场景；瞬态呈现使用包内语义矩阵，输入、Loader 选择或终端清理发生变化时还要添加 PTY 用例。浏览器渲染的 Web GUI 旅程使用上述 Web 应用快照套件。两个 SDK 各自独立地投影 agent loop、会话生命周期与 `SessionEventMap`，因此改动其中任何一项都要同时更新两者：`examples/jsonrpc-agent/tests/snapshots/` 拥有 TypeScript 客户端；`scripts/snapshots/python-sdk-single-exe/` 拥有 Python 客户端，且只有必需的 `python-runtime` CI 作业会运行它。新的能力 seam、生命周期变体或 transcript 呈现接口在计划阶段就要列出每个覆盖层级，并在实现前验证 harness 能够表达它们。
