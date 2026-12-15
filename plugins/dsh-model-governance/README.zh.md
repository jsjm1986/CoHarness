# dsh-model-governance

[English](README.md) | 中文

树外的每实例策略插件。它读取网关生成的 `model-governance.json`，发布 `ctx.modelAccess` 与 `ctx.modelProviderConfig`，把 Gateway 提供的组织凭据注册为只读层，在适配器派发前强制检查每次 `llm/stream` 调用，并先将用量提交到崩溃安全的本地 outbox，再上报到 Bearer 鉴权的回环网关 intake。运行中的实例会监视策略文件的父目录，因此 Gateway 原子替换策略后无需重启实例即可生效。启动时策略缺失或格式错误会令插件激活失败；运行中替换为无效文件时会进入 fail-closed 状态，直到下一份有效策略到达。

该 bundle 会为 Gateway 启动的每个个人和项目实例挂载 `dsh-gateway-runtime`。它的 peer 服务包由宿主安装提供，因此插件与挂载的运行时共享同一份 Cordis 实例。

策略与用量记录不包含 API Key、提示词或回复内容。组织凭据在 Gateway 数据库中保持加密，只在适配器解析其引用时通过已鉴权的回环运行时 API 传递。凭据来源用于区分公司与个人成本。受管模型请求使用实际发起 Agent 的执行权威，或已授权 Auto review 提供的不可变见证。已捕获执行的回调若没有显式 Session 或当前发起 Agent，就按它仍存活的 Agent 获取当前授权。outbox 记录一位主要发起人和 `executionInputIds`。即使请求包含多位参与人也只产生一笔账单。没有存活 Agent 的冷启动辅助请求明确保持未归属。受管权威缺失、捕获的 Agent 已退出或 Auto 归因不完整时，在适配器派发前拒绝请求。

每个已准入执行流在模型准备、容量等待与物理请求期间保留原执行权威、执行 Agent 和计费见证。替换后的权威不能批准该流，即使返回相同字段也不行。实时授权必须保留原计费输入集合与主要发起人。模型检查在异步守卫完成后确认签发方，不增加授权查询或模型许可。请求检查和文件监听共用同一个按序刷新的策略发布流程。观察到可选权威就会在本插件生命周期内建立受管行为，并在提供方移除后继续保留。

Runtime 基础设施请求只将显式 Session 用作跟踪。调用方未提供 `executionIdentity` 时，治理不会从当前 initiator、存活 Agent 或复制消息的 participant 推断发起人、计费见证或 Session。显式计费证明保留现有检查。Runtime 准入、必需服务生命周期和模型策略仍适用；普通执行保留 initiator/Session 冲突检查。参见[基础设施活动决策](../../.agents/notes/implemented/bug-fix/2026-11-01-infrastructure-model-activity.zh.md)。

PostgreSQL intake 核验见证、Session、Runtime 与主要发起人的历史关系。项目记录保留项目计费归属及一位活动发起人。个人记录以账户所有者计费。带证明的记录保留其归因。无证明的旧记录可去除无法核验的活动归因后重试一次。数据或归因无效时返回 HTTP 400。最终仍被拒绝的原文件以原子方式移入 `model-governance-outbox/rejected/`，供核查，后续记录继续投递。管理员可更正报告并用原事件 ID 放回队列。数据库及内容卷不可用时返回 HTTP 503。传输、鉴权、限流和服务端故障结束本轮投递，并保留原始排队记录。intake 按事件去重，防止重复扣费。

个人 settings 成功提交后，还会为 Provider/model 的新增、修改和删除生成 `model-registration` 记录。插件挂载时会为 user settings 层中已经存在的身份生成确定性基线记录，重启重放时按事件 ID 幂等。记录只包含路由身份、动作、作用域和时间戳，绝不包含凭据引用值、profile 内容、标头、提示词或回复。它们与用量记录共用 outbox 和 intake 令牌，但 Gateway 存储和管理员查询会把登记历史与调用用量分开。项目运行时不会产生个人登记记录。每次变更提交都会分配新事件 ID，重试沿用原 ID。列举或移除发件箱条目失败时，后台作业发出警告，留待下次处理。

受管 SDK 子请求通过 `llm/delegated-stream` 复用本地调用的实时授权、执行归属和用量 outbox。全局监听器覆盖按会话隔离的 LLM 服务。父级拥有计费身份，子级保留精确输入日志和传输。

请求上下文在迭代器取值与关闭期间保持隔离。治理从首次读取开始跟踪已接纳的请求，直到迭代器结束。卸载时会取消请求并关闭仍活跃的迭代器。治理等待最终用量写入后，再释放请求上下文并关闭 outbox。未收到接收回执的记录保留在磁盘待重试。参见[执行归属决策](../../.agents/notes/implemented/bug-fix/2026-11-01-model-request-execution.zh.md)。

## 组织 Provider 与凭据

策略中的 `providers` 数组是供 LLM 适配器消费的不可变、已启用组织 Provider 快照。组织路由 id 使用保留的 `org-*` 命名空间，绝不进入可编辑的用户设置。Gateway 管理页面直接复用完整的 Models 设置插件，因此管理员会通过与个人 Provider 相同的编辑器配置协议、端点、API Key、模型列表与模型发现，再配置角色、用户和项目默认规则或单路由例外。每份 profile 经组织 facade 持久化后投影进快照；治理页面不维护第二套删减版 Provider 表单。Gateway facade 与运行时加载器会在持久化或发布前校验同一组受管 pi-ai 字段：`compat` 只包含 `thinkingFormat` 与 `supportsReasoningEffort`，非空 compat 只适用于 `openai-completions`，推理映射与 thinking budget 只能使用受支持档位，重试策略采用有界退避，流空闲定时器也必须落在 Node 定时器范围内。发布器会克隆并递归冻结完整 profile，因此适配器 Consumer 无法改写活动快照中的标头、推理映射、重试配置、输入模态或模型条目。

受管 Provider 的凭据引用为部署保留，个人 pi-ai 设置拒绝此类引用。凭据层只为匹配的受管 Provider 路由和服务地址解析当前引用。Gateway 在同一查询中复核运行时权限与当前记录的路由和地址。凭据描述返回可用状态。适配器在各次调度中解析密钥。

组织路由必须显式列出模型。`modelOverrides` 只适用于 catalog 路由，因此不会出现在组织编辑器中；非空值会同时被 Gateway settings facade 和运行时策略加载器拒绝。

个人运行时组合已授权组织路由与用户声明的个人 BYOK 路由。项目运行时设置 `userDeclaredAllowed: false`；其模型权限来自项目默认规则和单路由例外，因此同一项目运行时的所有成员看到相同的组织模型集合。

## 授权判定顺序

对每个 `(provider, model)` 路由，插件按以下顺序判定：

1. **策略文件不可用**（运行中损坏）→ 拒绝 `POLICY_UNAVAILABLE`。
2. **路由在治理目录中** → 按目录条目的 `allowed` 决定（目录 deny 不可被 user 层声明覆盖）。
3. **路由不在目录且 `userDeclaredAllowed` 为 `true`** → settings 用户层声明的 Provider 可以使用个人 BYOK。每次调度都需要实际使用来自个人凭据文件或个人工作区环境的密钥。
4. **回退到 `defaultAllowed`**（网关现在对每个角色都写 `false`）。

禁止的路由在 provider 派发前以 `MODEL_FORBIDDEN` 结束 stream。`userDeclaredAllowed` 由网关写入：个人运行时为 `true`，项目共享运行时为 `false`。

## 用户声明 provider 的发现

插件跟踪实例 settings 文档中 user 层声明的 provider 路由。集合在每次 `llm/adapters-updated` 和 `settings/document-updated` 事件时通过 `ctx.llm.listConfigurableProviders()` 和 `ctx.settings.describe()` 刷新，因此用户在设置 UI 中添加 provider 后无需重启即可生效。

## 模型体验

被禁止的路由在 provider 派发前以 `MODEL_FORBIDDEN` 结束 stream。发起 Agent 身份与显式 `sessionId` 不一致时以 `MODEL_ATTRIBUTION_CONFLICT` 结束。执行归因缺失或被拒绝时以 `MODEL_EXECUTION_IDENTITY_FAILED` 结束。插件不添加任何提示词内容。

#### KV Cache 影响

无直接影响。

## 运行中策略重载

Gateway 将完整策略写入临时文件后重命名到目标位置。插件监听父目录，在替换授权前添加新 Provider 路由，在授权更新后移除退役路由，并从同一份有效文档更新用量上报地址。请求入口检查、`llm/pre-dispatch` 检查和监听器通过同一队列异步读取并发布策略。读取期间到达的调用共享下一次读取。取消请求只结束该调用方的等待。字节相同时复用校验结果。一次刷新使用同一文档发布访问规则、Provider 配置和用量上报地址。最终检查在资源等待后，重新验证路由访问及实际执行权限，同时保留已准备的 Provider 代次。派发开始后，策略更新不会替换其传输。被拒绝的排队调用只产生一条拒绝用量记录。实时文档缺失或格式错误时拒绝新的模型请求，并保留最后有效的用量上报地址，直到发布有效文档。

策略所有者在销毁等待 watcher 和 outbox 前即转为不可用。核心模型派发跨中间件与准入等待保留所有者身份，拒绝撤下或替换。Gateway runtime 的根生命周期要求也会在提供方缺失时拒绝新调用。

## 开发

运行该插件的 `typecheck` 或 `build` 前先构建工作区声明。Gateway 将 Git 跟踪的 `lib` 文件复制到 Runtime 配置档案。编辑插件后，从仓库根目录运行 `npm run build --prefix plugins/dsh-model-governance` 更新这些文件。

## 已知局限与延后工作

- **额度只提示**——80%/100% 阈值提醒不会拒绝原本已授权的调用。
