import { useCallback, useEffect, useRef, useState } from 'react'
import { Copy, Download, ExternalLink, KeyRound, RefreshCw } from 'lucide-react'
import { AdminRequestError, approveRescueAction, rescueDirectory, type StewardRescueEntry } from '../api.ts'
import { Button, Dialog, ErrorBanner, Field, Section, StatusBadge } from '../components/ui.tsx'
import type { CopyTranslate } from '../language.ts'
import { usePendingEdits } from '../pending-edits.tsx'
import type { StewardCopyKey } from './steward.copy.ts'

type Labels = CopyTranslate<StewardCopyKey>
type Action = 'view' | 'rotate'
type State = 'rescueChecking' | 'rescueReady' | 'rescueLocal' | 'rescueUnavailable'

// Only the selected computer receives the signed approval and sends the key.
async function localRequest(entry: StewardRescueEntry, signal: AbortSignal, approval?: string) {
  const response = await fetch(new URL('/rescue/credentials', entry.publicUrl), {
    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    ...approval === undefined ? {} : { method: 'POST', headers: { 'content-type': 'text/plain' }, body: approval },
  })
  if (!response.ok) throw new Error('Independent service unavailable')
  const result: unknown = await response.json()
  if (!result || typeof result !== 'object') throw new Error('Invalid maintenance response')
  return result
}

/**
 * Show direct addresses and contact only the computer selected by this page.
 * @param props - qualified computer and page translations.
 * @returns links, key controls and the password confirmation dialog.
 */
export function RescueCredentials({ entry, t }: { entry: StewardRescueEntry | undefined; t: Labels }) {
  const [state, setState] = useState<State>('rescueChecking')
  const [action, setAction] = useState<Action>()
  const [error, setError] = useState('')
  const [downloading, setDownloading] = useState(false)
  const [challenge, setChallenge] = useState('')
  const close = useCallback(() => setAction(undefined), [])
  usePendingEdits(action !== undefined)
  useEffect(() => {
    if (!entry || action) return
    const controller = new AbortController()
    setState('rescueChecking')
    void localRequest(entry, controller.signal).then(result => {
      if (controller.signal.aborted) return
      const next = 'challenge' in result && typeof result.challenge === 'string' ? result.challenge : ''
      setChallenge(next)
      setState(!('configured' in result) || result.configured !== true ? 'rescueUnavailable'
        : next ? 'rescueReady' : 'rescueLocal')
    }, () => { if (!controller.signal.aborted) setState('rescueUnavailable') })
    return () => controller.abort()
  }, [entry, action])

  async function download() {
    if (!entry) return
    setDownloading(true)
    setError('')
    try {
      const { directory } = await rescueDirectory(entry.nodeId)
      const link = document.createElement('a')
      link.href = URL.createObjectURL(new Blob([directory], { type: 'text/html;charset=utf-8' }))
      link.download = 'CoHarness-' + entry.name + '.html'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 0)
    } catch { setError(t('rescueDownloadError')) }
    finally { setDownloading(false) }
  }

  return <Section title={t('rescueTitle')} meta={entry && (
    <StatusBadge tone={state === 'rescueReady' ? 'success' : state === 'rescueUnavailable' ? 'warning' : 'neutral'}>{t(state)}</StatusBadge>
  )}>
    {!entry ? <p className="muted">{t('rescueRestricted')}</p> : <div className="rescuePanel">
      <div className="rescueLinks">
        <strong>{entry.name}</strong>
        <a href={entry.publicUrl} target="_blank" rel="noopener noreferrer">{t('rescuePrimary')} <ExternalLink aria-hidden="true" size={14} /></a>
        {entry.fallbackUrl && <a href={entry.fallbackUrl} target="_blank" rel="noopener noreferrer">{t('rescueBackup')} <ExternalLink aria-hidden="true" size={14} /></a>}
      </div>
      <p className="muted">{t(state === 'rescueUnavailable' ? 'rescueUnavailableHint' : state === 'rescueLocal' ? 'rescueLocalHint' : 'rescueHelp')}</p>
      <div className="rescueActions">
        <Button icon={KeyRound} onClick={() => setAction('view')} disabled={state !== 'rescueReady'}>{t('rescueView')}</Button>
        <Button icon={RefreshCw} onClick={() => setAction('rotate')} disabled={state !== 'rescueReady'}>{t('rescueRotate')}</Button>
        <Button icon={Download} loading={downloading} onClick={() => void download()}>{t('rescueDownload')}</Button>
      </div>
      <ErrorBanner message={error} />
      {action && <KeyDialog entry={entry} challenge={challenge} action={action} t={t} close={close} />}
    </div>}
  </Section>
}

function KeyDialog({ entry, challenge, action, t, close }: {
  entry: StewardRescueEntry; challenge: string; action: Action; t: Labels; close: () => void
}) {
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const rotate = action === 'rotate'
  useEffect(() => {
    const hide = () => { if (document.hidden && (secret || pending.current)) close() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', close)
    const timeout = secret ? setTimeout(close, 30_000) : undefined
    return () => {
      clearTimeout(timeout)
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', close)
      pending.current?.abort()
    }
  }, [close, secret])

  async function submit(form: HTMLFormElement) {
    if (busy || (rotate && !confirmed)) return
    const field = form.elements.namedItem('password')
    if (!(field instanceof HTMLInputElement)) return
    const password = field.value
    field.value = ''
    setError('')
    setBusy(true)
    const controller = new AbortController()
    pending.current = controller
    let issued = false
    try {
      const { approval } = await approveRescueAction({ nodeId: entry.nodeId, action, password, challenge, confirm: confirmed }, controller.signal)
      if (controller.signal.aborted) return
      issued = true
      const result = await localRequest(entry, controller.signal, approval)
      if (!('key' in result) || typeof result.key !== 'string' || !/^[\w-]{43}$/u.test(result.key)) throw new Error('Invalid rescue key')
      if (!controller.signal.aborted) {
        if (document.hidden) close()
        else setSecret(result.key)
      }
    } catch (cause) {
      if (controller.signal.aborted) return
      const code = cause instanceof AdminRequestError ? cause.code : undefined
      setConfirmed(false)
      setError(t(code === 'rescue-password' ? 'rescueWrong' : code === 'rescue-retry' ? 'rescueLimited'
        : code === 'rescue-forbidden' ? 'rescueDenied' : issued && rotate ? 'rescueUncertain' : 'rescueFailed'))
    } finally { pending.current = null; setBusy(false) }
  }

  async function copy() {
    setError('')
    try { await navigator.clipboard.writeText(secret); setCopied(true) }
    catch { setError(t('rescueCopyFailed')) }
  }

  return <Dialog open title={t(secret ? rotate ? 'rescueNew' : 'rescueKey' : rotate ? 'rescueRotateTitle' : 'rescueViewTitle')}
    description={secret ? t('rescueKeep') : t(rotate ? 'rescueRotateWarning' : 'rescueVerify', { name: entry.name })}
    onClose={() => { if (!busy || !rotate) close() }} danger={rotate && !secret}
    footer={<>
      <Button onClick={close} disabled={busy && rotate}>{t(secret ? 'rescueHide' : 'rescueCancel')}</Button>
      {secret
        ? <Button icon={Copy} variant="primary" onClick={() => void copy()}>{t(copied ? 'rescueCopied' : 'rescueCopy')}</Button>
        : <Button type="submit" form="rescue-confirm" variant={rotate ? 'danger' : 'primary'} disabled={rotate && !confirmed}
          loading={busy}>{t(rotate ? 'rescueVerifyRotate' : 'rescueVerifyView')}</Button>}
    </>}>
    {secret ? <code className="rescueKey">{secret}</code> : (
      <form className="rescuePanel" id="rescue-confirm" onSubmit={event => { event.preventDefault(); void submit(event.currentTarget) }}>
        <Field label={t('rescuePassword')}><input name="password" className="input" type="password" required autoComplete="current-password" disabled={busy} /></Field>
        {rotate && <label className="rescueCheck"><input type="checkbox" checked={confirmed} disabled={busy}
          onChange={event => setConfirmed(event.currentTarget.checked)} />{t('rescueConfirm')}</label>}
      </form>
    )}
    <ErrorBanner message={error} />
  </Dialog>
}
