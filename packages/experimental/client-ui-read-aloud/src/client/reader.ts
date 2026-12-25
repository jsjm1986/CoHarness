/**
 * One reading at a time. A reply's segments are requested one by one, each only when little of the received audio is
 * still unplayed, so stopping early leaves the later segments unsynthesized. The audition of a voice plays through the
 * same output and replaces a reading in progress, as a reading replaces it.
 */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type {
  AudioFrame, CloudDestination, ReadingApproval, ReadingPlan, ReadingTarget, SampleApproval, SampleRequest, SegmentRequest, VoiceGrant,
} from '@deepseek-ai/dsh-experimental-read-aloud/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SynthesisFailureCode } from '@deepseek-ai/dsh-experimental-text-to-speech/types'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'

/** Why a reading ended without finishing: no readable text, a classified synthesis failure, or any other failure. */
export type ReadingNotice = 'no-text' | 'failed' | SynthesisFailureCode

/** One audition and the rate of the audio it returns; no plan precedes it to report the rate. */
export interface SampleTarget {
  readonly voice: string
  readonly language: string
  readonly approval?: CloudDestination
  /** Samples per second of the audition's PCM. */
  readonly sampleRate: number
}

/** What the action row, the notice, and the voice preference show. */
export interface ReaderState {
  /** The reading in progress: `loading` while no received audio is left to play, `playing` otherwise. */
  readonly reading: (ReadingTarget & { readonly phase: 'loading' | 'playing' }) | null
  /** The latest unseen notice; `seq` distinguishes two notices of one kind. */
  readonly notice: (ReadingTarget & { readonly seq: number; readonly kind: ReadingNotice }) | null
  /** The audition in progress, with the phases of a reading. */
  readonly sample: { readonly voice: string; readonly phase: 'loading' | 'playing' } | null
  /** The latest unseen audition failure; `seq` distinguishes two of one kind. */
  readonly sampleNotice: { readonly seq: number; readonly kind: ReadingNotice } | null
}

/** Gapless playback of PCM chunks in arrival order. */
export interface PcmPlayer {
  /**
   * Queue samples behind the audio already queued.
   * @param pcm - whole 16-bit little-endian mono samples.
   * @param sampleRate - samples per second.
   */
  enqueue(pcm: Uint8Array, sampleRate: number): void
  /** @returns seconds of queued audio not yet played. */
  bufferedSeconds(): number
  /** Silence the queue and release the audio device. */
  close(): void
}

/** Host calls and the audio output a reader drives. */
export interface ReaderPorts {
  authorizeSample?(request: SampleApproval, signal: AbortSignal): AsyncIterable<VoiceGrant>
  authorize?(request: ReadingApproval, signal: AbortSignal): AsyncIterable<VoiceGrant>
  plan(target: ReadingTarget, signal: AbortSignal): Promise<ReadingPlan>
  synthesize(request: SegmentRequest, signal: AbortSignal): AsyncIterable<AudioFrame>
  sample(request: SampleRequest, signal: AbortSignal): AsyncIterable<AudioFrame>
  /** Called while the click that starts a reading or an audition is being handled, so the browser lets the output start. */
  createPlayer(): PcmPlayer
}

/** What a run plays: one message of a Session, or the audition of one voice. */
type Subject =
  | { readonly kind: 'message'; readonly target: ReadingTarget }
  | { readonly kind: 'sample'; readonly voice: string }

interface Run {
  readonly subject: Subject
  readonly abort: AbortController
  readonly player: PcmPlayer
  /** Wakes when the queued audio should have run out. */
  drain?: ReturnType<typeof setTimeout>
  /** Set once nothing more will be queued, so running out of audio is the end and not a wait. */
  closing?: true
}

interface Kept {
  readonly target: ReadingTarget
  readonly plan: ReadingPlan
  readonly next: number
}

/** Synthesis failure classes that may pass, after which the reading continues from the failed segment. */
const PASSING: ReadonlySet<SynthesisFailureCode> = new Set<SynthesisFailureCode>([
  'rate-limited', 'service-unavailable', 'timeout', 'service-error',
])
/** Slack added to a wait for queued audio, in milliseconds, so the wake lands after the audio clock passed the mark. */
const SLACK_MS = 20

const same = (a: ReadingTarget, b: ReadingTarget): boolean => a.sessionId === b.sessionId && a.messageId === b.messageId

/**
 * Classify a failed plan, segment, or audition. A failure outside the Remote face is a lost connection and an
 * unclassified synthesis failure is unknown, so both may pass; a refused message, range, or voice stays refused for
 * the same plan.
 */
function failureOf(error: unknown): { kind: ReadingNotice; passing: boolean } {
  const failure = remoteErrorOf(error)
  if (failure === undefined) return { kind: 'failed', passing: true }
  if (failure.code !== 'readAloud/synthesis-failed') return { kind: 'failed', passing: false }
  const code = failure.details.code
  return code === undefined ? { kind: 'failed', passing: true } : { kind: code, passing: PASSING.has(code) }
}

function samples(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Maximum number of recently synthesized messages retained in memory for WAV export. */
const MAX_RECORDED_MESSAGES = 8

function audioKey(target: ReadingTarget): string {
  return `${String(target.sessionId)}\u0000${String(target.messageId)}`
}

/** Synthesized PCM audio cached in memory for one message. */
export interface RecordedMessageAudio {
  readonly chunks: readonly Uint8Array[]
  readonly sampleRate: number
}

/** Reading state and its pacing loop, shared by every action row and the voice preference of one Client plugin. */
export class Reader {
  /** Observable state; every change is published as one new snapshot. */
  readonly state: SnapshotStore<ReaderState> = createSnapshotStore<ReaderState>({
    reading: null, notice: null, sample: null, sampleNotice: null,
  })
  /** Keys of messages with locally cached synthesized PCM available for WAV download/save. */
  readonly audioReady: SnapshotStore<Readonly<Record<string, true>>> = createSnapshotStore<Readonly<Record<string, true>>>({})

  private current: Run | undefined
  private kept: Kept | undefined
  private notices = 0
  private readonly recorded = new Map<string, { readonly chunks: Uint8Array[]; sampleRate: number }>()

  /** @param ports - Host calls and audio output. */
  constructor(private readonly ports: ReaderPorts) {}

  /**
   * Stop the reading of this message, or start reading it and stop any other reading or audition. A message whose
   * reading a passing failure interrupted continues at the failed segment.
   * @param target - Session and message of the clicked action.
   * @param cloud - destination confirmed at the start of this playback.
   */
  toggle(target: ReadingTarget, cloud?: CloudDestination): void {
    const active = this.current?.subject
    this.stop()
    if (active?.kind === 'message' && same(active.target, target)) return
    const kept = this.kept !== undefined && same(this.kept.target, target) ? this.kept : undefined
    this.kept = undefined
    const run = this.begin({ kind: 'message', target })
    this.state.set({ ...this.state.getSnapshot(), reading: { ...target, phase: 'loading' }, notice: null })
    void this.read(run, target, kept, cloud)
  }

  /**
   * Stop the audition of this voice, or start it and stop any reading or other audition.
   * @param sample - voice to hear, the language of the sentence, and the audio rate.
   */
  toggleSample(sample: SampleTarget): void {
    const active = this.current?.subject
    this.stop()
    if (active?.kind === 'sample' && active.voice === sample.voice) return
    const run = this.begin({ kind: 'sample', voice: sample.voice })
    this.state.set({ ...this.state.getSnapshot(), sample: { voice: sample.voice, phase: 'loading' }, sampleNotice: null })
    void this.audition(run, sample)
  }

  /** Stop the audition in progress; a reading continues. */
  stopSample(): void {
    if (this.current?.subject.kind === 'sample') this.stop()
  }

  /**
   * Look up synthesized PCM audio captured during playback for one message.
   * @param target - Session and message identity.
   * @returns captured PCM chunks and sample rate, or undefined if not cached.
   */
  audioOf(target: ReadingTarget): RecordedMessageAudio | undefined {
    const entry = this.recorded.get(audioKey(target))
    return entry === undefined || entry.chunks.length === 0 ? undefined : entry
  }

  /**
   * Drop everything that belongs to a Session the user left: its reading, its interrupted reading, and its notice.
   * @param sessionId - Session no longer on screen.
   */
  leave(sessionId: SessionId): void {
    const active = this.current?.subject
    if (active?.kind === 'message' && active.target.sessionId === sessionId) this.stop()
    if (this.kept?.target.sessionId === sessionId) this.kept = undefined
    const state = this.state.getSnapshot()
    if (state.notice?.sessionId === sessionId) this.state.set({ ...state, notice: null })
    const prefix = `${String(sessionId)}\u0000`
    let removed = false
    for (const key of [...this.recorded.keys()]) {
      if (key.startsWith(prefix)) { this.recorded.delete(key); removed = true }
    }
    if (removed) this.publishAudioReady()
  }

  /**
   * Retire a notice once it was shown.
   * @param seq - sequence of the shown notice; a newer notice stays.
   */
  dismissNotice(seq: number): void {
    const state = this.state.getSnapshot()
    if (state.notice?.seq === seq) this.state.set({ ...state, notice: null })
  }

  /**
   * Retire an audition failure once it was shown.
   * @param seq - sequence of the shown failure; a newer one stays.
   */
  dismissSampleNotice(seq: number): void {
    const state = this.state.getSnapshot()
    if (state.sampleNotice?.seq === seq) this.state.set({ ...state, sampleNotice: null })
  }

  /** Stop the reading or audition in progress and forget an interrupted reading. */
  dispose(): void {
    this.stop()
    this.kept = undefined
    this.recorded.clear()
    this.audioReady.set({})
  }

  private publishAudioReady(): void {
    const next: Record<string, true> = {}
    for (const key of this.recorded.keys()) next[key] = true
    this.audioReady.set(next)
  }

  private recordAudio(target: ReadingTarget, chunk: Uint8Array, sampleRate: number): void {
    const key = audioKey(target)
    let entry = this.recorded.get(key)
    if (entry === undefined) {
      while (this.recorded.size >= MAX_RECORDED_MESSAGES) {
        for (const oldest of this.recorded.keys()) {
          this.recorded.delete(oldest)
          break
        }
      }
      entry = { chunks: [], sampleRate }
      this.recorded.set(key, entry)
    } else if (entry.sampleRate !== sampleRate) {
      entry.chunks.length = 0
      entry.sampleRate = sampleRate
    }
    entry.chunks.push(chunk)
    if (entry.chunks.length === 1) this.publishAudioReady()
  }

  private begin(subject: Subject): Run {
    const run: Run = { subject, abort: new AbortController(), player: this.ports.createPlayer() }
    this.current = run
    return run
  }

  private stop(): void {
    const run = this.current
    if (run === undefined) return
    this.release(run)
    this.state.set({ ...this.state.getSnapshot(), reading: null, sample: null })
  }

  /** End the run's requests, timers, and audio; pending steps of its loop then find another current run. */
  private release(run: Run): void {
    this.current = undefined
    run.abort.abort()
    clearTimeout(run.drain)
    run.player.close()
  }

  private finish(run: Run, kind?: ReadingNotice): void {
    this.release(run)
    const state = this.state.getSnapshot()
    const seq = (): number => ++this.notices
    if (run.subject.kind === 'message') {
      this.state.set({ ...state, reading: null, notice: kind === undefined ? null : { ...run.subject.target, seq: seq(), kind } })
    } else {
      this.state.set({ ...state, sample: null, sampleNotice: kind === undefined ? null : { seq: seq(), kind } })
    }
  }

  private async authorize(run: Run, request: ReadingApproval | SampleApproval): Promise<VoiceGrant> {
    const stream = (request.purpose === 'read-reply'
      ? this.ports.authorize?.(request, run.abort.signal)
      : this.ports.authorizeSample?.(request, run.abort.signal))?.[Symbol.asyncIterator]()
    if (!stream) throw new Error('Cloud read-aloud approvals unavailable')
    const first = await stream.next()
    if (first.done) throw new Error('Cloud read-aloud approval ended')
    const revoked = (): void => {
      if (run === this.current) this.finish(run, 'failed')
    }
    void stream.next().then(revoked, revoked)
    return first.value
  }

  private async read(run: Run, target: ReadingTarget, kept: Kept | undefined, cloud?: CloudDestination): Promise<void> {
    let plan = kept?.plan
    let next = kept?.next ?? 0
    let failure: ReadingNotice | undefined
    try {
      const grant = cloud ? await this.authorize(run, { ...target, ...cloud, purpose: 'read-reply' }) : undefined
      if (run !== this.current) return
      plan ??= await this.ports.plan(target, run.abort.signal)
      if (plan.segments.length === 0) failure = 'no-text'
      for (const segment of plan.segments.slice(next)) {
        await this.playedDownTo(run, plan.dispatchBelowMs)
        if (run !== this.current) return
        const request: SegmentRequest = { ...target, seq: plan.seq, voice: plan.voice, ...segment, ...grant ? { grant } : {} }
        if (!await this.receive(run, this.ports.synthesize(request, run.abort.signal), plan.sampleRate)) return
        // Counted only once the segment was received in full, so a failure leaves `next` at the failed segment.
        next++
      }
    } catch (error) {
      if (run !== this.current) return
      const { kind, passing } = failureOf(error)
      failure = kind
      if (plan !== undefined && passing) this.kept = { target, plan, next }
    }
    await this.end(run, failure)
  }

  private async audition(run: Run, sample: SampleTarget): Promise<void> {
    let failure: ReadingNotice | undefined
    try {
      const { voice, language, approval } = sample
      const grant = approval ? await this.authorize(run, { ...approval, purpose: 'play-sample', voice, language }) : undefined
      if (run !== this.current) return
      const frames = this.ports.sample({ voice, language, ...grant ? { grant } : {} }, run.abort.signal)
      if (!await this.receive(run, frames, sample.sampleRate)) return
    } catch (error) {
      if (run !== this.current) return
      failure = failureOf(error).kind
    }
    await this.end(run, failure)
  }

  /** Queue one stream's audio. @returns false once the run stopped while the stream was still arriving. */
  private async receive(run: Run, frames: AsyncIterable<AudioFrame>, sampleRate: number): Promise<boolean> {
    for await (const frame of frames) {
      if (run !== this.current) return false
      const pcm = samples(frame.pcm)
      if (run.subject.kind === 'message') this.recordAudio(run.subject.target, pcm, sampleRate)
      run.player.enqueue(pcm, sampleRate)
      this.audible(run)
    }
    return true
  }

  /** Audio already received plays to its end before the run ends, also after a failure. */
  private async end(run: Run, failure: ReadingNotice | undefined): Promise<void> {
    run.closing = true
    await this.playedDownTo(run, 0)
    if (run === this.current) this.finish(run, failure)
  }

  /** Wait until at most `ms` of queued audio is unplayed, or until the run stops. */
  private async playedDownTo(run: Run, ms: number): Promise<void> {
    for (;;) {
      const excess = run.player.bufferedSeconds() * 1000 - ms
      if (run !== this.current || excess <= 0) return
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          clearTimeout(timer)
          run.abort.signal.removeEventListener('abort', wake)
          resolve()
        }
        const timer = setTimeout(wake, excess + SLACK_MS)
        run.abort.signal.addEventListener('abort', wake, { once: true })
      })
    }
  }

  /** Audio was queued: the run is audible until the queue runs out while more audio is still expected. */
  private audible(run: Run): void {
    this.phase(run, 'playing')
    clearTimeout(run.drain)
    const check = (): void => {
      if (run !== this.current || run.closing === true) return
      const left = run.player.bufferedSeconds() * 1000
      if (left <= 0) this.phase(run, 'loading')
      else run.drain = setTimeout(check, left + SLACK_MS)
    }
    run.drain = setTimeout(check, run.player.bufferedSeconds() * 1000 + SLACK_MS)
  }

  private phase(run: Run, phase: 'loading' | 'playing'): void {
    const state = this.state.getSnapshot()
    if (run.subject.kind === 'message') {
      if (state.reading?.phase !== phase) this.state.set({ ...state, reading: { ...run.subject.target, phase } })
    } else if (state.sample?.phase !== phase) {
      this.state.set({ ...state, sample: { voice: run.subject.voice, phase } })
    }
  }
}
