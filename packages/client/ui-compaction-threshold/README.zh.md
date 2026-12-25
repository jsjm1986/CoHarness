---
description: "在 Web 输入框的上下文面板中移动自动压缩位置。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-compaction-threshold

[English](README.md) | 中文

## 概述

打开 Web 输入框旁的上下文面板，拖动滑动条即可选择何时压缩较早的历史。用量条上的刻度随滑动条移动，面板会说明到达该位置时单次回复最多还能多长。位置等于或低于当前用量时会先询问，因为下一条消息就会触发压缩。用户可以恢复自动位置，也可以让新对话沿用当前位置。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

与会话界面和 Host 端的 `dsh-compaction-threshold` 一起挂载。标准 Web 组合已包含两者。本包没有配置字段。

滑动条覆盖当前模型支持的比例，松手后保存。取消确认或保存被拒绝时，滑动条回到当前生效的位置。任务运行期间，更早的位置会等任务结束后生效，面板会给出说明。没有写权限的成员看到的滑动条不可拖动。模型上下文太小时，面板改为说明原因。

在项目会话中，对话记录里会有一行说明是哪位成员改了位置。个人会话不增加这一行。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

插件填充 `conversation.context.marker` 与 `conversation.context.control`，这两个 slot 由会话界面在其上下文面板内声明。一个会话作用域的 store 保存 Host 最近的答复和进行中的选择，因此拖动时刻度与滑动条保持一致。所有可选位置都由 Host 计算，浏览器不做容量计算。面板打开、日志中的选择变化以及路由容量变化时都会读取；较旧的答复不会覆盖较新的答复。

| 源码 | 职责 |
|---|---|
| [index.ts](src/client/index.ts) | Slot 条目、Host 调用与答复排序。 |
| [PositionControl.tsx](src/client/PositionControl.tsx) | 滑动条、确认与个人默认值。 |
| [PositionMarker.tsx](src/client/PositionMarker.tsx) | 用量条上的刻度。 |
| [ThresholdChangeRow.tsx](src/client/ThresholdChangeRow.tsx) | 共享会话中的记录行。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [压缩位置服务](../../compaction/compaction-threshold/README.zh.md)——限制、存储与权限。
- [会话界面](../ui-conversation/README.zh.md)——上下文面板及其 slot。

-----

<a id="model-experience"></a>
## 模型体验

间接影响：滑动条调用 `compactionThreshold/select` 与 `compactionThreshold/saveDefault`；所选位置最终产生的摘要由压缩后端拥有。

#### KV Cache 影响

本包自身没有影响；压缩运行时由压缩后端重写历史前缀。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **分享链接**——通过分享链接打开会话的人看不到压缩位置。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
