/**
 * Models settings section: the provider rows joined from the configurable
 * directory, settings namespaces, and credential states, with one editor
 * card at a time. Rows expose only confirmed API-key state through accessible
 * solid configured or missing dots. A whole-section provider without a
 * configured key renders as its open setup card instead of a row, but only in
 * the first-run posture — no provider on the page can serve requests yet — and
 * only until the user closes that card; the add flow is a card carrying the
 * dormant-provider select. Each card kind owns its own open state, so closing
 * one never discards a draft in another. Every mutation writes through the
 * wire, while a provider removal first requires confirmation; the page
 * re-renders from pushed invalidations or the post-apply reload.
 */

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { ConfigurableProviderView, CredentialView, IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import { Button, IconPlusOutline16, Modal, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from './slot-contract.ts'
import type { SettingsSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client'
import { CustomProviderCard } from './CustomProviderCard.tsx'
import type { ModelDiscoveryProbe } from './ModelListEditor.tsx'
import { deriveKeyRef, messageOf, protocolChoices, providerUsable, reasoningLevelChoices } from './store.ts'
import type { ModelsSettingsStore, ProviderRow } from './store.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import { ProviderEditor, type ProviderEditorProps } from './ProviderEditor.tsx'
import { RescueModelsStore } from './rescue-store.ts'
import type { ProjectModelsApi } from './project-store.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

/** Project Provider ids are persisted in a slug column and become runtime route suffixes. */
const PROJECT_PROVIDER_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** Injected dependencies of {@link ModelsSection} (slot `inject`). */
export interface ModelsSectionInjected {
  /** Use the dedicated rescue endpoint instead of privileged Host RPCs. */
  rescueModels?: boolean
  /** The page store (loaded on mount, refreshed on pushed invalidations). */
  controller: ModelsSettingsStore
  hooks: {
    /** Page snapshot bound by the UI renderer as useSnapshot. */
    snapshot: ModelsSettingsStore['store']
  }
  /** Wire faces the editor writes through. */
  api: Pick<IApiClient, 'settings' | 'credentials'>
  /** Discovery probe for interrogating a provider endpoint. */
  discoverModels: ModelDiscoveryProbe
  /** Settings schema and immutable path callbacks. */
  schema: SettingsSchemaOperations
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Which ownership layer this surface edits. Personal is the default. */
  managementScope?: 'personal' | 'organization' | 'project'
  /** Project id paired with project-owned Provider settings. */
  projectId?: number
  /** Resolve a cached project-owned Models binding for the requested scope. */
  projectBinding?: (projectId: number) => {
    controller: ModelsSettingsStore
    api: ProjectModelsApi
    discoverModels: ModelDiscoveryProbe
  } | undefined
  /** Route pattern used by the custom-provider creation card. */
  providerIdPattern?: RegExp
}

/**
 * Props delivered by the slot outlet: the inject face spread flat (the
 * renderer erases the share boundary at the render call).
 */
type ModelsChildSlots = 'settings.models.provider-card' | 'settings.models.footer'
type ModelsRenderSlot = PropsRenderSlots<ModelsChildSlots>['renderSlot']

export type ModelsSectionProps = Partial<SettingsSectionOwnerProps>
  & Partial<InjectFace<ModelsSectionInjected>>
  & PropsRenderSlots<ModelsChildSlots>
  & {
    /** Notify an embedding document while provider forms or their writes need to stay mounted. */
    onEditingChange?: (editing: boolean) => void
  }

type ModelsSectionFace = InjectFace<ModelsSectionInjected> & Partial<SettingsSectionOwnerProps>

/** Provider identity shared by row actions and confirmation copy. */
export interface ProviderIdentity {
  /** Stable provider route id. */
  provider: string
  /** Human-facing provider name. */
  displayName: string
}

/** One existing row or dormant directory entry addressed by an editor action. */
interface EditorTarget extends ProviderIdentity {
  settingsNs: string
  settingsPath: readonly string[]
  /** Writable credential identified under this page's conventional reference. */
  credentialRef?: string
  /** The adapter reports this route as one it does not ship (see {@link ProviderEditorProps.declared}). */
  declared?: boolean
  /** Route endpoint the adapter uses when the profile sets no `baseURL`. */
  defaultBaseURL?: string
  /** Environment variables used to construct a provider endpoint. */
  baseURLEnv?: readonly string[]
  /** Authentication the route performs when the profile names no credential reference. */
  nativeAuth?: ConfigurableProviderView['nativeAuth']
  /** Described state for the route's native authentication references. */
  credentialChecks?: Record<string, CredentialView>
}

/** Values that vary around the shared provider-editor rendering. */
interface ProviderEditorRenderProps extends Pick<
  ProviderEditorProps,
  'namespace' | 'schema' | 'api' | 'discoverModels' | 'scoped' | 't' | 'readOnly' | 'credentialScope' | 'projectId' | 'onClose'
> {
  target: EditorTarget
}

/** Render an editor for either the setup posture or an expanded provider row. */
function renderProviderEditor({ target, ...props }: ProviderEditorRenderProps): ReactNode {
  return (
    <ProviderEditor
      provider={target.provider}
      displayName={target.displayName}
      settingsPath={target.settingsPath}
      {...target.declared === true ? { declared: true } : {}}
      {...target.defaultBaseURL === undefined ? {} : { defaultBaseURL: target.defaultBaseURL }}
      {...target.baseURLEnv === undefined ? {} : { baseURLEnv: target.baseURLEnv }}
      {...target.nativeAuth === undefined ? {} : { nativeAuth: target.nativeAuth }}
      {...target.credentialChecks === undefined ? {} : { credentialChecks: target.credentialChecks }}
      {...props}
    />
  )
}

/**
 * Remove one user-added provider and its page-managed credential. Credential
 * removal comes first so a second-step failure leaves the provider row visible
 * and the whole operation safely retryable; both unsets are idempotent.
 * The settings removal names the profile rather than rebuilding its whole
 * namespace from a partial view.
 * @param api - settings and credential wire faces.
 * @param controller - the page store to refresh, omitted when the project page owns the post-write read.
 * @param target - the provider's settings address and optional managed credential.
 * @returns a failure message, or undefined after the writes and any requested reload.
 */
export async function removeProviderProfile(
  api: Pick<IApiClient, 'settings' | 'credentials'>,
  controller: ModelsSettingsStore | undefined,
  target: { settingsNs: string; settingsPath: readonly string[]; credentialRef?: string },
): Promise<string | undefined> {
  try {
    if (target.credentialRef !== undefined) {
      const credential = await api.credentials.unset({ ref: target.credentialRef })
      if (!credential.result.ok) return credential.result.error.message
    }
    const response = await api.settings.mutate({
      ns: target.settingsNs,
      ops: [{ op: 'unset', path: [...target.settingsPath] }],
    })
    if (!response.result.ok) return response.result.error.message
  } catch (error) {
    // The transport rejected rather than answering; the caller must be able
    // to retry the idempotent operation instead of the row silently staying.
    return messageOf(error)
  }
  if (controller === undefined) return undefined
  try {
    await controller.load()
  } catch (error) {
    // The removal committed but the refresh rejected: report it so the row's
    // stale presence is not mistaken for a failed delete.
    return messageOf(error)
  }
  return undefined
}

/**
 * Whether a whole-section provider still needs its first key: an unconfigured
 * credential opens the setup card instead of showing a row. This is the
 * first-run posture alone — a user who can already reach some provider gets an
 * ordinary row with the missing-key dot, since nothing here is blocking them.
 * @param row - the joined provider row.
 * @param anyUsable - whether any joined row can already serve requests.
 * @returns whether to render the setup card.
 */
export function needsSetup(row: ProviderRow, anyUsable: boolean): boolean {
  if (anyUsable) return false
  if (row.entry.settingsPath.length > 0) return false
  return row.credential?.configured !== true
}

/**
 * The provider-card seat's credential fact: the reference this page would
 * use for the row — the profile's `apiKeyEnv`, or the page's own derived
 * reference while the profile names none — confirmed configured. The
 * derived half keeps the seat consistent with the editor on the
 * add-provider draft, whose dormant row names no reference yet.
 * @param row - the joined provider row.
 * @returns whether the seat may report a configured key.
 */
function keyConfiguredOf(row: ProviderRow): boolean {
  return row.apiKeyEnv !== undefined
    ? row.credential?.configured === true
    : row.derivedCredential?.configured === true
      || Object.values(row.credentialChecks ?? {}).some(info => info.configured)
}

function targetOf(row: ProviderRow, managementScope: 'personal' | 'organization' | 'project', projectId?: number): EditorTarget {
  const managedRef = deriveKeyRef(row.entry.provider, managementScope, projectId)
  const credentialRef = row.apiKeyEnv !== undefined
    && row.credential?.configured === true
    && row.credential.writable
    && (managementScope !== 'personal' || row.apiKeyEnv === managedRef)
    ? row.apiKeyEnv
    : undefined
  return {
    provider: row.entry.provider,
    displayName: row.entry.displayName,
    settingsNs: row.entry.settingsNs,
    settingsPath: row.entry.settingsPath,
    ...credentialRef === undefined ? {} : { credentialRef },
    // Absent is not "shipped": an adapter that answers nothing leaves the
    // route-level fields only a declared route owns off the card, exactly as
    // it leaves the custom tag off the row.
    ...row.entry.declared === true ? { declared: true } : {},
    ...row.entry.defaultBaseURL === undefined ? {} : { defaultBaseURL: row.entry.defaultBaseURL },
    ...row.entry.baseURLEnv === undefined ? {} : { baseURLEnv: row.entry.baseURLEnv },
    ...row.entry.nativeAuth === undefined ? {} : { nativeAuth: row.entry.nativeAuth },
    ...row.credentialChecks === undefined ? {} : { credentialChecks: row.credentialChecks },
  }
}

/** Stable visible and accessible identity for one provider target. */
export function providerTargetLabel(target: ProviderIdentity): string {
  return target.provider === target.displayName
    ? target.provider
    : `${target.displayName} (${target.provider})`
}

/** Replace the one provider placeholder in localized destructive-action copy. */
export function providerCopy(template: string, target: ProviderIdentity): string {
  return template.replace('{provider}', () => providerTargetLabel(target))
}

/**
 * Render the Models section content column.
 * @param props - slot-delivered injected dependencies.
 * @returns the section, or null while the shell has not injected yet.
 */
export function ModelsSection(props: ModelsSectionProps): ReactNode {
  const { controller, useSnapshot, api, discoverModels, schema, t, renderSlot } = props
  if (
    controller === undefined || useSnapshot === undefined || api === undefined
    || discoverModels === undefined || schema === undefined || t === undefined
  ) return null
  return (
    <Loaded
      injected={{
        ...props.rescueModels ? { rescueModels: true } : {},
        close: props.close ?? (() => {}),
        controller,
        useSnapshot,
        api,
        discoverModels,
        schema,
        t,
        ...props.managementScope === undefined ? {} : { managementScope: props.managementScope },
        ...props.projectId === undefined ? {} : { projectId: props.projectId },
        ...props.projectBinding === undefined ? {} : { projectBinding: props.projectBinding },
        ...props.settingsScope === undefined ? {} : { settingsScope: props.settingsScope },
        ...props.providerIdPattern === undefined ? {} : { providerIdPattern: props.providerIdPattern },
      }}
      renderSlot={renderSlot}
      {...(props.onEditingChange === undefined ? {} : { onEditingChange: props.onEditingChange })}
    />
  )
}

function Loaded({ injected, renderSlot, onEditingChange }: {
  injected: ModelsSectionFace
  renderSlot: ModelsRenderSlot
  onEditingChange?: (editing: boolean) => void
}): ReactNode {
  const [rescue] = useState(() => injected.rescueModels ? new RescueModelsStore(injected.t) : undefined)
  useEffect(() => () => { rescue?.close() }, [rescue])
  const projectRequested = !rescue && injected.settingsScope === 'project'
  const binding = projectRequested && injected.projectId !== undefined
    ? injected.projectBinding?.(injected.projectId)
    : undefined
  const controller = rescue ?? binding?.controller ?? injected.controller
  const api = binding?.api ?? injected.api
  const discoverModels = rescue?.discoverModels ?? binding?.discoverModels ?? injected.discoverModels
  const { schema, t } = injected
  const managementScope = rescue ? 'personal' : injected.settingsScope === 'project'
    ? 'project'
    : injected.managementScope ?? 'personal'
  const projectId = injected.projectId
  // The slot's baked hook points at the personal controller because the
  // registration is root-scoped. Project navigation selects a different
  // controller at render time, so subscribe to that controller directly;
  // otherwise the project editor would display and mutate two different
  // snapshots.
  const state = useSyncExternalStore(
    listener => controller.store.subscribe(listener),
    () => controller.store.getSnapshot(),
    () => controller.store.getSnapshot(),
  )
  // Only the regular directory retains its last successful rows on a failed refresh.
  const [readyController, setReadyController] = useState<typeof controller | undefined>(undefined)
  const hasReadySnapshot = controller === readyController
  const retainRefresh = rescue === undefined && !projectRequested && hasReadySnapshot
  if (state.status === 'ready' && !hasReadySnapshot) setReadyController(controller)
  if (readyController !== undefined && (!hasReadySnapshot && state.status !== 'ready'
    || state.status === 'idle' || (state.status === 'error' && !retainRefresh))) setReadyController(undefined)
  const projectUnavailable = projectRequested && (binding === undefined
    || state.error === 'project-model-settings-unsupported'
    || state.error === 'project-model-settings-unavailable')
  const [editing, setEditing] = useState<EditorTarget | undefined>(undefined)
  /** The add card's active mode; `undefined` while the card is closed. */
  const [addMode, setAddMode] = useState<'adopt' | 'custom' | undefined>(undefined)
  /** The modes shown since the add card opened; each keeps its panel mounted. */
  const [visitedModes, setVisitedModes] = useState<ReadonlySet<'adopt' | 'custom'>>(() => new Set())
  /** The adopt-mode draft: which dormant route the user is configuring. */
  const [adoptDraft, setAdoptDraft] = useState<EditorTarget | undefined>(undefined)
  // Each selection owns a distinct draft, even when a provider is reselected.
  const activeAdopt = useRef(adoptDraft)
  useLayoutEffect(() => { activeAdopt.current = adoptDraft }, [adoptDraft])
  /** In-flight writes reported by each mounted add panel; either one locks the mode switch. */
  const [cardBusy, setCardBusy] = useState({ adopt: false, custom: false })
  const [deleteTarget, setDeleteTarget] = useState<EditorTarget | undefined>(undefined)
  const [deleting, setDeleting] = useState(false)
  const [deleteFailure, setDeleteFailure] = useState<string | undefined>(undefined)
  const [savedTarget, setSavedTarget] = useState<ProviderIdentity | undefined>(undefined)
  const [dismissedSetup, setDismissedSetup] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    onEditingChange?.(editing !== undefined || addMode !== undefined || deleting)
    return () => { onEditingChange?.(false) }
  }, [onEditingChange, editing, addMode, deleting])

  useEffect(() => {
    setEditing(undefined)
    setAddMode(undefined)
    setVisitedModes(new Set())
    setAdoptDraft(undefined)
    setDeleteTarget(undefined)
    setDismissedSetup(new Set())
  }, [managementScope, projectId])

  const reloadSaved = (): Promise<void> => binding === undefined ? controller.load() : binding.controller.load('saved')

  const announceSaved = (target: ProviderIdentity): void => {
    // Announced only once the refreshed directory is in the snapshot the
    // notice reads its name from: an apply can rename the route, and the
    // target captured when the card opened still carries the old name.
    void reloadSaved().then(() => { setSavedTarget(target) }).catch(() => {})
  }

  /** Fire-and-forget refresh: the snapshot publishes whatever the caller cannot act on. */
  const refresh = (): void => {
    if (rescue) {
      setEditing(undefined)
      setAddMode(undefined)
      setVisitedModes(new Set())
      setDeleteTarget(undefined)
    }
    void controller.load().catch(() => {})
  }

  const closeEditor = (changed: boolean, target: ProviderIdentity): void => {
    setEditing(current => current === editing ? undefined : current)
    if (changed) announceSaved(target)
  }

  /**
   * Close the add card, discarding every mounted mode's draft. A committed
   * panel refreshes the directory before the card's identity is announced.
   */
  const closeAddCard = (changed: boolean, target: ProviderIdentity | undefined): void => {
    if (changed && target !== undefined) announceSaved(target)
    if (target !== undefined && activeAdopt.current !== target) return
    setAddMode(undefined)
    setVisitedModes(new Set())
    setAdoptDraft(undefined)
    setCardBusy({ adopt: false, custom: false })
  }

  /**
   * Close a setup card, which owns none of the state above: the row-editor,
   * add, and declare cards each own one of those, so clearing them here would
   * discard a draft the user opened beside this card. Dismissal is this card's
   * own — the provider falls back to an ordinary row for the rest of the
   * session, and reopens through Edit.
   */
  const closeSetup = (changed: boolean, target: ProviderIdentity): void => {
    setDismissedSetup(previous => new Set([...previous, target.provider]))
    if (changed) announceSaved(target)
  }

  const closeDelete = (): void => {
    if (deleting) return
    setDeleteTarget(undefined)
    setDeleteFailure(undefined)
  }

  const confirmDelete = (): void => {
    /* v8 ignore next -- the action only renders with a target and is disabled while a deletion is pending */
    if (deleteTarget === undefined || deleting || state.status === 'error') return
    setDeleting(true)
    setDeleteFailure(undefined)
    const remove = rescue ? rescue.remove(deleteTarget.provider)
      : removeProviderProfile(api, binding === undefined ? injected.controller : undefined, deleteTarget)
    void remove
      .then((failure) => {
        if (failure !== undefined) {
          setDeleteFailure(failure)
          return
        }
        setDeleteTarget(undefined)
        if (binding !== undefined) void binding.controller.load('deleted').catch(() => {})
      })
      .finally(() => { setDeleting(false) })
  }

  useEffect(() => {
    if (!projectUnavailable && (state.status === 'idle' || state.status === 'onboarding-ready')) {
      // The store publishes failures to the section's error surface.
      void controller.load().catch(() => {})
    }
  }, [controller, projectUnavailable, state.status])

  const confirmed = binding === undefined ? undefined : state.projectChange
  if (projectUnavailable && confirmed === undefined) {
    return (
      <div className={styles['section']}>
        <h2 className={styles['title']}>{t('projectTitle')}</h2>
        <p className={styles['notice']} role="status">{t('projectUnavailable')}</p>
      </div>
    )
  }
  const title = t(rescue ? 'rescueTitle' : managementScope === 'project' ? 'projectTitle' : 'title')
  const intro = t(rescue ? 'rescueHelp' : managementScope === 'project' ? 'projectIntro' : 'intro')
  const loadError = state.status === 'error' ? (
    <div className={styles['section']}>
      <p className={styles['error']} role="alert">
        {confirmed === undefined
          ? `${t('loadFailed')}: ${state.error ?? ''}`
          : t(confirmed === 'saved' ? 'projectSavedRefreshFailed' : 'projectDeletedRefreshFailed')}
      </p>
      <button type="button" className={styles['secondaryButton']} onClick={refresh}>
        {t(confirmed === undefined ? 'retry' : 'refreshList')}
      </button>
    </div>
  ) : null
  if (loadError !== null && !retainRefresh) return loadError
  const editorReadOnly = !state.writable || state.status === 'error'
  if (!hasReadySnapshot && state.status !== 'ready') {
    return (
      <div className={styles['section']}>
        <h2 className={styles['title']}>{title}</h2>
        <p className={styles['intro']}>{intro}</p>
      </div>
    )
  }

  // The saved provider as the directory currently names it. The route id is
  // what the apply cannot change, so it is what the notice is keyed by; a row
  // the same apply removed keeps the captured identity, since nothing newer
  // exists to name it with.
  const savedRow = savedTarget === undefined
    ? undefined
    : state.rows.find(row => row.entry.provider === savedTarget.provider)
  const savedIdentity = savedRow === undefined
    ? savedTarget
    : { provider: savedRow.entry.provider, displayName: savedRow.entry.displayName }

  // One fact decides both first-run postures on this page and the onboarding
  // step: whether the user already has a provider to talk to.
  const scopedRows = state.rows.filter(row => row.entry.management === managementScope)
  const anyUsable = scopedRows.some(providerUsable)
  const organization = managementScope === 'personal'
    ? state.rows.filter(row => row.entry.management === 'organization')
    : []
  const configured = scopedRows.filter(row => row.configured)
  const addable = scopedRows.filter(row => !row.configured && state.namespaces.has(row.entry.settingsNs))
  const addTarget = addMode === 'adopt' || visitedModes.has('adopt') ? adoptDraft : undefined
  const addRow = addTarget === undefined
    ? undefined
    : addable.find(row => row.entry.provider === addTarget.provider)
  const addNamespace = addTarget === undefined ? undefined : state.namespaces.get(addTarget.settingsNs)
  // Hand-declared routes live in the pi-ai namespace, which is also the only
  // one whose schema names the protocols and reasoning levels one may speak;
  // without it mounted there is nothing to declare and the entry point stays
  // disabled.
  const piAi = state.namespaces.get('llm-pi-ai')
  const protocols = protocolChoices(piAi, schema).filter(api => !rescue || rescue.protocols.includes(api))
  const reasoningLevels = reasoningLevelChoices(piAi, schema)

  // Each add mode is offered while its namespace is mounted and enabled while
  // it has something to offer: adopt needs a dormant adapter route, custom
  // needs the pi-ai protocol list. The card shows the chosen mode where both
  // are offered, else the only one there is.
  const adoptOffered = !rescue && scopedRows.some(row => state.namespaces.has(row.entry.settingsNs))
  const adoptEnabled = addable.length > 0
  const customOffered = piAi !== undefined
  const customEnabled = protocols.length > 0
  const bothOffered = adoptOffered && customOffered
  const shownMode: 'adopt' | 'custom' = bothOffered
    ? (addMode ?? (adoptEnabled ? 'adopt' : 'custom'))
    : customOffered ? 'custom' : 'adopt'
  /** An in-flight write in either mounted panel locks the mode switch. */
  const switchLocked = cardBusy.adopt || cardBusy.custom

  /** Open the add card on one mode, or switch modes keeping every visited panel mounted. */
  const openAdd = (mode: 'adopt' | 'custom'): void => {
    if (controller.store.getSnapshot().status !== 'ready') return
    setSavedTarget(undefined)
    setEditing(undefined)
    if (mode === 'adopt') {
      const first = addable[0]
      if (first === undefined) return
      // The draft survives a directory refresh: the row may be adopted or
      // withdrawn elsewhere while the card holds the captured target.
      setAdoptDraft(draft => draft ?? targetOf(first, managementScope, projectId))
    }
    setAddMode(mode)
    setVisitedModes(visited => new Set(visited).add(mode))
  }

  /** One panel's busy reporter; the latest value replaces the mode's slot. */
  const busyReporter = (mode: 'adopt' | 'custom') => (busy: boolean): void => {
    setCardBusy(previous => previous[mode] === busy ? previous : { ...previous, [mode]: busy })
  }

  return (
    <div className={styles['section']}>
      <h2 className={styles['title']}>{title}</h2>
      <p className={styles['intro']}>{intro}</p>
      {loadError}
      {!state.writable && state.status === 'ready' ? (
        <p className={styles['notice']}>
          {state.writableReason === 'project' ? t('readOnlyProject')
            : state.writableReason === 'account' ? t('readOnlyAccount')
              : state.writableReason === 'organization' ? t('readOnlyOrganization')
                : state.writableReason === 'deployment' ? t('readOnlyDeployment') : t('readOnly')}
        </p>
      ) : null}
      {savedIdentity === undefined
        ? null
        : (
          <p className={styles['savedNotice']} role="status" aria-live="polite">
            {providerCopy(t('savedProvider'), savedIdentity)}
          </p>
        )}
      {organization.length === 0 ? null : (
        <section className={styles['organizationSection']} aria-labelledby="organization-models-title">
          <div className={styles['organizationHeading']}>
            <h3 id="organization-models-title">{t('organizationTitle')}</h3>
            <span>{t('organizationManaged')}</span>
          </div>
          <ul className={styles['organizationRows']}>
            {organization.map(row => (
              <li key={row.entry.provider} className={styles['organizationCard']}>
                <div className={styles['organizationProvider']}>
                  <span>
                    <strong>{row.entry.displayName}</strong>
                    <code>{row.entry.provider}</code>
                  </span>
                </div>
                {row.catalogFailure === undefined ? (
                  row.models.length === 0
                    ? <p className={styles['organizationEmpty']}>{t('organizationNoModels')}</p>
                    : (
                      <ul className={styles['organizationModels']}>
                        {row.models.map(model => (
                          <li key={model.id}>
                            <span>{model.name}</span>
                            <code>{model.id}</code>
                          </li>
                        ))}
                      </ul>
                    )
                ) : <p className={styles['organizationFailure']}>{t('organizationCatalogFailed')}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <ul className={styles['rows']}>
        {configured.map((row) => {
          const target = targetOf(row, managementScope, projectId)
          const namespace = state.namespaces.get(target.settingsNs)
          /* v8 ignore next -- the join marks a row configured only when its namespace resolved */
          if (namespace === undefined) return null
          if (needsSetup(row, anyUsable) && !dismissedSetup.has(row.entry.provider)) {
            // First-run posture: the provider exists but has no key — the
            // setup card IS its presence on the page, until the user closes it.
            return (
              <li key={row.entry.provider} className={styles['setupCard']}>
                {renderProviderEditor({
                  target,
                  namespace,
                  schema,
                  api,
                  discoverModels,
                  t,
                  readOnly: editorReadOnly || (rescue !== undefined && row.derivedCredential?.writable !== true),
                  ...rescue ? { scoped: rescue } : {},
                  credentialScope: managementScope,
                  ...projectId === undefined ? {} : { projectId },
                  onClose: (changed) => { closeSetup(changed, target) },
                })}
                {renderSlot(
                  'settings.models.provider-card',
                  { provider: row.entry, configured: row.configured, keyConfigured: keyConfiguredOf(row) },
                  { entryKey: row.entry.settingsNs },
                )}
              </li>
            )
          }
          const open = editing?.provider === row.entry.provider
          const credential = rescue ? row.derivedCredential : row.credential
          const credentialConfigured = credential?.configured === true
          const credentialMissing = credential?.configured === false && (rescue !== undefined || row.apiKeyEnv !== undefined)
          return (
            <li key={row.entry.provider} className={styles['rowCard']}>
              <div className={styles['rowHead']}>
                <span className={styles['rowIdentity']}>
                  <span className={styles['rowName']}>{row.entry.displayName}</span>
                  {/* Only the adapter can tell a hand-declared route from a
                      shipped one it also has a stored profile for, so the tag
                      follows its answer and stays off when it gives none. */}
                  {row.entry.declared === true
                    ? <span className={styles['rowTag']}>{t('customTag')}</span>
                    : null}
                  {credentialConfigured
                    ? (
                      <span
                        className={`${styles['credentialDot']} ${styles['credentialDotConfigured']}`}
                        role="img"
                        aria-label={t('credentialConfigured')}
                        title={t('credentialConfigured')}
                      />
                    )
                    : credentialMissing
                      ? (
                        <span
                          className={`${styles['credentialDot']} ${styles['credentialDotMissing']}`}
                          role="img"
                          aria-label={t('credentialMissing')}
                          title={t('credentialMissing')}
                        />
                      )
                      : null}
                </span>
                <span className={styles['rowActions']}>
                  <button
                    type="button"
                    className={styles['secondaryButton']}
                    aria-label={providerCopy(t('editProvider'), target)}
                    disabled={!open && state.status !== 'ready'}
                    onClick={() => {
                      if (!open && controller.store.getSnapshot().status !== 'ready') return
                      setSavedTarget(undefined)
                      // One card at a time: an open add card closes with its
                      // drafts, and closing either card discards the other's.
                      setAddMode(undefined)
                      setVisitedModes(new Set())
                      setAdoptDraft(undefined)
                      setEditing(open ? undefined : target)
                    }}
                  >
                    {t('edit')}
                  </button>
                  {row.removable
                    ? (
                      <button
                        type="button"
                        className={styles['dangerButton']}
                        aria-label={providerCopy(t('removeProvider'), target)}
                        disabled={!state.writable || state.status !== 'ready'}
                        onClick={() => {
                          if (controller.store.getSnapshot().status !== 'ready') return
                          setSavedTarget(undefined)
                          setDeleteFailure(undefined)
                          setDeleteTarget(target)
                        }}
                      >
                        {t('remove')}
                      </button>
                    )
                    : null}
                </span>
              </div>
              {renderSlot(
                'settings.models.provider-card',
                { provider: row.entry, configured: row.configured, keyConfigured: keyConfiguredOf(row) },
                { entryKey: row.entry.settingsNs },
              )}
              {open
                ? renderProviderEditor({
                  target,
                  namespace,
                  schema,
                  api,
                  discoverModels,
                  t,
                  readOnly: editorReadOnly || (rescue !== undefined && row.derivedCredential?.writable !== true),
                  ...rescue ? { scoped: rescue } : {},
                  credentialScope: managementScope,
                  ...projectId === undefined ? {} : { projectId },
                  onClose: (changed) => { closeEditor(changed, target) },
                })
                : null}
            </li>
          )
        })}
      </ul>
      <div className={styles['addBlock']}>
        {addMode === undefined
          ? (
            // One entry point opens the add card on whichever mode fits;
            // the card itself offers both modes while both are offered.
            <div className={`${styles['addActions']} ${styles['addActionsSingle']}`}>
              <button
                type="button"
                className={`${styles['addButton']} ${styles['addButtonFull']}`}
                disabled={(!adoptEnabled && !customEnabled) || !state.writable || state.status !== 'ready'}
                onClick={() => { openAdd(adoptEnabled ? 'adopt' : 'custom') }}
              >
                {/* Same glyph as the composer's attach button. */}
                <IconPlusOutline16 size={14} />
                {t('add')}
              </button>
            </div>
          )
          : (
            <div className={styles['addCard']}>
              <div className={styles['addModes']}>
                {bothOffered
                  ? (
                    <SegmentedControl
                      id="models-add"
                      label={t('add')}
                      value={shownMode}
                      disabled={switchLocked}
                      options={[
                        {
                          value: 'adopt' as const,
                          label: t('addModeAdopt'),
                          disabled: !adoptEnabled,
                          ...adoptEnabled ? {} : { title: t('addAdoptExhausted') },
                        },
                        {
                          value: 'custom' as const,
                          label: t('addModeCustom'),
                          disabled: !customEnabled,
                          ...customEnabled ? {} : { title: t('addCustomUnavailable') },
                        },
                      ]}
                      onChange={openAdd}
                    />
                  )
                  : (
                    <div className={styles['editorHeader']}>
                      <span className={styles['editorTitle']}>{t(shownMode === 'adopt' ? 'addModeAdopt' : 'addModeCustom')}</span>
                    </div>
                  )}
              </div>
              {visitedModes.has('adopt')
                ? (
                  <div
                    id="models-add-adopt-panel"
                    {...bothOffered ? { role: 'tabpanel', 'aria-labelledby': 'models-add-adopt' } : {}}
                    hidden={shownMode !== 'adopt'}
                  >
                    {addTarget === undefined
                      ? null
                      : (
                        <>
                          <div className={styles['field']}>
                            <span className={styles['fieldLabel']}>{t('provider')}</span>
                            <select
                              className={`${styles['input']} ${styles['selectInput']}`}
                              value={addTarget.provider}
                              aria-label={t('provider')}
                              onChange={(event) => {
                                const row = addable.find(candidate => candidate.entry.provider === event.target.value)
                                /* v8 ignore next -- the select only lists addable rows */
                                if (row === undefined) return
                                setAdoptDraft(targetOf(row, managementScope, projectId))
                              }}
                            >
                              {addable.map(row => (
                                <option key={row.entry.provider} value={row.entry.provider}>{row.entry.displayName}</option>
                              ))}
                            </select>
                          </div>
                          {addNamespace === undefined
                            ? null
                            : (
                              <ProviderEditor
                                key={addTarget.provider}
                                provider={addTarget.provider}
                                displayName={addTarget.displayName}
                                hideTitle
                                namespace={addNamespace}
                                schema={schema}
                                settingsPath={addTarget.settingsPath}
                                {...addTarget.defaultBaseURL === undefined ? {} : { defaultBaseURL: addTarget.defaultBaseURL }}
                                {...addTarget.baseURLEnv === undefined ? {} : { baseURLEnv: addTarget.baseURLEnv }}
                                {...addTarget.nativeAuth === undefined ? {} : { nativeAuth: addTarget.nativeAuth }}
                                {...addTarget.credentialChecks === undefined ? {} : { credentialChecks: addTarget.credentialChecks }}
                                api={api}
                                discoverModels={discoverModels}
                                t={t}
                                readOnly={editorReadOnly}
                                credentialScope={managementScope}
                                {...projectId === undefined ? {} : { projectId }}
                                onClose={(changed) => { closeAddCard(changed, addTarget) }}
                                onBusyChange={busyReporter('adopt')}
                              />
                            )}
                          {addRow === undefined
                            ? null
                            : renderSlot(
                              'settings.models.provider-card',
                              { provider: addRow.entry, configured: addRow.configured, keyConfigured: keyConfiguredOf(addRow) },
                              { entryKey: addRow.entry.settingsNs },
                            )}
                        </>
                      )}
                  </div>
                )
                : null}
              {visitedModes.has('custom')
                ? (
                  <div
                    id="models-add-custom-panel"
                    {...bothOffered ? { role: 'tabpanel', 'aria-labelledby': 'models-add-custom' } : {}}
                    hidden={shownMode !== 'custom'}
                  >
                    <CustomProviderCard
                      taken={scopedRows.flatMap(row => rescue
                        ? [row.entry.provider, row.entry.provider.slice('rescue-'.length)] : [row.entry.provider])}
                      {...rescue ? { scoped: rescue } : {}}
                      protocols={protocols}
                      reasoningLevels={reasoningLevels}
                      {...(rescue || managementScope === 'project'
                        ? { routePattern: PROJECT_PROVIDER_PATTERN }
                        : injected.providerIdPattern === undefined
                          ? {}
                          : { routePattern: injected.providerIdPattern })}
                      /* v8 ignore next -- the card only opens from a mode offered only with this namespace */
                      revision={state.namespaces.get('llm-pi-ai')?.revision ?? 0}
                      api={api}
                      discoverModels={discoverModels}
                      t={t}
                      readOnly={editorReadOnly}
                      credentialScope={managementScope}
                      {...projectId === undefined ? {} : { projectId }}
                      onClose={(changed) => {
                        closeAddCard(false, undefined)
                        if (changed) {
                          if (binding !== undefined) void reloadSaved().catch(() => {})
                          else refresh()
                        }
                      }}
                      onBusyChange={busyReporter('custom')}
                    />
                  </div>
                )
                : null}
            </div>
          )}
      </div>
      {renderSlot('settings.models.footer', {})}
      <Modal
        open={deleteTarget !== undefined}
        onClose={closeDelete}
        title={deleteTarget === undefined ? '' : providerCopy(t('deleteTitle'), deleteTarget)}
        closeLabel={t('close')}
        description={deleteTarget === undefined
          ? ''
          : providerCopy(
            !rescue && deleteTarget.credentialRef === undefined
              ? t('deleteDescription')
              : t('deleteDescriptionWithCredential'),
            deleteTarget,
          )}
        className={styles['deleteDialog'] as string}
        footer={(
          <>
            <Button variant="outline" autoFocus disabled={deleting} onClick={closeDelete}>
              {t('cancel')}
            </Button>
            <Button
              variant="outline"
              className={styles['deleteConfirm']}
              disabled={deleting || state.status === 'error'}
              onClick={confirmDelete}
            >
              {deleteTarget === undefined
                ? ''
                : providerCopy(deleting ? t('deleting') : t('deleteConfirm'), deleteTarget)}
            </Button>
          </>
        )}
      >
        {deleteFailure === undefined ? null : <p className={styles['error']}>{deleteFailure}</p>}
      </Modal>
    </div>
  )
}
