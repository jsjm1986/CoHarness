# 测试策略

[English](testing.md) | 中文

本文说明测试层级与证据要求。命令见 [AGENTS.md](../AGENTS.md)，设计动机见链接的 Agent Notes。

## 层级

- **Gateway 插件测试**（`pnpm run test:plugins`）运行与 Runtime CI 相同的源码测试套件。插件变更也会触发 Gateway 集成检查（[详情](../.agents/notes/implemented/testing/2026-09-17-required-gateway-plugin-tests.zh.md)）。

- **单元测试**（`pnpm run test`）：Vitest 运行位于所属代码旁的包／示例 `tests/**` 与 `scripts/**/*.spec.ts`。每个注册表需要 HMR（热模块替换）安全测试：释放贡献内容的 fiber 并断言清理完成。优先覆盖边界情况、失败、顺序、竞态与永久回归；见 `packages/core/agent-loop/tests/contract-regressions.spec.ts`。
- **覆盖率门禁**（`pnpm run test:coverage`）：[覆盖率策略](../scripts/coverage-policy.ts)要求 `packages/*/*/src` 中入选的每个文件达到 100%。策略排除指定路径、[已登记的缺口](../scripts/coverage-baseline.ts)，以及受平台或缺少 `pwsh` 等工具限制的文件。分区执行在替换 `coverage/` 前会独占锁定工作树。同一工作树内请依次执行。
- **按包检查覆盖率**使用 `DSH_SCOPED_PACKAGES` 中的包列表和 `DSH_INCREMENTAL_BASE` 中解析出的基准提交。[本地预检](../scripts/pr-preflight.ts)根据已提交、已暂存、未暂存和未跟踪的路径选择包测试。[增量检查](../scripts/incremental-coverage.ts)只从 `base...HEAD` 中选取源文件。如果只改测试或所有改动都尚未提交，可能有测试要运行，却没有已提交的源文件可检查。
- **无密钥 e2e**（`pnpm run test:e2e:keyless`）：无密钥 Loader／进程集成套件（`scripts/keyless-e2e-suites.ts`），在无密钥 CI 中与 `test:expected` 和 `built-bin-smoke` 并行运行（[层级拆分](../.agents/notes/implemented/testing/2026-12-06-separate-keyless-e2e-from-provider-proof.zh.md)）。
- **真实 API e2e**（`pnpm run test:e2e`）只测试[真实提供方](../.agents/notes/implemented/testing/2026-06-19-real-api-e2e-ci.zh.md)（DeepSeek、`EXA_API_KEY`、`PERPLEXITY_API_KEY` 等）。本地缺少密钥时跳过对应测试。[CI 工作流](../.github/workflows/e2e.yml)先判断作业是否符合运行条件，入选作业必须提供凭据。跳过作业无法满足必需证明。
- **快照**（`pnpm run test:snapshot`）无需密钥，验证传输、呈现和持久化事件。[配置回放](../snapshots/AGENTS.md)启动 `dsh`，使用各会话角色已提交的最高代。[ACP](../.agents/notes/implemented/testing/2026-06-19-acp-snapshot-tests.zh.md) 在自动化服务器上回放，比较规范化的 JSON-RPC 和重新持久化的日志。Headless 示例使用内部 JSONL 驱动程序，`apps/cli` 验证 `dsh --profile headless`。记录变化时使用 `test:snapshot:record`，回放仍有效时使用 `test:snapshot:refresh`。审查所有 JSONL 和预期结果的差异。[只有 ACP 的 `text-turn`](../.agents/notes/archived/testing/2026-07-06-pin-request-header-content-in-one-scenario.md) 保存完整系统提示词和工具 schema，其他夹具使用占位符。
- **Web 浏览器快照**（`pnpm run test:web`；始终存在的 `web verification` PR 检查）：Chromium 将回放后的浏览器输出与 `apps/web/tests/snapshots/` 比较。CI 强制只读的 `DSH_SNAPSHOT=replay`，record/refresh 留在本地，每处 golden diff 都须评审（[web e2e 车道](../.agents/notes/implemented/testing/2026-07-24-web-gui-browser-e2e-lane.zh.md)、[CI 门禁决策](../.agents/notes/implemented/testing/2026-07-30-web-browser-snapshot-ci-gate.zh.md)、[分层验证决策](../.agents/notes/implemented/testing/2026-09-11-web-verification-tiering.zh.md)）。`scripts/ci-pr-scope.ts` 依据 `scripts/web-test-policy.json` 为每个 PR 选择 `skip`/`scoped`/`focused`/`full` 层级；无法分类的路径与未映射的浏览器渲染包回退到 `full`。`test:web` 会[先构建](../.agents/notes/implemented/bug-fix/2026-07-28-themed-scrollbars-and-reserved-gutter.zh.md)以交付插件 CSS。

已提交的 Session JSONL 使用规范的压缩行格式。无密钥快照根据 `session` 头识别夹具。[临时迁移工具](../scripts/migrate-packed-session-fixtures.ts) 可重写旧格式。

`run-gates` 保留每个子进程标准输出和标准错误合计最后 64 KiB，并报告省略的字节数。`DSH_GATE_VERBOSE=1` 可实时输出完整日志。

`verify-test-honesty` 沿 TypeScript 项目引用检查 spec、e2e、快照、回放语料和管理端 `.test` 入口的编译归属。Host 负责录制会话和网站套件。桌面测试使用不输出文件的独立项目。示例通过导入加载的 `.test.ts` 辅助文件仍需接受跳过检查，无需单独归属编译项目。仅凭项目归属无法确认测试通过了编译或运行。无条件跳过测试时，必须在紧邻的前置注释中用 `test-skip:` 说明原因并引用决策或议题。

## spec 如何执行

分叉进程与覆盖率分区并行运行。自托管运行器共享主机和卷。测试须全程管理端口、路径、外部命名空间和子进程，直至清理完毕。只能单独通过的测试必须修复。隔离、同步、超时与清理遵循 [dsh-ci-test-reliability](../.agents/skills/dsh-ci-test-reliability/SKILL.md)，偶发失败遵循其[诊断流程](../.agents/skills/dsh-ci-test-reliability/references/ci-flake-diagnosis.md)。

分布式覆盖率先分配 spec，再均衡各运行器内的分区。

## 带密钥策略：推理（inference）在这里很便宜

手动 [DeepSeek 运行](../.github/workflows/e2e.yml)和必需 PR 证明需要 `DEEPSEEK_API_KEY_EXTERNAL`；其他自动运行还需要 `DSH_REAL_API_E2E_ENABLED=true`。手动运行不会启用定时计划。Fork 无法满足必需证明。

[每个示例](../examples/AGENTS.md)都需要无密钥和真实 API 冒烟测试。无密钥测试验证集成，只有真实调用能证明模型行为。无需压缩调用次数，应覆盖文件写入、多轮对话、工具和流式响应中途取消。启动示例，发送提示词，再核对[外部效果](postmortem/0001-acp-default-export-drops-inject.zh.md)。本地跳过是为兼容缺少凭据的环境。

## 优先使用真实实现而非 mock

仅模拟模型、网络和时钟等成本高或不确定的输入。下游运行真实代码。桥接测试通过 `makeBridgeHarness({ withBash: true })` 将脚本化模型与真实执行器、`dsh-bash-local` 和 `dsh-tool-bash` 组合，运行 `echo`。

恢复测试按步骤区分分片前与分片后的失败，并证明失败分片不会派生出消息或工具副作用。覆盖耗尽、取消、策略组合、持久化、状态、协议计数、传输空闲超时，以及交付的 Loader 组合。

## 验证外部世界，而非自我报告

e2e 断言应重新运行命令或从外部重新读取文件；对 agent 自身输出做关键词探测会让作弊的 agent 通过。断言未修改的文件逐字节一致。e2e 测试自行管理资源：在测试中创建 harness，在 `afterEach` 中 dispose（即使失败或超时也要释放）；共享 fixture 放在普通的 `tests/harness.ts` 中，绝不放在另一个 `*.e2e.ts` 中（导入 spec 会重新注册其 `describe`）。

## 测试真实入口路径

- 产品可见的插件必须有一个非单元的真实组合测试。手动构建的 `ctx.plugin(...)` 套件不够：通过 Loader 和 app/process 启动仅用于测试的 `cordis.yml`，只 mock 外部服务或非确定性输入，断言模型可见的请求/日志、持久状态或用户可见输出。不要把 opt-in 选项混入交付默认值。
- 没有 `inject` 的插件若用默认导出替换具名导出，Loader 冒烟测试可能漏检。断言 `expect('default' in mod).toBe(false)` 和 `unwrapExports` 往返结果，先证明回归使测试失败再回退。
- 「真实入口路径」指已发布的产物：包的 `bin` 所运行的是构建后的 `lib/bin.js`，并由普通 `node` 执行，从而暴露 tsx 会掩盖的失败（结算竞态、模块解析、被吞掉的加载失败）。同样的规则适用于非 index 运行时入口（worker-thread 的同级文件 `lib/worker.cjs`），也适用于多个 bundle 共享的单例模块（`packages/sdk/server/tests/built-scope-carrier.e2e.ts`）。保持构建产物冒烟测试绿色（`packages/examples/*/tests/built-bin.e2e.ts`、`packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts`），并断言真正缺失的配置以非零状态退出。

## 测试解析：仅限源码

- 每份 Vitest 配置都用 `tsconfig.base.json` 配置 vite-tsconfig-paths，将[工作区导入](development.zh.md#typescript-project-layout)解析到 `src`。过时的 `lib/` 导出会重复加载单例。仅显式 `lib` 子进程和产物冒烟测试使用构建产物。

## 测试子进程启动模式

- CI 与已有构建产物的测试通道通过共享双模式启动器，从构建后的 `lib/` 运行每个示例或 Cordis 配置子进程；不要手写 `--import tsx`。
- 跳过 Cordis 的协议与操作系统 fixture 直接通过 Node 运行可擦除 `.ts`，不经过 tsx 或根路径映射。
- 只有测试对象本身是源码路径解析时，才可以选择 `src`；在测试中写明这一约定。

## 何时需要快照测试

每项非平凡的模型可见、协议或用户可见变更都要在同一 PR 中通过可运行示例添加或更新无密钥的完整会话记录。必要时扩展 harness。包测试、e2e 断言、模拟和 PR 说明均不能替代。按[快照配置](../vitest.snapshot.config.ts)查找所属套件。随产品发布的配置在 `snapshots/{acp,sdk,session}/` 回放。ACP 示例在 `examples/<name>/tests/snapshots/` 中使用 [`dsh-session-snapshot`](../packages/test-support/session-snapshot/README.zh.md)，主套件是 `examples/acp-agent`。`pwsh-tool-turn` 启动真实的 `pwsh`，缺少时跳过。`examples/headless-agent` 负责规范事件 JSONL 和回放夹具。终端旅程使用 `apps/cli/tests/snapshots/` 下的 JSONL。瞬态呈现使用包内语义矩阵，涉及输入、Loader 选择或清理时补充 PTY 用例。浏览器旅程使用 `apps/web/tests/snapshots/`。循环、会话生命周期或 `SessionEventMap` 变更须同步更新两份 SDK 输出，TypeScript 位于 `examples/jsonrpc-agent/tests/snapshots/`，Python 位于 `scripts/snapshots/python-sdk-single-exe/`。只有必需的 `python-runtime` CI 作业运行 Python 快照。添加能力、生命周期变体或记录呈现接口前，应规划全部层级并确认 harness 支持。
