---
description: "让用户按会话选择上下文用到多少时压缩较早的历史，并可设为个人默认。"
kind: "package-reference"
---

# @deepseek-ai/dsh-compaction-threshold

[English](README.md) | 中文

## 概述

`dsh-compaction-threshold` 让用户移动自动压缩的触发位置。这个选择属于单个会话，以占上下文窗口的比例写入会话日志，切换模型后仍然保留。个人默认值用于之后新建的会话。没有选择时沿用压缩后端自己的规则，只有该规则会导致几乎立即再次压缩时例外。在宿主层与 token meter 并列挂载一次即可；滑动条由 Web 应用提供。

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

```yaml
- id: compaction-threshold
  name: '@deepseek-ai/dsh-compaction-threshold'
```

标准 Web 组合已挂载本包。`dsh-compaction-basic` 通过 `ctx.get('compactionThreshold')` 读取它，因此未挂载本包的组合保留后端自己的触发规则。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `fallbackRatio` | `0.7` | 后端规则留下的空间少于 `minConversationTokens`，或规则没有结果时使用的窗口比例。 |
| `maxRatio` | `0.85` | 可选择的最大窗口比例。 |
| `minConversationTokens` | `48000` | 两次压缩之间必须容纳的对话增长量，决定可选择的最小比例。 |
| `minReplyTokens` | `32000` | 到达该位置后仍须容纳的回复长度。 |
| `summaryTokens` | `4096` | 估算压缩后上下文大小时假定的摘要长度。 |

### 位置的含义

选择后，在 `窗口 × 比例` 处压缩，并限制在当前路由的可选范围内。最小比例保证压缩完成后还有 `minConversationTokens` 的空间；压缩后的大小按系统提示词、工具、保留的近期对话和一份摘要估算。估算器会低估中文等文本，因此这些估算会按提供方对最近一次请求的实际计数放大，这类对话的最小比例也随之提高。最大比例为回复留出空间。原样发送输出上限的路由止于 `窗口 − 输出上限`；会按窗口缩减输出的路由最高可到 `maxRatio`，但单次回复会变短。

窗口太小、无法同时满足两项限制时不提供选择，并保留后端规则；只有按提供方计数才显得太小的窗口，在最大比例处压缩。自动位置就是后端规则，除非它低于最小比例；此时改用 `fallbackRatio`，该位置总是更晚。

### 选择何时生效

更晚的位置从下一次请求起生效。更早的位置会等当前打开的轮次结束，因此移动滑动条不会压缩正在运行的任务。项目会话共用一个位置，有写权限的成员都可以修改，事件会记录修改者；项目不保存个人默认值。个人默认值在会话的第一个步骤写入该会话；已经开始的会话及其分支保持原有选择。子 agent 会新建自己的会话，遵循同一默认值。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

压缩后端按 agent 预设挂载，而 Remote 方法需要唯一的宿主服务。因此本服务通过带作用域的 `compaction/facts` waterfall 询问该 agent 自己的后端，再与日志中的选择和 token meter 的 `contextBreakdown`、`contextPressure` 投影合并。后端用同样的信息调用 `thresholdTokens()`，所以滑动条与实际触发使用同一套计算。

| 源码 | 职责 |
|---|---|
| [index.ts](src/index.ts) | 服务、Remote 方法、个人默认值与修改者记录。 |
| [budget.ts](src/budget.ts) | 纯位置计算。 |
| [projection.ts](src/projection.ts) | 从日志折算出的当前选择与等待中的选择。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步阅读

- [压缩参考](../../../docs/subsystems/compaction.zh.md#selected-position)——事件、信息与 Remote 类型。
- [compaction-basic](../compaction-basic/README.zh.md)——后端规则与压缩过程。
- [位置控件](../../client/ui-compaction-threshold/README.zh.md)——Web 滑动条。

-----

<a id="model-experience"></a>
## 模型体验

间接影响：通过压缩后端生效，所选位置改变较早历史何时被摘要替换；摘要及其检查点由 `dsh-compaction-basic` 拥有。

#### KV Cache 影响

本包自身没有影响。更晚的位置较少重写历史前缀，更早的位置则更频繁。

## 已知限制与暂缓事项

<a id="known-limitations-and-deferred-work"></a>

- **估算值**——压缩后的大小与最长回复都是启发式估算，实际回复空间以提供方的计数为准。
- **首次请求之后**——会话在首次请求确定路由之前没有可调节的位置。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
