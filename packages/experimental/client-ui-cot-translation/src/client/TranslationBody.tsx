/** Translation controls for one expanded reasoning body. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconLoadingOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocaleSnapshot } from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { CotTranslationLimits } from '../types.ts'
import type { CotTranslationPreferences } from '../preferences.ts'
import { ReasoningTranslation, type TranslateText, type TranslationState } from './translation.ts'
import { NS } from './locales.ts'
import css from './Translation.module.css'

/** Registry-side values and callbacks bound for the reasoning contribution. */
export interface TranslationBodyInjected {
  hooks: {
    preferences: HostObservable<CotTranslationPreferences>
    translationLocale: HostObservable<LocaleSnapshot>
    translationLimit: HostObservable<CotTranslationLimits>
  }
  translate: TranslateText
}

export type TranslationBodyProps = PropsRuntime<'conversation.chat.reasoning.body'>
  & PropsRenderFactories & PropsLocale<typeof NS> & InjectFace<TranslationBodyInjected>

/**
 * Show the current original until a matching translation state is available.
 * @param props - original reasoning, translation preferences, and cancellation-aware callback.
 * @returns compact Markdown and translation status with a retry action on failure.
 */
export function TranslationBody(props: TranslationBodyProps) {
  const { text, running, translate, t, renderFactorySlot } = props
  const preferences = props.usePreferences(value => value)
  const locale = props.useTranslationLocale(value => value.active)
  const maxTextChars = props.useTranslationLimit(value => value.maxTextChars)
  const maxReasoningChars = props.useTranslationLimit(value => value.maxReasoningChars)
  const maxFragments = props.useTranslationLimit(value => value.maxFragments)
  const targetLanguage = preferences.targetLanguage === 'auto' ? locale : preferences.targetLanguage
  const input = useMemo(() => ({
    text, running, provider: preferences.provider, targetLanguage, maxTextChars, maxReasoningChars, maxFragments, translate,
  }), [text, running, preferences.provider, targetLanguage, maxTextChars, maxReasoningChars, maxFragments, translate])
  const active = useRef(input)
  const [snapshot, setSnapshot] = useState<{ input: typeof input; state: TranslationState }>()
  const state: TranslationState = snapshot?.input === input ? snapshot.state : { text, pending: true, failed: false }
  const [original, setOriginal] = useState(false)
  const translation = useRef<ReasoningTranslation | undefined>(undefined)
  useEffect(() => {
    const controller = new ReasoningTranslation({ provider: preferences.provider, targetLanguage },
      { maxTextChars, maxReasoningChars, maxFragments }, translate, (value) => { setSnapshot({ input: active.current, state: value }) })
    translation.current = controller
    return () => { controller.dispose(); translation.current = undefined }
  }, [preferences.provider, targetLanguage, maxTextChars, maxReasoningChars, maxFragments, translate])
  useEffect(() => {
    active.current = input
    translation.current?.update(input.text, input.running)
  }, [input])
  const labels = useMemo(() => ({ code: { copyLabel: t('copy'), copiedLabel: t('copied'),
    toolbarLabels: { codeLabel: t('codeTitle'), wrapLabel: t('wrap'), unwrapLabel: t('unwrap') } }, footnotes: t('footnotes') }), [t])
  const showOriginal = original || state.failed || state.limited === true
  const actionLabel = t(showOriginal ? 'translation' : 'original')
  return <div data-cot-translation="true" data-translation-state={state.limited ? 'limited' : state.failed ? 'failed' : state.pending ? 'pending' : 'ready'}
    data-translation-view={showOriginal ? 'original' : 'translated'}>
    <div className={css.toolbar}>
      <Button className={css.viewToggle} size="sm" variant="ghost" disabled={state.failed || state.limited}
        onClick={() => { setOriginal(!showOriginal) }}>{actionLabel}</Button>
      {state.pending && <span role="status" aria-label={t('translating')}><IconLoadingOutline16 size={14} className={css.spinner} /></span>}
      {state.limited && <span role="status">{t('limited')}</span>}
      {state.failed && <><span className={css.failure} role="status">{t('failed')}</span>
        <Button size="sm" variant="ghost" onClick={() => { translation.current?.retry() }}>{t('retry')}</Button></>}
    </div>
    {renderFactorySlot('conversation.chat.reasoning.content', { text: showOriginal ? text : state.text, running, labels })}
  </div>
}
