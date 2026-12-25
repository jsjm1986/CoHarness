# Read aloud

English | [中文](read-aloud.zh.md)

The [optional Web bundle](../../packages/experimental/read-aloud-bundle/README.md) reads one finalized assistant reply. Cloud synthesis is off by default. It requires its own deployment switch, Host credential and confirmation for each playback. [Dictation](voice-input.md) cannot authorize it.

## Synthesis providers

The [synthesis registry](../../packages/experimental/text-to-speech/README.md) binds each request to the selected provider and voice. The [DeepSeek provider](../../packages/experimental/text-to-speech-deepseek/README.md) accepts an API key reference and an HTTPS endpoint. It sends one segment at a time and returns 24 kHz signed 16-bit mono PCM. A missing credential hides the control.

## Approval and playback

The [browser action](../../packages/experimental/client-ui-read-aloud/README.md) names the destination before asking the user to confirm. The [Host](../../packages/experimental/read-aloud/README.md) authorizes Session access and issues a temporary grant for that participant, provider, Session and message. A live approval stream owns the grant. Stopping, leaving the Session, disconnecting, losing access, changing credentials or withdrawing the provider ends the operation. Already submitted segments can still incur charges.

The Host reads the finalized assistant message from storage after flushing any live Session. It extracts visible text, strips Markdown and skips code blocks. The Client receives the segment ranges and voice. The Host checks each range against the stored reply and consumes it once per approval. A segment targets 30 seconds. Once 15 seconds of buffered audio remain, the Client may request the next one.

## Voices and samples

The voice preference uses the `text-to-speech` user settings. A separate confirmation opens a live `authorizeSample()` stream. Its grant allows one fixed Host sentence for the chosen voice and language. The Client cannot supply the sample text. No recording, speech output or approval is added to the Session log.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [VoiceGrant](voice-input.md)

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
