---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-cordis-host-runner

[English](README.md) | 中文

程序化定义的动态包所使用的 Host 服务：定义注册表、host 半所用的 `node:vm` 沙箱与 fiber 生命周期、invoke handler 表，以及由某个浏览器页面执行的 run 往返。以 `ctx.dynamicCordisRunner` 提供。面向模型的只读检查位于 [`@deepseek-ai/dsh-tool-cordis`](../tool-cordis/README.zh.md) 中；浏览器半由 [`@deepseek-ai/dsh-cordis-client-runner`](../cordis-client-runner/README.zh.md) 装载。

## 概述

`dsh-cordis-host-runner` 提供运行时检查，并为程序调用方和浏览器控件保留进程内动态定义。Host 部分在 `node:vm` 中运行；浏览器部分使用 Client runner 和审批 UI。定义在重启后消失。Agent 通过 `tool-cordis` 发现 API，通过 Plugin Manager 安装持久化 bundle；没有模型工具创建动态定义。

## 目录

- [功能](#what-it-does)
- [存储立场](#storage-stance)
- [信任立场](#trust-stance)
- [配置](#config)
- [导出形状](#export-shape)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="what-it-does"></a>
## 功能

分两个阶段：`define` 只做登记，一切带副作用的动作都挂在一次 run 上。

- `define`／`undefine` 掌管一个定义的生命周期。`define` 对元数据做首尾去空白与必填校验，通过编译预检每一半的语法（不执行任何代码），铸出 `dyn-<n>`，并把该定义登记在发起调用的会话名下——它没有任何可回滚的副作用，所以无法解析的代码在拿到 id 之前就被拒绝。`undefine` 先停掉正在运行的定义，再把它忘掉。定义属于程序化操作；浏览器控件操作已有定义。模型工具不注册代码。
- `run` 启动程序化定义的 Package。仅含 Host 的激活返回完成结果；Client Package 返回 `awaiting-approval` 或 `starting`，这些回执标识待处理请求，不代表浏览器激活完成。Client 随后通过 `resolveRequestRun` 作答。调用信号仅覆盖请求创建阶段。
- `runHostHalf`／`getClientCode` 是获得允许的页面依次走的步骤，host 半在先，因此 host 半失败会在浏览器还没动作之前短路。`runHostHalf` 在约定上是幂等的：已在运行的包只做绑定，不再求值；多个页面同时启动同一个定义时共享一条启动记录和同一个结果，包括相同的 `pluginRunId` 和 `startedHere`。启动期间请求其他版本的页面需要等当前启动结束后再试。随后 `getClientCode` 把浏览器半的源码交给这一个页面；定义已消失、没有浏览器半、或未在运行时，它会拒绝。代码从不搭乘任何播报，所以这是它到达浏览器的唯一途径。页面直接附着到正在运行的实例时，Client 加载错误会返回给该页面，共享运行状态保持不变。
- `resolveRequestRun` 用作答页面的结论结束这次往返，并 emit `@deepseek-ai/cordis/request-run-resolved`，让其他每个页面撤下待作答的入口。首答即成；更晚的或未知的 request id 会被接受并忽略。命名了注册表已越过的版本的成功结论会被拒绝而非应用（`accepted: false`，请求仍处于挂起），因为作答的那个页面装载的是一个已不再存活的下发。失败的结论只会在 host 半正是由这次请求求值时才将它回退，因此某个页面装不上自己那一半，绝不会把其他页面正在使用的包停掉。
- `stop` 回退一次存活的下发——丢弃 handler、把 host 半 fiber dispose（资源释放）到完全停稳、emit `@deepseek-ai/cordis/dynamic-retract`——并让该定义仍然可运行。
- `inventory` 回答整个注册表，不按会话寻址，且每一行都指明拥有该定义的会话，因为运行控制面是全局的。能列出不等于能操作：每个有实际动作的动词仍会检查这份归属。每一行还会指明该定义有没有浏览器半，因此运行控制面只在确有可装载的半时，才提供「装入当前页面」。`snapshot` 是它按会话限定的 host 本地对侧，携带每个存活 host 半的 fiber，供 `cordis_inspect_self` 自行渲染 provides／waiting／state（fiber 无法跨 wire）。
- `reportRenderFailure` 记录某个页面看到一个**已装载**的浏览器半在渲染时做错了什么。渲染严格发生在装载成功之后，因此到那时 run 早已回答了 `ok`：这份上报是 fire-and-forget 的，不带任何结算权威，也绝不触碰 `resolveRequestRun` 或 run 结论的任何部分——**它不是那个已退役的 v2 `report`／ack**。host 按定义保留跨所有页面的最后一次失败（第二个页面上报即覆盖），而一次全新的 run、一次 stop 或一次 undefine 都会清掉它，因此模型绝不会看到一次已不存在的下发留下的失败。浏览器半的契约面自己保留一份「**这个页面**当前正在显示什么」；两者回答的是不同的问题，不是同一个问题的两份答案。上报的会话若并不拥有该定义，这次上报会被丢弃，因为上报路径绝不能让一次渲染失败。
- `invoke` 把一个包的浏览器半发起的一次调用，路由到它自己的 host 半用 `harness.handle` 注册的方法。这套基础设施只做路由：不存在 host 到浏览器的方向。

`run` 或 `stop` 的拒绝会给出 `definition-missing`、`host-half-failed`、`client-half-failed`、`rejected`、`cancelled`、`not-running` 之一；后三者是答复而非缺陷——有人拒绝了、提问的那一轮次已结束，或本来就没有在运行的东西可停。

别的会话登记的定义读起来是不存在，而不是被禁止，因此不会跨会话泄漏任何东西。`invoke` 与 `resolveRequestRun` 完全不携带会话：组件的一次调用和页面的一次作答都是页面全局的事实，不属于某一个会话。

本功能拥有六组转发事件：请求开始与结束、包激活与撤回、inspect 查询与结束。本包在 client-safe 的 [`./types`](src/types.ts) 子路径上同时声明官方 `cordis/*` 名称和当前 `@deepseek-ai/cordis/*` 名称；[`@deepseek-ai/dsh-api-remotes`](../../api/remotes/README.zh.md) 将两者都列入名单，Gateway Client 则把每对名称视为同一订阅组。这个 Host runner 只发出重命名后的名称，因此每次状态变化只产生一个帧。载荷保持一致，只包含元数据或 JSON 查询数据，绝不包含动态包源码。

<a id="storage-stance"></a>
## 存储立场

注册表就是进程内存，也是唯一真源。历史工具调用保留提交的源码及结果元数据，但不会恢复可执行定义：因此进程重启后确实没有任何定义，这是合理的；而 id 已无法解析的卡片会如实说明这一点，不会假装自己还能运行。本包不向磁盘写任何东西，也不会自动恢复任何定义；刷新过的页面手上什么都没有，直到有人再次运行某个包——正是这一步让它绑定存活的 host 半并重新取回浏览器半。

<a id="trust-stance"></a>
## 信任立场

受管部署在 Host 求值、实际 Plugin 激活（包括依赖稍后出现时的重新激活）、动态注册工具执行、Host handler 调用和浏览器成功结算时，都要求 `pluginManagementAuthorization`。设置 `executionAuthorityRequired` 后，策略缺失会拒绝执行。运行器在等待清理结束后重新验证，不在 Package 或 Run 上缓存授权。会话归属和浏览器协作 ACL 仍独立检查。撤销执行权限后，拒绝及所有者清理仍可终止任务。没有受管标记的独立本机部署保留本地执行能力。

vm 沙箱隔离全局变量，但不是安全边界：Node 全局变量不存在，或重定向到 Cordis 服务（`ctx.fs`、`ctx.web`、`ctx.bash` 以及定时器 helper），host 半收到的是不含框架内部机制的 façade，但它声明的服务仍会触达存活运行时。应当像对待 bash 访问一样对待动态包，参见[自引用工具集 Agent Note](../../../.agents/notes/implemented/feature/2026-07-08-self-referential-cordis-toolset.zh.md)。

<a id="config"></a>

<a id="config"></a>
## 配置

Host 会在释放注册表前等待在途审批答复和面板结算。若答复在停止准入后才完成鉴权，就不能取得该请求。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `vmTimeoutMs` | `5000` | host 半求值与激活允许的毫秒数；同步 vm 工作和异步完成都受约束 |
| `clientInspectTimeoutMs` | `10000` | 等待有效 Client 检查响应的最长时间；1 到 2147483647 毫秒之间的整数 |

一次 run 请求等的是人，所以这趟往返本身没有任何截止期限。dispose（资源释放）会先关闭接纳再撤回定义；定义在激活等待期间被移除时，迟到的 fiber 不能再发布回注册表。

<a id="client-inspection"></a>
### Client 检查

Host 将 `Service`、`Event`、`Config`、`Builtin` 和 `Tool` 各注册一次到 `ctx.cordisInspect`。这些提供者读取 [API 目录](src/api-catalog.ts)、[Loader 当前配置](src/inspect-config.ts)、沙箱声明和调用者的工具，不能执行被检查的方法。卸载运行器时一并撤回提供者。

在受管项目中，Host 在每条已认证事件流上发布私有标识。清单和答复在当前请求中核对该标识与同一成员。检查工具读取已验证执行成员的清单，并发给该成员具备对应提供方的存活页面。最后一条符合条件的事件流关闭时结束查询。个人和独立页面沿用现有超时规则。

Client 查询在 `clientInspectTimeoutMs` 内接受首个有效页面响应。某个页面失败不会阻止其他页面成功回答。若没有有效结果，查询返回首个 Client 错误或输出校验诊断；若没有页面回答，则提示调用方打开或重新连接 Harness 页面后重试。取消和注册表卸载也会结束待处理查询。页面重连不会重放错过的请求，因此需在连接恢复后重试。Host 查询不受此超时影响。两端校验和传递相同的输入。省略输入时使用 `{}`，显式传入 `null` 时须由该方法的 schema 允许。

<a id="export-shape"></a>
## 导出形状

服务包：默认导出 `DynamicCordisRunnerService`（服务键 `dynamicCordisRunner`），`./types` 则承载 `dynamicCordisRunner` remote namespace 与其消费方共享的载荷形状。`define`／`undefine` 的形状留在包内部，因为它们从不跨 wire。

会话范围的注册表控制和清单过滤遵循[应用授权要求](../../context/collaboration/README.zh.md#application-authorization)。

<a id="model-experience"></a>
## 模型体验

### 转达给所属会话的运行结果、拒绝与诊断

#### 模型看到的内容

本包不注册工具或提示。程序侧 `run` 调用和浏览器控件可向所属会话发送结果与诊断；停止和移除操作注入用户消息。内置模型工具无法创建或更新动态定义。

#### Token 影响

有条件且随数据而定：消息只在事件发生时到达，每条都携带一段有界的说明；没有固定的每请求成本。

#### KV Cache 影响

本包自身没有。注册工具的 host 半会改变下一次请求的工具视图，从第一个变化的 schema token 起使前缀复用失效；运行或停止一个不注册任何工具的包对前缀不产生影响。

<a id="known-limitations-and-deferred-work"></a>

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- Client 激活需要已连接页面，并在有要求时获得用户批准。待处理回执不证明浏览器装载或渲染成功；`cordis_inspect_self` 提供已记录的诊断。
- 动态定义仅存在于当前进程。历史源码及结果仍可读取，但不会恢复可执行代码。
- VM 不是操作系统隔离边界。程序化和浏览器执行路径必须自行实施服务授权，不能依赖模型工具已经退役。
- **`zod` 是生成的 TypeRT 契约面的运行时依赖，不是 `src` 的依赖。** `./typert` 与 `./remote` 解析到 `lib/typert.*.js`，`tsc` 以不打包的形式产出它们，其中带有裸的 `import { z } from 'zod'`，所以本包必须声明它（沿用 `@deepseek-ai/dsh-goal` 的先例）。只有当两份生成 JavaScript 契约面都不存在时，`knip.config.ts` 才注入 workspace 级例外；已构建 checkout 则由 Knip 直接观察该导入。`src` 里没有任何代码 import zod。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
