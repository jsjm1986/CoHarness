/** Host access to machine translation of displayed reasoning. */
import { addAbortListener } from 'node:events'
import { Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-api-remotes/session-controller'
import { TranslationError } from '@deepseek-ai/dsh-experimental-translator'
import type { TranslationRequest, TranslationSpec } from '@deepseek-ai/dsh-experimental-translator/types'
import { LANGUAGE_PREFERENCE_PATTERN, PROVIDER_PREFERENCES } from './preferences.ts'
import type { CotTranslationPreferences, CotTranslationSnapshot } from './types.ts'

const preferencesSchema: z<CotTranslationPreferences> = z.object({
  provider: z.union(PROVIDER_PREFERENCES).default('bing'),
  targetLanguage: z.string().pattern(LANGUAGE_PREFERENCE_PATTERN).default('auto'),
})

/** Live preferences presented on the bundle's Plugins page. */
export interface Config {
  /** Explicit translation provider, defaulting to Bing. */
  provider: Volatile<CotTranslationPreferences['provider']>
  /** Target language code; auto follows the browser UI locale. */
  targetLanguage: Volatile<string>
  /** Maximum UTF-16 code units submitted automatically by one expanded block. */
  maxReasoningChars: number
  /** Maximum fragments and attempts for one expanded block. */
  maxFragments: number
  /** Maximum simultaneous fragment requests across all readers, with the same number of waiting slots. */
  maxConcurrentTranslations: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Remote consumer of the experimental translation service. */
    cotTranslation: CotTranslationController
  }
}

class TranslationQueueFull extends Error {}

async function waitWhileActive<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const cancelled = Promise.withResolvers<never>()
  using _listener = addAbortListener(signal, () => { cancelled.reject(signal.reason) })
  return await Promise.race([work, cancelled.promise])
}

/** Optional reasoning translation delegates Session-bound storage to the translator. */
export default class CotTranslationController extends TypertRemoteService {
  static inject = ['translator', 'typert', 'sessionController']
  static Config = z.object({
    maxReasoningChars: z.natural().min(1).default(65_536),
    maxFragments: z.natural().min(1).default(32),
    maxConcurrentTranslations: z.natural().min(1).default(4),
    provider: z.union(PROVIDER_PREFERENCES).default('bing').volatile(),
    targetLanguage: z.string().pattern(LANGUAGE_PREFERENCE_PATTERN).default('auto').volatile(),
  })

  private readonly lifetime = new AbortController()
  private readonly requests = new Set<Promise<void>>()
  private active = 0
  private readonly waiting = new Set<() => void>()
  private preferences: () => CotTranslationPreferences

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'cotTranslation', { namespace: 'cotTranslation' })
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('Reasoning translation was withdrawn'))
      await Promise.all(this.requests)
    })
    const entry = {
      get provider() { return config.provider.get() },
      get targetLanguage() { return config.targetLanguage.get() },
    }
    this.preferences = () => entry
    installSettingsSection(ctx, settingsNamespace('cot-translation'), preferencesSchema, entry, {
      label: { en: 'Reasoning translation', zh: '思考翻译' },
      setSource: (source) => { this.preferences = source },
      onChange: () => { /* Requests and limits read the accepted preferences directly. */ },
    })
  }

  /**
   * Read accepted translation preferences and the current request limit without sending text.
   * @param signal - browser query cancellation or Remote contribution withdrawal.
   * @returns authoritative preferences, eligible routes, and maximum UTF-16 text length per request.
   */
  @Remote
  async limits(signal: AbortSignal): Promise<CotTranslationSnapshot> {
    const effective = AbortSignal.any([signal, this.lifetime.signal])
    effective.throwIfAborted()
    const lookup = this.ctx.translator.availableProviders(effective)
    const settled = lookup.then(() => {}, () => {})
    this.requests.add(settled)
    void settled.then(() => { this.requests.delete(settled) })
    const availableProviders = await waitWhileActive(lookup, effective)
    effective.throwIfAborted()
    return { maxTextChars: this.ctx.translator.maxTextChars, maxReasoningChars: this.config.maxReasoningChars,
      maxFragments: this.config.maxFragments,
      preferences: this.preferences(), availableProviders }
  }

  /**
   * Translate one displayed fragment through the reader's selected provider.
   * @param request - original text and Session identity supplied by the Client; provider and explicit
   * target language match accepted preferences, while auto uses the browser locale.
   * @param signal - browser cancellation or Remote contribution withdrawal.
   * @returns translated text; an uncached inactive Session joins ordinary GUI activation before retry.
   * Failures omit the source and provider response. Cancellation stops this caller's wait, not shared activation.
   */
  @Remote
  async translate(request: TranslationRequest, signal: AbortSignal): Promise<string> {
    const effective = AbortSignal.any([signal, this.lifetime.signal])
    effective.throwIfAborted()
    const done = Promise.withResolvers<undefined>()
    this.requests.add(done.promise)
    const retained = new Set<Promise<void>>()
    const retain = (settled: Promise<void>): void => {
      retained.add(settled)
      void settled.then(() => { retained.delete(settled) })
    }
    let admitted = false
    try {
      let spec = this.resolveSelected(request)
      if (request.text.length > this.config.maxReasoningChars) throw new Error('Reasoning is too long')
      if (this.active < this.config.maxConcurrentTranslations) {
        this.active++
        admitted = true
      } else {
        await this.wait(effective)
        admitted = true
        effective.throwIfAborted()
        spec = this.resolveSelected(request)
      }
      try {
        return await this.ctx.translator.translate(spec, effective, retain)
      } catch (error) {
        if (!(error instanceof TranslationError) || error.code !== 'TRANSLATION_SESSION_INACTIVE' || spec.sessionId === undefined) throw error
      }
      effective.throwIfAborted()
      const activation = this.ctx.sessionController.resolveAgent(spec.sessionId).then((result) => {
        if ('error' in result) throw new Error(result.error.message)
      }).catch((error: unknown) => {
        if (effective.aborted) this.ctx.logger.warn('Reasoning translation Session activation failed after cancellation')
        throw error
      })
      retain(activation.then(() => {}, () => {}))
      await waitWhileActive(activation, effective)
      effective.throwIfAborted()
      return await this.ctx.translator.translate(this.resolveSelected(spec), effective, retain)
    } catch (error: unknown) {
      effective.throwIfAborted()
      const message = error instanceof TranslationQueueFull ? 'Translation is busy' : 'Translation failed'
      throw new RemoteError('cotTranslation/failed', message, {})
    } finally {
      const release = async (): Promise<void> => {
        while (retained.size > 0) await Promise.all(retained)
        if (admitted) {
          const next = this.waiting.values().next().value
          if (next === undefined) this.active--
          else { this.waiting.delete(next); next() }
        }
        this.requests.delete(done.promise)
        done.resolve(undefined)
      }
      void release()
    }
  }

  private async wait(signal: AbortSignal): Promise<void> {
    if (this.waiting.size >= this.config.maxConcurrentTranslations) {
      throw new TranslationQueueFull()
    }
    const turn = Promise.withResolvers<undefined>()
    const start = (): void => { turn.resolve(undefined) }
    this.waiting.add(start)
    // Rejecting an already-settled turn is a specified no-op, so the abort
    // listener needs no membership branch: the dequeue path synchronously
    // resolves the turn before any abort listener can observe the removal.
    using _listener = addAbortListener(signal, () => {
      this.waiting.delete(start)
      turn.reject(signal.reason)
    })
    await turn.promise
  }

  private resolveSelected(request: TranslationRequest): TranslationSpec {
    const { provider: accepted, targetLanguage } = this.preferences()
    const provider = request.provider ?? accepted
    if (provider !== accepted) throw new Error('Translation provider is not selected')
    if (targetLanguage !== 'auto' && request.targetLanguage !== targetLanguage) throw new Error('Translation language is not selected')
    return this.ctx.translator.resolve({ ...request, provider })
  }
}
