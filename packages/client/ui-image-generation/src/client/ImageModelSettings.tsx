/** Image-model choice and default output options, shown on the Models page and on the plugin's own page. */
import { useEffect, useId, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SettingsScope, SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
import type { ImageCatalogState } from './model-catalog.ts'
import css from './ImageModelSettings.module.css'

/** Settings namespace registered by the Host service. */
export const IMAGE_GENERATION_NS = 'image-generation'

const QUALITIES = ['auto', 'low', 'medium', 'high'] as const
const COMMON_SIZES = ['1:1', '3:2', '2:3', '16:9', '9:16', '16:9 2K']

/** Fields of the namespace this form edits. */
export interface ImageGenerationSettings {
  route?: { provider?: string; model?: string }
  size?: string
  quality?: typeof QUALITIES[number]
}

/** Registration-side face of the form. */
export interface ImageModelSettingsInjected {
  hooks: {
    /** Callable image models. */
    imageCatalog: SnapshotStore<ImageCatalogState>
    /** Stored choice and defaults. */
    imageSettings: Pick<SettingsScope<ImageGenerationSettings>, 'getSnapshot' | 'subscribe'>
  }
  /** Keep the catalog current while the form is mounted. */
  watchCatalog: () => () => void
  /** Read the catalog again after a failure. */
  reloadCatalog: () => Promise<void>
  /** Store one field, or return it to the deployment's value. */
  save: (field: keyof ImageGenerationSettings, value: unknown) => void
}

type FormProps = InjectFace<ImageModelSettingsInjected> & PropsLocale<'imageGeneration'>

/** One option value naming both halves of a model route. */
const optionOf = (route: { provider?: string | undefined; model?: string | undefined }): string =>
  JSON.stringify([route.provider, route.model])

/**
 * Edit the image model and its defaults; every change is stored at once.
 * @param props - catalog and settings snapshots, write actions, and copy.
 * @returns the form, or null while this runtime does not run the plugin.
 */
export function ImageModelSettings(props: FormProps) {
  const { t, watchCatalog, reloadCatalog, save } = props
  const settings = props.useImageSettings(snapshot => snapshot)
  const state = props.useImageCatalog(snapshot => snapshot)
  const id = useId()
  const value = settings.value
  const [size, setSize] = useState<string>()
  useEffect(() => watchCatalog(), [watchCatalog])
  if (settings.status !== 'ready' || value === undefined) return null
  const disabled = !settings.writable
  const catalog = state.status === 'ready' ? state.catalog : undefined
  const chosen = value.route?.model === undefined ? undefined : value.route
  const listed = chosen !== undefined && catalog?.models.some(model => optionOf(model) === optionOf(chosen)) === true
  const commitSize = (): void => {
    const next = size?.trim()
    if (next !== undefined && next !== (value.size ?? '')) save('size', next === '' ? undefined : next)
    setSize(undefined)
  }
  return <div className={css.form}>
    {state.status === 'failed' && <div className={css.notice} role="status">
      <span>{t('settings.loadFailed')}</span>
      <Button size="sm" variant="outline" onClick={() => { void reloadCatalog() }}>{t('settings.retry')}</Button>
    </div>}
    {catalog?.models.length === 0 && catalog.failures.length === 0 && <p className={css.hint}>{t('settings.model.empty')}</p>}
    <label className={css.field} htmlFor={`${id}-model`}>
      <span className={css.label}>{t('settings.model')}</span>
      <select id={`${id}-model`} className={css.control} disabled={disabled || catalog === undefined} value={chosen === undefined ? '' : optionOf(chosen)}
        onChange={(event) => {
          const model = catalog?.models.find(entry => optionOf(entry) === event.target.value)
          save('route', model === undefined ? undefined : { provider: model.provider, model: model.model })
        }}>
        <option value="">{t('settings.model.first', { model: catalog?.models[0]?.modelName ?? '—' })}</option>
        {chosen !== undefined && !listed && <option value={optionOf(chosen)}>{t('settings.model.missing', { model: String(chosen.model) })}</option>}
        {catalog?.models.map(model => <option key={optionOf(model)} value={optionOf(model)}>{`${model.modelName} · ${model.providerName}`}</option>)}
      </select>
    </label>
    {chosen !== undefined && catalog !== undefined && !listed && <p className={css.warning} role="status">{t('settings.model.unavailable')}</p>}
    {catalog?.current?.acceptsReferences === false && <p className={css.hint}>{t('settings.model.noReferences')}</p>}
    {catalog !== undefined && catalog.failures.length > 0 && <p className={css.warning} role="status">{t('settings.failures', { names: catalog.failures.join(', ') })}</p>}
    <label className={css.field} htmlFor={`${id}-size`}>
      <span className={css.label}>{t('settings.size')}</span>
      <input id={`${id}-size`} className={css.control} type="text" list={`${id}-sizes`} disabled={disabled} aria-describedby={`${id}-size-hint`}
        placeholder={t('settings.size.auto')} value={size ?? value.size ?? ''}
        onChange={(event) => { setSize(event.target.value) }} onBlur={commitSize}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) commitSize() }} />
      <datalist id={`${id}-sizes`}>{COMMON_SIZES.map(option => <option key={option} value={option} />)}</datalist>
    </label>
    <p className={css.hint} id={`${id}-size-hint`}>{t('settings.size.hint')}</p>
    <label className={css.field} htmlFor={`${id}-quality`}>
      <span className={css.label}>{t('settings.quality')}</span>
      <select id={`${id}-quality`} className={css.control} disabled={disabled} value={value.quality ?? 'auto'}
        onChange={(event) => { save('quality', event.target.value === 'auto' ? undefined : event.target.value) }}>
        {QUALITIES.map(quality => <option key={quality} value={quality}>{t(`settings.quality.${quality}`)}</option>)}
      </select>
    </label>
    {disabled && <p className={css.hint}>{t('settings.readOnly')}</p>}
    {settings.write.status === 'error' && <p className={css.warning} role="alert">{t('settings.writeFailed')}</p>}
  </div>
}

/**
 * Models-page section below the provider list.
 * @param props - form dependencies.
 * @returns the titled form, or null while this runtime does not run the plugin.
 */
export function ModelsFooter(props: PropsRuntime<'settings.models.footer'> & FormProps) {
  if (props.useImageSettings(snapshot => snapshot.status) !== 'ready') return null
  return <section className={css.section} aria-label={props.t('settings.title')}>
    <h3 className={css.title}>{props.t('settings.title')}</h3>
    <p className={css.hint}>{props.t('settings.summary')}</p>
    <ImageModelSettings {...props} />
  </section>
}

/**
 * Plugins-page entry: its one-line summary or the form.
 * @param props - requested view and form dependencies.
 * @returns the summary text or the form.
 */
export function PluginItem(props: PropsRuntime<'plugins.item'> & FormProps) {
  return props.view === 'summary' ? props.t('settings.summary') : <ImageModelSettings {...props} />
}
