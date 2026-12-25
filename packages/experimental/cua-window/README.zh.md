---
description: "操作指定应用的单个窗口，按需提供仅操作者可见的网页预览。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-cua-window

[English](README.md) | 中文

## 概述

只有显式配置提供方后才注册 `cua_window`。每次调用都核对应用身份和可见窗口。可选预览每次只向已授权的操作者发送一帧 PNG。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

与电脑操作注册表、子进程服务、工具和系统提示词一同挂载。设置 `enabled`、绝对路径 `helperPath`、可执行文件摘要 `helperSha256` 和 `applications` 清单。每个应用需要别名 `alias`、原生选择器 `selector` 和已安装辅助程序返回的 64 位授权标识 `identity`。更换程序或应用后须由管理员重新核准。

受管 Web 会话需另外设置 `preview`。确认桌面并指定窗口后，在当前会话打开预览。撤回确认、切换执行范围或选定窗口过期后，停止发送画面。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者信息 — 点击展开</summary>

每次调用持有桌面租约，辅助程序核对应用身份与窗口可见性。输入清理完成后再关闭通道。预览控制器仅在内存保留最近的窗口选择，每次取帧前后都复核操作者与执行范围，不保存图像。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

[电脑操作](../../../docs/subsystems/computer-use.zh.md)介绍提供方选择。

-----

<a id="model-experience"></a>
## 模型体验

### 窗口操作

#### 模型看到的内容

提示词列出允许的应用别名。`cua_window` 可列出窗口并接受 `getState`、`click`、`scroll`、`typeText` 和 `pressKey`。结果包括窗口元数据、限制深度与数量的无障碍树或操作回执。预览画面不会进入工具结果。

#### 令牌影响

工具定义和应用别名为每次请求带来固定开销。无障碍树大小取决于窗口内容和遍历上限。

#### KV 缓存影响

修改别名清单会改变提示词前缀。预览请求不改变模型输入。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 需预装兼容 rc.3 协议的可信 macOS 或 Windows 辅助程序。可执行文件须放在工作区可写范围外，系统权限仍需单独授予。不支持整屏推流、启动应用或回退到前台输入。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者信息 — 点击展开</summary>

无。

</details>
