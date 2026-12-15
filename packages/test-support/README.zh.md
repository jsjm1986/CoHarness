---
description: "English | 中文"
kind: "package-group"
---

# test-support/：开发和测试基础设施

[English](README.md) | 中文

这些包为仓库开发、测试和示例提供支持，而不是产品 API。其兼容性取决于所服务的开发需求。

| 包 | 职责 |
|---|---|
| [`agent-loop-testkit/`](agent-loop-testkit/README.zh.md) | 为 AgentLoop 测试挂载共享先决条件 |
| [`client-runtime/`](client-runtime/README.zh.md) | 在 jsdom 中使用生产环境的插槽注册表和渲染器测试客户端插槽 |
| [`loader-smoke/`](loader-smoke/README.zh.md) | 启动由 Loader 组合的应用以执行冒烟测试 |
| [`llm-mock-server/`](llm-mock-server/README.zh.md) | 提供确定性的 OpenAI 兼容故障服务器 |
| [`llm-replay/`](llm-replay/README.zh.md) | 为无密钥测试和演示回放已记录的模型响应 |
| [`remote-mock/`](remote-mock/README.zh.md) | 为 Remote 测试模拟 Host 应答和数据流 |
| [`session-snapshot/`](session-snapshot/README.zh.md) | 提供录制 session 快照套件与协议适配器 |
| [`tool-testkit/`](tool-testkit/README.zh.md) | 支持在不启动 Agent 轮次的情况下定义和运行测试工具 |

当一个包获得产品约定和产品消费方时，它会移出 `test-support/`。

## 概述

test-support 组为仓库测试提供确定且无须密钥的真实产品测试方式。它包含 Loader 应用 harness、session-log 快照适配器、回放 LLM 插件和可通过脚本控制的 OpenAI 兼容故障服务器。每个包都是支持层基础设施；当某个包获得产品约定与产品消费方时，它就会移出本组。
