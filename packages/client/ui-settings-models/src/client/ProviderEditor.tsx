/**
 * One provider's editor card, hand-written per adapter family: the primary
 * field is a single write-only **API key** input (the page never asks for an
 * environment-variable name — a typed key stores through `credentials.set`
 * under the profile's reference, deriving `<ROUTE>_API_KEY` when the profile
 * has none. The pi-ai profile records that derivation as `apiKeyEnv` only when
 * a key is entered; a blank key materializes a reference-free profile for
 * provider-native authentication. A typed key on the DeepSeek section root
 * records the schema-default reference the same way, which marks the route as
 * user-configured for model governance without changing the resolved value);
 * the collapsed 自定义设置 area carries the per-family extras (`baseURL` for
 * both families, DeepSeek's id/name/context-window model catalog, and the
 * display name and wire protocol of a pi-ai route the adapter does not ship —
 * the two fields the create card asked that route for, editable here for the
 * same reason).
 * Reasoning effort is edited per model in the pi-ai model rows, because the
 * models under one provider may expose different levels. The editor writes
 * the profile's `reasoningEfforts` declarations while preserving fields that
 * remain owned by `settings.yaml`. Profile edits land as minimal `settings.mutate`
 * path ops against the stored section — the card names only the fields it can
 * see instead of rebuilding the whole subtree from a partial descriptor.
 */

import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { CredentialView, IApiClient, SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  DeepSeekModelsEditor, modelDrafts, validateDeepSeekModels, validatePiAiModels,
} from './DeepSeekModelsEditor.tsx'
import { apiKeyFailure } from './apiKey.ts'
import { EditorFooter } from './EditorFooter.tsx'
import { ModelListEditor } from './ModelListEditor.tsx'
import type { ModelDiscoveryProbe } from './ModelListEditor.tsx'
import { deriveKeyRef, messageOf, protocolChoices, reasoningLevelChoices } from './store.ts'
import { protocolNeedsKey } from './protocol-rules.ts'
import { protocolLabel } from './protocol-label.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import type { en } from './locales.ts'
import type { RescueModelsStore } from './rescue-store.ts'
import { ApiKeyInput } from './ApiKeyInput.tsx'
import styles from './ModelsSection.module.css'

/** Per-adapter-family curated field sets (unknown namespaces get the hint alone). */
type EditorLayout = 'deepseek' | 'pi-ai' | 'unknown'

/** The public DeepSeek endpoint shown as the deepseek base-URL placeholder. */
const DEEPSEEK_PUBLIC_BASE_URL = 'https://api.deepseek.com'

/** Props of {@link ProviderEditor}. */
export interface ProviderEditorProps {
  /** Provider route id. */
  provider: string
  /** Display name for the card title. */
  displayName: string
  /** Hide the title row (the add card renders its own provider select). */
  hideTitle?: boolean
  /**
   * Whether the adapter reports this route as hand-declared — absent from its
   * installed catalog. Such a route carries its own wire protocol, chosen when
   * it was created and editable here for the same reason; a catalog route's
   * models each carry theirs, so a route-level protocol there could only
   * override every one of them and the card does not offer it.
   */
  declared?: boolean
  /** Route endpoint the adapter uses when the profile sets no `baseURL`. */
  defaultBaseURL?: string
  /** Environment variables used to construct a provider endpoint. */
  baseURLEnv?: readonly string[]
  /** Authentication the route performs when the profile names no credential reference. */
  nativeAuth?: { env: readonly string[]; oauth: boolean }
  /** Directory-described credential states for the route's native references. */
  credentialChecks?: Readonly<Record<string, CredentialView>>
  /** The owning namespace view (schema, layers, secrets). */
  namespace: SettingsNamespaceView
  /** Settings-owned synchronous schema and immutable path operations. */
  schema: SettingsSchemaOperations
  /** Path from the section root to this provider's profile. */
  settingsPath: readonly string[]
  /** Wire faces for writes. */
  api: Pick<IApiClient, 'settings' | 'credentials'>
  /** Discovery probe for interrogating a provider endpoint. */
  discoverModels: ModelDiscoveryProbe
  /** Scoped rescue persistence keeps credentials and settings paths on the Host. */
  scoped?: RescueModelsStore
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Disable writes (read-only settings provider). */
  readOnly: boolean
  /** Credential namespace used when this card materializes a new key reference. */
  credentialScope?: 'personal' | 'organization' | 'project'
  /** Project id paired with a project credential scope. */
  projectId?: number
  /** Render only the credential field and actions, without provider settings. */
  credentialOnly?: boolean
  /** Require a newly entered credential before this editor can submit. */
  credentialRequired?: boolean
  /** Give the credential field initial focus when this editor mounts. */
  autoFocusCredential?: boolean
  /** Override the dismiss action key. */
  cancelLabelKey?: keyof typeof en
  /** Override the idle commit action key. */
  submitLabelKey?: keyof typeof en
  /** Override the in-flight commit action key. */
  submitBusyLabelKey?: keyof typeof en
  /** Close the editor; `changed` reports whether an Apply committed. */
  onClose: (changed: boolean) => void
  /** Report the editor's in-flight write so a surrounding mode switch can lock. */
  onBusyChange?: (busy: boolean) => void
}

/** A user-section subtree as a plain draft object (absent → empty). */
function draftAt(
  schema: SettingsSchemaOperations,
  namespace: SettingsNamespaceView,
  path: readonly string[],
): Record<string, unknown> {
  const subtree = schema.getPath(namespace.user, path)
  if (typeof subtree !== 'object' || subtree === null || Array.isArray(subtree)) return {}
  return structuredClone(subtree) as Record<string, unknown>
}

/**
 * The minimal path ops carrying `after` over `before`, both as the card sees
 * them. Only keys the card observed are named; fields absent from both sides
 * produce no op, which is why edits are path-addressed rather than a rebuilt
 * section.
 * @param base - path of the edited subtree inside the user section.
 * @param before - the subtree as loaded, or undefined when it is new.
 * @param after - the subtree as edited.
 * @returns ordered set/unset ops; empty when nothing changed.
 */
export function pathOps(
  base: readonly string[],
  before: unknown,
  after: Record<string, unknown>,
): SettingsPathOpView[] {
  const previous = typeof before === 'object' && before !== null && !Array.isArray(before)
    ? before as Record<string, unknown>
    : {}
  const ops: SettingsPathOpView[] = []
  for (const [key, value] of Object.entries(after)) {
    if (JSON.stringify(previous[key]) === JSON.stringify(value)) continue
    ops.push({ op: 'set', path: [...base, key], value })
  }
  for (const key of Object.keys(previous)) {
    if (!(key in after)) ops.push({ op: 'unset', path: [...base, key] })
  }
  return ops
}

/** The editor layout the owning namespace selects. */
function layoutOf(ns: string): EditorLayout {
  if (ns === 'llm-deepseek') return 'deepseek'
  if (ns === 'llm-pi-ai') return 'pi-ai'
  return 'unknown'
}

/** The credential reference this profile resolves keys through. */
function refFor(
  schema: SettingsSchemaOperations,
  namespace: SettingsNamespaceView,
  path: readonly string[],
  provider: string,
  scope: 'personal' | 'organization' | 'project',
  projectId?: number,
): string {
  const profile = schema.getPath(namespace.value, path)
  const named = typeof profile === 'object' && profile !== null
    ? (profile as { apiKeyEnv?: unknown }).apiKeyEnv
    : undefined
  return typeof named === 'string' && named.length > 0 ? named : deriveKeyRef(provider, scope, projectId)
}

/**
 * Render one provider's editing card.
 * @param props - the addressed profile plus wire faces and copy.
 * @returns the editor card.
 */
export function ProviderEditor(props: ProviderEditorProps): ReactNode {
  const { namespace, schema, settingsPath, api, discoverModels, t } = props
  const [draft, setDraft] = useState<Record<string, unknown>>(() => draftAt(schema, namespace, settingsPath))
  const [keyDraft, setKeyDraft] = useState('')
  const [removingKey, setRemovingKey] = useState<string>()
  const [keyStates, setKeyStates] = useState<Record<string, CredentialView>>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const { onBusyChange } = props
  useEffect(() => { onBusyChange?.(busy) }, [busy, onBusyChange])
  // A settings success advances both retry baselines immediately. Keeping the
  // derived fields in the draft prevents a pushed namespace refresh from
  // turning them into deletions when the following credential write is retried.
  const [committedOriginal, setCommittedOriginal] = useState<unknown>(
    () => schema.getPath(namespace.user, settingsPath),
  )
  const [expectedRevision, setExpectedRevision] = useState(() => namespace.revision)
  const root = useMemo(() => schema.rehydrate(namespace.schema), [namespace.schema, schema])
  const node = useMemo(() => schema.nodeAtPath(root, settingsPath), [root, schema, settingsPath])
  const fallback = schema.getPath(namespace.value, settingsPath)
  const disabled = props.readOnly || busy
  const layout = layoutOf(namespace.ns)
  const keyRef = refFor(schema, namespace, settingsPath, props.provider, props.credentialScope ?? 'personal', props.projectId)
  const namedRefValue = schema.getPath(fallback, ['apiKeyEnv'])
  const namedRef = typeof namedRefValue === 'string' && namedRefValue.trim().length > 0 ? namedRefValue : undefined
  const endpointEnv = props.baseURLEnv ?? []
  const nativeAuth = namedRef === undefined ? props.nativeAuth : undefined
  // A named reference is the only credential the adapter reads for this
  // route. Without one, a catalog route authenticates the way the directory
  // reports, and a declared route sends no key at all.
  const authRefs = useMemo(
    () => namedRef === undefined
      ? (nativeAuth?.env ?? []).filter(ref => !(props.baseURLEnv ?? []).includes(ref))
      : [namedRef],
    [namedRef, nativeAuth, props.baseURLEnv],
  )
  // The same schema read the create card makes, so the choices offered here
  // and there cannot drift apart: both come from the adapter's own `Config`.
  // Only the pi-ai layout has a per-route protocol for the read to find, and
  // it rehydrates the whole section schema, so the other layouts skip it.
  const protocols = useMemo(
    () => layout === 'pi-ai' ? protocolChoices(namespace, schema) : [],
    [layout, namespace, schema],
  )
  // Only a hand-declared pi-ai route's rows edit reasoning levels — the one
  // model list with no installed catalog behind it — so only there are the
  // levels read out of the adapter's schema.
  const reasoningLevels = useMemo(
    () => layout === 'pi-ai' && props.declared === true ? reasoningLevelChoices(namespace, schema) : undefined,
    [layout, props.declared, namespace, schema],
  )

  useEffect(() => {
    if (props.scoped) return
    let stale = false
    setKeyStates({})
    // The key states are placeholder hints, not a precondition for editing:
    // neither a business rejection nor a transport failure may reach the
    // browser as an unhandled rejection, so the card simply renders without
    // the "already configured" hint.
    void api.credentials.describe({ refs: [...new Set([keyRef, ...authRefs])] }).then(
      (response) => {
        if (stale || !response.result.ok) return
        setKeyStates(response.result.value.credentials)
      },
      () => undefined,
    )
    return () => { stale = true }
  }, [api.credentials, keyRef, authRefs, props.scoped])
  const keyState = props.scoped?.credential(props.provider) ?? keyStates[keyRef]

  const stringAt = (source: unknown, key: string): string | undefined => {
    const value = schema.getPath(source, [key])
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined
  }
  const setField = (key: string, next: string | undefined): void => {
    // A value of nothing but whitespace is cleared, not stored: `stringAt`
    // already reports it as absent, so the field would otherwise render empty
    // while the draft still carried the spaces into `settings.yaml`, where
    // both adapters would accept that non-empty string as a real value.
    const value = next === undefined || next.trim().length === 0 ? undefined : next
    setDraft(current => value === undefined
      ? schema.deletePath(current, [key])
      : schema.setPath(current, [key], value))
  }

  // Each adapter owns a different capability vocabulary: direct DeepSeek
  // catalogs declare `inputModalities`, while pi-ai rows declare `input` and
  // `reasoningEfforts`. Shared id/name/capacity checks remain in both paths,
  // but an unrelated family's fields must not block this card.
  const probeApi = stringAt(draft, 'api') ?? stringAt(fallback, 'api')
  const ownedModels = schema.getPath(draft, ['models'])
  const modelFailure = layout === 'deepseek'
    ? validateDeepSeekModels(ownedModels)
    : layout === 'pi-ai'
      ? validatePiAiModels(ownedModels, probeApi)
      : undefined
  // An organization provider can never be enabled without a model, so an
  // owned empty list is a delete-the-provider decision, not a valid write —
  // the organization validator would reject it with a raw path message.
  const missingRequiredModels = (props.scoped || props.credentialScope === 'organization')
    && Array.isArray(ownedModels) && ownedModels.length === 0
  const keyFailure = apiKeyFailure(keyDraft)
  // What a probe or a write must carry: the typed key with paste whitespace
  // removed. A blank field yields an empty string, which both call sites read
  // as "no key supplied" rather than as a key — that is how a card whose
  // provider already has a stored key is edited without re-entering it.
  const keyValue = keyDraft.trim()
  const savedPersonalKey = keyState?.configured === true && keyState.source === 'file'
    && keyState.writable && !props.scoped && (props.credentialScope ?? 'personal') === 'personal'
  const clearingKey = savedPersonalKey && removingKey === keyRef && keyDraft.length === 0
  const mustProvideKey = props.declared === true && protocolNeedsKey(probeApi)
    && (clearingKey || keyState?.configured !== true)
  const credentialRequiredFailure = (mustProvideKey || (props.credentialRequired === true && keyDraft.length > 0))
    && keyValue.length === 0
    ? 'keyRequired' as const
    : undefined
  const shownKeyFailure = credentialRequiredFailure ?? keyFailure
  // What the form currently shows, which is what an interrogation must ask:
  // an edited-but-unsaved endpoint, and a key typed but not yet stored.
  const probeBaseURL = stringAt(draft, 'baseURL') ?? (props.scoped ? undefined : stringAt(fallback, 'baseURL'))
  const probe = {
    settingsNs: namespace.ns,
    // Naming the route lets an adapter that already describes it answer from
    // its own registry — better metadata, no network call, no endpoint needed.
    provider: props.provider,
    ...probeBaseURL === undefined ? {} : { baseURL: probeBaseURL },
    ...probeApi === undefined ? {} : { api: probeApi },
    ...keyValue.length === 0 ? {} : { apiKey: keyValue },
  }
  /**
   * The write for this card, or a failure message. Every edit travels as
   * path ops against the STORED section: the draft comes from the redacted
   * descriptor, so a wholesale replace rebuilt from it could delete fields
   * outside the card. Ops name only the fields this card can see.
   */
  const applyOnce = async (): Promise<string | undefined> => {
    if (props.scoped) return props.scoped.save('save', props.provider, draft, keyValue)
    const ns = namespace.ns
    // A provider names the conventional reference when this page stores a key.
    // Native pi-ai profiles preserve an inherited reference when one exists.
    const recordsKeyRef = keyValue.length > 0
      && stringAt(draft, 'apiKeyEnv') === undefined
      && (layout === 'deepseek'
        || (layout === 'pi-ai' && stringAt(fallback, 'apiKeyEnv') === undefined))
    const next = recordsKeyRef
      ? schema.setPath(draft, ['apiKeyEnv'], keyRef)
      : draft
    if (props.credentialOnly !== true) {
      // The same family-specific checker gates the submit button, so a card
      // cannot reach this with a bad row; it stays because the schema check
      // below would refuse the write with a message naming a path instead of
      // the row, and because nothing but this function decides what is written.
      const failure = layout === 'deepseek'
        ? validateDeepSeekModels(schema.getPath(next, ['models']))
        : layout === 'pi-ai'
          ? validatePiAiModels(schema.getPath(next, ['models']), probeApi)
          : undefined
      /* v8 ignore next 3 -- unreachable from the card: the same failure disables submit */
      if (failure !== undefined) {
        return `${t('model')} ${String(failure.index + 1)}: ${t(failure.key)}`
      }
      /* v8 ignore next 3 -- unreachable from the card: the same check disables submit */
      if (props.credentialScope === 'organization'
        && Array.isArray(schema.getPath(next, ['models']))
        && (schema.getPath(next, ['models']) as unknown[]).length === 0) {
        return t('providerModelsRequired')
      }
    }
    /* v8 ignore next -- apply is only reachable from the rendered card, which required a resolved node */
    if (props.credentialOnly !== true && node !== undefined && settingsPath.length === 0) {
      const sectionError = schema.validate(node, next)
      if (sectionError !== undefined) return sectionError
    }
    const materializesNativeProfile = layout === 'pi-ai'
      && fallback === undefined
      && committedOriginal === undefined
      && Object.keys(next).length === 0
    const ops: SettingsPathOpView[] = props.credentialOnly === true
      ? []
      : materializesNativeProfile
        ? [{ op: 'set', path: [...settingsPath], value: {} }]
        : pathOps(settingsPath, committedOriginal, next)
    if (ops.length > 0) {
      const response = await api.settings.mutate({ ns, ops, expectedRevision })
      if (!response.result.ok) {
        return response.result.error.code === 'settings-conflict'
          ? t('conflict')
          : response.result.error.message
      }
      setCommittedOriginal(schema.getPath(response.result.value.user, settingsPath))
      setExpectedRevision(response.result.value.revision)
      setDraft(next)
    }
    if (clearingKey) {
      const removed = await api.credentials.unset({ ref: keyRef })
      if (!removed.result.ok) return removed.result.error.message
      setRemovingKey(undefined)
    } else if (keyValue.length > 0) {
      const stored = await api.credentials.set({ ref: keyRef, value: keyValue })
      if (!stored.result.ok) return stored.result.error.message
    }
    setKeyDraft('')
    return undefined
  }

  const apply = async (): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      const failure = await applyOnce()
      if (failure !== undefined) {
        setFailure(failure)
        return
      }
      props.onClose(true)
    } catch (error) {
      // A transport failure (disconnect, a request the host refuses) rejects
      // rather than answering; without this the card would stay busy forever
      // with no error shown.
      setFailure(messageOf(error))
    } finally {
      setBusy(false)
    }
  }

  if (node === undefined) {
    // A directory entry addressing a position its schema cannot resolve is a
    // host-side inconsistency; showing it beats a blank card.
    return <p className={styles['error']}>{props.provider}: {t('settingsPathUnresolvable')}</p>
  }

  const keyLocked = keyState?.writable === false

  /**
   * The catalog beneath the user layer: what the composition entry pinned, or
   * else the schema default that `resolve` would supply. The effective value
   * cannot answer this — it still carries the stored override until the unset
   * is applied, so reading it would echo that override straight back the
   * moment reset drops it, leaving the rows unchanged until a reload.
   */
  const inheritedModels = (): unknown => {
    const pinned = schema.getPath(namespace.base, [...settingsPath, 'models'])
    return pinned ?? schema.nodeAtPath(root, [...settingsPath, 'models'])?.meta.default
  }

  /**
   * The curated fields of one known adapter family. The family arrives
   * narrowed so the per-family branches below are total: an unknown namespace
   * renders the hint instead and never reaches this body.
   */
  const curatedFields = (family: 'deepseek' | 'pi-ai'): ReactNode => {
    // What a hand-declared route names for itself and nothing else can supply.
    // A whole-section `llm-deepseek` profile is a composition fact with no
    // per-route identity for its schema to carry, hence the family test.
    const ownsIdentity = family === 'pi-ai' && props.declared === true
    const customModels = schema.getPath(draft, ['models'])
    const modelsOverridden = schema.hasPath(draft, ['models'])
    const models = modelDrafts(modelsOverridden ? customModels : inheritedModels())
    const defaultContextWindow = schema.getPath(fallback, ['defaultContextWindow'])
    const defaultMaxTokens = schema.getPath(fallback, ['maxTokens'])
    const baseURL = stringAt(fallback, 'baseURL') ?? props.defaultBaseURL
    const endpointHint = family === 'deepseek' ? t('deepSeekEndpointHint')
      : baseURL === undefined && endpointEnv.length > 0
        ? t('baseUrlEnvironment').replace('{env}', () => endpointEnv.join(', '))
        : undefined
    // Display method-neutral references without changing the adapter's lookup.
    const visibleRefs = authRefs.filter(ref => !ref.toLowerCase().includes('oauth'))
    const keyHint = visibleRefs[0]
    const checkedRefs = authRefs.map(ref => [
      ref, keyStates[ref] ?? props.credentialChecks?.[ref],
    ] as const)
    const detected = checkedRefs.find(([, info]) => info?.configured === true)
    const detectedRef = detected?.[0]
    const detectedVisibleRef = detectedRef === undefined || !visibleRefs.includes(detectedRef) ? undefined : detectedRef
    const missingRefs = checkedRefs.length > 0 && checkedRefs.every(([, info]) => info?.configured === false)
    const savedCredential = detected?.[1]?.source === 'file'
      || (keyState?.configured === true && keyState.source === 'file')
    const credentialHint = keyDraft.length > 0 || savedCredential || keyHint === undefined || props.credentialRequired === true
      ? undefined
      : t(detectedRef === undefined ? missingRefs ? 'keyFallbackMissing' : 'keyFallbackUnchecked'
        : detectedVisibleRef === undefined ? 'keyFallbackDetectedHidden' : 'keyFallbackDetected')
        .replace('{hint}', () => detectedVisibleRef ?? keyHint)
    const keyHelp = visibleRefs.length === 0
      ? undefined
      : t('keyHelp').replace('{env}', () => visibleRefs.join(' / '))
    const authHelp = keyHelp === undefined ? null : (
      <Tooltip label={keyHelp} side="right" delayMs={0} focusDelayMs={0} portal openOnClick>
        <button type="button" className={styles['helpButton']} aria-label={t('authHelp')}>?</button>
      </Tooltip>
    )
    // A provider with no native key authentication has no key for this field to store.
    const keylessNativeAuth = nativeAuth?.env.length === 0 && nativeAuth.oauth
    const keyPlaceholder = keyLocked
      ? t('keyEnvLocked')
      : keyHint === undefined || props.credentialRequired === true
        ? keyState?.configured === true && props.credentialRequired !== true
          ? t('keyStored')
          : family === 'pi-ai' && !props.scoped ? t('keyPlaceholderNative') : t('keyPlaceholder')
        : t(savedCredential ? 'keyPlaceholderSaved' : 'keyPlaceholderFallback').replace('{hint}', () => keyHint)
    /** What both family editors take: the rows, whose layer owns them, and the two writes. */
    const catalogProps = {
      models,
      ...reasoningLevels === undefined ? {} : { reasoningLevels },
      overridden: modelsOverridden,
      t,
      disabled,
      onChange: (next: Record<string, unknown>[]) => {
        setDraft(current => schema.setPath(current, ['models'], next))
      },
      ...(props.scoped || props.credentialScope === 'organization')
        ? {}
        : { onReset: () => { setDraft(current => schema.deletePath(current, ['models'])) } },
    }
    return (
      <>
        {keylessNativeAuth
          ? null
          : (
            <div className={styles['field']}>
              <span className={styles['fieldLabel']}>{t('keyInput')}{authHelp}</span>
              <ApiKeyInput
                t={t}
                value={keyDraft}
                saved={savedPersonalKey && !clearingKey && props.credentialRequired !== true && !props.autoFocusCredential}
                {...props.credentialOnly || protocolNeedsKey(probeApi) ? {} : {
                  onClear: () => { setKeyDraft(''); setRemovingKey(keyRef) },
                }}
                placeholder={keyPlaceholder}
                aria-label={t('keyInput')}
                aria-invalid={shownKeyFailure !== undefined}
                aria-describedby={credentialHint === undefined ? undefined : `${props.provider}-credential-hint`}
                required={props.credentialRequired === true}
                autoFocus={props.autoFocusCredential === true}
                disabled={disabled || keyLocked}
                onChange={(event) => {
                  setRemovingKey(undefined)
                  setKeyDraft(event.target.value)
                }}
              />
              {clearingKey ? <p className={styles['notice']}>{t('keyRemovePending')}</p> : null}
              {credentialHint === undefined
                ? null
                : (
                  <p
                    id={`${props.provider}-credential-hint`}
                    className={styles[missingRefs ? 'notice' : detectedRef === undefined ? 'advancedHint' : 'savedNotice']}
                  >
                    {credentialHint}
                  </p>
                )}
              {shownKeyFailure === undefined ? null : <p className={styles['error']}>{t(shownKeyFailure)}</p>}
            </div>
          )}
        {props.credentialOnly === true ? null : <details className={styles['customized']} open={props.scoped !== undefined || undefined}>
          <summary className={styles['customizedSummary']}>{t('customized')}</summary>
          <div className={styles['customizedBody']}>
            {/* The name and the protocol are the create card's two remaining
                profile fields; a route the adapter ships defaults both from
                its catalog entry and neither belongs on its card. */}
            {ownsIdentity
              ? (
                <div className={styles['field']}>
                  <span className={styles['fieldLabel']}>{t('customDisplayName')}</span>
                  <input
                    className={styles['input']}
                    type="text"
                    value={stringAt(draft, 'displayName') ?? ''}
                    // What this route is called the moment the field is
                    // cleared, which is the layer beneath the one this field
                    // edits: a `cordis.yml` may pin a name for a route the
                    // catalog does not ship, and only when nothing does is
                    // the answer the route id. Reading the effective value
                    // instead would echo the stored override back as the
                    // thing clearing restores.
                    placeholder={stringAt(schema.getPath(namespace.base, settingsPath), 'displayName')
                      ?? props.provider}
                    aria-label={t('customDisplayName')}
                    disabled={disabled}
                    onChange={(event) => { setField('displayName', event.target.value) }}
                  />
                </div>
              )
              : null}
            <div className={styles['field']}>
              <span className={styles['fieldLabel']}>{t('baseUrl')}</span>
              <input
                className={styles['input']}
                type="text"
                value={stringAt(draft, 'baseURL') ?? ''}
                placeholder={family === 'deepseek'
                  ? DEEPSEEK_PUBLIC_BASE_URL
                  : baseURL === undefined
                    ? t(endpointEnv.length > 0 ? 'baseUrlConfigured' : 'baseUrlDefault')
                    : t('baseUrlPlaceholder').replace('{url}', () => baseURL)}
                aria-label={t('baseUrl')}
                aria-describedby={endpointHint === undefined ? undefined : `${props.provider}-endpoint-hint`}
                disabled={disabled}
                onChange={(event) => {
                  setField('baseURL', event.target.value === '' ? undefined : event.target.value)
                }}
              />
              {endpointHint === undefined
                ? null
                : <p id={`${props.provider}-endpoint-hint`} className={styles['advancedHint']}>{endpointHint}</p>}
            </div>
            {/* The protocol sits beside the endpoint it describes, as it does
                on the create card. */}
            {ownsIdentity
              ? (
                <div className={styles['field']}>
                  <span className={styles['fieldLabel']}>{t('customApi')}</span>
                  <select
                    className={`${styles['input']} ${styles['selectInput']}`}
                    value={probeApi ?? ''}
                    aria-label={t('customApi')}
                    disabled={disabled}
                    onChange={(event) => { setField('api', event.target.value) }}
                  >
                    {/* A profile naming no protocol — hand-written into
                        settings.yaml with no model to need one — selects
                        nothing rather than reading as if it had picked the
                        first choice. The option is named because a screen
                        reader announces it either way, and an empty one is
                        announced as a choice with no identity. */}
                    {probeApi === undefined ? <option value="">{t('customApiUnset')}</option> : null}
                    {protocols.filter(choice => !props.scoped || props.scoped.protocols.includes(choice))
                      .map(choice => <option key={choice} value={choice}>{protocolLabel(t, choice)}</option>)}
                  </select>
                </div>
              )
              : null}
            {/* Both families edit the same rows through the same contract; only
                the extras differ — DeepSeek's inherited capacities, pi-ai's
                endpoint interrogation. */}
            {family === 'deepseek'
              ? (
                <DeepSeekModelsEditor
                  {...catalogProps}
                  defaultContextWindow={typeof defaultContextWindow === 'number'
                    ? defaultContextWindow
                    : undefined}
                  defaultMaxTokens={typeof defaultMaxTokens === 'number' ? defaultMaxTokens : undefined}
                />
              )
              : <ModelListEditor {...catalogProps} probe={probe} probeBlocked={clearingKey ? 'keyRemovePending' : shownKeyFailure} discoverModels={discoverModels} />}
          </div>
        </details>}
      </>
    )
  }

  return (
    <div className={props.credentialOnly === true ? styles['addBlock'] : styles['editor']}>
      {props.hideTitle === true
        ? null
        : (
          <div className={styles['editorHeader']}>
            <span className={styles['editorTitle']}>{props.displayName}</span>
            {props.provider !== props.displayName
              ? <span className={styles['editorRoute']}>{props.provider}</span>
              : null}
          </div>
        )}
      {layout === 'unknown'
        ? <p className={styles['advancedHint']}>{`${t('advancedHint')} (${namespace.ns})`}</p>
        : curatedFields(layout)}
      {failure !== undefined ? <p className={styles['error']}>{failure}</p> : null}
      {props.credentialOnly === true || modelFailure === undefined
        ? null
        : (
          <p className={styles['advancedHint']}>
            {`${t('model')} ${String(modelFailure.index + 1)}: ${t(modelFailure.key)}`}
          </p>
        )}
      {missingRequiredModels && props.credentialOnly !== true
        ? <p className={styles['advancedHint']}>{t('providerModelsRequired')}</p>
        : null}
      <EditorFooter
        t={t}
        busy={busy}
        submitDisabled={disabled || layout === 'unknown'
          || (props.credentialOnly !== true && (modelFailure !== undefined || missingRequiredModels))
          || shownKeyFailure !== undefined
          || (props.credentialRequired === true && keyValue.length === 0)}
        submitLabelKey={props.submitLabelKey ?? 'apply'}
        submitBusyLabelKey={props.submitBusyLabelKey ?? 'applying'}
        {...props.cancelLabelKey === undefined ? {} : { cancelLabelKey: props.cancelLabelKey }}
        onCancel={() => { props.onClose(false) }}
        onSubmit={() => { void apply() }}
      />
    </div>
  )
}
