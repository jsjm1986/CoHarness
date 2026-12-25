---
description: "English | 中文"
kind: "package-group"
---

# 包

[English](README.md) | 中文

npm scope 为 `@deepseek-ai/dsh-*`；Cordis `Service` 子类和函数插件通过 `ctx.effect()`、`ctx.on()` 或 `ctx.waterfall()` 注册。规则见[包](AGENTS.md)与[根规则](../AGENTS.md#conventions)。

## 概述

harness 由 `packages/` 能力组组成。各组 README 列出组内的包。

## 层级结构

包按组置于 `packages/<group>/<pkg>/`；包名仍为 `@deepseek-ai/dsh-<pkg>`。**组 README 负责包／ctx 键映射。**

| 组 | 职责 | 发布预期 |
|---|---|---|
| [`core/`](core/README.zh.md) | 会话、提示词、工具、智能体与循环 | 产品：稳定 API |
| [`api/`](api/README.zh.md) | Remote BFF 装配与 Typert RPC 网关 | 产品：稳定 API |
| [`typert/`](typert/README.zh.md) | 类型图生成、产物加载与运行时注册表 | 产品：稳定 API |
| [`goal/`](goal/README.zh.md) | 同会话 goal 的持久化与生命周期 | 产品：稳定 API |
| [`memory/`](memory/README.zh.md) | 空间作用域的持久代理记忆 | 产品：稳定 API |
| [`schedule/`](schedule/README.zh.md) | 仅限会话内的定时后续操作 | 产品：稳定 API |
| [`identity/`](identity/README.zh.md) | 共享匿名身份 | 产品：稳定 API |
| [`llm/`](llm/README.zh.md) | LLM 服务及提供方适配器 | 产品：稳定 API |
| [`image/`](image/README.zh.md) | 图片生成：服务与工具 | 产品：稳定 API |
| [`subprocess/`](subprocess/README.zh.md) | 子进程能力系列：Service Definition + 本地进程树提供方 | 产品：稳定 API |
| [`shell/`](shell/README.zh.md) | Bash 能力系列：执行器 seam、本地实现、面向模型的工具 | 产品：稳定 API |
| [`terminal/`](terminal/README.zh.md) | 按所有者隔离的持久 PTY、本地提供方和模型工具 | 产品：稳定 API |
| [`ptc-runtime/`](ptc-runtime/README.zh.md) | 代码执行服务、工作线程与 PTC 消费方 | 产品：稳定 API |
| [`sandbox/`](sandbox/README.zh.md) | 进程限制 seam；bwrap/Landlock/Seatbelt 后端 | 产品：稳定 API |
| [`fs/`](fs/README.zh.md) | 文件系统服务、本地提供方、文件工具和 Bash 发现工具 | 产品：稳定 API |
| [`lsp/`](lsp/README.zh.md) | LSP 能力系列：seam、通用 stdio 提供方和 `lsp` 工具 | 产品：稳定 API |
| [`skill/`](skill/README.zh.md) | skill（技能）能力系列：提供方注册表、本地提供方和面向模型的目录／loader | 产品：稳定 API |
| [`compaction/`](compaction/README.zh.md) | 压缩（compaction）能力系列：Service Definition + 基础提供方 + 命令 Consumer | 产品：稳定 API |
| [`context/`](context/README.zh.md) | 模型可见请求上下文，包括 workspace 指令和时间上下文 | 产品：稳定 API |
| [`subagent/`](subagent/README.zh.md) | 子智能体提供方注册表与委托工具 | 产品：稳定 API |
| [`jobs/`](jobs/README.zh.md) | 通用后台任务运行时和面向模型的 `job_*` 控制工具 | 产品：稳定 API |
| [`experimental/`](experimental/README.zh.md) | 私有原型与内部专用插件 | 不发布 |
| [`workflow/`](workflow/README.zh.md) | 工作流 seam、worker 线程引擎和面向模型的 `workflow`/`ralph` 工具 | 产品：稳定 API |
| [`web/`](web/README.zh.md) | Web 能力系列：seam、搜索／获取提供方实现和面向模型的 Web 工具 | 产品：稳定 API |
| [`attachment/`](attachment/README.zh.md) | 持久附件和命名用户文档的存储、校验与本地后端 | 产品：稳定 API |
| [`browser-use/`](browser-use/README.zh.md) | 浏览器交互 | — |
| [`computer-use/`](computer-use/README.zh.md) | 计算机交互 | — |
| [`remote-desktop/`](remote-desktop/README.zh.md) | 远程桌面 | — |
| [`ssh/`](ssh/README.zh.md) | SSH 连接 | — |
| [`mcp/`](mcp/README.zh.md) | 模型上下文协议（MCP） | — |
| [`document/`](document/README.zh.md) | 文档处理 | — |
| [`deliverables/`](deliverables/README.zh.md) | 交付物与变更查看 | — |
| [`spill/`](spill/README.zh.md) | spill 能力系列：存储 seam、本地实现、工具结果 spill 策略 | 产品：稳定 API |
| [`todo/`](todo/README.zh.md) | 面向模型的 `todo_write` 工具 | 产品：稳定 API |
| [`plan/`](plan/README.zh.md) | Plan 协作状态，提供直接进入命令与经评审的退出 | 产品：稳定 API |
| [`preset/`](preset/README.zh.md) | 由 preset `cordis.yml` 按会话组装 agent | 产品：稳定 API |
| [`guard/`](guard/README.zh.md) | 重复调用提醒与 `tools/execute` 截止时间 | 产品：稳定 API |
| [`bundle/`](bundle/README.zh.md) | 可安装的 `dsh --profile` 补丁层 | 产品：稳定 API |
| [`extensions/`](extensions/README.zh.md) | agent 运行时自修改：实时插件／服务检查和模型所写插件挂载／卸载（[设计](../.agents/notes/implemented/feature/2026-07-08-self-referential-cordis-toolset.zh.md)） | 产品：稳定 API |
| [`hooks/`](hooks/README.zh.md) | 钩子桥接 + 共享的 Claude Code／Codex 线协议库 | 产品：稳定 API |
| [`session/`](session/README.zh.md) | JSONL/SQLite 持久化、投影、基于日志的标题和会话上报 | 产品：稳定 API |
| [`session-query/`](session-query/README.zh.md) | 语料库、有界读取、血缘、事件关系、语义过滤和 SQLite 全文搜索 | 产品：稳定 API |
| [`settings/`](settings/README.zh.md) | 用户设置 seam + 基于文件的提供方 | 产品：稳定 API |
| [`credentials/`](credentials/README.zh.md) | 凭据引用 seam + 环境变量优先于 `.env` 的提供方 | 产品：稳定 API |
| [`storage/`](storage/README.zh.md) | 非会话存储中枢 + 后端 + 领域形式 | 产品：稳定 API |
| [`webhook/`](webhook/README.zh.md) | 已验证事件规则与会话创建 | 产品 — 可选入口 |
| [`workspace/`](workspace/README.zh.md) | Workspace 实体 | 产品：稳定 API |
| [`sdk/`](sdk/README.zh.md) | JSON-RPC 协议、TypeScript 客户端和服务器插件 | 产品：稳定 API |
| [`acp/`](acp/README.zh.md) | 仅面向自动化的 ACP（Agent Client Protocol）服务器 | 产品：稳定 API |
| [`interaction/`](interaction/README.zh.md) | 人机协作平面：批准／交互 seam、权限预设、命令、询问用户的工具 | 产品：稳定 API |
| [`boot/`](boot/README.zh.md) | 共享的 app bin 启动粘合层 | 产品：稳定 API |
| [`host/`](host/README.zh.md) | web GUI 宿主半侧：API 网关 + HTTP 路由服务器 | 产品：稳定 API |
| [`client/`](client/README.zh.md) | 浏览器外壳、传输、对象服务、插槽和 `ui-*` 插件 | 产品：稳定 API |
| [`examples/`](examples/README.zh.md) | 演示组合包（agent-spine + CLI（命令行界面）/ACP/JSON-RPC bin），由叶节点加载 | 支持：示例基础设施 |
| [`test-support/`](test-support/README.zh.md) | 支持基础设施（testkit、回放、Loader 冒烟测试） | 支持：兼容性预期较低 |
| [`util/`](util/README.zh.md) | 共享零依赖工具（`Branded<B>`、路径、超时和留存） | 支持：小型、稳定、无 harness 依赖 |

新包加入现有组；新组更新此表。

## 依赖

生成的依赖图：[docs/module-graph.md](../docs/module-graph.zh.md)。

**扩展插件依赖 Service Definition，绝不依赖具体提供方。** `dsh-agent-loop` 可替换；UI、钩子和工具插件使用 `dsh-agent`。包括 `dsh-agent-spine-demo` 在内的组合包可以依赖主干插件。能力会将需要独立演进的 Service Definition／Service Provider／Consumer 角色分离；详见[能力 seam](../.agents/notes/implemented/architecture/2026-06-13-capability-seams.zh.md)。

包 README 覆盖用途、API、扩展点和[模型体验](../docs/cookbook/adding-a-package.zh.md#4-write-the-package-readme)；列入模型无关[省略允许清单](../scripts/verify-package-readme-model-experience.ts)的包除外。它们还要包含 `## Known Limitations and Deferred Work`，或列入其[允许清单](../scripts/verify-package-readme-limitations.ts)。
