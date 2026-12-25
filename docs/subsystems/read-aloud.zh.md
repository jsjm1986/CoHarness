# 语音朗读

[English](read-aloud.md) | 中文

[可选 Web 组合包](../../packages/experimental/read-aloud-bundle/README.zh.md)每次朗读一条已完成的助手回复。云端朗读默认关闭，需要单独的部署开关、Host 凭据和每次播放前的用户确认。[听写](voice-input.zh.md)授权不适用于朗读。

## 语音合成服务

[合成服务注册表](../../packages/experimental/text-to-speech/README.zh.md)将每次请求绑定到选定的服务和音色。[DeepSeek 合成服务](../../packages/experimental/text-to-speech-deepseek/README.zh.md)接受 API 密钥引用和 HTTPS 地址。每次发送一段文字，返回 24 kHz、16 位有符号单声道 PCM 音频。缺少凭据时界面隐藏朗读按钮。

## 授权与播放

[浏览器操作](../../packages/experimental/client-ui-read-aloud/README.zh.md)在请求用户确认前显示接收方。[Host](../../packages/experimental/read-aloud/README.zh.md)检查会话访问权，向该参与者签发限定服务、会话和消息的临时授权。授权只在确认连接存续期间有效。停止朗读、离开会话、断开连接、失去访问权、更换凭据或卸载服务均会终止操作。已经提交的段落仍可能产生费用。

Host 先将活跃会话写入存储，再读取已完成的助手消息。它提取可见文字、移除 Markdown 标记并跳过代码块。Client 接收分段范围和音色。Host 逐段核对已存回复的范围，每份授权允许各段提交一次。默认每段约 30 秒，剩余缓冲音频不足 15 秒时 Client 可以请求下一段。

## 音色与试听

音色保存在 `text-to-speech` 用户设置中。每次试听单独确认后，Client 打开 `authorizeSample()` 流。该流的一次性授权只允许按所选音色和语言朗读 Host 的预设示例句。Client 不能自定义示例文本。录音、合成音频和授权均不写入会话日志。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxreadaloud--readaloudcontroller"></a>

### `ctx.readAloud` — `ReadAloudController`

Read-aloud calls never activate, read from, or submit to an Agent, and append no Session event.

```ts cordis-catalog
/**
 * Follow whether a reading can start and which voices exist, so the Client offers the action only while it can and
 * shows the saved voice.
 * @param signal - Client observation lifetime.
 * @returns the current status, then each change of it.
 */
@Remote({ mode: 'stream' }) async *follow(signal: AbortSignal): AsyncIterable<ReadAloudStatus>

/**
 * Save the voice that readings started afterwards use.
 * @param selection - one of the voices `follow()` reports.
 */
@Remote async configure(selection: VoiceSelection): Promise<void>

/**
 * Confirm the cloud destination for exactly one finalized reply.
 * @param request - explicit approval for this Session and message.
 * @param signal - playback and Client connection lifetime.
 * @returns capability allowing each segment once until this stream ends.
 */
@Remote({ mode: 'stream', resources: { session: request => request.sessionId } }) async *authorize(request: ReadingApproval, signal: AbortSignal): AsyncIterable<VoiceGrant>

/**
 * Locate one finalized assistant message and cut its readable text into segments.
 * @param target - Session and message to read.
 * @param signal - Client cancellation.
 * @returns the message's log position, its segments, the voice, and the pacing and audio facts; no text leaves the Host.
 */
@Remote({ resources: { session: target => target.sessionId } }) async plan(target: ReadingTarget, signal: AbortSignal): Promise<ReadingPlan>

/**
 * Synthesize one planned segment in the plan's voice. The range must be a segment of the message under the current
 * configuration, so a Client cannot have other text spoken.
 * @param request - message position, one segment of its plan, and the plan's voice.
 * @param signal - Client cancellation; it ends the provider request.
 * @returns frames of whole PCM samples in playback order.
 */
@Remote({ mode: 'stream', resources: { session: request => request.sessionId } }) async *synthesize(request: SegmentRequest, signal: AbortSignal): AsyncIterable<AudioFrame>

/**
 * Speak the Host's sample sentence in one voice, so a listener can choose between voices.
 * @param request - voice to hear and the language of the sentence.
 * @param signal - Client cancellation; it ends the provider request.
 * @returns frames of whole PCM samples in playback order, at `SynthesisFacts.sampleRate`.
 */
@Remote({ mode: 'stream' }) async *sample(request: SampleRequest, signal: AbortSignal): AsyncIterable<AudioFrame>

/**
 * Confirm a single Host-owned example independently of any Session or reply.
 * @param request - destination, voice and language of the example.
 * @param signal - approving Client and playback lifetime.
 * @returns single-use capability for this example until the stream ends.
 */
@Remote({ mode: 'stream' }) async *authorizeSample(request: SampleApproval, signal: AbortSignal): AsyncIterable<VoiceGrant>
```

Types: [VoiceGrant](voice-input.zh.md)

Source: [`packages/experimental/read-aloud/src/index.ts`](../../packages/experimental/read-aloud/src/index.ts)

<a id="ctxtexttospeech--texttospeech"></a>

### `ctx.textToSpeech` — `TextToSpeech`

Registry shared by all synthesis consumers in one Host composition.

```ts cordis-catalog
/**
 * Tie a pending approval to this exact registration, including withdrawal and replacement under the same id.
 * @param id - selected provider.
 * @returns signal aborted when its registration ends.
 */
providerLifetime(id: SynthesisProviderId): AbortSignal

/**
 * Register one synthesizer; a duplicate id fails without replacing the original.
 * @param provider - synthesizer owned by the contributing fiber.
 * @returns idempotent disposer which rejects later pulls, cancels, and joins provider calls in flight.
 */
register(provider: SynthesisProvider): () => Promise<void>

/**
 * Read provider availability, the configured selection, and the voice preference together.
 * @returns one detached complete observation.
 */
snapshot(): SynthesisSnapshot

/**
 * Persist the voice preference into the text-to-speech user settings. The configured provider must be registered and
 * offer the voice.
 * @param patch - voice that later syntheses use when they name none.
 * @returns after the settings write and the live update it applies.
 */
async configure(patch: SynthesisSelectionPatch): Promise<void>

/**
 * Observe complete snapshots; an observer that falls behind receives only the latest one.
 * @param caller - observer lifetime.
 * @returns an initial snapshot followed by one per change, ending when the observer or the service stops.
 */
async *follow(caller: AbortSignal): AsyncIterable<SynthesisSnapshot>

/**
 * Apply the configured provider and the voice preference, and capture both. A missing provider, a text over the
 * provider's limit, and a named voice the provider does not offer fail explicitly.
 * @param request - complete text to speak and optionally its voice.
 * @returns provider-pinned input for synthesize().
 */
resolve(request: SynthesisRequest): SynthesisSpec

/**
 * Speak through exactly the resolved provider; no fallback sends text elsewhere. A stream nobody pulls holds no
 * provider call: withdrawal aborts the provider's signal and joins only calls in flight.
 * @param spec - resolved input; a withdrawn or replaced registration is rejected.
 * @param signal - caller cancellation.
 * @returns the provider's audio; pulls after cancellation or withdrawal reject.
 */
synthesize(spec: SynthesisSpec, signal: AbortSignal): AsyncIterable<Uint8Array>
```

Source: [`packages/experimental/text-to-speech/src/index.ts`](../../packages/experimental/text-to-speech/src/index.ts)
<!-- END GENERATED cordis-surface -->
