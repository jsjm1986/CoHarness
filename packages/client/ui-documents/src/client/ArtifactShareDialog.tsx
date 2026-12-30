/** One publisher dialog for workspace files, deliverables and managed documents. */
import { useEffect, useRef, useState } from 'react'
import { Button, IconCheckOutline16, IconCopyOutline16, Input, Modal, Switch, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { DocumentsKey, NS } from './locales.ts'
import layout from './SaveToDocumentsDialog.module.css'
import css from './ArtifactShareDialog.module.css'

export interface ArtifactRequest {
  name?: string
  source?: {
    runtimeId: string | undefined
    nodeId: string | undefined
    scope: string | null
    file: { docId: string } | { sessionId: string | null; path: string }
  }
}

export interface ArtifactInjected {
  hooks: { publication: HostObservable<ArtifactRequest | null> }
  dismiss: () => void
  privateUrl: (path: string) => string
}

interface Receipt {
  id: string
  filename: string
  revision: number
  following: boolean
  ownLink: boolean
  syncIssue: 'missing' | 'retry' | null
  audience: 'guest' | 'user' | 'members'
  recipient?: string
  downloadable: boolean
  protected: boolean
  expiresAt: string
}
interface Policy { allowDownloads?: boolean; allowGuestLinks: boolean; defaultTtlSeconds: number; maxTtlSeconds: number }
interface Person { id: number; displayName: string; username: string }

function failure(code: unknown): DocumentsKey {
  switch (code) {
    case 'not-publisher': case 'disabled': case 'account-changed': return 'share.blocked'
    case 'source-unavailable': return 'share.unavailable'
    case 'too-large': return 'share.large'
    case 'download-disabled': return 'share.noDownloads'
    case 'quota': return 'share.quota'
    case 'stale': case 'unavailable': return 'share.stale'
    default: return 'share.failed'
  }
}

async function request(path: string, data: unknown, signal: AbortSignal) {
  const response = await fetch(path, { method: 'POST', credentials: 'same-origin', redirect: 'error',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), signal })
  const value = await response.json() as {
    error?: string
    policy?: Policy
    preview?: boolean
    items?: Receipt[]
    path?: string
    revision?: number
  }
  if (!response.ok) throw new Error(value.error)
  return value
}

/** Resolve one immutable selection; switching dialogs discards credentials and cancels pending reads.
 * @param props - Publication observable and account-pinned URL factory.
 * @returns The selected file's dialog or the link manager.
 */
export function ArtifactShareOverlay({ usePublication, dismiss, privateUrl, t }:
  PropsRuntime<'shell.overlay'> & PropsLocale<typeof NS> & InjectFace<ArtifactInjected>) {
  const selected = usePublication(value => value)
  if (selected === null) return null
  return <ShareDialog key={JSON.stringify(selected)} selected={selected} dismiss={dismiss} t={t}
    endpoint={privateUrl('/account/api/artifact-shares')} accounts={privateUrl('/account/api/users')} />
}

function ShareDialog({ selected, dismiss, endpoint, accounts, t }: {
  selected: ArtifactRequest
  dismiss: () => void
  endpoint: string
  accounts: string
  t: TranslateNS<typeof NS>
}) {
  const { name,source } = selected
  const project = source?.scope?.startsWith('project:')
  const [policy,setPolicy] = useState<Policy>()
  const [items,setItems] = useState<Receipt[]>([])
  const [users,setUsers] = useState<Person[]>([])
  const [audience,setAudience] = useState<Receipt['audience']>('guest')
  const [recipient,setRecipient] = useState('')
  const [code,setCode] = useState('')
  const [ttl,setTtl] = useState(0)
  const [preview,setPreview] = useState(false)
  const [follow,setFollow] = useState(false)
  const [download,setDownload] = useState(false)
  const [busy,setBusy] = useState(true)
  const [creating,setCreating] = useState(false)
  const [error,setError] = useState<DocumentsKey>()
  const [link,setLink] = useState('')
  const [copied,setCopied] = useState(false)
  const [notice,setNotice] = useState('')
  const [pending,setPending] = useState<{ item: Receipt; action: 'update' | 'enable' | 'freeze' | 'revoke' }>()
  const controller = useRef<AbortController | null>(null)
  useEffect(() => {
    const current = new AbortController()
    controller.current = current
    void request(endpoint, { action: source ? 'inspect' : 'list', source,name }, current.signal).then((result) => {
      if (current.signal.aborted) return
      setItems(result.items ?? [])
      setCreating(source !== undefined && result.items?.length === 0)
      if (result.policy) {
        setPolicy(result.policy)
        setAudience(project ? 'members' : result.policy.allowGuestLinks ? 'guest' : 'user')
        setTtl(result.policy.defaultTtlSeconds)
        setPreview(result.preview === true)
        setDownload(!result.preview && result.policy.allowDownloads !== false)
      }
    }).catch((cause: unknown) => {
      if (!current.signal.aborted) setError(failure(cause instanceof Error && cause.message))
    }).finally(() => { if (!current.signal.aborted) setBusy(false) })
    return () => { current.abort() }
  }, [endpoint,source,name,project])

  useEffect(() => {
    if (audience !== 'user') return
    const current = new AbortController()
    void fetch(accounts,{ signal: current.signal, credentials: 'same-origin' }).then(async (response) => {
      if (!response.ok) throw new Error()
      const people = await response.json() as Person[]
      const self = new URL(accounts,location.href).searchParams.get('dshPrincipal')
      if (!current.signal.aborted) setUsers(people.filter(user => String(user.id) !== self))
    }).catch(() => { if (!current.signal.aborted) setError('share.failed') })
    return () => { current.abort() }
  }, [accounts,audience])

  const copy = async (value: string): Promise<void> => { setCopied(await writeClipboard(value).catch(() => false)) }
  const submit = async (): Promise<void> => {
    const signal = controller.current?.signal
    if (busy || !signal) return
    setBusy(true); setError(undefined); setNotice('')
    try {
      const result = await request(endpoint, pending
        ? { action: pending.action === 'enable' ? 'update' : pending.action, id: pending.item.id,
          follow: pending.action === 'enable', revision: pending.item.revision, source }
        : { action: 'create', source, audience, recipientId: audience === 'user' ? Number(recipient) : undefined,
          passcode: audience === 'guest' && code ? code : undefined, ttlSeconds: ttl, downloadable: download, follow }, signal)
      if (signal.aborted) return
      if (pending) {
        if (pending.action !== 'revoke') {
          setItems(rows => rows.map(row => row.id === pending.item.id
            ? { ...row, following: pending.action === 'enable', syncIssue: null, revision: result.revision ?? row.revision } : row))
          setNotice(t(pending.action === 'freeze' ? 'share.frozen' : pending.action === 'enable' ? 'share.enabled' : 'share.updated',
            { n: String(result.revision) }))
        } else {
          setItems(rows => rows.filter(row => row.id !== pending.item.id))
          setNotice(t('share.revoked'))
        }
        setPending(undefined)
      } else if (result.path) {
        const url = new URL(result.path,location.origin).href
        setLink(url); setCode('')
        await copy(url)
      }
    } catch (cause) {
      if (!signal.aborted) setError(failure(cause instanceof Error && cause.message))
    } finally { if (!signal.aborted) setBusy(false) }
  }
  const time = (seconds: number): string => seconds % 86400 === 0 ? t('share.days',{ n: String(seconds / 86400) })
    : seconds % 3600 === 0 ? t('share.hours',{ n: String(seconds / 3600) }) : t('share.mins',{ n: String(seconds / 60) })
  const options = [300,1800,3600,86400,604800,ttl,policy?.defaultTtlSeconds ?? 0,policy?.maxTtlSeconds ?? 0]
    .filter(value => value > 0 && value <= (policy?.maxTtlSeconds ?? 0))
  const invalid = !preview && policy?.allowDownloads === false || audience === 'user' && recipient === '' || audience === 'guest' && code.length > 0 && code.length < 4
  const creatingLink = creating && policy && !pending && !link
  const exit = (): void => {
    if (busy) return
    if (pending) setPending(undefined)
    else if (creatingLink && items.length) setCreating(false)
    else dismiss()
  }
  const liveHint = <>{t('share.liveHint')} {source?.file && 'path' in source.file && <>{t('share.pathHint')} </>}{t('share.refreshHint')}</>
  const describe = (item: Receipt): string => [
    item.recipient ? '@' + item.recipient : item.audience === 'members' ? t('share.members') : t('share.guest'),
    item.protected ? t('share.protected') : '', item.downloadable && policy?.allowDownloads !== false ? t('share.download') : t('share.status'),
    t('share.expires',{ date: new Date(item.expiresAt).toLocaleString() }),
  ].filter(Boolean).join(' · ')
  return <Modal open onClose={() => { if (!busy) dismiss() }} title={t(source ? 'share.title' : 'share.manage')}
    closeLabel={t('modal.close')} className={css.dialog as string} footer={<div className={layout.footer}>
      <Button variant="ghost" size="sm" onClick={exit} disabled={busy}>{t(pending || creatingLink ? 'modal.cancel' : 'share.done')}</Button>
      {link ? <Button variant="primary" size="sm" onClick={() => { void copy(link) }} icon={<IconCopyOutline16 />}>{t('share.copy')}</Button>
        : pending || creatingLink ? <Button variant="primary" size="sm" disabled={busy || !pending && invalid} onClick={() => { void submit() }}>
          {t(busy ? 'share.working' : pending ? `share.${pending.action}` : 'share.create')}</Button>
          : policy && <Button variant="primary" size="sm" onClick={() => { setNotice(''); setFollow(false); setCreating(true) }}>{t(items.length ? 'share.newLink' : 'share.create')}</Button>}
    </div>}>
    <div className={layout.body}>
      {name && <div className={css.filename}>{name}</div>}
      {error && <p role="alert" className={layout.fieldError}>{t(error)}</p>}
      {notice && <p role="status" className={layout.notice}>{notice}</p>}
      {link ? <>
        <div className={css.row} role="status">{copied && <IconCheckOutline16 />}{t(copied ? 'share.copied' : 'share.manual')}</div>
        <Input aria-label={t('share.copy')} readOnly value={link} onFocus={(event) => { event.target.select() }} />
        <a className={css.open} href={link} target="_blank" rel="noreferrer">{t('share.open')}</a>
      </> : pending ? <>
        {!name && <div className={css.filename}>{pending.item.filename}</div>}
        <div className={css.hint}>{describe(pending.item)}</div>
        <div>{pending.action === 'enable' ? liveHint : t(pending.action === 'freeze' ? 'share.confirmFreeze'
          : pending.action === 'update' ? 'share.confirmUpdate' : 'share.confirmRevoke')}</div>
      </> : creatingLink ? <>
        <div>
          <div className={css.row}>{t('share.follow')}<Switch checked={follow} onChange={setFollow} disabled={busy} label={t('share.follow')} /></div>
          <div className={css.hint}>{follow ? liveHint : t('share.fixed')}</div>
        </div>
        <label className={css.row}>{t('share.who')}
          <select className={css.select} disabled={busy} value={audience} onChange={(event) => { setAudience(event.target.value as Receipt['audience']) }}>
            {project && <option value="members">{t('share.members')}</option>}
            {policy.allowGuestLinks && <option value="guest">{t('share.guest')}</option>}
            <option value="user">{t('share.user')}</option>
          </select>
        </label>
        {audience === 'user' && <select className={css.select} aria-label={t('share.recipient')} value={recipient} disabled={busy} onChange={(event) => { setRecipient(event.target.value) }}>
          <option value="">{t('share.recipient')}</option>
          {users.map(user => <option key={user.id} value={user.id}>{user.displayName} (@{user.username})</option>)}
        </select>}
        {(audience === 'guest' || /\.html?$/iu.test(name ?? '')) && <div className={css.hint}>
          {audience === 'guest' && t('share.registration')} {/\.html?$/iu.test(name ?? '') && t('share.html')}
        </div>}
        {policy.allowDownloads === false ? <div className={layout.notice}>{t('share.noDownloads')}</div>
          : !preview && <div className={layout.notice}>{t('share.downloadOnly')}</div>}
        <details className={css.more}>
          <summary>{t('share.options')} · {t('share.expiresIn',{ time: time(ttl) })} · {t(download ? 'share.download' : 'share.status')}</summary>
          <div className={layout.body}>
            <label className={css.row}>{t('share.duration')}
              <select className={css.select} value={ttl} disabled={busy} onChange={(event) => { setTtl(Number(event.target.value)) }}>
                {[...new Set(options)].sort((a,b) => a-b).map(n => <option key={n} value={n}>{time(n)}</option>)}
              </select>
            </label>
            {preview && policy.allowDownloads !== false && <div className={css.row}>{t('share.download')}<Switch checked={download} onChange={setDownload} disabled={busy} label={t('share.download')} /></div>}
            {audience === 'guest' && <Input type="password" autoComplete="new-password" placeholder={t('share.code')} aria-label={t('share.code')}
              value={code} disabled={busy} maxLength={128} onChange={(event) => { setCode(event.target.value) }} />}
          </div>
        </details>
      </> : busy ? <div role="status">{t('share.loading')}</div> : (!error || items.length > 0) && <>
        <div className={css.hint}>{items.length ? source && t('share.old') : t('share.none')}</div>
        {items.map(item => <div key={item.id} className={css.receipt}>
          <div className={css.filename}>{!name && item.filename + ' · '}{t('share.version',{ n: String(item.revision) })}</div>
          <div className={css.hint}>{describe(item)}</div>
          {(source || item.following && item.ownLink) && <div className={css.row}>
            {t('share.follow')}
            <Switch label={t('share.follow')} checked={item.following} disabled={busy}
              onChange={(value) => { setNotice(''); setPending({ item,action:value ? 'enable' : 'freeze' }) }} />
          </div>}
          {!source && !item.ownLink && item.following && <div className={css.hint}>{t('share.follow')}</div>}
          {item.syncIssue && <div className={css.hint}>{t(item.syncIssue === 'retry' ? 'share.retry' : 'share.missing')}</div>}
          <div className={layout.footer}>
            <Button size="sm" variant="ghost" onClick={() => { setPending({ item,action: 'revoke' }) }}>{t('share.revoke')}</Button>
            {source && !item.following && <Button size="sm" variant="soft" onClick={() => { setPending({ item,action: 'update' }) }}>{t('share.update')}</Button>}
          </div>
        </div>)}
      </>}
    </div>
  </Modal>
}
