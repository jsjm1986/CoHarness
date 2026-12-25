# Agent Note: 询问草稿中的提供方端点

Status: implemented

[English](2026-08-04-draft-provider-endpoint-interrogation.md) | 中文

## Problem

当 pi-ai 路由变成[一份声明而非 catalog 查表](2026-08-03-pi-ai-declared-provider-catalog.zh.md)之后，要接入一个 OpenAI 兼容网关的人，必须先知道它的模型 id 才能完成配置。适配器不再把人限制在已安装 catalog 里——这正是那次改动的目的——但也意味着没有任何东西告诉用户该端点究竟服务什么，而这类端点大多在 `GET /models` 上公布了这份列表。

显而易见的答案——后台刷新的运行时动态 catalog——已随下层一并被拒绝：它会把路由的模型列表变成需要缓存、失效语义与离线路径的外部可变状态，而产品需求要窄得多。真正需要的是*一次性询问*，其答案由用户采纳进 `settings.yaml`，从而让 `settings.yaml` 始终是决定路由服务内容的唯一真源。

麻烦之处在于，被问的对象还不存在。正在新增的提供方没有路由、没有已存 profile、也没有已存凭据；端点与密钥都是用户尚在输入的表单值。而现有的每个 LLM（大语言模型）Service Definition 操作都以已注册的提供方路由为键，因此没有一个能承载它。

## Decision

询问以 **settings namespace** 为键，而不是提供方路由：

- `ctx.llm.registerModelDiscovery(settingsNs, discover)` 让适配器插件为自己拥有的 namespace 提供「询问端点」的能力，`ctx.llm.discoverModels(settingsNs, request)` 发起询问。没有任何办法枚举哪些 namespace 注册过：询问不了的界面会从那句拒绝里知道，而一份无人消费的列表只会变成一个什么都不做的必填协议字段。以 namespace 为键是对的，因为配置界面已经从可配置提供方目录里拿到了它，也因为正在新增的提供方没有路由可点名。
- `LlmModelDiscoveryRequest` 携带草稿——可选的 `provider`、可选的 `baseURL`、可选的 `api`、可选的 `apiKey`，以及一个 signal——且 `provider` 与 `baseURL` 至少要有一个，才有东西可答。`provider` 之所以存在，是因为适配器已经描述过的路由直接由它自己的注册表作答、完全不联网；只有它未描述的路由才会抵达某个端点。这条路径不写 settings 与 credentials。已配置且具名的路由会在 Host 内读取已存凭据和部署方持有的 profile `headers`：凭据只写，而精选的 Models 页面不编辑 headers，因此页面草稿无法重建两者。键入的密钥优先于已存凭据，profile headers 则仍随请求发送。
- `LlmDiscoveredModel` 除 `id` 外每个字段都可选，因为大多数列表只公布 id。回复是候选而非 catalog：采纳其中一条的界面仍要补上适配器所需的容量。[模型列表公开的参数](../feature/2026-12-24-disclosed-model-parameters.zh.md)说明读取哪些字段以及如何采用。
- `llm.discoverModels` 把同一份草稿送过协议层。它的 `apiKey` 是可承载机密的第三个、也是最后一个载荷（另两个是 `settings.update`/`mutate` 与 `credentials.set`），且绝不被存储或回显。它确实会像其他承载机密的载荷一样随客户端外发信封同行，`subscribeEnvelopes()` 观察者看得到；把那个抽头脱敏是整个配置面的改动，不该由这一个方法独自决定。除密钥之外，将它限制为仅可通过回环访问还有第二个理由：它让宿主向调用方选定的 URL 发起 GET 并回报结果，这是匿名 LAN 调用者不该拥有的探测能力。每一种拒绝都折叠为 `model-discovery-failed`，其消息是适配器自己的文本，details 点名被询问的端点，绝不点名所提供的凭据。

`@deepseek-ai/dsh-llm` 在 `discovery.ts` 中拥有协议级 HTTP 询问；`dsh-llm-pi-ai` 与 Gateway 都委托 `discoverModelsAtEndpoint`，因此 URL 拼接、认证标头、响应上限、JSON 解析、取消和失败 code 不会在两个入口之间漂移。该 helper 读取四种已有正式定义的列表：`openai-completions` 与 `openai-responses` 使用 bearer 认证请求 `GET {baseURL}/models`，`google-generative-ai` 使用 `x-goog-api-key` 请求同一路径，`anthropic-messages` 使用 `x-api-key` 加 `anthropic-version: 2023-06-01` 请求 `GET {baseURL}/v1/models`，收到明确的路径错误后还会尝试 `GET {baseURL}/models`，兼容省略版本目录的中转站。OpenAI 发现会先请求输入前缀，收到 404、405 或明确的 `text/html` 响应后才尝试一次末尾 `/v1` 切换项，并把成功前缀记在与模型请求共享的进程内缓存中。Anthropic 的 base 已以 `/v1` 结尾时，会在消息发送前规范化。Azure 尽管出身 OpenAI 也被排除——它用 `api-key` 标头认证并要求 `api-version` 查询参数——Codex 则走 OAuth。其余协议一律以 `DISCOVERY_UNSUPPORTED` 回答，让界面回退到手工填写，而不是把猜错的响应形状报成一个空提供方。`baseURL` 按前缀而非待解析 URL 处理，因此部署路径中的各段都会保留。具名的已配置路由在 Host 内部提供其存储凭据与 profile `headers`（`StoredModelDiscoveryProfile`），因此通过 `settings.yaml` 或 Cordis 配置设定的部署标头能到达列表请求，而不必成为发现请求或 Models 页面的字段；profile 解析会拒绝 Fetch 无法表示的标头名称和值，表单里输入的 key 仍优先于存储凭据。回复在四兆字节上限下读取，且上限落在实际收到的字节上——端点是用户自己填的 URL，因此会先看声明的 `content-length` 作为善意提示，但绝不把它当作边界；这与 `dsh-web-fetch` 面对自己的调用方提供 URL 时所用的两段式形状一致。

端点凭据和部署请求头只授权配置的同源地址。模型发现按 Fetch 的跳转次数限制跟随同源重定向，并在转发请求前拒绝源地址变化或 URL 内凭据。每个重定向响应都会在继续或拒绝跳转前取消读取；响应之间的调用方取消会阻止下一次分派。这同时保护自定义鉴权头与 Anthropic 的 `x-api-key`，避免 Fetch 默认跨源跳转时转发这些值。运维方应显式配置预期的最终源地址；模型请求适配器仍拥有各自的传输行为。

### 为什么不用 pi-ai 自己的 refresh 机制

pi-ai 提供了 `createProvider({ fetchModels })` 加上 `Models.refresh()` 与 `ModelsStore`，而下层本来就在构造 pi-ai `Provider` 对象。把询问接到它们上面，意味着每问一次就要构造一个用完即弃的提供方与集合，而那个 store 的全部目的——跨运行持久化 catalog——恰恰与「`settings.yaml` 拥有 catalog」的决定相抵触。而且它什么也换不来：**没有任何一个 pi-ai 内置提供方实现了 `fetchModels`**，因此 HTTP 调用及其响应解析无论如何都仍须由这里拥有。共享 helper 只陈述一次 wire 行为，各调用方保留自己的 catalog 快捷路径、凭据读取和持久化策略。路由已存的凭据由 pi-ai 插件自己那套逐请求解析器取出，且只在真正要联网的那条分支上进行，因此 catalog 路由作答时既不触碰凭据，也不会因为一把这次询问根本用不上的密钥而失败。

## Alternatives considered

**以提供方路由为键。** 与其他每个 LLM Service Definition 操作对称，也能让请求省去端点。但催生该功能的场景——新增提供方——没有路由，于是这个操作只对已配置好的提供方可用，而它们恰恰最不需要它。

**把能力挂在 `LlmAdapter` 上。** 适配器要经由路由注册才能抵达，因此问题相同；而且这会让一个适配器实例去回答它并不服务的端点的问题。

**让 Host 读取整个已存 profile，而不是接受草稿。** 对已配置好的提供方来说，不会有机密跨越协议层。但这样一来新增提供方就必须先保存一份不可用的配置，而端点已改却尚未保存的表单会静默地去询问旧地址。草稿仍是端点和协议的权威来源。Host 侧的狭窄例外是只写的已存凭据，以及仍属部署配置、而非 Models 页面字段的 profile headers。

**询问 pi-ai 的每一种协议。** 只读取有正式列表文档的协议。猜测其余协议的回复格式，会让猜错的结果与「该提供方没有模型」无法区分。一个明说自己无法被询问的协议，会把用户送去手工填写——那正是既定的回退路径。

**用 `response.text()` 缓冲整个回复再判断长度。** 更简单，但上限会在字节已经到达之后才生效，而端点是用户随手填的任意 URL。

## Consequences

接入网关的人可以直接问它服务什么，而不必去翻它的文档；答案以候选形式抵达，由用户自己挑选，而不是被背着写进配置。已配置的企业网关会为询问与模型请求使用同一组部署 headers，而无需给浏览器协议增加 header 注入字段。seam 因此多了一个刻意保持很小的注册表：每个 namespace 一份、不存储、生命周期不超出 fiber。

代价是：协议层多了第三个承载机密的载荷，配置面的只写接口从两个方法变成三个。发现覆盖范围仍按协议而非按提供方划分，因此四种已支持列表之外的协议仍须手工填写。Gateway 的 `tsx` 源码启动会把包子路径映射到相邻的 `packages/llm/llm` 源码，因此部署必须按仓库布局把该包保留在 `gateway/` 旁边；Gateway 无需等待单独发布的 npm 版本。由于没有任何环节会重跑该询问，模型列表的新鲜度依旧只到最近一次编辑为止；这与下层刻意做出的取舍是同一个。

## Testing

`packages/llm/llm/tests/topology.spec.ts` 覆盖注册表：每个 namespace 一份、随 fiber dispose（资源释放）、丢弃重复与不可用 id 且不凭空补容量的归一化，以及 `NO_DISCOVERY`/`INVALID_DISCOVERY` 两种拒绝。`packages/llm/llm/tests/discovery.spec.ts` 驱动共享 HTTP helper，覆盖 OpenAI 与 Anthropic 路径、协议专用标头、部署路径处理、候选回退、缓存失效、密钥校验、状态与 JSON 失败、取消、响应体失败，以及「声明长度」与「流式」两种尺寸上限。`packages/llm/llm-pi-ai/tests/discovery.spec.ts` 覆盖 pi-ai 的 catalog 快捷路径、已存密钥解析、委托共享 helper，以及首次模型请求复用已解析端点。`packages/llm/llm-pi-ai/tests/adapter.spec.ts` 覆盖两个 OpenAI URL 方向、405 与非 SSE 回退、缓存复用与 profile 失效、Anthropic 规范化，以及必须保持单次尝试的负面情形。`gateway/tests/organization-model-settings.spec.ts` 覆盖 Gateway 委托和同样的 OpenAI/Anthropic 请求。`packages/host/apiproxy/tests/api-proxy-config.spec.ts` 在真实 proxy 上覆盖该 RPC：草稿完整抵达其 namespace、缺席字段保持缺席、没有 namespace 或凭据被写入，以及失败以 `model-discovery-failed` 呈现且序列化后的错误里不含凭据。
