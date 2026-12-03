---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-deliverables

[English](README.md) | 中文

## 概述

Web 轮次末尾展示已记录的工作区变化与显式文件交付。每个变更文件行在共享右侧栏打开历史比较；交付卡片通过现有授权工作区预览打开当前文件。没有这两类事件的轮次保留成功修改文件的标签。收尾正文中的精确路径或唯一文件名链接到产出或交付的文件。Host 侧贡献文件引用指引。文件卡片使用主题错误标签色显示本机打开失败。

## 目录

- [历史审阅与当前文件](#historical-review-and-current-files)
- [延伸探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="historical-review-and-current-files"></a>
## 历史审阅与当前文件

桌面应用打开当前文件经核验的私有副本。需要编辑工作区原文件时，可在同一菜单选择文件管理器。

[工作区记录器](../../deliverables/workspace-changes/README.zh.md)通过 `workspace/changes` 通知摘要；[present 工具](../../deliverables/tool-present/README.zh.md)记录 `deliverables/presented`。`deliverablesDefinition` 将这些事件折叠为轮次数据，不扫描对话历史。修改位置回退保留对声明 diff 或 edit 渲染意图的工具的支持。

Review 每次显示一个文件，支持统一或并排差异、换行、创建与删除标识，以及明确的二进制或超限状态。当前文件标题使用 `ui-primitives` 的共享组件 `PathLabel`：空间足够时完整靠左显示，否则从左侧裁剪并渐隐，保留尾部字符和扩展名；目录使用弱化颜色，文件名使用主色，悬停显示完整路径；调整面板宽度时更新渐隐。关闭自动换行时，两列在双轴上同步滚动，每个 hunk 行（包括用于对齐的空行）覆盖所在列的完整可滚动宽度，且两列在双轴上都禁用弹性边缘反馈与向外层传递滚动，列内可滚动范围的原生惯性仍由浏览器控制。比较读取记录的轮次快照，而非当前文件内容。渲染器限制可见比较行数并提示截断。单独的预览操作读取当前文件；旁边的复合控件沿用交付卡片相同的原生菜单，每次打开时重新读取可用应用，通过默认或已注册应用打开副本，也可在 Host 文件管理器定位原文件。完整比较在记录器释放或 Host 重启后仍可读取。缺少内容的旧记录显示不可用状态及显式重试；记录失败显示不完整状态，不会暗示没有文件变化，也不会一概归为存储故障。

读取使用会话所属运行节点连接及 ApiProxy 授权。Host 在异步读取前后检查会话权限与记录路径。客户端读取器属于被持有的会话，连接替换时清除缓存结果，释放时取消请求。审阅资源必须声明与侧栏相同的会话。隐藏标签不会主动读取比较。

交付卡片保留文件说明，提供预览、默认应用、已注册应用和文件管理器操作。菜单在每次打开时重新查询 `host.fileApplications`，交付之后才安装的处理器也会出现；Host 会按当前处理器复核所选 id，过期的行会失败，而不是静默改用默认应用打开。原生操作要求 Host 明确声明独立本机模式、基础运行节点、loopback 访问及可用桌面打开器。Gateway 用户获得授权预览，不获得服务端桌面访问。管理器操作在 macOS/Windows 上选中该文件，在没有选中接口的 Linux 上打开所在文件夹。

<a id="further-exploration"></a>
## 延伸探索

- [授权审阅决定](../../../.agents/notes/implemented/architecture/2026-09-23-authorized-workspace-review.zh.md)
- [工作区资源](../../../.agents/notes/implemented/feature/2026-09-12-cloud-workspace-file-resources.zh.md)

<a id="model-experience"></a>
## 模型体验

### 文件引用指引

#### 模型看到的内容

静态系统提示词段落要求模型优先在最终回复中展示主要结果，`present` 保留给独立文件交付（尤其是 Office 文档、电子表格和演示文稿），单次调用最多四个文件；以 `![alt](<path>)` 内联展示佐证图片、以 `[label](<path>)` 提供可悬浮预览的图片链接，并为无法内联渲染图片的客户端附带文件链接；Markdown 文件目标统一使用角括号，并将每次提及的现有文件链接到相对工作目录的路径或绝对路径。链接标签使用文件名或简短别名，可附行位置。已有行内代码引用仍解析精确路径与唯一文件名。

#### Token 影响

Web 插件挂载期间提供一段固定指引。摘要与比较数据不进入模型请求。

#### KV Cache 影响

指引在插件生命周期内不变，可跨轮次复用。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- 持久审阅存储引入前的历史可能只有通知而没有比较内容，当前文件无法重建该历史。
- 行内代码匹配接受精确路径和无歧义的文件名，不猜测路径后缀或仅在正文中出现的文件。
- 记录器当前捕获本机执行。远端执行需要使用相同远端文件系统与子进程目标的记录器。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
