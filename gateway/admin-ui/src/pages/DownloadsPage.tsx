import { useEffect, useState } from 'react'
import { downloadHistory, type DownloadRecord } from '../api.ts'
import { Button, ErrorBanner, Field, LoadingState, PageHeader, Section, StatusBadge } from '../components/ui.tsx'
import { adminLanguage } from '../language.ts'

const zh = {
  title: '下载记录', info: '记录文件请求和浏览器导出。已发送表示服务端完成传输，获准导出表示允许浏览器生成文件，均无法确认是否已保存到设备。',
  sentVersion: '（发送时版本）', requestedVersion: '（申请时版本）',
  records: '下载与导出', refresh: '刷新', search: '查找记录', hint: '用户名、文件、IP 或编号', day: '日期', status: '结果', all: '全部结果',
  sent: '已发送', authorized: '获准导出', started: '待确认', failed: '失败', interrupted: '已中断', denied: '已拒绝',
  time: '请求时间', user: '用户', source: '来源', file: '文件', ip: '客户端 IP', details: '查看详情',
  admin: '管理端导出', internal: '内部', external: '外部', document: '文档库', workspace: '工作区', artifact: '成果链接', browser: '浏览器导出', session: '对话导出',
  loading: '正在读取…', error: '读取失败，请刷新重试。', empty: '暂无符合条件的下载记录。', more: '更早的记录', latest: '回到最新',
  number: '记录', account: '账号', share: '分享', host: '节点', space: '空间', conversation: '对话', end: '结束时间',
}
const en: typeof zh = {
  title: 'Download log', info: 'Sent means the server finished sending the file. Authorized means the browser received permission to export it. Neither confirms a save to disk.',
  sentVersion: ' (Sent version)', requestedVersion: ' (Version at request)',
  records: 'Downloads and exports', refresh: 'Refresh', search: 'Search', hint: 'User, file, IP or ID', day: 'Date', status: 'Result', all: 'All results',
  sent: 'Sent', authorized: 'Authorized', started: 'Pending', failed: 'Failed', interrupted: 'Interrupted', denied: 'Denied',
  time: 'Requested', user: 'User', source: 'Source', file: 'File', ip: 'Client IP', details: 'Details',
  admin: 'Admin export', internal: 'Internal', external: 'External', document: 'Documents', workspace: 'Workspace', artifact: 'File link', browser: 'Browser export', session: 'Chat export',
  loading: 'Loading…', error: 'Unable to load records. Refresh to retry.', empty: 'No matching downloads.', more: 'Older records', latest: 'Latest records',
  number: 'Record', account: 'Account', share: 'Share', host: 'Node', space: 'Space', conversation: 'Conversation', end: 'Finished',
}
const outcomes = ['sent','authorized','denied','failed','interrupted','started'] as const

/** Show file transfers at their entry Gateway, including blocked requests.
 * @returns The organization download history and local-day filters.
 */
export function DownloadsPage() {
  const language = adminLanguage()
  const t = language === 'en' ? en : zh
  const [query, setQuery] = useState('')
  const [day, setDay] = useState('')
  const [status, setStatus] = useState('')
  const [before, setBefore] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [data, setData] = useState<{ items: DownloadRecord[]; more: boolean }>()
  const [error, setError] = useState(false)
  const date = (value: string) => new Date(value).toLocaleString(language === 'en' ? 'en-US' : 'zh-CN')
  useEffect(() => {
    const controller = new AbortController()
    const filters = new URLSearchParams({ q: query.trim() })
    if (day) {
      const start = new Date(day + 'T00:00:00')
      filters.set('from', start.toISOString())
      start.setDate(start.getDate() + 1)
      filters.set('until', start.toISOString())
    }
    if (status) filters.set('status', status)
    if (before) filters.set('before', before)
    setError(false)
    setData(undefined)
    const timer = setTimeout(() => {
      void downloadHistory(filters, controller.signal).then(result => {
        if (!controller.signal.aborted) setData(result)
      }).catch(() => { if (!controller.signal.aborted) setError(true) })
    }, query ? 200 : 0)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [query,day,status,before,refresh])

  return <div className="page">
    <PageHeader title={t.title} description={t.info} actions={<Button onClick={() => { setRefresh(n => n+1) }}>{t.refresh}</Button>} />
    {error && <ErrorBanner message={t.error} />}
    <Section title={t.records}>
      <div className="formGrid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', marginBottom: 16 }}>
        <Field label={t.search}><input className="input" type="search" value={query} placeholder={t.hint} maxLength={512}
          onChange={event => { setQuery(event.target.value); setBefore('') }}/></Field>
        <Field label={t.day}><input className="input" type="date" value={day}
          onChange={event => { setDay(event.target.value); setBefore('') }}/></Field>
        <Field label={t.status}><select className="input" value={status}
          onChange={event => { setStatus(event.target.value); setBefore('') }}>
          <option value="">{t.all}</option>{outcomes.map(value => <option value={value} key={value}>{t[value]}</option>)}
        </select></Field>
      </div>
      {!data ? !error && <LoadingState label={t.loading} /> : !data.items.length ? <p className="muted">{t.empty}</p> :
        <div className="tableWrap stackedTable"><table className="dataTable" aria-label={t.records}>
          <thead><tr>{[t.time,t.user,t.source,t.file,t.ip,t.status].map(label => <th key={label} style={label === t.file ? { width: '32%' } : undefined}>{label}</th>)}</tr></thead>
          <tbody>{data.items.map(item => <tr key={item.id}>
            <td data-label={t.time}>{date(item.requestedAt)}</td>
            <td data-label={t.user}><strong>{item.username}</strong> <StatusBadge>{t[item.kind]}</StatusBadge></td>
            <td data-label={t.source}>{item.scope === 'admin' && (item.source === 'session' || item.source === 'document') ? t.admin : t[item.source]}</td>
            <td data-label={t.file}>
              {item.resource || '—'}{item.revision ? ' · v' + String(item.revision) + (item.revisionAt === 'sent' ? t.sentVersion : t.requestedVersion) : ''}
              <details className="muted"><summary style={{ cursor: 'pointer' }}>{t.details}</summary>
                {[[t.number,item.id],[t.account,item.viewerId],[t.space,item.scope],[t.host,item.nodeId],['Runtime',item.runtimeId],
                  [t.conversation,item.sessionId],[t.share,item.shareId],[t.end,item.finishedAt && date(item.finishedAt)]]
                  .map(([label,value]) => value && <div key={label}>{label} · {value}</div>)}
              </details>
            </td>
            <td data-label={t.ip}>{item.ip || '—'}</td>
            <td data-label={t.status}><StatusBadge tone={item.status === 'sent' || item.status === 'authorized' ? 'success' : item.status === 'started' ? 'neutral' : 'danger'}>
              {t[item.status]}</StatusBadge> {item.httpStatus ?? ''}</td>
          </tr>)}</tbody>
        </table></div>}
      <div className="formActions">
        {before && <Button onClick={() => { setBefore('') }}>{t.latest}</Button>}
        {data?.more && <Button onClick={() => { setBefore(data.items.at(-1)!.id) }}>{t.more}</Button>}
      </div>
    </Section>
  </div>
}
