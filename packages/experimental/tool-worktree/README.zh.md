---
description: "让当前会话进入已验证的现有工作树或创建工作树，并可返回源检出目录。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-tool-worktree

[English](README.md) | 中文

## 概述

在 GUI 插件管理器中启用 Git 工作树，智能体即可从原生工具和 PTC 进入现有或新建工作树，并返回源检出目录。此可选组件默认关闭。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [深入探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 GUI 中打开**插件 → 官方 → Git 工作树**并启用开关。此 bundle 一起加载[工作树运行时](../worktree/README.zh.md)与本工具；所有随附 profile 默认关闭它。关闭后会移除 `enter_worktree` 和 `exit_worktree`，已有检出目录与分支会保留。内置 `working_directory` 工具仍然可用。

在显式组合中，将此函数插件挂载到工作树运行时和工具注册表之后。

```yaml
- name: '@deepseek-ai/dsh-experimental-worktree'
- name: '@deepseek-ai/dsh-experimental-tool-worktree'
```

调用 `enter_worktree({ name?, from? })`。仅指定名称时，先验证并进入同名工作树。如果该名称不存在，则创建工作树。指定本地基准 `from` 或省略名称会请求新建。`exit_worktree({})` 返回会话记录的源目录，并保留分支和工作树。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

[`cordis.patch.yml`](cordis.patch.yml) 插入 `worktree` 运行时行与 `tool-worktree` 消费方行。[`src/index.ts`](src/index.ts) 注册两个带类型的工具。运行时创建操作拥有 Git 行为、取消处理与工作目录切换。工具将运行时记录作为规范返回值，并渲染为 JSON；Host 展示使用通用卡片。销毁插件会注销工具。


</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [工作树运行时](../worktree/README.zh.md)——配置、创建语义与写权限。
- [工作目录](../../session/working-directory/README.zh.md)——Session 上下文与离开操作。
- [工具编写](../../../docs/cookbook/adding-a-tool.zh.md)——规范结果与纯展示函数。

-----

<a id="model-experience"></a>
## 模型体验

### 工作树工具

#### 模型看到什么

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-experimental-tool-worktree)列出 `enter_worktree` 和 `exit_worktree`。成功时返回检出目录 `path`、源目录 `repositoryRoot` 和已知的分支与基准提交。进入时还返回 `created`，指明是否新建。

#### Token 影响

挂载期间，schema 为每次请求带来固定成本。每次调用将参数与有界创建结果或错误追加到普通工具历史。

#### KV Cache 影响

未改变的工具 schema 保留既有前缀。调用追加到先前历史之后；工作目录服务另行记录成功的目录切换，供后续请求使用。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **必须有调用 Agent**——工具改变 Session 目录，没有 Agent 的调用会被拒绝。
- **保留工作树**——检查、合并、移除检出目录或删除分支不属于此工具；[运行时限制](../worktree/README.zh.md#known-limitations-and-deferred-work)同样适用。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
