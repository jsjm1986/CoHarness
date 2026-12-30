/** Browser toolbar and Web iframe renderer. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode, SubmitEvent } from 'react'
import {
  Button,
  IconChevronLeftOutline14,
  IconChevronRightOutline14,
  IconLinkOutline14,
  IconRefreshOutline14,
  IconRightUpOutline16,
  IconShieldCheckOutline16,
  IconShieldXOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import type { BrowserInjected } from '../browser/BrowserController.ts'
import type { BrowserFrameState } from '../browser/BrowserFrame.ts'
import { emptyBrowserState, currentBrowserEntry, canBrowserGoBack, canBrowserGoForward } from '../contract/navigation.ts'
import type { BrowserAddressFailure } from '../browser/url.ts'
import type { BrowserStore } from '../browser/store.ts'
import {
  listManagedBrowserProfiles,
  type ManagedBrowserProfileItem,
  type ManagedBrowserProfileList,
} from '../browser/managed-profiles-client.ts'
import { BrowserInstruction } from './BrowserInstruction.tsx'
import { ManagedBrowserSurface, ManagedProfileModal } from './ManagedBrowserSurface.tsx'
import css from './Browser.module.css'

/** Fixed Web iframe sandbox; popups escape the sandbox while top navigation remains absent. */
export const WEB_BROWSER_SANDBOX = 'allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox'

const INITIAL_BROWSER_FRAME: BrowserFrameState = { document: undefined, sandboxed: true, loadFailed: false }

function SandboxPolicyIcon({ sandboxed }: { readonly sandboxed: boolean }): ReactNode {
  const Glyph = sandboxed ? IconShieldCheckOutline16 : IconShieldXOutline16
  return <Glyph size={15} aria-hidden />
}

/** Browser body props assembled by the tab seat. */
export type BrowserBodyProps = PropsRuntime<'sidebar.right.pane.tab'>
  & PropsStore<BrowserStore>
  & PropsLocale<'sidebarBrowser'>
  & InjectFace<BrowserInjected>

/** Translate one parser refusal without matching display strings in logic. */
function failureText(reason: BrowserAddressFailure, t: BrowserBodyProps['t']): string {
  return t(`error.${reason}`)
}

function formatProfileOptionLabel(item: ManagedBrowserProfileItem, occupiedSuffix: string): string {
  return `${item.displayName}${item.activeLease !== null && !item.callerHoldsLease ? occupiedSuffix : ''}`
}

function useBrowserDraft(
  controlledUrl: string | undefined,
  requestId: number | undefined,
): readonly [string, (value: string) => void] {
  const [edit, setEdit] = useState<{ readonly requestId: number | undefined; readonly value: string }>()
  const value = edit !== undefined && edit.requestId === requestId ? edit.value : controlledUrl ?? ''
  return [value, (draft) => { setEdit({ requestId, value: draft }) }]
}

/** Browser tab renderer for a controller-owned URL state and Web iframe carrier. */
export function BrowserBody(props: BrowserBodyProps): ReactNode {
  const { tab } = props.useTabInfo()
  const occurrence = useRef({ signal: tab.signal, generation: 0 })
  if (occurrence.current.signal !== tab.signal) {
    occurrence.current = { signal: tab.signal, generation: occurrence.current.generation + 1 }
  }
  return <BrowserOccurrence key={occurrence.current.generation} {...props} />
}

function BrowserOccurrence(props: BrowserBodyProps): ReactNode {
  const {
    goBack, goForward, loadUrl, mount, reload, reportLoaded, reportLoadFailed, toggleSandbox,
    useBrowserFrame, useStore, useTabInfo, sessionId, sendBrowserTask, t,
  } = props
  const { tab } = useTabInfo()
  const state = useStore(snapshot => snapshot.byTab[tab.id]) ?? emptyBrowserState()
  const loadedFrame = useRef<HTMLIFrameElement | null>(null)
  const initialState = useRef(state)
  const params = tab.navigation.params
  const initialUrl = useRef(params !== undefined && 'url' in params ? params.url : undefined)
  const current = currentBrowserEntry(state)
  const [draft, setDraft] = useBrowserDraft(current?.url ?? initialUrl.current, state.request?.revision)
  const [mountCount, setMountCount] = useState(0)
  const [managedCatalog, setManagedCatalog] = useState<ManagedBrowserProfileList | null>(null)
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>()
  const [modal, setModal] = useState<
    | { readonly kind: 'create' }
    | { readonly kind: 'inspect'; readonly profile: ManagedBrowserProfileItem }
    | null
  >(null)

  const editor = props.browserDraft?.(tab.id)
  const chat = props.useSessions(s => s.byId[sessionId]?.displayTitle)
  const busy = props.useSession(s => s.running)
  const browserCall = props.useSession(s => s.runningCalls.find(call => call.phase === 'start' && call.name.startsWith('browser_'))?.callId)
  const followTemporary = useRef(false)
  const catalogRequest = useRef<AbortController | null>(null)
  const catalogSession = useRef<typeof sessionId | null>(null)
  const frameState = useBrowserFrame(tab.id) ?? INITIAL_BROWSER_FRAME
  // A checkpoint without a live iframe must not obscure a running browser after a remount.
  const hasPreview = Boolean(frameState.document || (initialUrl.current && !current))
  const refreshManagedProfiles = useCallback((reason?: 'cleanup') => {
    if (reason === 'cleanup' && (catalogSession.current !== sessionId || catalogRequest.current)) return
    catalogRequest.current?.abort()
    const controller = new AbortController()
    catalogRequest.current = controller
    void listManagedBrowserProfiles(String(sessionId), controller.signal).then((result) => {
      if (controller.signal.aborted || result === null) return
      setManagedCatalog(result)
      if (reason === 'cleanup') return
      // On reconnect, follow only an unambiguous active conversation. Keep explicit local previews local.
      if (followTemporary.current && result.items.some(item => item.scope === 'temporary' && item.callerHoldsLease)) {
        followTemporary.current = false
        setSelectedProfileId('temporary')
        return
      }
      if (hasPreview) return
      const waits = result.items.filter(item => item.callerAgentQueueId)
      const [wait] = waits
      if (wait && waits.length === 1) {
        setSelectedProfileId((selected) => {
          const shown = result.items.find(item => item.id === selected)
          if (selected === null || (shown?.callerHoldsLease && shown.activeLease?.controlOwner === 'human')) return selected
          return wait.id
        })
        return
      }
      const active = result.items.filter(item => item.callerHoldsLease || item.callerQueuePosition != null)
      const [profile] = active
      if (profile && active.length === 1) setSelectedProfileId(selected => selected === undefined ? profile.id : selected)
    }).finally(() => {
      if (catalogRequest.current === controller) catalogRequest.current = null
    })
  }, [sessionId, hasPreview])

  // A turn may release one browser and open another without the sidebar initiating either call.
  const completedTurns = props.useSession(session => session.turnEnds.size)
  useEffect(() => {
    catalogSession.current = sessionId
    refreshManagedProfiles()
    return () => {
      catalogSession.current = null
      catalogRequest.current?.abort()
    }
  }, [sessionId, refreshManagedProfiles, completedTurns, browserCall])
  const viewingWait = managedCatalog?.items.some(item => item.id === selectedProfileId && item.callerQueuePosition != null)
  useEffect(() => {
    if (!browserCall || selectedProfileId === null || viewingWait || (hasPreview && !followTemporary.current)) return
    const timer = window.setInterval(() => {
      if (!catalogRequest.current) refreshManagedProfiles()
    }, 4_000)
    return () => { window.clearInterval(timer) }
  }, [browserCall, selectedProfileId, viewingWait, hasPreview, refreshManagedProfiles])

  const selectedProfile: ManagedBrowserProfileItem | null = selectedProfileId == null || managedCatalog === null
    ? null
    : managedCatalog.items.find(item => item.id === selectedProfileId) ?? null
  const browser = selectedProfileId === 'temporary' && managedCatalog?.temporaryAvailable
    ? { id: 'temporary', allowAgentUse: true, displayName: t('managed.temporaryShort') }
    : selectedProfile
  const personalProfiles = managedCatalog?.items.filter(item => item.scope === 'user') ?? []
  const orgProfiles = managedCatalog?.items.filter(item => item.scope === 'system') ?? []

  useEffect(() => {
    mount(tab.id, tab.signal, window.location.origin, initialState.current, initialUrl.current)
    setMountCount(count => count + 1)
  }, [mount, tab.id, tab.signal])

  const { document, sandboxed, loadFailed } = frameState

  const navigationUnknown = state.navigation.status === 'unknown'
  const externalUrl = navigationUnknown ? undefined : current?.url
  const submit = (event: SubmitEvent<HTMLFormElement>): void => { event.preventDefault(); loadUrl(tab.id, draft) }
  const failure = state.failure === undefined ? undefined : failureText(state.failure.reason, t)
  /* A restored checkpoint is offered, never loaded: the user restores it explicitly. */
  const restoreTarget = document === undefined ? current : undefined

  useEffect(() => {
    if (current === undefined) return
    return tab.actions.bindCommands({ refresh: () => { reload(tab.id) } })
  }, [current, reload, tab.actions, tab.id])

  return (
    <div className={css.root}>
      {managedCatalog !== null ? (
        <div className={css.identityBar} data-testid="sidebar-browser-identity-bar">
          <select
            className={css.identitySelect}
            aria-label={t('managed.modeLabel')}
            value={browser?.id ?? ''}
            onChange={(event) => {
              followTemporary.current = false
              const next = event.currentTarget.value
              setSelectedProfileId(next === '' ? null : next)
            }}
          >
            <option value="">{t('managed.localPreview')}</option>
            {managedCatalog.temporaryAvailable ? <option value="temporary">{t('managed.temporary')}</option> : null}
            {personalProfiles.length > 0 ? (
              <optgroup label={t('managed.groupPersonal')}>
                {personalProfiles.map(item => (
                  <option key={item.id} value={item.id}>
                    {formatProfileOptionLabel(item, t('managed.occupiedSuffix'))}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {orgProfiles.length > 0 ? (
              <optgroup label={t('managed.groupOrg')}>
                {orgProfiles.map(item => (
                  <option key={item.id} value={item.id}>
                    {formatProfileOptionLabel(item, t('managed.occupiedSuffix'))}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
          {browser === null && sendBrowserTask && managedCatalog.engineAvailable ? (
            <BrowserInstruction t={t} editor={editor} chat={chat} busy={busy} preview={externalUrl} unknown={navigationUnknown}
              send={async (message, selection) => {
                const sent = await sendBrowserTask(message, selection)
                if (sent) {
                  followTemporary.current = true
                  refreshManagedProfiles()
                }
                return sent
              }} />
          ) : null}
          {selectedProfile !== null && selectedProfile.scope !== 'temporary' ? (
            <button type="button" className={css.identityAction} onClick={() => { setModal({ kind: 'inspect', profile: selectedProfile }) }}>
              {t('managed.fingerprintBtn')}
            </button>
          ) : null}
          {managedCatalog.canCreatePersonal ? (
            <button type="button" className={css.identityAction} onClick={() => { setModal({ kind: 'create' }) }}>
              {`+ ${t('managed.newPersonal')}`}
            </button>
          ) : null}
        </div>
      ) : null}
      {browser !== null && managedCatalog !== null ? (
        <ManagedBrowserSurface
          key={`${sessionId}:${browser.id}`}
          profile={browser}
          instruction={sendBrowserTask && {
            chat, busy, editor, send: sendBrowserTask,
            identity: browser.displayName,
          }}
          sessionId={String(sessionId)}
          engineAvailable={managedCatalog.engineAvailable}
          onReleased={(reason) => {
            if (reason === 'stale') followTemporary.current = false
            setSelectedProfileId(current => current === browser.id ? (reason === 'stale' ? null : undefined) : current)
          }}
          onRefreshProfiles={refreshManagedProfiles}
          t={t}
        />
      ) : (
        <>
          <form className={css.toolbar} onSubmit={submit}>
            <div className={css.addressBox}>
              <input
                className={`${css.address} ${navigationUnknown ? css.addressUnknown : ''}`}
                value={draft}
                aria-label={t('address.placeholder')}
                placeholder={t('address.placeholder')}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                inputMode="url"
                enterKeyHint="go"
                onChange={(event) => { setDraft(event.currentTarget.value) }}
              />
              {navigationUnknown && <span className={css.addressChanged}>{t('address.changed')}</span>}
              <button type="submit" className={`${css.tool} ${css.addressGo}`} aria-label={t('go')} title={t('go')}><IconLinkOutline14 /></button>
            </div>
            <button type="button" className={css.tool} aria-label={t('back')} title={t('back')} disabled={!canBrowserGoBack(state)} onClick={() => { goBack(tab.id) }}><IconChevronLeftOutline14 /></button>
            <button type="button" className={css.tool} aria-label={t('forward')} title={t('forward')} disabled={!canBrowserGoForward(state)} onClick={() => { goForward(tab.id) }}><IconChevronRightOutline14 /></button>
            <button type="button" className={css.tool} aria-label={t('reload')} title={t('reload')} disabled={current === undefined} onClick={() => { reload(tab.id) }}><IconRefreshOutline14 /></button>
            <button
              type="button"
              className={css.tool}
              aria-label={t('external')}
              title={t('external')}
              disabled={externalUrl === undefined}
              onClick={() => {
                /* v8 ignore next -- React does not dispatch clicks from this disabled button. */
                if (externalUrl !== undefined) window.open(externalUrl, '_blank', 'noopener,noreferrer')
              }}
            ><IconRightUpOutline16 size={14} /></button>
            <button
              type="button"
              className={`${css.tool} ${sandboxed ? '' : css.sandboxOff}`}
              aria-label={t(sandboxed ? 'sandbox.disable' : 'sandbox.enable')}
              title={t(sandboxed ? 'sandbox.disable' : 'sandbox.enable')}
              aria-pressed={!sandboxed}
              disabled={mountCount === 0}
              onClick={() => { toggleSandbox(tab.id) }}
            ><SandboxPolicyIcon sandboxed={sandboxed} /></button>
          </form>
          {!sandboxed && <div className={css.sandboxWarning} role="status">{t('sandbox.warning')}</div>}
          {loadFailed && <div className={css.failure} role="status">{t('web.loadFailed')}</div>}
          {failure !== undefined && <div className={css.failure} role="alert">{failure}</div>}
          {document !== undefined
            ? <iframe
              key={`${document.target.url}:${String(document.revision)}`}
              className={css.frame}
              src={document.src}
              sandbox={sandboxed ? WEB_BROWSER_SANDBOX : undefined}
              referrerPolicy="no-referrer"
              title={document.target.title}
              onLoad={({ currentTarget }) => {
                const firstLoad = loadedFrame.current !== currentTarget
                loadedFrame.current = currentTarget
                reportLoaded(tab.id, document.revision, currentTarget.contentDocument?.location.origin, firstLoad)
              }}
              /* v8 ignore next -- jsdom does not dispatch React iframe error events; BrowserFrame owns the tested behavior. */
              onError={() => { reportLoadFailed(tab.id, document.revision) }}
              data-sidebar-browser-frame
            />
            : restoreTarget !== undefined
              ? <section className={css.restore} aria-label={t('restore.previous')}>
                <p className={css.restoreLabel}>{t('restore.previous')}</p>
                <p className={css.restoreTitle}>{restoreTarget.title}</p>
                <p className={css.restoreUrl}>{restoreTarget.url}</p>
                <Button variant="primary" size="sm" disabled={mountCount === 0} onClick={() => { reload(tab.id) }}>
                  {t('restore.action')}
                </Button>
              </section>
              : <div className={css.start}>{t('start')}</div>}
          <p className={css.limit}>{t('web.loopback')}</p>
          {navigationUnknown && <p className={css.limit}>{t('web.unknown')}</p>}
        </>
      )}
      {modal !== null ? (
        <ManagedProfileModal
          key={modal.kind === 'inspect' ? modal.profile.id : 'create'}
          modal={modal}
          onClose={() => { setModal(null) }}
          onChanged={(nextId) => {
            setSelectedProfileId(nextId)
            refreshManagedProfiles()
          }}
          t={t}
        />
      ) : null}
    </div>
  )
}
