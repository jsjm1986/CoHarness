---
description: "English | 中文"
kind: "package-group"
---

# examples/：开箱可运行的演示组合包

[English](README.md) | 中文

仓库根目录 [`examples/`](../../examples/README.zh.md) 中的示例通过 `cordis.yml` 加载这些预先组合的演示包，并提供各自的后端。包名以 `-demo` 结尾。[Python SDK](../../python/sdk-runtime/README.zh.md) 使用独立的 CLI 运行时，默认选择 `sdk` 配置。

| 包 | npm 名称 | 角色 |
|---|---|---|
| [`agent-spine-demo/`](agent-spine-demo/README.zh.md) | `@deepseek-ai/dsh-agent-spine-demo` | 可复用的 agent-spine（智能体主干）组合包 |
| [`acp-demo/`](acp-demo/README.zh.md) | `@deepseek-ai/dsh-acp-demo` | ACP（Agent Client Protocol）自动化应用组合包 |
| [`jsonrpc-demo/`](jsonrpc-demo/README.zh.md) | `@deepseek-ai/dsh-sdk-jsonrpc-demo` | 外部配置 JSON-RPC 运行时 |

`agent-spine-demo` 是共享组合包；`acp-demo` 添加自动化入口，`jsonrpc-demo` 则启动由部署方拥有的插件树。产品单次执行由 `dsh --profile headless` 提供；本目录没有任何包提供该功能。

这些包不是产品 API。产品 seam 与产品入口仍位于各自的归属组；演示组合包选择具体组合。

不要将此组与仓库根目录的 [`examples/`](../../examples/README.zh.md) 混淆：该目录存放可运行的 `cordis.yml` **叶节点**；此组存放这些叶节点加载的 **组合包**。

## 概述

使用本组的即开即跑演示捆绑：一个瘦叶 `cordis.yml` 直接加载的预组合插件包，免去了手工组装 agent 脊骨与入口。这些是参考包——产品接缝留在所属组，产品级一次性执行归 `dsh --profile headless`。
