---
description: "在本地开发者面板中检查插槽注册并定位已挂载元素。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-client-ui-slot-inspector

[English](README.md) | 中文

## 概述

在独立且可信的本地 Web Host 上启用[开发者工具](../inspector-profile/README.zh.md)，再加入[可选补丁](cordis.patch.yml)。用 Ctrl/Cmd+Shift+句号打开面板，选择**插槽**。移除补丁即可注销此标签页。

插槽标记上的标签使用主题的主要前景色。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
  - [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

标签页显示当前注册项、工厂和挂载实例。选中一行即可查看归属并高亮对应元素。视图仅在本地读取当前页面，不写入会话日志。

-----

<a id="understand-the-implementation"></a>
## 了解实现

检查器只读取有限数量的属性，不调用属性取值器。视图可能包含应用私有数据。共享屏幕前请先关闭。

-----

<a id="model-experience"></a>
## 模型体验

无，因为该浏览器检查页签不注册工具、提示内容或 Session 事件。

#### KV Cache 影响

无；本插件不修改模型请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **已渲染元素** — React 实例信息依赖已挂载的渲染器。未挂载的注册项仍可出现在树中，但没有可高亮的元素。同一微任务内的变更会合并。关闭检查器会取消待发送的树更新通知。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护说明</summary>

无。

</details>
