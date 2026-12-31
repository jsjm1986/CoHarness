---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-permission-presets

[English](README.md) | 中文

面向两种不同生命周期的浏览器权限界面。「通用」设置行读取显式暴露的 `permission` Settings 描述符，从 host 的动态 `defaultPreset` enum 中推导选项，并携带描述符的 revision 写入一条 `settings.mutate` 路径操作。它的 observable 经 slot 系统的 `hooks` 格传递，因此 React 钩子由渲染器绑定；推送的失效通知会重新获取描述符。这个值仅在后续会话创建时生效；改变它不会切换当前会话。内置预设标签跟随当前 locale（`Read Only`、`Workspace Write`、`Full access` 的本地化版本）；部署自定义标签保持原文。选择 Full access 时必须先显式确认风险，该行随后才会写入。

当前会话界面仍是挂在 host `/permission` 命令上的 popupSelect **装饰**（`ctx.commandUi.decorate`）。装饰不是第二条命令——host 命令保留斜杠菜单行、带参路径（`/permission <preset>` 直接切换）与持久生命周期记账；装饰只把裸调用替换为选择框：一张扁平预设列表，当前值标记为 active，内置标签通过当前 locale 本地化，部署自定义标签使用 Title Case 回退。选中即提交 `/permission <preset>` 命令行。选项与 active 标记读取会话的 `permissions` 投影（与 composer chip 渲染的同一份 host 计算 select），因此两个当前会话界面共享同一读源与同一写路径，推送的投影帧是两者共同跟随的唯一确认。装饰恰在投影 key 存在时可用；无权限组合既不显示选择框，也不显示 Settings 行。

`/client` 导出面为插件本体（`apply`／`inject`）。

## 概述

为当前 Web 会话或未来会话选择权限预设。通用设置行只更改之后创建会话所用的默认值；composer 与 `/permission` 选择器切换当前会话。默认 Web 提供仅可查看、工作区内修改与完全权限。显式加载实验 Auto integration 后，当前会话选择器会增加带 `EXP` 标记的 Auto review。通过可见选项选择完全权限或 Auto 时，需要分别确认对应风险；完整的 `/permission <preset>` 命令直接执行。宿主通过 Session 投影确认每次变更。

## 目录

- [账户资格](#account-qualifications)
- [桌面确认](#desktop-confirmation)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="account-qualifications"></a>
## 账户资格

当前会话控件与 General 默认值行将现有账户上下文资格，与所属连接的 `host.describe.executionAuthorityRequired` 标记结合。只有显式 `false` 表示独立本机运行；缺少 Host 信息、账户刷新、验证失败或断连时，Full 和 Auto 都不可用。受管账户选择 Full 需要管理员资格，选择 Auto 需要明确的 Auto 资格。Host 目录保持不变。

不可用选项保留原因说明。已经选择但无法使用的 Auto 模式会保持原值，直到用户选择普通模式；浏览器不会暗中修改会话策略。资格变化会关闭当前确认框或对应权限弹层，提交时再次读取资格。每个会话使用自己的运行时连接，默认值行使用其 Settings 传输。普通选项仍遵循现有写入策略。

Auto 必须逐会话主动启用，不属于新会话默认 schema。默认值控制器还会拒绝 Auto，并从陈旧或嵌入的选项表中排除它。浏览器资格检查负责呈现和提交反馈，真正的授权由 Host 与 Gateway 强制执行。

<a id="desktop-confirmation"></a>
## 桌面确认

预览读取临时失败时，仍可见且展开的窗口按服务端截帧间隔逐次延长重试等待，最长为原间隔的八倍。拒绝访问或桌面已释放时会清除旧画面。

受管会话的页头工具位通过所属运行时连接打开个人桌面申请框。保存前显示当前根会话、节点、桌面和账号，并标注桌面占用情况——空闲、使用中或等待的对话数——以及未使用的申请过期所需的空闲时长。申请仅记录同意；桌面本身在 Agent 第一次操作时获取，竞争的对话按到达顺序排队。申请涵盖该根会话的活动子 Agent，不涵盖另一根会话或历史分支；每位参与者分别申请。服务端核验当前资格并拒绝陈旧目标。断连和会话切换会丢弃待处理响应，保存失败后必须重新读取状态。确认或撤回不会启动模型回合，Full access、Auto 和工具审批也不能代替此确认。 收起的状态指示以较低的网络优先级读取，打开或刷新确认窗口时使用正常优先级。

提供方或部署元数据明确报告环境限制时，对话框说明该限制，不提供确认使用的操作。账户资格与系统权限仍需分别检查。

Host 摘要在远程状态读取完成前说明已知的部署限制。对话框仅为同一个 Session 在重连期间保留该说明，断线时清除个人确认，并在可用性变化时重新检查状态。打开或刷新时读取提供方的当前状态；已注册的外部桌面保留自身能力。

对话输入坞上的浮动窗跟随其自身根会话的桌面活动。Agent 等待参与者时它提供相同的申请手势；对话排队时显示位次并可撤回请求；对话占用桌面时显示 Agent 最近观察的窗口画面，并重复显示截取时间，因为画面仅在 Agent 再次检查窗口时前进。窗口可按需收起为标题，窄视口停靠在输入框上方而非浮动。只有发起任务的账号收到画面；隐藏窗口、离开页面或释放桌面会停止画面请求并丢弃迟到的回复。

<a id="model-experience"></a>
## 模型体验

间接影响。它的两个界面写入权限事实：设置行使未来会话带着全量值旋钮事件启动，而 `/permission` 选择器追加选中的当前会话预设。沙箱与审批消费方各自解析自己的旋钮事件；选择 `auto` 还会启用宿主 Auto integration 的独立逐调用 reviewer。

#### KV Cache 影响

无直接失效；请求前缀的变化由旋钮消费方自行承担。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **Settings 行仅在 Web 中可用**：非 Web 客户端仍可通过 `/permission` 切换当前会话，但不会获得这项浏览器贡献。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
