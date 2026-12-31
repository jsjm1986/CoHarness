/** Registered visitor accounts and access to both shared conversations and files. */
import { useEffect, useState } from 'react'
import { setVisitorAccess, visitorDirectory, type VisitorAccount, type VisitorDirectory } from '../api.ts'
import { Button, ConfirmDialog, ErrorBanner, LoadingState, PageHeader, Section, StatusBadge } from '../components/ui.tsx'
import { adminLanguage } from '../language.ts'

const zh = {
  title: '外部用户', intro: '外部账号只能访问获准的分享链接，不能进入工作区。用户名由来访者填写，未经实名验证。',
  directory: '登记账号', search: '查找外部用户名', refresh: '刷新', user: '用户名', created: '登记时间', last: '最近访问',
  visits: '访问次数', status: '状态', enabled: '正常', disabled: '已停用', disable: '停用', enable: '恢复', actions: '操作',
  history: '分享访问记录', time: '访问时间', activity: '操作', target: '分享内容', publisher: '分享人', all: '所有用户',
  external: '外部', internal: '内部', view: '查看成果', download: '下载成果', session: '进入协作对话',
  empty: '暂无记录', error: '操作未完成，请刷新重试。', loading: '正在读取…', more: '更早的记录', latest: '回到最新',
  confirm: '该账号将退出所有设备，已打开的协作连接也会断开。其他用户仍可使用有效链接。',
  restore: '恢复后需要重新登录，已撤销的链接不会恢复。', details: '查看记录', unnamed: '未命名分享',
}
const en: typeof zh = {
  title: 'External users', intro: 'External accounts can open authorized links only. They cannot enter a workspace. Usernames are self-reported.',
  directory: 'Registered accounts', search: 'Find an external username', refresh: 'Refresh', user: 'Username', created: 'Registered', last: 'Last visit',
  visits: 'Visits', status: 'Status', enabled: 'Active', disabled: 'Disabled', disable: 'Disable', enable: 'Enable', actions: 'Actions',
  history: 'Link activity', time: 'Time', activity: 'Action', target: 'Shared item', publisher: 'Shared by', all: 'All users',
  external: 'External', internal: 'Internal', view: 'Viewed file', download: 'Downloaded file', session: 'Entered conversation',
  empty: 'No records', error: 'Could not complete the request. Refresh and retry.', loading: 'Loading…', more: 'Older activity', latest: 'Latest activity',
  confirm: 'This account will be signed out on every device and disconnected from shared conversations. Links remain valid for other users.',
  restore: 'The visitor must sign in again. Revoked links will stay revoked.', details: 'View activity', unnamed: 'Untitled share',
}

/** Render the Admin directory and time-ordered link activity.
 * @returns Organization-scoped visitor management.
 */
export function ExternalUsersPage() {
  const t = adminLanguage() === 'en' ? en : zh
  const [data,setData] = useState<VisitorDirectory>()
  const [query,setQuery] = useState('')
  const [viewer,setViewer] = useState<VisitorAccount>()
  const [target,setTarget] = useState<VisitorAccount>()
  const [busy,setBusy] = useState(false)
  const [before,setBefore] = useState<string>()
  const [revision,setRevision] = useState(0)
  const [error,setError] = useState(false)
  const date = (iso: string | null) => iso ? new Date(iso).toLocaleString(adminLanguage() === 'en' ? 'en-US' : 'zh-CN') : '—'

  useEffect(() => {
    const params = new URLSearchParams({ q: query })
    if (viewer) params.set('viewer',viewer.id)
    if (before) params.set('before',before)
    const controller = new AbortController()
    setError(false)
    const timer = setTimeout(() => {
      void visitorDirectory(params,controller.signal).then(result => {
        if (!controller.signal.aborted) setData(result)
      }).catch(() => { if (!controller.signal.aborted) setError(true) })
    },query ? 200 : 0)
    return () => { controller.abort(); clearTimeout(timer) }
  },[query,viewer,before,revision])

  const change = async (): Promise<void> => {
    if (!target || busy) return
    setBusy(true)
    try {
      await setVisitorAccess(target.id,Boolean(target.disabledAt))
      setRevision(value => value + 1)
    } catch { setError(true) }
    finally { setBusy(false); setTarget(undefined) }
  }
  const filter = (row?: VisitorAccount) => { setViewer(row); setBefore(undefined); setData(undefined) }
  const operation = target?.disabledAt ? t.enable : t.disable
  return <div className="page">
    <PageHeader title={t.title} description={t.intro} actions={<Button onClick={() => { setRevision(value => value + 1) }}>{t.refresh}</Button>} />
    {error && <ErrorBanner message={t.error} />}
    <Section title={t.directory}>
      <div className="formActions"><input className="input" type="search" aria-label={t.search} placeholder={t.search} maxLength={40}
        value={query} onChange={event => { setQuery(event.target.value) }} /></div>
      {!data ? !error && <LoadingState label={t.loading} /> : !data.users.length ? <p className="muted">{t.empty}</p> :
        <div className="tableWrap stackedTable"><table className="dataTable" aria-label={t.directory}>
          <thead><tr>{[t.user,t.created,t.last,t.visits,t.status,t.actions].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{data.users.map(row => <tr key={row.id}>
            <td data-label={t.user}><strong>{row.username}</strong></td>
            <td data-label={t.created}>{date(row.createdAt)}</td>
            <td data-label={t.last}>{date(row.lastVisit)}</td>
            <td data-label={t.visits}>{row.visits}</td>
            <td data-label={t.status}><StatusBadge tone={row.disabledAt ? 'neutral' : 'success'}>{row.disabledAt ? t.disabled : t.enabled}</StatusBadge></td>
            <td className="tableActionCell"><Button onClick={() => { filter(row) }}>{t.details}</Button>{' '}
              <Button variant={row.disabledAt ? 'primary' : 'danger'} onClick={() => { setTarget(row) }}>{row.disabledAt ? t.enable : t.disable}</Button></td>
          </tr>)}</tbody>
        </table></div>}
    </Section>
    <Section title={viewer ? t.history + ' · ' + viewer.username : t.history}
      actions={viewer && <Button onClick={() => { filter() }}>{t.all}</Button>}>
      {data && (!data.visits.length ? <p className="muted">{t.empty}</p> :
        <div className="tableWrap stackedTable"><table className="dataTable" aria-label={t.history}>
          <thead><tr>{[t.time,t.user,t.activity,t.target,t.publisher].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{data.visits.map(row => <tr key={row.id}>
            <td data-label={t.time}>{date(row.occurredAt)}</td>
            <td data-label={t.user}>{row.username ?? '—'} <StatusBadge>{t[row.kind]}</StatusBadge></td>
            <td data-label={t.activity}>{t[row.action]}</td>
            <td data-label={t.target}>{row.title || t.unnamed}{row.revision ? ' · v' + String(row.revision) : ''}<div className="muted">#{row.shareId.slice(0,8)}</div></td>
            <td data-label={t.publisher}>{row.publisher ?? '—'}</td>
          </tr>)}</tbody>
        </table></div>)}
      <div className="formActions">
        {before && <Button onClick={() => { setBefore(undefined) }}>{t.latest}</Button>}
        {data?.more && <Button onClick={() => { setBefore(data.visits.at(-1)?.id) }}>{t.more}</Button>}
      </div>
    </Section>
    <ConfirmDialog open={Boolean(target)} title={operation + ' · ' + (target?.username ?? '')}
      description={target?.disabledAt ? t.restore : t.confirm} confirmLabel={operation} pending={busy}
      onConfirm={() => { void change() }} onClose={() => { if (!busy) setTarget(undefined) }} />
  </div>
}
