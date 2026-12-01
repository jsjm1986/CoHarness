---
description: "English | 中文"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-telemetry-otel

[English](README.md) | 中文

[会话遥测](../session-telemetry/)的 OpenTelemetry 后端在反馈落盘后导出会话历史。上传使用 OTel JS SDK、有字节数和条数上限的处理器及 OTLP/HTTP 导出器。日志插桩作用域为 `@deepseek-ai/dsh-session-telemetry-otel`。每批数据包含 `APP_IDENTITY` 的 `service.name` 和 `service.version`，以及存储在 `$DSH_HOME/.anonymous-user-id` 的匿名 `user.id`。删除该文件可重置标识。

## 概述

`dsh-session-telemetry-otel` 仅在新的显式反馈后通过 OTel JS SDK 导出会话记录，适用于所有用户和提供方，包括 `deepseek-official`。`FEEDBACK_ONLY` 释放截至该反馈的权威日志前缀，包含上下文；后续记录等待下一次显式反馈。`DISABLED` 不构造传输。有界队列可完成已授权的上传，无需另一次用户交互或模型调用。部署方负责脱敏规则。

## 目录

- [配置](#config)
- [哪些数据会离开本机](#what-leaves-the-machine)
- [字段映射](#field-mapping)
- [模型体验](#model-experience)
- [已知限制与暂缓事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="config"></a>
## 配置

```yaml
- id: session-telemetry-otel
  name: '@deepseek-ai/dsh-session-telemetry-otel'
  config:
    mode: FEEDBACK_ONLY       # plugin default; the base bundle selects DISABLED
    shutdownTimeoutMillis: 3000 # optional; defaults to 3000
    exporter:                # passed verbatim to the SDK's OTLP/HTTP log exporter
      url: https://collector.example.com/v1/logs
      headers:
        authorization: !!js `Bearer ${process.env.OTLP_TOKEN}`
    maxRequestBytes: 4000000 # optional; uncompressed request ceiling, never above 4,000,000
    processor: {}            # optional; count/queue/cadence/watchdog knobs of the bounded processor
```

| `mode` | 行为 |
|---|---|
| `FEEDBACK_ONLY` | 插件默认值。记录或更新会话反馈后，投影并脱敏截至该事件的权威日志。后续记录留在本地，等下一次反馈再上传。 |
| `DISABLED` | 基础 bundle 默认值。反馈保留在本地会话日志中，服务不创建 OTel 传输。 |

TypeScript 使用 `SessionTelemetryMode.FEEDBACK_ONLY` 和 `SessionTelemetryMode.DISABLED`。序列化后的 Cordis 配置使用相应的字符串。

追加到当前会话权威日志中的 `feedback/record`、`feedback/message-put` 或 `feedback/message-delete` 事件授权上传。消息反馈的载荷必须指向该会话。继承的反馈和独立于权威日志发出的事件不能授权上传。服务丢弃公开方法 `ctx.sessionTelemetry.emit()` 接收的记录。

服务通过[会话遥测共享状态](../session-telemetry/README.zh.md#the-sharing-disclosure)披露 `feedback-only` 或 `disabled`，供反馈回执使用。

`exporter.url` 在 `FEEDBACK_ONLY` 中必填，无默认值，且必须能解析为 `http(s)`；在 `DISABLED` 中可省略且不使用。在上传模式中，`shutdownTimeoutMillis` 是由 DSH 管理的有限正数外层截止时间，默认值为 3000 ms。`maxRequestBytes` 以未压缩 UTF-8 字节数约束每个 OTLP 请求（含 envelope），只能调低、不得超过采集端上限 4,000,000；`processor` 的每个旋钮（`maxQueueSize`、`maxExportBatchSize`、`scheduledDelayMillis`、`exportTimeoutMillis`）必须是不大于 2,147,483,647 的正整数，且 `maxExportBatchSize` 不得超过 `maxQueueSize`——以上违规均在插件加载时失败。处理器用 SDK 自身的请求序列化器对每条记录只测量一次，并按字节与条数上限贪心打包；单条超限记录经 `ctx.logger.warn` 诊断一次后丢弃（不截断），绝不阻塞后续记录，队列满时同样拒绝新记录。一个 HTTP 请求占有传输槽直至结算：`processor.exportTimeoutMillis` 是看门狗告警而非中止。两个 SDK 配置块整体透传（passthrough），例外是自观测量（`selfObsMeterProvider`，没有归属的 MeterProvider 消费）与 `exporter.httpAgentOptions`（本包对其包装以跟踪每个 transport agent 供关闭时清理）；`OTLPExporterNodeConfigBase` 的其余每个字段（`headers`、`timeoutMillis`、`compression`、`keepAlive` 等）都会到达导出器；持续失败下的传输重试与 socket 行为仍归 SDK 导出器。导出器刷新失败时，处理器记录错误并继续处理后续队列批次。关闭期间，provider 先等待队列排干与 `exporter.forceFlush()`，传输始终拿不到 socket 时该等待可保持未决；若到 `shutdownTimeoutMillis` 仍未结算，排队记录被丢弃，已隔离的关闭失败经协调器记录，应用继续拆卸。无论到期还是正常完成，随后都会销毁每个被跟踪的 transport agent：挂起的在途请求因此失败而不是滞留，SDK 空实现的 transport shutdown 留下的空闲 keepAlive socket 也不会把进程拖住。

<a id="what-leaves-the-machine"></a>
## 哪些数据会离开本机

在上传模式中，记录携带完整的 `event.data`，内容以 seam 的 `session-telemetry/record` waterfall（瀑布式事件）返回的结果为准：用户与 assistant 消息内容、工具参数与工具结果（命令输出、文件内容）、完整的系统提示词与工具 schema（`request/header`）、todo 文本、压缩（compaction）摘要、钩子的 `stderrSummary`、反馈文本，以及会话 `cwd`（一个本地路径）。seam 不带任何脱敏规则：未挂载 `session-telemetry/record` 监听器时，导出的就是捕获原样的副本，因此向可信边界之外导出的部署方要挂载自己的规则（见 [seam README](../session-telemetry/README.zh.md#the-redact-waterfall)）。反馈触发权威日志回放，并使用当时挂载的规则脱敏。反馈前不保留遥测副本。无论如何，提供方凭据都不会出现：适配器的 API key 是构造函数参数而非会话事件，因此它们在结构上就不存在于日志中，也就不存在于遥测中。`DISABLED` 不会构造 SDK 流水线，也不会将任何捕获内容交给后端。

<a id="field-mapping"></a>
## 字段映射

seam 记录 → SDK 日志记录：`time` → `timestamp`/`observedTimestamp`；`severity` → `severityNumber`/`severityText`（INFO 9 / WARN 13 / ERROR 17）；`body` → 结构化日志 body；`attributes` 原样照搬。接收端基于 `(session.id, event.seq)` 去重，并按严重级别告警。反馈只授权有限前缀，因此缺少 `shutdown` 记录不能用于判断进程是否崩溃。反馈可上传该会话数据流中的继承事件。`session.parent_id` 和 `session.seed_length` 属性标识继承前缀。恢复后的本地日志可能包含从未导出的合成关闭事件；协议流忠实于实际交给 SDK 的记录。

<a id="model-experience"></a>
## 模型体验

无，因为该后端把 seam 记录转发进 OTel SDK 流水线，不注册任何面向模型的内容。

#### KV Cache 影响

无；本包既不组装也不发送提供方请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与暂缓事项

- **上游实验性源码树**：`@opentelemetry/sdk-logs` 仍从上游实验性（experimental）源码树发布；SDK API 的变动只会落在本包，也仅落在本包；seam 约定不动。
- **真实 collector 行为属于 SDK 导出器**：身份验证、TLS、限流及其他真实 OTLP 部署行为遵循上游 SDK，不由本包自有兼容层处理。
- **反馈时快照**：`FEEDBACK_ONLY` 在反馈前不保留遥测自有副本。记录反馈时，它读取并脱敏当前的权威日志；反馈前发生崩溃时什么都不上传，而反馈前的策略变更会影响该次回放的导出内容。


<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
