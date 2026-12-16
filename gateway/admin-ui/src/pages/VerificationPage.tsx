/** Verification administration is separate from SSH connection and computer permission settings. */
import { useEffect, useState } from 'react'
import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { z } from 'zod'
import { changeVerificationHost, listVerificationHosts, type VerificationHost } from '../api.ts'
import { Button, ConfirmDialog, Dialog, EmptyState, ErrorBanner, Field, IconButton, LoadingState,
  PageHeader, Section, StatusBadge } from '../components/ui.tsx'
import { usePendingEdits } from '../pending-edits.tsx'
import { adminLanguage } from '../language.ts'
import { en, zh } from './verification.copy.ts'

function edit(host?: VerificationHost) {
  const { verificationTasks, ...fields } = host?.configuration ?? { name: '', node: '', helper: '', helperHash: '', workspace: '', verificationTasks: [] }
  return {
    existing: host, host: host?.host ?? '', fields,
    tasks: verificationTasks.length ? verificationTasks.map(item => ({ name: item.name, args: JSON.stringify(item.argv) })) : [{ name: '', args: '' }],
    accounts: host?.grants.length ? host.grants.map(pair => ({ project: String(pair.projectId), user: String(pair.userId) })) : [{ project: '', user: '' }],
  }
}

const positive = z.coerce.number().int().positive()
const argv = z.array(z.string().min(1)).min(1)
type Change = Parameters<typeof changeVerificationHost>[0]

/**
 * Register explicitly disabled machines and review their configured identities before enabling access.
 * @returns the node-scoped verification page.
 */
export function VerificationPage() {
  const t = adminLanguage() === 'zh' ? zh : en
  const [available, setAvailable] = useState(false)
  const [hosts, setHosts] = useState<VerificationHost[]>()
  const [draft, setDraft] = useState<ReturnType<typeof edit>>()
  const [confirm, setConfirm] = useState<{ host: VerificationHost; action: 'enable' | 'disable' | 'remove' }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  usePendingEdits(busy || draft !== undefined || confirm !== undefined)
  useEffect(() => {
    const controller = new AbortController()
    setHosts(undefined)
    setError('')
    void listVerificationHosts(controller.signal).then(result => {
      if (!controller.signal.aborted) { setAvailable(result.available === true); setHosts(result.hosts) }
    }, () => { if (!controller.signal.aborted) setError(t.failed) })
    return () => controller.abort()
  }, [reload, t])
  async function change(input: Change) {
    setBusy(true)
    setError('')
    try {
      await changeVerificationHost(input)
      setDraft(undefined)
      setConfirm(undefined)
      setReload(value => value + 1)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t.failed)
    } finally { setBusy(false) }
  }
  function save() {
    if (!draft) return
    try {
      const verificationTasks = draft.tasks.map(item => ({ name: item.name, argv: argv.parse(JSON.parse(item.args)) }))
      const grants = draft.accounts.map(pair => ({ projectId: positive.parse(pair.project), userId: positive.parse(pair.user) }))
      const input = { configuration: { ...draft.fields, verificationTasks }, grants }
      void change(draft.existing
        ? { action: 'update', targetId: draft.existing.targetId, revision: draft.existing.revision, ...input }
        : { action: 'create', host: draft.host, ...input })
    } catch { setError(t.invalid) }
  }
  return <>
    <PageHeader title={t.title} description={t.description} />
    {!draft && !confirm && <ErrorBanner message={error} />}
    <Section title={t.section} actions={<>
      <IconButton icon={RefreshCw} label={t.refresh} disabled={busy} onClick={() => setReload(value => value + 1)} />
      <Button icon={Plus} disabled={busy} onClick={() => { setError(''); setDraft(edit()) }}>{t.create}</Button>
    </>}>
      <p>{t.notice}</p>
      {hosts && !available && <p role="status">{t.inactive}</p>}
      {!hosts ? !error && <LoadingState label={t.loading} /> : !hosts.length ? <EmptyState title={t.empty} detail={t.description} /> : <>
        <p>{t.setup}</p>
        <div className="tableWrap verificationHosts" role="region" aria-label={t.section} tabIndex={0}>
          <table className="dataTable">
            <thead><tr>{[t.name, t.host, t.tasks, t.accounts, t.status, t.actions].map(label => <th key={label}>{label}</th>)}</tr></thead>
            <tbody>{hosts.map(host => <tr key={host.verificationId}>
              <td data-label={t.name} className="tableTextCell"><strong>#{host.targetId} {host.configuration.name}</strong><br /><code>{host.verificationId}</code></td>
              <td data-label={t.host} className="tableTextCell">{host.host}<br /><code>{host.configuration.workspace}</code></td>
              <td data-label={t.tasks}>{host.configuration.verificationTasks.map(job => job.name).join(', ')}</td>
              <td data-label={t.accounts}>{host.grants.map(pair => '#' + String(pair.projectId) + ' / #' + String(pair.userId)).join(', ')}</td>
              <td data-label={t.status}><StatusBadge tone={host.enabled ? 'success' : 'neutral'}>{host.enabled ? t.enabled : t.disabled}</StatusBadge></td>
              <td className="tableActionCell">
                <Button variant="ghost" onClick={() => { setError(''); setDraft(edit(host)) }}>{t.edit}</Button>
                <Button disabled={!available && !host.enabled} onClick={() => setConfirm({ host, action: host.enabled ? 'disable' : 'enable' })}>{host.enabled ? t.disable : t.enable}</Button>
                <IconButton icon={Trash2} label={t.remove} onClick={() => setConfirm({ host, action: 'remove' })} />
              </td>
            </tr>)}</tbody>
          </table>
        </div>
      </>}
    </Section>
    <Dialog open={!!draft} wide title={draft?.existing ? t.edit : t.create} description={t.description}
      onClose={() => { if (!busy) { setDraft(undefined); setError('') } }}
      footer={<><Button disabled={busy} onClick={() => { setDraft(undefined); setError('') }}>{t.cancel}</Button>
        <Button variant="primary" disabled={busy} onClick={save}>{t.save}</Button></>}>
      {draft && <div className="formGrid">
        <div className="formSpanFull"><ErrorBanner message={error} /></div>
        <Field label={t.host}><input className="input" disabled={!!draft.existing} value={draft.host}
          onChange={event => setDraft({ ...draft, host: event.target.value })} /></Field>
        {(['name', 'workspace', 'node', 'helper', 'helperHash'] as const).map(key =>
          <Field key={key} label={t[key]}><input className="input" value={draft.fields[key]}
            onChange={event => setDraft({ ...draft, fields: { ...draft.fields, [key]: event.target.value } })} /></Field>)}
        <h3 className="formSpanFull">{t.tasks}</h3>
        {draft.tasks.map((item, index) => <div key={index} className="formGrid formSpanFull">
          {(['name', 'args'] as const).map(key => <Field key={key} label={key === 'name' ? t.task : t.args} hint={key === 'args' ? t.argvHint : ''}>
            <input className="input" value={item[key]} onChange={event => setDraft({ ...draft,
              tasks: draft.tasks.map(row => row === item ? { ...row, [key]: event.target.value } : row) })} /></Field>)}
          {draft.tasks.length > 1 && <Button onClick={() => setDraft({ ...draft, tasks: draft.tasks.filter(row => row !== item) })}>{t.drop}</Button>}
        </div>)}
        <Button onClick={() => setDraft({ ...draft, tasks: [...draft.tasks, { name: '', args: '' }] })}>{t.addTask}</Button>
        <h3 className="formSpanFull">{t.accounts}</h3>
        {draft.accounts.map((pair, index) => <div className="formGrid formSpanFull" key={index}>
          {(['project', 'user'] as const).map(key => <Field key={key} label={t[key]}><input className="input" inputMode="numeric" value={pair[key]}
            onChange={event => setDraft({ ...draft, accounts: draft.accounts.map(row => row === pair ? { ...row, [key]: event.target.value } : row) })} /></Field>)}
          {draft.accounts.length > 1 && <Button onClick={() => setDraft({ ...draft, accounts: draft.accounts.filter(row => row !== pair) })}>{t.drop}</Button>}
        </div>)}
        <Button onClick={() => setDraft({ ...draft, accounts: [...draft.accounts, { project: '', user: '' }] })}>{t.addPair}</Button>
      </div>}
    </Dialog>
    <ConfirmDialog open={!!confirm} title={confirm ? t[confirm.action] + ' · ' + confirm.host.configuration.name : t.confirm}
      description={confirm?.action === 'enable' ? t.setup : t.confirmation} confirmLabel={t.confirm} pending={busy} error={error}
      onClose={() => { setConfirm(undefined); setError('') }} onConfirm={() => {
        if (confirm) void change({ action: confirm.action, targetId: confirm.host.targetId, revision: confirm.host.revision })
      }} />
  </>
}
