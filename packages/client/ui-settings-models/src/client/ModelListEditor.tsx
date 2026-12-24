/**
 * The model list of one pi-ai provider profile, plus the action that asks the
 * provider what it serves.
 *
 * The list is the profile's `models` array as the card holds it: an empty list
 * means "serve this route's built-in catalog", and any entry replaces that
 * catalog, so a row is only ever added deliberately. Fetching asks the endpoint
 * **the form currently shows** — including a key typed but not yet saved — so
 * adding a provider is one pass instead of save-then-return; the reply is
 * candidates the user picks from, never configuration written behind them.
 *
 * A provider that cannot be interrogated (an unreachable endpoint, a protocol
 * with no readable listing) is not a dead end: the failure is shown next to the
 * rows the user can still fill in by hand.
 */

import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { LlmImageApi } from '@deepseek-ai/dsh-llm/types'
import { Button, IconChevronRightOutline14, IconTrashOutline16, Modal, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { formatCapacity, parseCapacity } from './DeepSeekModelsEditor.tsx'
import type { DeepSeekModelDraft } from './DeepSeekModelsEditor.tsx'
import {
  acceptsImages, reasoningEffortsOf, reasoningModeOf, THINKING_LEVELS,
} from './model-capabilities.ts'
import type { ReasoningEfforts, ReasoningMode } from './model-capabilities.ts'
import { useModelRows } from './useModelRows.tsx'
import { protocolReasoningLevels } from './protocol-rules.ts'
import { messageOf } from './store.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

/**
 * One configured model row. Structurally open, exactly like the DeepSeek
 * catalog editor's rows: a profile field this card does not edit — one a future
 * schema adds, or one hand-written in `settings.yaml` — has to survive being
 * edited here rather than being dropped by a rebuild.
 */
export type ModelDraft = DeepSeekModelDraft

/** A row's text field, or the empty string when unset or not a string. */
function textOf(model: ModelDraft, key: string): string {
  const value = model[key]
  return typeof value === 'string' ? value : ''
}

/** A row's numeric field, or `undefined` when unset or not a number. */
function numberOf(model: ModelDraft, key: string): number | undefined {
  const value = model[key]
  return typeof value === 'number' ? value : undefined
}

/** What an interrogation needs, taken from the live form. */
export interface ProbeTarget {
  /** Settings namespace whose adapter family answers. */
  settingsNs: string
  /**
   * Route being edited, when the card edits one. An adapter that already
   * describes it answers from its own registry, so such a card can ask without
   * an endpoint at all.
   */
  provider?: string
  /** Endpoint as the form currently shows it. */
  baseURL?: string
  /** Wire protocol the form names, when it names one. */
  api?: string
  /** Key typed into the form and not yet stored, when there is one. */
  apiKey?: string
}

/** One probe request to the model-discovery endpoint. */
export interface ModelDiscoveryRequest {
  /** Provider route the draft edits, when one exists. */
  provider?: string
  /** Endpoint to interrogate. */
  baseURL?: string
  /** Wire protocol the endpoint speaks, when the draft names one. */
  api?: string
  /** Credential for this interrogation alone. */
  apiKey?: string
}

/** One model an interrogated endpoint advertises. */
export interface ModelDiscoveryView {
  /** Model id the endpoint accepts. */
  id: string
  /** Human-readable name when the endpoint supplies one. */
  name?: string
  /** Maximum combined request and response context, when disclosed. */
  contextWindow?: number
  /** Maximum output tokens, when disclosed. */
  maxTokens?: number
  /** What the model is called for, when disclosed. */
  kind?: string
  /** Accepted request modalities when the source discloses them; absent means unknown. */
  inputModalities?: readonly string[]
  /** Whether the model reasons, when disclosed; `true` without {@link reasoningEfforts} means no selectable level is known. */
  reasoning?: boolean
  /** Selectable reasoning levels when disclosed, each mapped to the value the endpoint accepts. */
  reasoningEfforts?: Readonly<Record<string, string>>
}

/** Probe outcome; the ambient face is the generated `llm` Remote result. */
export type ModelDiscoveryOutcome =
  | { ok: true; value: readonly ModelDiscoveryView[] }
  | { ok: false; error: { message: string } }

/** Interrogate one endpoint for the models it advertises. */
export type ModelDiscoveryProbe = (settingsNs: string, request: ModelDiscoveryRequest) => Promise<ModelDiscoveryOutcome>

/** Props of {@link ModelListEditor}. */
export interface ModelListEditorProps {
  /** The rows as currently drafted. */
  models: readonly ModelDraft[]
  /**
   * Reasoning levels a hand-declared route's rows may declare in
   * `reasoningEfforts`, in escalation order; an empty list hides the level
   * fieldset. Absent means the route has an installed catalog: its rows
   * inherit what they leave blank, so a fetch adds rows without filling
   * existing ones, and the levels offered are the adapter's canonical ones.
   */
  reasoningLevels?: readonly string[] | undefined
  /** Whether the user layer currently owns the whole array; absent on a create. */
  overridden?: boolean
  /** Replace the drafted rows. */
  onChange: (models: ModelDraft[]) => void
  /** Remove the user-owned array and return to inheritance; absent on a create. */
  onReset?: () => void
  /** Endpoint facts for the fetch action. */
  probe: ProbeTarget
  /**
   * Copy key naming why the fetch action is unavailable, or `undefined` when
   * it is. The card owns this because the key it would send is judged there:
   * asking with a key the form has already refused spends a round trip to be
   * told what the field already says.
   */
  probeBlocked?: keyof typeof en | undefined
  /** Discovery probe the fetch action calls; project scope routes through the project transport. */
  discoverModels: ModelDiscoveryProbe
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Disable every control (read-only deployment or a pending write). */
  disabled: boolean
}

/** Disclosure chevron; rotates to point down while its row is open. */
function IconChevron({ open }: { open: boolean }): ReactNode {
  return (
    <IconChevronRightOutline14
      aria-hidden
      style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform 120ms ease' }}
    />
  )
}

/** Removal glyph for one model row. */
function IconTrash(): ReactNode {
  return <IconTrashOutline16 size={14} aria-hidden />
}

/** The two token counts edited as K/M-suffixed text behind a row's disclosure. */
type CapacityField = 'contextWindow' | 'maxTokens'

/**
 * What an empty capacity field is worth, shown as its placeholder so a row left
 * blank does not read as a model with no capacity at all.
 *
 * The values are the adapter's own route-level fallbacks (`llm-pi-ai`'s
 * `defaultContextWindow` and `defaultMaxTokens`). A deployment that overrides
 * those defaults is not reflected here — nothing on this page can read them.
 */
const CAPACITY_HINT: Readonly<Record<CapacityField, string>> = {
  contextWindow: '1M',
  maxTokens: '128K',
}

/**
 * Spell a stored count for a field that may be unset. The spelling itself is
 * {@link formatCapacity}, shared with the DeepSeek catalog editor so both
 * surfaces read and write one K/M vocabulary.
 * @param value - stored capacity, or `undefined` for an unset field.
 * @returns the field text, empty when unset.
 */
function capacitySpelling(value: number | undefined): string {
  return value === undefined ? '' : formatCapacity(value)
}

/**
 * The row fields a candidate supplies. A field the source did not disclose is
 * absent, which leaves it inherited from the route.
 * @param candidate - one discovered model.
 * @param acceptsLevel - whether the edited route may declare a level with this value.
 */
function disclosedFields(
  candidate: ModelDiscoveryView,
  acceptsLevel: (level: string, wire: string) => boolean,
): Record<string, unknown> {
  const name = candidate.name === undefined ? {} : { name: candidate.name }
  const input = candidate.inputModalities === undefined ? {} : { input: [...candidate.inputModalities] }
  // An image model takes no conversation limits, so a listing's token counts are left out.
  if (candidate.kind === 'image-generation') return { ...name, kind: candidate.kind, ...input }
  const efforts = Object.entries(candidate.reasoningEfforts ?? {}).filter(([level, wire]) => acceptsLevel(level, wire))
  return {
    ...name,
    ...candidate.contextWindow === undefined ? {} : { contextWindow: candidate.contextWindow },
    ...candidate.maxTokens === undefined ? {} : { maxTokens: candidate.maxTokens },
    ...input,
    ...efforts.length === 0 ? {} : { reasoningEfforts: Object.fromEntries(efforts) },
  }
}

/**
 * The disclosed fields a configured row leaves blank. A value the user set,
 * including reasoning turned off, is never replaced.
 * @param model - the configured row.
 * @param fields - {@link disclosedFields} of the candidate with the same id.
 */
function blankFields(model: ModelDraft, fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  // The user already decided what a configured model is for; only its name can still be missing.
  if (generatesImages(model) !== (fields['kind'] === 'image-generation')) return {}
  const window = numberOf(model, 'contextWindow') ?? fields['contextWindow']
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => {
    const current = model[key]
    if (current !== undefined && current !== '' && !(Array.isArray(current) && current.length === 0)) return false
    // A name that only repeats the id tells the user nothing new.
    if (key === 'name') return value !== textOf(model, 'id')
    // An output cap the row's own context window cannot hold would reserve all of it.
    return key !== 'maxTokens' || typeof window !== 'number' || Number(value) < window
  }))
}

/** Label of each image request format; the record keeps the choices complete. */
const IMAGE_API_LABELS: Readonly<Record<LlmImageApi, keyof typeof en>> = {
  'openai-images': 'imageApiOpenAIImages',
  'openai-chat': 'imageApiOpenAIChat',
  'openai-responses': 'imageApiOpenAIResponses',
  'google': 'imageApiGoogle',
  'openrouter': 'imageApiOpenRouter',
  'seedream': 'imageApiSeedream',
  'dashscope': 'imageApiDashScope',
  'minimax': 'imageApiMiniMax',
  'siliconflow': 'imageApiSiliconFlow',
  'xai': 'imageApiXAI',
  'flux': 'imageApiFlux',
}

/** Whether a row is configured to generate images instead of answering conversations. */
function generatesImages(model: ModelDraft): boolean {
  return model['kind'] === 'image-generation'
}

/** Read a model's generic-provider reasoning mode. */
function modelReasoningMode(model: ModelDraft): ReasoningMode {
  return reasoningModeOf(model['reasoningEfforts'])
}

/** Read one canonical effort's wire spelling, or an empty field when absent. */
function effortText(model: ModelDraft, level: string): string {
  const value = reasoningEffortsOf(model['reasoningEfforts'])[level]
  return typeof value === 'string' ? value : ''
}

/** Copy one effort map before changing a row, without mutating the draft. */
function copyEfforts(model: ModelDraft): ReasoningEfforts {
  return { ...reasoningEffortsOf(model['reasoningEfforts']) }
}

/**
 * Render the model list with its fetch action.
 * @param props - the drafted rows, probe target, wire face, and copy.
 * @returns the model-list editor.
 */
export function ModelListEditor(props: ModelListEditorProps): ReactNode {
  const { models, onChange, probe, discoverModels, t, disabled } = props
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [candidates, setCandidates] = useState<readonly ModelDiscoveryView[] | undefined>(undefined)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const capacityHelpPrefix = useId()
  const [candidateQuery, setCandidateQuery] = useState('')
  const declared = props.reasoningLevels !== undefined
  const offered = protocolReasoningLevels(probe.api, props.reasoningLevels ?? THINKING_LEVELS)
  // A route without a stated protocol inherits its provider's, which the Host checks when the profile is saved.
  const offersImages = probe.api === undefined || /^(?:openai|google)-/u.test(probe.api) || models.some(generatesImages)
  const rowState = useModelRows(models, onChange, disabled, t)

  const editCapacity = (index: number, field: CapacityField, text: string): void => {
    rowState.edit(index, field, text)
    patch(index, { [field]: parseCapacity(text) })
  }

  /** What a capacity field shows: the buffer while typing, else the stored count. */
  const capacityText = (model: ModelDraft, index: number, field: CapacityField): string =>
    rowState.rows[index]?.editing.get(field) ?? capacitySpelling(numberOf(model, field))

  const patch = (index: number, next: Record<string, unknown>): void => {
    onChange(models.map((model, at) => {
      if (at !== index) return model
      // Rebuilt rather than spread over: an emptied optional field has to leave
      // the profile, not be stored as a value its schema would reject.
      // Spread first so a field this card does not edit survives; an emptied
      // optional field is then dropped rather than stored as a value its
      // schema would reject.
      const cleared = new Set(
        Object.entries(next).filter(([, value]) => value === undefined || value === '').map(([key]) => key),
      )
      return Object.fromEntries(
        Object.entries({ ...model, ...next }).filter(([key]) => !cleared.has(key)),
      )
    }))
  }

  /** Change what a model is for. Conversation limits do not apply to an image model, so they leave the row. */
  const setPurpose = (index: number, image: boolean): void => {
    patch(index, image
      ? { kind: 'image-generation', contextWindow: undefined, maxTokens: undefined, reasoningEfforts: undefined, compat: undefined }
      : { kind: undefined, imageApi: undefined })
    for (const field of ['contextWindow', 'maxTokens']) rowState.edit(index, field, undefined)
  }

  /** Change the whole reasoning declaration while keeping row fields intact. */
  const setReasoningMode = (index: number, mode: ReasoningMode): void => {
    if (mode === 'inherit') {
      patch(index, { reasoningEfforts: undefined })
      return
    }
    if (mode === 'disabled') {
      patch(index, { reasoningEfforts: false })
      return
    }
    // Keep the declaration empty until the user chooses a level. The adapter
    // rejects an empty declaration, so Apply stays blocked rather than the UI
    // inventing a provider capability or wire spelling.
    patch(index, { reasoningEfforts: copyEfforts(models[index] ?? {}) })
  }

  /** Add/remove one canonical effort from a model's declaration. */
  const toggleReasoningLevel = (index: number, level: string, checked: boolean): void => {
    const next = copyEfforts(models[index] ?? {})
    if (checked) next[level] = level === 'off' ? null : level
    else Reflect.deleteProperty(next, level)
    patch(index, { reasoningEfforts: next })
  }

  /** Replace one level's provider-specific wire spelling. */
  const editReasoningWire = (index: number, level: string, value: string): void => {
    const next = copyEfforts(models[index] ?? {})
    next[level] = level === 'off' && value.length === 0 ? null : value
    patch(index, { reasoningEfforts: next })
  }

  /** Localized name of one reasoning level; a level this page does not know keeps its id. */
  const levelLabel = (level: string): string => {
    switch (level) {
      case 'off': return t('reasoningOff')
      case 'minimal': return t('reasoningMinimal')
      case 'low': return t('reasoningLow')
      case 'medium': return t('reasoningMedium')
      case 'high': return t('reasoningHigh')
      case 'xhigh': return t('reasoningXHigh')
      case 'max': return t('reasoningMax')
      default: return level
    }
  }

  /** The row fields one candidate would write on this route. */
  const fieldsOf = (candidate: ModelDiscoveryView): Record<string, unknown> =>
    disclosedFields(candidate, (level, wire) =>
      declared && offered.levels.includes(level) && (!offered.levelsOnly || wire === level))

  /** What adopting a candidate adds to its configured row; empty when nothing is blank. */
  const fillOf = (model: ModelDraft, candidate: ModelDiscoveryView): Record<string, unknown> =>
    declared ? blankFields(model, fieldsOf(candidate)) : {}

  /** Describe what the source disclosed about one candidate, then what it left out. */
  const candidateFacts = (candidate: ModelDiscoveryView): string => {
    if (candidate.kind === 'image-generation') return t('purposeImage')
    const known: string[] = []
    const missing: string[] = []
    if (candidate.contextWindow === undefined) missing.push(t('fetchFieldContext'))
    else known.push(`${t('fetchFieldContext')} ${formatCapacity(candidate.contextWindow)}`)
    if (candidate.maxTokens === undefined) missing.push(t('fetchFieldOutput'))
    else known.push(`${t('fetchFieldOutput')} ${formatCapacity(candidate.maxTokens)}`)
    if (candidate.inputModalities === undefined) missing.push(t('fetchFieldImages'))
    else known.push(t(acceptsImages(candidate.inputModalities) ? 'fetchImages' : 'fetchNoImages'))
    const levels = Object.keys(candidate.reasoningEfforts ?? {})
    if (levels.length > 0) {
      const ordered = [...THINKING_LEVELS.filter(level => levels.includes(level))]
      known.push(`${t('fetchFieldReasoning')} ${ordered.map(levelLabel).join('/')}`)
    } else if (candidate.reasoning === undefined) missing.push(t('fetchFieldReasoning'))
    else known.push(t(candidate.reasoning ? 'fetchReasoningNoLevels' : 'fetchNoReasoning'))
    if (missing.length > 0) known.push(`${t('fetchNotListed')}${missing.join(t('fetchListSeparator'))}`)
    return known.join(' · ')
  }

  /** Say that a candidate is already configured and which blanks adopting it fills. */
  const configuredNote = (model: ModelDraft, candidate: ModelDiscoveryView): string => {
    const names: Readonly<Record<string, keyof typeof en>> = {
      name: 'modelName', contextWindow: 'fetchFieldContext', maxTokens: 'fetchFieldOutput',
      input: 'fetchFieldImages', reasoningEfforts: 'fetchFieldReasoning',
    }
    const filled = Object.keys(fillOf(model, candidate)).flatMap(key => names[key] === undefined ? [] : [t(names[key])])
    return filled.length === 0 ? t('fetchAdded') : `${t('fetchWillFill')}${filled.join(t('fetchListSeparator'))}`
  }

  /** Render the per-model reasoning declaration and gateway wire spellings. */
  const reasoningField = (model: ModelDraft, index: number): ReactNode => {
    const mode = modelReasoningMode(model)
    const efforts = reasoningEffortsOf(model['reasoningEfforts'])
    const { levels, levelsOnly } = offered
    const hasLevel = (level: string): boolean => Object.prototype.hasOwnProperty.call(efforts, level)
    return (
      <div className={styles['modelReasoning']}>
        {declared
          // Nothing sits below a declared row to inherit from, so its levels are either offered or not.
          ? (
            <>
              <div className={styles['modelField']}>
                <span className={styles['modelFieldLabel']}>{t('modelReasoning')}</span>
                <Switch
                  checked={mode === 'custom'}
                  label={`${t('modelReasoning')} ${index + 1}`}
                  disabled={disabled}
                  onChange={(next) => { setReasoningMode(index, next ? 'custom' : 'disabled') }}
                />
              </div>
              {mode === 'custom' ? null : <p className={styles['capacityHelp']}>{t('reasoningSwitchHelp')}</p>}
            </>
          )
          : (
            <label className={styles['modelField']}>
              <span className={styles['modelFieldLabel']}>{t('modelReasoning')}</span>
              <select
                className={`${styles['input']} ${styles['selectInput']}`}
                value={mode}
                aria-label={`${t('modelReasoning')} ${index + 1}`}
                disabled={disabled}
                onChange={(event) => { setReasoningMode(index, event.target.value as ReasoningMode) }}
              >
                <option value="inherit">{t('reasoningInherit')}</option>
                <option value="disabled">{t('reasoningDisabled')}</option>
                <option value="custom">{t('reasoningCustom')}</option>
              </select>
            </label>
          )}
        {mode !== 'custom' || levels.length === 0
          ? null
          : (
            <fieldset className={styles['reasoningLevels']}>
              <legend>{t('reasoningLevels')}</legend>
              {levels.map(level => (
                <div className={styles['reasoningLevel']} key={level}>
                  <label className={styles['modelCheckboxField']}>
                    <input
                      type="checkbox"
                      checked={hasLevel(level)}
                      aria-label={`${levelLabel(level)} ${index + 1}`}
                      disabled={disabled}
                      onChange={(event) => { toggleReasoningLevel(index, level, event.target.checked) }}
                    />
                    <span className={styles['modelFieldLabel']}>{levelLabel(level)}</span>
                  </label>
                  {hasLevel(level) && !levelsOnly
                    ? (
                      <input
                        className={styles['input']}
                        type="text"
                        value={effortText(model, level)}
                        placeholder={level === 'off' ? t('reasoningOffWirePlaceholder') : level}
                        aria-label={`${t('reasoningWire')} ${levelLabel(level)} ${index + 1}`}
                        disabled={disabled}
                        onChange={(event) => { editReasoningWire(index, level, event.target.value) }}
                      />
                    )
                    : null}
                </div>
              ))}
            </fieldset>
          )}
      </div>
    )
  }

  const discovery = useRef(0)
  useLayoutEffect(() => {
    setBusy(false)
    setFailure(undefined)
    setCandidates(undefined)
    return () => { discovery.current++ }
  }, [probe.settingsNs, probe.provider, probe.baseURL, probe.api, probe.apiKey])

  const fetchModels = async (): Promise<void> => {
    const request = ++discovery.current
    setBusy(true)
    setFailure(undefined)
    try {
      const response = await discoverModels(probe.settingsNs, {
        ...probe.provider === undefined ? {} : { provider: probe.provider },
        ...probe.baseURL === undefined || probe.baseURL.length === 0 ? {} : { baseURL: probe.baseURL },
        ...probe.api === undefined ? {} : { api: probe.api },
        ...probe.apiKey === undefined ? {} : { apiKey: probe.apiKey },
      })
      if (request !== discovery.current) return
      if (!response.ok) {
        setFailure(response.error.message)
        return
      }
      const found = response.value
      if (found.length === 0) {
        setFailure(t('fetchEmpty'))
        return
      }
      // A configured model starts checked only when the source fills one of its
      // blanks; adoption never rewrites a value the user set.
      const known = new Map(models.map(model => [textOf(model, 'id'), model]))
      setCandidateQuery('')
      setCandidates(found)
      setPicked(new Set(found.filter((candidate) => {
        const model = known.get(candidate.id)
        return model === undefined || Object.keys(fillOf(model, candidate)).length > 0
      }).map(candidate => candidate.id)))
    } catch (error) {
      if (request === discovery.current) setFailure(messageOf(error))
    } finally {
      if (request === discovery.current) setBusy(false)
    }
  }

  const closePicker = (): void => {
    setCandidates(undefined)
    setPicked(new Set())
    setCandidateQuery('')
  }

  const adoptPicked = (): void => {
    /* v8 ignore next -- the dialog only renders with candidates loaded */
    if (candidates === undefined) return
    const next = [...models]
    let changed = false
    for (const candidate of candidates) {
      if (!picked.has(candidate.id) || !candidate.id.trim()) continue
      const index = next.findIndex(model => textOf(model, 'id') === candidate.id)
      const model = next[index]
      if (model === undefined) {
        next.push({ id: candidate.id, ...fieldsOf(candidate) })
        changed = true
        continue
      }
      const fill = fillOf(model, candidate)
      if (Object.keys(fill).length === 0) continue
      next[index] = { ...model, ...fill }
      changed = true
      // An emptied capacity field keeps its text buffer, which would hide the filled value.
      for (const field of Object.keys(fill)) rowState.edit(index, field, undefined)
    }
    if (changed) onChange(next)
    closePicker()
  }

  const toggle = (id: string): void => {
    setPicked((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  const index = useMemo(() => new TextSearchIndex(candidates ?? [], candidate => ({
    fuzzy: [candidate.id, candidate.name],
  })), [candidates])
  const visibleCandidates = index.search(candidateQuery)
  const allVisibleCandidatesPicked = visibleCandidates.length > 0
    && visibleCandidates.every(candidate => picked.has(candidate.id))

  const toggleVisibleCandidates = (): void => {
    setPicked((current) => {
      const next = new Set(current)
      if (visibleCandidates.every(candidate => current.has(candidate.id))) {
        for (const candidate of visibleCandidates) next.delete(candidate.id)
      } else {
        for (const candidate of visibleCandidates) next.add(candidate.id)
      }
      return next
    })
  }

  // A route the adapter already describes answers without an endpoint; only a
  // draft with neither has nothing to ask about.
  const askable = probe.provider !== undefined || (probe.baseURL !== undefined && probe.baseURL.length > 0)
  return (
    <section className={styles['modelCatalog']} aria-label={t('models')}>
      <div className={styles['modelListHead']}>
        <div className={styles['modelCatalogHeading']}>
          <span className={styles['modelCatalogTitle']}>{t('models')}</span>
          {props.overridden === undefined
            ? null
            : (
              <span className={styles['modelCatalogMeta']}>
                {props.overridden ? t('modelsCustomized') : t('modelsInherited')}
              </span>
            )}
        </div>
        {props.overridden === true && props.onReset !== undefined
          ? (
            <button
              type="button"
              className={styles['linkButton']}
              disabled={disabled}
              onClick={() => {
                rowState.reset()
                props.onReset?.()
              }}
            >
              {t('resetModels')}
            </button>
          )
          : null}
        <button
          type="button"
          className={styles['linkButton']}
          disabled={disabled || busy || !askable || props.probeBlocked !== undefined}
          title={props.probeBlocked !== undefined
            ? t(props.probeBlocked)
            : askable ? undefined : t('fetchNeedsBaseUrl')}
          onClick={() => { void fetchModels() }}
        >
          {busy ? t('fetching') : t('fetchModels')}
        </button>
      </div>
      {models.length === 0 ? <p className={styles['modelEmpty']}>{t('modelsEmpty')}</p> : null}
      {models.map((model, index) => (
        <div key={rowState.rows[index]?.key} className={styles['modelEntry']} {...rowState.dropTarget(index)}>
          <div className={styles['modelRow']}>
            {rowState.controls(index)}
            <input
              className={styles['input']}
              type="text"
              value={textOf(model, 'id')}
              placeholder={t('modelId')}
              aria-label={`${t('modelId')} ${index + 1}`}
              disabled={disabled}
              onChange={(event) => { patch(index, { id: event.target.value }) }}
            />
            <input
              className={styles['input']}
              type="text"
              value={textOf(model, 'name')}
              placeholder={t('modelName')}
              aria-label={`${t('modelName')} ${index + 1}`}
              disabled={disabled}
              onChange={(event) => { patch(index, { name: event.target.value === '' ? undefined : event.target.value }) }}
            />
            <button
              type="button"
              className={styles['iconButton']}
              aria-label={`${t('modelAdvanced')} ${index + 1}`}
              aria-expanded={rowState.rows[index]?.expanded === true}
              title={t('modelAdvanced')}
              onClick={() => { rowState.toggle(index) }}
            >
              <IconChevron open={rowState.rows[index]?.expanded === true} />
            </button>
            <button
              type="button"
              className={`${styles['iconButton']} ${styles['iconButtonDanger']}`}
              aria-label={`${t('removeModel')} ${index + 1}`}
              title={t('removeModel')}
              disabled={disabled}
              onClick={() => {
                rowState.remove(index)
              }}
            >
              <IconTrash />
            </button>
          </div>
          {rowState.rows[index]?.expanded === true
            ? (
              <div className={styles['modelAdvanced']}>
                {offersImages
                  ? (
                    <label className={styles['modelField']}>
                      <span className={styles['modelFieldLabel']}>{t('modelPurpose')}</span>
                      <select
                        className={`${styles['input']} ${styles['selectInput']}`}
                        value={generatesImages(model) ? 'image-generation' : 'chat'}
                        aria-label={`${t('modelPurpose')} ${index + 1}`}
                        disabled={disabled}
                        onChange={(event) => { setPurpose(index, event.target.value === 'image-generation') }}
                      >
                        <option value="chat">{t('purposeChat')}</option>
                        <option value="image-generation">{t('purposeImage')}</option>
                      </select>
                    </label>
                  )
                  : null}
                {generatesImages(model) ? (
                  <>
                    <label className={styles['modelField']}>
                      <span className={styles['modelFieldLabel']}>{t('modelImageApi')}</span>
                      <select
                        className={`${styles['input']} ${styles['selectInput']}`}
                        value={textOf(model, 'imageApi')}
                        aria-label={`${t('modelImageApi')} ${index + 1}`}
                        disabled={disabled}
                        onChange={(event) => { patch(index, { imageApi: event.target.value === '' ? undefined : event.target.value }) }}
                      >
                        <option value="">{t('imageApiAuto')}</option>
                        {Object.entries(IMAGE_API_LABELS).map(([api, label]) => <option key={api} value={api}>{t(label)}</option>)}
                      </select>
                    </label>
                    <p className={styles['capacityHelp']}>{t('purposeImageHelp')}</p>
                  </>
                ) : (
                  <>
                    <p
                      id={`${capacityHelpPrefix}-capacity-${String(index)}`}
                      className={styles['capacityHelp']}
                    >
                      {t('modelCapacityHelp')}
                    </p>
                    <label className={styles['modelField']}>
                      <span className={styles['modelFieldLabel']}>{t('modelContextWindow')}</span>
                      <input
                        className={styles['input']}
                        type="text"
                        inputMode="numeric"
                        value={capacityText(model, index, 'contextWindow')}
                        placeholder={CAPACITY_HINT.contextWindow}
                        aria-label={`${t('modelContextWindow')} ${index + 1}`}
                        aria-describedby={`${capacityHelpPrefix}-capacity-${String(index)}`}
                        disabled={disabled}
                        onChange={(event) => { editCapacity(index, 'contextWindow', event.target.value) }}
                      />
                    </label>
                    <label className={styles['modelField']}>
                      <span className={styles['modelFieldLabel']}>{t('modelMaxTokens')}</span>
                      <input
                        className={styles['input']}
                        type="text"
                        inputMode="numeric"
                        value={capacityText(model, index, 'maxTokens')}
                        placeholder={CAPACITY_HINT.maxTokens}
                        aria-label={`${t('modelMaxTokens')} ${index + 1}`}
                        aria-describedby={`${capacityHelpPrefix}-capacity-${String(index)}`}
                        disabled={disabled}
                        onChange={(event) => { editCapacity(index, 'maxTokens', event.target.value) }}
                      />
                    </label>
                  </>
                )}
                <label className={styles['modelCheckboxField']}>
                  <input
                    type="checkbox"
                    checked={acceptsImages(model['input'])}
                    aria-label={`${t(generatesImages(model) ? 'modelEditsImages' : 'modelAcceptsImages')} ${index + 1}`}
                    disabled={disabled}
                    onChange={(event) => {
                      patch(index, { input: event.target.checked ? ['text', 'image'] : ['text'] })
                    }}
                  />
                  <span className={styles['modelFieldLabel']}>{t(generatesImages(model) ? 'modelEditsImages' : 'modelAcceptsImages')}</span>
                </label>
                {generatesImages(model) ? null : reasoningField(model, index)}
              </div>
            )
            : null}
        </div>
      ))}
      <button
        type="button"
        className={styles['addModelButton']}
        disabled={disabled}
        onClick={() => { onChange([...models, { id: '' }]) }}
      >
        {t('addModel')}
      </button>
      {failure !== undefined ? <p className={styles['error']}>{failure}</p> : null}
      <Modal
        open={candidates !== undefined}
        onClose={closePicker}
        title={t('fetchTitle')}
        closeLabel={t('close')}
        description={t('fetchDescription')}
        className={styles['fetchDialog'] as string}
        footer={(
          <>
            <Button variant="outline" onClick={closePicker}>{t('cancel')}</Button>
            <Button variant="outline" onClick={adoptPicked}>{t('fetchAdopt')}</Button>
          </>
        )}
      >
        <div className={styles['candidateToolbar']}>
          <input
            className={`${styles['input']} ${styles['candidateSearch']}`}
            type="search"
            value={candidateQuery}
            placeholder={t('fetchSearch')}
            aria-label={t('fetchSearch')}
            onChange={(event) => { setCandidateQuery(event.target.value) }}
          />
          <Button
            variant="ghost"
            size="sm"
            disabled={visibleCandidates.length === 0}
            onClick={toggleVisibleCandidates}
          >
            {t(allVisibleCandidatesPicked ? 'fetchDeselectAll' : 'fetchSelectAll')}
          </Button>
        </div>
        {visibleCandidates.length === 0
          ? <p className={styles['candidateEmpty']} role="status">{t('fetchNoMatches')}</p>
          : (
            <ul className={styles['candidateList']}>
              {visibleCandidates.map((candidate, position) => {
                const configured = models.find(model => textOf(model, 'id') === candidate.id)
                const factsId = `${capacityHelpPrefix}-candidate-${String(position)}`
                return (
                  <li key={candidate.id} className={styles['candidate']}>
                    <label className={styles['candidateLabel']}>
                      <input
                        type="checkbox"
                        checked={picked.has(candidate.id)}
                        aria-label={candidate.id}
                        aria-describedby={factsId}
                        onChange={() => { toggle(candidate.id) }}
                      />
                      <span className={styles['candidateBody']}>
                        <span className={styles['candidateId']}>{candidate.id}</span>
                        <span id={factsId} className={styles['candidateFacts']}>
                          {candidateFacts(candidate)}
                          {configured === undefined ? null : <span>{configuredNote(configured, candidate)}</span>}
                        </span>
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}
      </Modal>
    </section>
  )
}
