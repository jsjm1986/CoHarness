/** Account-scoped review lists opened explicitly from the Session panel. */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ChangeRequestActivity, ChangeRequestDescription, ChangeRequestState, ChangeRequestSummary,
  ForgeRepository, ForgeViewerFilter, ForgeViewerOrder,
} from '@deepseek-ai/dsh-experimental-forge/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ForgeReviewFrame, ForgeReviewQuery } from '../types.ts'
import type { NS } from './locales.ts'
import css from './ReviewInbox.module.css'

/** One Session's explicit review actions. Binding a URL leaves the checkout unchanged. */
export interface ReviewActions {
  readonly open: (query: ForgeReviewQuery, signal: AbortSignal) => AsyncIterable<ForgeReviewFrame>
  readonly refresh: () => Promise<void>
  readonly attach: (url: string) => Promise<boolean>
  readonly stage: (url: string | null) => Promise<boolean>
  readonly description: (url: string, signal: AbortSignal) => Promise<RemoteResult<ChangeRequestDescription>>
  readonly activity: (url: string, signal: AbortSignal) => Promise<RemoteResult<ChangeRequestActivity | null>>
  readonly comment: (url: string, body: string) => Promise<boolean>
}
type Props = PropsLocale<typeof NS> & {
  readonly reviews: ReviewActions
  readonly repository: ForgeRepository | null
  readonly openLink: (url: string) => void
}

function Discussion({ reviews, url, t }: Pick<Props, 'reviews' | 't'> & { readonly url: string }): ReactNode {
  const [detail, setDetail] = useState<{ description: string; activity: ChangeRequestActivity | null } | null>(null)
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void Promise.all([reviews.description(url, signal), reviews.activity(url, signal)]).then(([description, activity]) => {
      if (signal.aborted) return
      setFailed(!description.ok || !activity.ok)
      setDetail({ description: description.ok ? description.value.body : '', activity: activity.ok ? activity.value : null })
    }, () => { if (!signal.aborted) setFailed(true) })
    return () => { controller.abort() }
  }, [reviews, url, revision])
  const send = async (): Promise<void> => {
    setBusy(true)
    try {
      if (await reviews.comment(url, body)) {
        setBody('')
        setRevision(value => value + 1)
      }
    } finally {
      setBusy(false)
    }
  }
  return <section className={css.discussion}>
    {failed && <span role="alert">{t('toast.refreshFailed')}</span>}
    {!failed && detail === null && <StateDot state="ongoing" />}
    {detail?.description && <p>{detail.description}</p>}
    {detail?.activity?.items.map((item, index) => 'body' in item && item.body !== '' &&
      <p key={`${item.at}-${index}`}><strong>{item.actor?.login}</strong> {item.body}</p>)}
    {detail?.activity?.viewerCanComment && <>
      <textarea aria-label={t('review.comment')} placeholder={t('review.comment')} value={body} disabled={busy}
        onChange={(event) => { setBody(event.target.value) }} />
      <Button size="sm" variant="outline" disabled={busy || body.trim() === ''} onClick={() => { void send() }}>
        {t('review.addComment')}
      </Button>
    </>}
  </section>
}

function matches(item: ChangeRequestSummary, search: string): boolean {
  const { owner, name } = item.ref.repository
  return `${owner}/${name} #${item.ref.number} ${item.title}`.toLowerCase().includes(search.trim().toLowerCase())
}

/**
 * Open lists only while the user expands this section. Changing query or account unmounts the previous discussion.
 * @param props - current repository, Session actions and copy.
 * @returns review controls and matching items, grouped by configured host.
 */
export function ReviewInbox({ reviews, repository, openLink, t }: Props): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [filter, setFilter] = useState<ForgeViewerFilter>('review-requested')
  const [order, setOrder] = useState<ForgeViewerOrder>('updated')
  const [state, setState] = useState<ChangeRequestState>('open')
  const [search, setSearch] = useState('')
  const [author, setAuthor] = useState('')
  const [authorInput, setAuthorInput] = useState('')
  const [local, setLocal] = useState(false)
  const [discussion, setDiscussion] = useState<string | null>(null)
  const [staged, setStaged] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [received, setReceived] = useState<{ query: ForgeReviewQuery; frame: ForgeReviewFrame } | null>(null)
  const [failed, setFailed] = useState(false)
  const host = local ? repository?.host : undefined
  const owner = local ? repository?.owner : undefined
  const name = local ? repository?.name : undefined
  const query = useMemo<ForgeReviewQuery>(() => ({
    states: [state], order, author: author || null,
    repository: host !== undefined && owner !== undefined && name !== undefined ? { host, owner, name } : null,
  }), [host, owner, name, state, order, author])
  useEffect(() => {
    if (!expanded) return
    const controller = new AbortController()
    const { signal } = controller
    setFailed(false)
    setReceived(null)
    void (async () => {
      try {
        for await (const frame of reviews.open(query, signal)) {
          if (signal.aborted) return
          setReceived({ query, frame })
        }
      } catch (error) {
        void error // A closed or rejected stream offers the same explicit retry.
      }
      if (!signal.aborted) { setFailed(true); setReceived(null) }
    })()
    return () => { controller.abort() }
  }, [reviews, query, expanded, attempt])
  const frame = received?.query === query ? received.frame : null
  const stage = async (url: string | null): Promise<void> => {
    if (await reviews.stage(url)) setStaged(url)
  }
  return <section className={css.section} data-forge-reviews="">
    <Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => { setExpanded(!expanded) }}>{t('inbox.title')}</Button>
    {expanded && <>
      <div className={css.controls}>
        <select aria-label={t('inbox.title')} value={filter} onChange={(event) => { setFilter(event.target.value as ForgeViewerFilter) }}>
          <option value="review-requested">{t('inbox.requested')}</option>
          <option value="authored">{t('inbox.authored')}</option>
          <option value="involved">{t('inbox.involved')}</option>
        </select>
        <select aria-label={t('change.stateAria', { state })} value={state} onChange={(event) => { setState(event.target.value as ChangeRequestState) }}>
          <option value="open">{t('change.state.open')}</option>
          <option value="closed">{t('change.state.closed')}</option>
          <option value="merged">{t('change.state.merged')}</option>
        </select>
        <select aria-label={t('inbox.latest')} value={order} onChange={(event) => { setOrder(event.target.value as ForgeViewerOrder) }}>
          <option value="updated">{t('inbox.latest')}</option>
          <option value="newest">{t('inbox.newest')}</option>
          <option value="oldest">{t('inbox.oldest')}</option>
        </select>
        <input type="search" value={search} aria-label={t('inbox.search')} placeholder={t('inbox.search')}
          onChange={(event) => { setSearch(event.target.value) }} />
        <input type="search" value={authorInput} aria-label={t('inbox.author')} placeholder={t('inbox.author')}
          onChange={(event) => { setAuthorInput(event.target.value) }} onBlur={() => { setAuthor(authorInput.trim()) }}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) setAuthor(authorInput.trim()) }} />
        {repository !== null && <label><input type="checkbox" checked={local} onChange={() => { setLocal(!local) }} />{t('inbox.repository')}</label>}
        <Button size="sm" variant="outline" onClick={() => {
          if (failed) setAttempt(value => value + 1)
          else void reviews.refresh()
        }}>{t(failed ? 'retry' : 'refresh')}</Button>
      </div>
      {failed && <span role="status">{t('toast.refreshFailed')}</span>}
      {!failed && (frame === null || frame.reading) && <StateDot state="ongoing" />}
      {frame?.hosts.length === 0 && <span>{t('inbox.empty')}</span>}
      {frame?.hosts.map((source) => {
        const list = source.lists[filter]
        const items = list?.items?.filter(item => matches(item, search)) ?? []
        return <section key={`${source.forge}:${source.host}:${source.viewer ?? ''}`} className={css.host}>
          <strong>{source.host} · {source.viewer ?? '—'} · {items.length}/{list?.total ?? 0}</strong>
          {list?.failure && <div role="status">{list.failure.message}{source.signIn && <pre>{source.signIn}</pre>}</div>}
          {!frame.reading && !list?.failure && items.length === 0 && <span>{t('inbox.empty')}</span>}
          {items.map(item => <article key={item.url} className={css.entry}>
            <button type="button" className={css.link} onClick={() => { openLink(item.url) }}>
              {item.ref.repository.owner}/{item.ref.repository.name} #{item.ref.number} · {item.title}
            </button>
            <div className={css.actions}>
              <Button size="sm" variant="outline" onClick={() => { void reviews.attach(item.url) }}>{t('inbox.attach')}</Button>
              <Button size="sm" variant="outline" onClick={() => { void stage(staged === item.url ? null : item.url) }}>
                {t(staged === item.url ? 'review.cancel' : 'inbox.staged')}
              </Button>
              <Button size="sm" variant="outline" aria-expanded={discussion === item.url}
                onClick={() => { setDiscussion(discussion === item.url ? null : item.url) }}>{t('inbox.more')}</Button>
            </div>
            {discussion === item.url && <Discussion reviews={reviews} url={item.url} t={t} />}
          </article>)}
        </section>
      })}
    </>}
  </section>
}
