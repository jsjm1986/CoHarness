---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-cordis

[English](README.md) | 中文

分阶段加载的远端入口在连接首次通过验证并完成重置时读取审批清单。如果插件在连接建立后才挂载，则立即读取。

## 概述

展示历史生成 Plugin 卡片，并为已有进程内定义提供全局面板。用户通过 Host 运行器的授权端点操作程序化消费者提供的定义。创造模式通过插件管理器安装持久化 Plugin；模型工具集仅提供检查。

## 目录

- [展示与所有权](#presentation-and-ownership)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="presentation-and-ownership"></a>
## 展示与所有权

历史 `cordis_define`、`cordis_run`、`cordis_stop` 和 `cordis_undefine` 记录保留源码及结果。渲染这些记录不会注册工具、恢复定义或执行代码。定义卡片读取冻结的调用与结果数据；已记录的成功移除结果优先于瞬时运行状态。仅与当前运行 ID 一致的卡片可以显示相应的交互视图。

源码标签支持方向键、Home 和 End 导航，只有选中标签进入 Tab 焦点顺序。缺失的 Host 或 Client 源码保持禁用；切换标签只改变显示的历史代码。

面板读取 Host 清单和待处理请求，按所属会话分组，并从运行器推导可用操作，不把运行状态复制到组件状态。授权及定义归属仍由 Host 负责；展示某一行不代表授予执行权限。读取清单期间的变更会使当前答复失效，并合并为一次补读。重置连接会同时作废原读取与待补读。

面板打开后固定所属 Runtime，直至关闭。切换对话或较早审批完成时，不能改变操作目标，也不能关闭其他 Runtime 的面板。目录读取失败会保留既有行，并提供对同一 Runtime 的重试；单电脑模式隐藏电脑标识。

Host 激活与页面本地装载是独立事实。Host 已运行某个 Client 部分时，页面仍可能提供装载入口；全局停止会影响所有页面。面板独立展示当前页面的渲染失败和 Host 激活结果，因此失败的组件可以与成功的激活回执同时出现。升级期间补齐待装载的 Client 时，在新版本成为当前版本前面板使用 `update`。

`/client` 入口导出插件体及其注入接口、运行状态、端口和事件类型。[Client 运行器](../cordis-client-runner/README.zh.md)负责浏览器装载与清理；[Host 运行器](../cordis-host-runner/README.zh.md)负责定义与执行。


<a id="model-experience"></a>
## 模型体验

通过运行器负责的结果和诊断消息间接影响模型。本包不添加工具或提示词段。

#### KV Cache 影响

没有直接影响；运行器发出的消息追加到会话历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 历史卡片的调用参数离开已加载事件窗口后，标签和源码会缺失，直到重新加载相应历史。窗口外的移除结果也不能用于确定卡片的终态。
- Client 装载和渲染错误属于观察到错误的页面；其他页面仍可能正常。
- 进程重启会丢弃动态定义。历史卡片仍可读，但不能恢复定义。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
