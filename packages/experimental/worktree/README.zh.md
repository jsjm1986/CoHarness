---
description: "按照调用 Session 的文件策略创建并进入保留的 Git 工作树。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-worktree

[English](README.md) | 中文

## 概述

在受会话权限约束的工作树池中创建或进入检出目录。工作目录变化记录在本会话中，退出后保留分支和文件。

`enter` 核对源仓库工作树池内的现有检出目录和双向 Git 路径。`exit` 让会话返回已记录的源目录并保留工作树。Web 面板可明确请求刷新远端基准。模型工具只解析本地引用。共享 Git 目录继续使用既有沙箱授权。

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

工作树池及父目录应使用实体目录。创建时拒绝链接池和被重定向的分支目录。`maxCleanupResults` 默认保留最近 256 条已完成的归档清理结果。执行中的尝试和正在等待指定版本的读取者仍能取得结果。创建和恢复在检出完成后再次校验目录。活动 Session 的工作目录解析到检出目录的子目录时也会保留该工作树。移除期间进入该目录的请求会等到清理结束。自动归档清理保留含被忽略文件、未跟踪文件、已跟踪改动或 `skip-worktree`、`assume-unchanged` 标记的检出目录。即使 Git 状态为空，这些标记也可能隐藏本地修改。清理时仅允许嵌套池内只有星号和换行符的普通 `.gitignore` 文件作为忽略项。

`worktree/cleanup` 监听器可将 `scheduled` 事件中的修订号传给 `cleanupOf`，等待本次清理结束。传入 `null` 可立即读取当前状态。监听器异常会单独记录。其他监听器仍可收到事件，调用方仍可读取清理结果或取消归档。

将服务与 `workingDirectory`、`fs`、`subprocess`、`sandbox`、`sandboxPolicy` 和 `sessionProjections` 提供方一起挂载。模型需要此操作时，再添加工具包。

挂载设置提供方时，`worktree` 命名空间在组合默认值之上持久化 `retainOnArchive`。Forge 客户端在插件页的 Worktree 设置卡片提供该开关。每次归档在安排清理前读取已接受的偏好；更改不影响已排队的清理。没有设置提供方时，使用组合的实时值。

```yaml
- name: '@deepseek-ai/dsh-experimental-worktree'
- name: '@deepseek-ai/dsh-experimental-tool-worktree'
```

`ctx.worktrees.create(agent, { name?, from?, fetch? }, signal?)` 创建新分支与检出目录，再通过 `ctx.workingDirectory.set` 进入规范化的检出目录。`from` 在创建前解析为本地提交，默认是 `HEAD`；暂存、未暂存、未跟踪以及被忽略的源文件均不复制。`baseCommit` 报告解析出的提交对象名称；仓库本地的替换引用仍作用于检出的内容。检出操作禁用已配置的 Git clean、smudge 和 process 过滤器，不修改仓库配置。分支或检出路径已存在时会报错。返回记录包含 `path`、`branch`、`baseCommit` 和 `repositoryRoot`。

默认检出目录是 `<current checkout root>/.agents/worktrees/<name>`。返回的 `repositoryRoot` 是调用方当前检出目录的顶层目录；如果它是链接检出目录，工作树父目录就嵌套在其中。自动生成的名称默认以 `dsh-` 开头。后缀由会话标识中首个 UUID 的前八位十六进制数字、连字符和四位随机十六进制数字组成。没有 UUID 时，后缀使用八位随机十六进制数字。仅当服务的分配操作创建了父目录时，服务才会写入内容为 `*` 加换行符的 `.gitignore`；已有文件与忽略规则保持不变。相对路径 `directory`、生成名称使用的 `namePrefix`、可执行程序与进程限制可在[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-experimental-worktree)中查阅。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

Git 与目录分配通过挂载的子进程及沙箱提供方执行，沿用调用 Session 的文件策略。创建、恢复与归档清理都使用相应操作记录的源检出目录。使用 `workspace-write` 时，已有授权必须同时覆盖源检出目录和 Git 目录。关联工作树须指向 `<common>/worktrees/<name>`，且 `commondir` 和 `gitdir` 文件须与实际路径一致。校验不会授予写权限。切换 Session 工作目录时，工作区根目录保持不变。Windows 进程沙箱仍忽略额外目录授权。目录创建独占申请目标路径；取消或初始化失败可能留下已有产物，错误会包含其路径。服务销毁会中止待完成操作，并等待它们结束。

| 源码 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 解析源提交、创建检出目录并发布新的工作目录 |
| [`src/process.ts`](src/process.ts) | 约束字面参数、限制输出并等待进程终止 |
| [`src/directory.ts`](src/directory.ts) | 申请目标目录并初始化新建工作树父目录的忽略文件 |
| [`src/metadata.ts`](src/metadata.ts) | 根据源仓库和已有授权校验 Git 工作树登记信息 |


</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [工作树子系统](../../../docs/subsystems/worktrees.zh.md)——请求、结果与服务参考。
- [工作目录](../../session/working-directory/README.zh.md) — 记录的 Session 目录与目录切换。
- [工作树工具](../tool-worktree/README.zh.md) — 面向模型的创建操作。
- [子进程](../../subprocess/subprocess/README.zh.md) — 进程所有权与执行环境。
- [创建决策](../../../.agents/notes/implemented/feature/2026-09-13-explicit-worktree-creation.zh.md) — 保留检出目录与既有写权限。

-----

<a id="model-experience"></a>
## 模型体验

通过工作树工具的创建结果与工作目录服务记录的 Session 上下文间接影响模型。

#### KV Cache 影响

本包不贡献提示文本。其消费方负责追加工具结果与记录的目录上下文。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **保留产物**——离开工作树会保留其分支和文件。初始化失败也可能留下部分产物；移除、清理注册信息与删除分支由用户或其他消费方负责。
- **远端基准** — 仅面板的显式刷新会执行远端获取，工作树工具只使用本地基准。
- **过滤器处理前的内容**——检出时跳过已配置的过滤器，以避免执行仓库配置的程序或隐式下载。Git LFS 指针与加密 blob 保持存储时的形式；拉取实体内容或解密由用户另行执行。
- **执行要求**——子进程提供方必须在与文件系统提供方相同的执行环境中提供 Git 与 Node。Git 必须识别 `GIT_NO_LAZY_FETCH`：Git 2.45 及 2.39.4、2.40.2、2.41.1、2.42.2、2.43.4、2.44.1 维护版本均支持；更早的版本会忽略该变量并继续执行而不报错，因此创建操作可能从 promisor 远程获取缺失的部分克隆对象。`git --no-lazy-fetch` 选项会拒绝这些版本，但它仅在 Git 2.45 及以后存在，也会拒绝上述已修补的维护版本。现有沙箱必须允许写入检出目录与共享 Git 元数据。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

沙箱内的 Node 子进程提供[文件系统服务](../../fs/fs/src/index.ts)未公开的独占目录创建能力，并确定父目录是否由本服务创建。文件系统契约允许 [fs-local](../../fs/fs-local/src/index.ts) 等普通提供方在写入时忽略 `sandboxPolicy`；`createIfAbsent` 保护文件，但既不执行权限约束，也不确定目录由谁创建。将目录分配和忽略文件创建放在与 Git 相同的进程沙箱内，可保留对已有检出路径的拒绝行为，并落实创建 `.gitignore` 的条件。

</details>
