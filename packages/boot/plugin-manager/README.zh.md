---
description: "通过 Web 侧边栏或 agent 启停 profile 插件，并安装、删除或选择组合包。"
kind: "package-reference"
---

# @deepseek-ai/dsh-plugin-manager

[English](README.md) | 中文

应用拥有的 profile 通过启动器信息提供内置包管理器调用方式。它在包操作和 registry 检查中优先于 `pnpmCommand`；其环境仅应用于这些子进程。

## 概述

管理当前 profile 的插件，无需手动编辑配置。启停单个插件条目、选择已安装的组合包，以及安装或删除外部组合包。在 YAML 中启用 HMR 时，配置变化立即生效；未启用 HMR 时，运行中的组合保留到重启。改动影响使用该 profile 的全部会话。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [失败行为](#failure-behavior)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

私有 Git 来源可使用宿主已配置的 SSH 身份或 HTTPS 凭据助手。多级仓库请提供以 `.git` 结尾的完整克隆地址。部署策略检查请求指定的传输方式。`@[Tools](dsh-plugin:@acme/tools)` 这类引用会追加一条记入日志的只读上下文消息，最多描述八个包，每包最多十二行。模型不会收到配置值，托管环境省略安装路径。清单读取失败不阻塞当前步骤。

基于 base 的 profile 提供管理服务。在 Web 中，侧边栏的**插件**页（ui-plugin-manager）管理 profile 的组合包及其能唯一定位的行；设置 → 插件只保留各插件的配置页签。Agent 预设条目保持只读。`plugin_manager` 工具提供相同操作，在 Creator 模式中启用。其他预设仍默认禁用。 每个工具操作都要求 `danger-full-access` 或本次调用的批准。在较低沙箱模式下，`ask` 会请求审批；`never`、拒绝、取消或审批渠道不可用时均不执行。批准不改变会话的权限模式。profile 变更跨会话持久化，已安装的 Host 代码在宿主进程内运行，不受工作区沙箱限制。依赖构建脚本仍需单独批准。

Web 组合还挂载 `@deepseek-ai/dsh-plugin-manager/catalog`。该只读入口在没有受管 profile 时也提供 `pluginManager/catalog(includeEntryMetadata?, signal?)`，返回 `managementAvailable: false`、`manage: false` 以及空的 `bundles`、`plugins`，不读取 profile 文件。存在管理器时，入口在启动现有组合包、条目与权限读取之前，以及返回结果之前检查读取权限。拒绝读取时返回原有错误；可读的 profile 可以返回 `manage: false`。传输层的管理员断言仍在调用前核验，包括未托管的 Host。结果不保证来自一个原子 profile 修订，也不跨请求缓存。取消或销毁服务会阻止晚到结果发布，并等待已经启动的读取完成；这些单项读取自身不接受取消。现有 `listBundles`、`listPlugins`、`access` 方法继续可用。`listPlugins` 读取当前 Runtime 条目，不检查 Agent 预设组合；完整的 `pluginInventory/list` 继续用于预设诊断。[目录决策](../../../.agents/notes/implemented/architecture/2026-10-23-plugin-management-catalog.zh.md)说明此组合方式。

`catalog` 与 `listPlugins(includeMetadata?)` 默认包含 Runtime 条目的显示元数据。`catalog(false, signal)` 与 `listPlugins(false)` 省略条目元数据及其资源读取，同时保留当前条目顺序、阶段、启用状态和 patch 控制信息。目录中的组合包及其声明行仍包含完整元数据。工作台页面的显示字段来自组合包行和 Client 注册，因此选择此投影；Admin 组成矩阵保留完整条目元数据。完整清单仍解析当前资源，不跨请求缓存。

未使用 Agent 预设的部署在 profile patch 中启用工具；使用预设的会话由其预设中的 `tool-plugin-manager` 条目控制。

```yaml
- id: tool-plugin-manager
  disabled: false
```

插件开关只更新 profile 的 `cordis.patch.yml` 中最后一条匹配覆盖项的 `disabled`；没有匹配项时追加。匹配依据是条目 id，以及覆盖项声明的模块名称。组合包开关修改 `package.json` 的有序 `dsh.profile.bundles` 列表。关闭保留依赖；开启追加到列表末尾，可能改变配置优先级。安装新组合包默认启用。home 和单次启动 patch 保留更高优先级。

`setPluginConfig` 编辑当前 profile 或已有的主目录覆盖项。传入 `null` 会清除该文件中匹配的配置覆盖项并保留启停状态。托管 profile 不能编辑共享主目录设置。命令行覆盖时返回 `overridden`，不会写入被遮蔽的值。

已选择但无法加载的组合包仍会出现在 `listBundles` 中，并携带 `error`；`enabled` 表示保存的选择，不代表加载成功。插件页面显示错误并允许取消选择。损坏的组合包无法启用。管理组合包的文件变得不可读后仍受保护。

`listBundles` 为各组合包及其声明的插件行提供可选的展示 `meta`，包括已禁用的组合包。Client 从这些值中选择语言。单独的 `description` 字段是该组合包原始的 `package.json.description`；元信息诊断不会阻止管理操作。`source` 把 profile 依赖写成 `pnpm add` 接受的 spec：git 地址或 URL 按记录值去掉 http(s) URL 的用户信息（查询串保持记录原样），`file:` 或 `link:` 路径相对 profile 或 `~` 的家目录解析为绝对路径，注册表区间、tag 或别名跟在包名之后——以其他名字安装的包的 spec 同样如此；安装提供的组合包没有 `source`，即使 profile 也依赖它，因为实际加载的是安装的那一份。`plugin_manager` 工具的列表结果不包含 UI 展示元信息。

`inspect(spec, options)` 在任何东西安装之前读出 spec 指向什么：注册表包名通过 `pnpm view` 询问注册表，在 profile 目录中运行，因而与安装使用同样的代理与认证设置；绝对路径读取其 `package.json`；git 地址或 tarball 只答复自己的形式和它被拉取的 `host`。答复携带名称、版本、描述、该包是否声明组合包，以及作答的 `registry`，否则给出 `problem`：`invalid-spec`、`already-installed`、`not-found`、`not-a-package`、`not-a-bundle`、`network` 或 `unknown`，并附上问过的 `registries`。调用方的 `signal` 或 `inspectTimeoutMs` 会结束查询。Git 或压缩包地址无法解析时，检查来源前就会返回 `invalid-spec`。

`installBundle` 在启动 pnpm 前通过 `git ls-remote` 检查 GitHub 仓库，使用 profile 目录及安装器的 Git 与代理配置。`githubConnectionTimeoutMs` 默认为 5000 毫秒，只限制这次检查，不限制包下载或构建。检查禁用凭据助手和认证提示；只有网络失败与超时会停止安装，通过现有失败类型与诊断日志返回，并标记 `failedAt: 'spec-host'`。认证、仓库查找及其他失败继续交给 pnpm，包括其 HTTPS 到 SSH 的回退。取消安装或销毁管理器会停止检查及其子进程。注册表包、本地路径、压缩包和其他 Git 主机跳过此检查。仓库可达后，下载或组合包验证仍可能失败。

注册表按顺序询问。计划从 `options.registry` 开始，否则从配置的 `registry`（`null` 即 pnpm 自身配置指定的那个）开始，并在一个注册表不可达、超时或答复没有这个包或版本（尚未同步的镜像会如此）时继续问 `fallbackRegistries`。配置集合之外的注册表只问它自己，因而私有源永远不会落到公共源；pnpm 自身的注册表只在它指向的地址（每次做计划前经 `pnpm config get registry` 读出）是 npm 官方源或某个备选源时才算集合成员，否则视为私有源只问它自己。pnpm 自身配置已经指向的注册表只问一次。查询以 `--registry` 运行 `pnpm view` 且不带 pnpm 自身的重试，所以死掉的注册表会在 `inspectTimeoutMs` 内报告并转问下一个；pnpm 把拒绝以 JSON 打印在 stdout，读法与 stderr 相同。安装保留 pnpm 的重试设置。`registries()` 把配置集合和 pnpm 指向的地址答复给选择器。

在 Gateway 受管 profile 中，检查和安装都要求部署来源策略批准软件包规格。管理器拒绝未经批准的首选注册表，跳过未经批准的备选源，并向 pnpm 显式传入每个获准的 URL。

可在浏览器使用的 `@deepseek-ai/dsh-plugin-manager/registry` 入口导出 `OFFICIAL_NPM_REGISTRY` 和 `NPMMIRROR_REGISTRY`，供消费方识别这两个公共注册表。

`installBundle` 接受调用方生成的 `requestId`，`plugin-manager/install-log` 在其下流式转发每次 pnpm 运行的输出，`plugin-manager/install-state` 通告 `installing`、`cancelling` 与 `applying`；运行在排队时通告一次 `installing`，此后每问一个注册表再通告一次，`attempt` 带上这次的注册表、序号和计划长度。安装沿用查询的计划，从 `options.registry` 开始，以 `--registry` 运行 `pnpm add`，两次尝试之间恢复 profile 文件；换一个注册表能改变的失败才转问下一个，其他失败即停，错误行点名 git 或 tarball spec 自身拉取主机的失败也停，因为没有注册表能替代那台主机；`failedAt` 说明最后一次失败的运行连不上的是二者中的哪一个。`cancelInstall(requestId)` 停止运行，只在 Git 检查或 pnpm 退出且文件恢复后答复 `cancelled`，组合包已在应用时答复 `too-late`，其他 id 答复 `not-running`；安装调用随后报告 `application: 'cancelled'`。安装失败、取消或缺少组合包 patch 时，管理器在进程退出后尝试恢复 `package.json` 和 `pnpm-lock.yaml`。清理或恢复失败时不会确认已取消；`packageResult.kind` 按退出方式与输出对最后一次运行分类，`registries` 列出问过的每个注册表，`bundle` 给出完成的运行新增的包，`version` 给出它的清单版本，它可能与 `inspect` 读到的版本不同，例如 pnpm 的 `minimumReleaseAge` 暂缓了最近的发布。`listBundles` 携带每个组合包的一句话简介（包的 `description`）、其 patch 声明的行及其存活条目，以及它覆盖的内置行；它列出 profile 自己的组合包、安装提供的组合包，以及被选中却没有组合包 patch 的名字（作为 `not-bundle` 问题），未选中的普通依赖不列出。启动器的 `OPTIONAL_BUNDLES` 点名的组合包是 `optional`：随安装提供、默认关闭、由用户开启，永不可卸载，也不被任何随附模板选中（[理由](../../../.agents/notes/implemented/process/2026-09-15-shipped-optional-bundles.zh.md)）。每个完成的操作都会发出 `plugin-manager/changed`；在管理器之外应用的一代 patch（HMR 监视到 CLI 或手工编辑后）不发通知，页面要到下一次读取才知道。同一输出流分块传输时，进度文本保留跨块的 UTF-8 字符。

`waitForInstall(requestId)` 让客户端在响应丢失后等待活动安装的结果，包括不可取消的应用阶段。它返回与原调用相同的结果，请求不在活动中时返回 `null`。已完成的结果不保留；`null` 不表示成功或已取消。

工具和 Remote 的取消信号会停止正在运行的包管理器操作。启用安装内容之前，管理器会重新核验调用者的当前权限。启用前被拒绝的安装会在包管理器进程结束后恢复清单和锁文件；已经完成的 bundle 移除不会回滚。安装取消时，工具根据 `changed` 提示配置中是否保留了改动。

pnpm 拦下依赖脚本时，失败的安装在 `pendingBuilds` 里报告 profile 中所有待决定的 `allowBuilds` 键，包括先前尝试留下的；失败的运行会恢复 `package.json` 与 `pnpm-lock.yaml`，但有意不恢复 `pnpm-workspace.yaml`；pnpm 将未决定的构建记录在 `node_modules/.modules.yaml` 中，因此管理器在回滚前把它们捕获为 `pnpm-workspace.yaml` 里的 `allowBuilds` 待决定条目，使 `node_modules` 清理之后仍可批准。Web 插件页提供**允许这些脚本并重试**；工具可以在用户于对话中批准这些脚本后，通过 `install_bundle` 的 `approvedBuilds` 代为授权。服务只校验待决定的键，不核实对话中的批准。授权按精确的 `allowBuilds` 键保存在当前 profile——注册表包是裸包名，file 或 git 依赖是 pnpm 记录的源限定键——允许以宿主用户的权限执行命令，并在再次安装失败后保留。只能批准当前未决定的键；已有的拒绝与通配规则不能通过此操作覆盖。`allowBuilds` 里出现 YAML 锚点或别名时拒绝授权。重试保留原来的启用选择。

Gateway 管理的运行时在每次变更前重新核验管理员身份，工具审批或 Full access 不能代替此授权。读操作（`listPlugins`、`listBundles`、`listVersionExemptions`、`registries`、`waitForInstall`、`access`）对所有能到达服务的调用者开放，`access()` 报告 `{ manage }`，界面可以据此禁用控件而无需试探写入。`authorization: required` 在授权提供者不可用时拒绝变更但保留读取；独立本机 profile 默认使用 `local`。Gateway 在持久写锁和配置队列内再次检查授权，拒绝已撤销的权限。受保护的部署插件及其父条目不能被组合包 patch 替换或关闭。

Runtime 要求进程准入时，pnpm 注册表读取、兼容性查询、安装、修复及 Git 探测各自以基础设施任务身份取得节点许可。本地子进程提供方传递取消，并确认托管范围退出。写入进程的退出未确认时，服务保留 `.plugin-manager/run.json` 并阻止后续包写入。确认先前的进程范围已停止后，再移除该记录并重试。

Gateway 管理的运行时还会在每次已提交的变更后，把观测到的组合——受管理的 patch 行与组合包选择——连同它上次投影的修订号一起发布到部署的插件状态存储。存储返回新修订号，或在管理员在此期间保存了更新期望状态时返回冲突；此时管理器持有文件锁，将较新状态写入 profile。有 HMR 时，写入和重载在同一串行事务中执行。回执区分已覆盖、需重启和重载失败。激活失败时文件仍保留新状态。存储无法接受的发布保留已提交的文件，并在结果的 `warnings` 中报告同步待定；下次启动的投影会应用存储中的修订。

回写受管条目时保留手写的 YAML 表达式、别名和注释。受管条目的标识和开关字段使用普通标量。

同一运行时还会把完整观测清单——`listBundles` 与 `listPlugins` 的投影，含本地化标题、安装来源与 fiber 阶段——在启动稳定后、每次已提交的变更后、以及一轮 loader 条目状态变化（去抖为一次上报）后，上报到部署的清单存储。上报排在期望状态发布之后串行执行，失败降级为警告，存储中断不会阻塞管理；从未打开过管理器的空间同样上报。没有该提供方的独立 profile 不上报。

`restartNotice` 记录当前 Host 进程中最近一次明确要求重启的已提交变更，也涵盖清单未变的包替换。新进程从空记录开始。该提示只说明变更结果，无法据此判定后续故障的原因。

管理安装使用按请求隔离的流，具有有界进度缓冲和实时权限检查。重复的活动请求 id 会被拒绝。断连会取消安装并等待清理；客户端不得自动重放。普通 Host 事件订阅不会接收这些日志。

部署提供 `observeSelection` 时，插件管理器在配置锁内登记受管开关和组合包顺序。配置值与受管开关分行保存。安装和移除只核对组合变化，不保存包内容。并发保存时，应用较新的管理员组合前须核对目标修订，激活失败也会上报。写入前会再次核对权限，即使激活失败，也会在释放锁之前报告实际配置和结果。首次登记未获确认时不写文件。最终回执缺失时，操作结果会提示在下次启动前核对变更。运行中的条目仍由热加载机制管理。

<a id="version-compatibility-and-exemptions"></a>
### 版本兼容性与豁免

点名软件包的安装命令（`add`，或带 spec 的 `install`）会在 pnpm 运行前完成检查：本地路径直接读取其 `package.json`，registry spec 通过 pnpm 的 registry 查询得到该范围选中的版本及其声明的 peer。不兼容的 DSH peer 会在 pnpm 运行前使操作失败，因此不会下载任何内容、不会运行构建脚本；调用方随请求提交的构建批准在此检查之前记录，会保留下来。git 或 tarball spec 必须先抓取，因此在安装后才判定：此时操作会恢复 profile 清单与锁文件，并按恢复后的锁文件重新安装（profile 原本没有锁文件时，按恢复后的清单重新安装且不创建锁文件），同时报告该恢复是否成功；已获准构建脚本的副作用可能保留。本次运行未改动的依赖不会阻塞无关操作：它保持已安装状态，运行会输出点名它的警告，由 profile 启动拒绝加载。请求 `enabled: false` 的安装同样受检。启动检查独立执行；版本范围语义见 [App boot](../app-boot/README.zh.md#profiles)。版本豁免不授权依赖脚本。

豁免保存在 profile 自己的 `compatibility.json` 中（与 `package.json`、`cordis.patch.yml` 并列），将精确的 `package-name@version` 映射到精确 DSH 运行时版本列表。写豁免不改变依赖、组合包选择或 patch 层。插件升级和 DSH 升级都不继承授权。使用 `plugin_manager` 的 `list_version_exemptions` 获取运行时版本与已有授权，再通过 `set_version_exemption` 提交 `target`、`runtimeVersion` 和 `enabled`。授权还要求 `acceptRisk: true`；只能在警告用户不兼容插件可能导致崩溃或数据丢失，并获得用户对此版本组合的明确许可后传入。服务校验确认参数和版本，不核实对话历史。撤销可以移除历史运行时版本的授权。

授权在下一次组合时生效。在线 profile 会重新组合，被授权的插件会在当前会话中挂载，结果报告 `applied`；仅启动型 profile 在重启前保留当前条目并报告 `restart-required`。

CLI 提供 `dsh plugin --profile <profile> version-exemptions`、`allow-version <package@version> --dsh-version <runtime> --accept-risk` 和 `revoke-version <package@version> --dsh-version <runtime>`。授权会在保存前打印风险警告。兼容性拒绝带有 `incompatible-version` 错误码，以及每个被拒绝软件包的 `name`、`version`、`runtimeVersion` 和未满足的 `peers`；各界面自行呈现这份记录。Web 页面通过 locale 词典生成文案，CLI 拒绝时打印精确的 `allow-version` 命令。通过工具或 CLI 添加豁免后，重试原操作。

### 配置

安装策略检查依赖别名实际指向的包来源。插件配置更新接收 JSON 对象。Loader 表达式字段保留给手写装配文件。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `authorization` | `local` | `required` 要求部署授权提供者；Gateway 固定此模式并提供实时管理员检查。 |
| `pnpmCommand` | `pnpm` | pnpm 可执行文件名或路径，与 `dsh plugin` 命令一样通过 `PATH` 解析。 |
| `inspectTimeoutMs` | `20000` | 单次检查所做注册表查询的上限，单位毫秒。 |
| `githubConnectionTimeoutMs` | `5000` | 安装前 GitHub 仓库连接检查的时限，单位毫秒。 |
| `registry` | pnpm 自身配置 | 查询与安装首先询问的注册表，http(s) URL；缺省为 pnpm 自身配置指定的那个。 |
| `fallbackRegistries` | `['https://registry.npmmirror.com/']` | 前一个注册表不可达或没有该包副本时依次询问的注册表，http(s) URL；pnpm 自身的注册表只在它指向 npm 官方源或这里的某一个时才进入顺序。 |
| `outputBytes` | `16384` | 每次操作返回的 pnpm 诊断字节上限；完整输出保留在返回的日志路径中。 |
| `progressBufferBytes` | `1048576` | 单次安装流排队的 UTF-8 字节上限，包括事件包装。 |
| `lockWaitMs` | `120000` | 获取 profile 写锁的最长等待毫秒数。 |
| `idleTimeoutMs` | `600000` | service 包操作允许持续无捕获输出的最长毫秒数，达到即被管理器终止；继承描述符运行的 `dsh plugin` 不受此上界约束。 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

服务与 `dsh plugin` 共用 [operations.ts](src/operations.ts) 中的包管理操作。启动器提供当前 profile；[DSH HMR](../hmr/README.zh.md) 串行执行模块重载、文件监听和管理写入。每次刷新重新读取组合包选择与 patch 层，更新原有根 Include，并等待已移除插件释放资源及剩余 Loader 树稳定。CLI 与 service 操作共用 profile manifest 写锁，防止并发包操作和 manifest 写入。HMR 不获取该锁。pnpm 在 HMR 队列之外执行；安装在 pnpm 成功后选入组合包，删除则在执行 pnpm 前取消选入并完成卸载。service 运行若在 `idleTimeoutMs` 内没有任何捕获输出即被终止，与退出状态一并报告 `timedOut`，不论信号留下什么退出状态都归类为 `timeout`，且不再转问下一个注册表，因此单次操作占用 profile 锁的时长有上界；CLI 继承终端、不捕获输出，因此不受此上界约束，由操作者中断。运行以进程退出为完成点，随后只在一个有界的宽限窗口内排空管道，因此继承管道的孙进程无法让操作挂起。被终止的运行会停止整棵进程树并等待其消失，因为生命周期脚本的存活时间超过启动它的 pnpm 进程。每个操作把它启动的 pnpm 运行记录在 `.plugin-manager/run.json` 中，并在运行结束时删除该记录。持有者进程已退出的锁会被下一个写入方接管，但该进程的 pnpm 进程树可能仍在运行，因此发现记录的操作最多等待五秒让记录中的运行停止，否则不运行 pnpm，并以指明该进程与记录文件的诊断失败。仅依赖字段变化不会触发配置重载。

没有 HMR 时，安装新包、启用组合包以及成功移除，都会发布 profile 的运行时解析；有 HMR 时，每个操作都把发布交给 [HMR](../hmr/README.zh.md) 的重新组合，该重新组合在相关插件停止后移除被丢弃的映射。共享依赖在其规范化目录与作用域保持不变时可以转移到另一个组合包的声明下。没有 HMR 时，被取消选中的启动组合包仍在运行：只要存在这类不在已保存选择中的组合包，其后的包操作都保留整份当前解析表并报告 `restart-required`。其他新安装与非运行中组合包的移除在没有 HMR 时仍可发布；激活等待重启。经由固化链接后端解析的启动没有可重新发布的拦截层，这些操作会跳过发布。有 HMR 时，spec 指明已安装的包，`installBundle()` 在运行 pnpm 之前以 `already-installed` 拒绝：registry 包名、本地目录，或保存依赖时使用的 git 或 tarball spec。因此有 HMR 时无法在不能移除的包（例如携带插件管理的组合包）上覆盖安装。安装另一个版本是先移除再安装，所以旧版本的插件停止、其模块被逐出、其映射被移除后才安装新版本。要等 pnpm 运行后才知道包名的 git 或 tarball spec 仍可能覆盖安装已安装的包：没有 HMR 时报告 `restart-required`；有 HMR 时，重新组合会替换已加载文件发生变化的运行中插件。替换版本导入或启动失败时报告 `failed` 及激活诊断，该诊断给出导入错误；旧版本不再运行，此后每次操作都会再次导入它，因此其文件或依赖被修正后它即启动。未变化的导入失败在后续操作中作为警告报告；已变化的导入失败使后续操作失败。已安装的包现在解析到其他目录，或 DSH 安装提供的映射发生变化，导致运行时解析拒绝发布时，它停止并重新启动该发布将丢弃的行，组合保持不变，并报告带 `package-moved` 的 `restart-required`。停用或移除组合包时，会逐出因此被删除映射的那些包的模块。每个 `restart-required` 结果都带有 `restartReason`：`no-hmr`、`package-moved`，或只有重启后才能加载的已变化模块的 [HMR 待处理原因](../hmr/README.zh.md)，除非操作报告 `overridden`。重启回执的 `warnings` 可能包含未能按原映射恢复的条目。

结果包含最后尝试的阶段、目标、磁盘变化、应用状态和错误码。Web 词典呈现管理文案；pnpm 与 Loader 的诊断保持原样。无关的已有故障作为警告返回；新出现、配置变化后的故障，以及显式启用目标未激活，都会使操作失败。失败或被取消的安装会恢复 pnpm 运行前快照的 manifest 与 lockfile（[理由](../../../.agents/notes/implemented/architecture/2026-09-15-guided-plugin-installation.zh.md)）；失败的删除保留部分改动和诊断。安装按 request id 跟踪到调用结束，因此取消只针对一次运行，并且不取 profile 锁就能等待它结束。CLI 继承认证环境和终端描述符；service 使用清理后的环境并捕获输出。管理器直接读取文件和 Loader 状态，不维护第二份目标状态注册表。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [App boot](../app-boot/README.zh.md)——profile 配置层与启动策略。
- [Plugin inventory](../../host/plugin-inventory/README.zh.md)——当前 Loader 和预设状态。
- 插件管理页（ui-plugin-manager）：基于本服务的 Web 侧边栏页面。

<a id="model-experience"></a>
## 模型体验

### 管理工具

#### 模型看到什么

[`plugin_manager` 工具](../../../docs/tool-catalog.zh.md#deepseek-aidsh-plugin-manager) 列出插件条目和组合包，并执行影响整个 profile 的改动。结果包含保存状态变化、应用状态和包管理诊断。未直接应用的变更结果会增加 `nextStep`，这是一句根据应用状态、拒绝代码、包管理器失败类型或重启原因生成的说明，指出模型下一步做什么或告诉用户什么。管理操作不会向 Agent 注入消息。

#### Token 影响

装配工具消费者时提供工具声明；每次调用追加返回的清单或改动结果。

#### KV Cache 影响

工具结果追加到对话中。启停其他工具可能改变后续工具声明及其缓存复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- Web 一次批准显示出来的整组待决定包，没有逐包选择。
- 命令改动锁文件时，pnpm 按默认注册表校验锁文件中的每个 tarball URL。某个包从其他注册表安装后，使用默认注册表安装另一个包，或在重启后删除该包，可能以 `ERR_PNPM_TARBALL_URL_MISMATCH` 失败。
- 没有 HMR 时，替换包需要重启进程。在 Plugin Manager 之外重新链接仍处于安装状态的包，需要等待重启。
- 仅启动时加载的 profile 不能删除当前进程启动时使用的包；停止进程后使用 `dsh plugin`。
- 管理器不能关闭自身所需的管理组件、修改其他 profile 或编辑 agent 预设组合。
- 失败的删除可能留下部分依赖改动，失败或被取消的安装可能在 `node_modules` 或 pnpm 缓存中留下已下载文件。文件缺失的未启用依赖仍可删除。诊断日志保留在 profile 的 `.plugin-manager/logs` 目录中。
- 管理结果描述 Host 激活状态。浏览器同步失败在当前页面以横幅显示。
- Desktop 包管理操作仍由 Desktop shell 负责。

<a id="failure-behavior"></a>
### 失败行为

失败保留已完成步骤，并报告实际残留状态。没有有效组合包声明的 profile 依赖仍可见、可删除，但不能启用。

| 失败操作 | 处理方式 |
|---|---|
| 安装：pnpm 执行或组合包校验失败 | 恢复 pnpm 运行前快照的 `package.json` 与 `pnpm-lock.yaml`；pnpm 已下载的文件可能保留。报告安装失败。 |
| 启用：保存选择项或加载失败 | 保留已安装的依赖和已保存的选择项。报告启用失败，允许修正、停用或卸载。 |
| 卸载：任一步失败 | 停在失败步骤，保留已完成的改动和待重试删除的依赖，报告卸载失败。不重新启用组合包。 |
| 包操作成功后的解析发布失败 | 保留已完成的磁盘改动与之前的运行时表。以 `application: 'failed'` 报告发布诊断；pnpm 退出码为零不代表发布成功。 |

pnpm 执行和组合包校验成功即完成安装，后续发布或启用失败不撤销安装。卸载依次执行：从 `dsh.profile.bundles` 移除组合包、卸载运行时贡献、执行 `pnpm remove`，然后发布运行时解析（除非有无 HMR 仍在运行的被取消选中的启动组合包）。`pnpm remove` 使用本管理器在当前进程中最近一次安装该包时所用的注册表，因为 pnpm 按默认注册表校验锁文件中的 tarball URL；进程启动前安装的包使用安装时首先询问的注册表移除。任一步失败都不继续执行后续步骤；移除后的发布失败不会恢复已删除的包。一个既不在 profile 依赖中也不在安装中的选中名（例如已退休的组合包）同样可移除；其移除在取消选中后结束，不运行 pnpm。

卸载管理器会取消在途的仓库检查和仍在等待配置锁的写入。管理器等待正在执行的包变更结束，包括文件恢复和已提交期望状态的发布。

恢复只重写这两份快照文件；用户编写的 patch 配置、应用数据、诊断日志以及 pnpm 已下载的文件保持原样，没有 manifest 引用的包由下一次包操作清理。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
