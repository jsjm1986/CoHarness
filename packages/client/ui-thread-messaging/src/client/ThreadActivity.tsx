import { isConsultation, parseClientSessionKey, type SessionId, type SessionListState, type SessionSummary } from '@deepseek-ai/dsh-client-runtime/client'
import { IconQueueOutline14, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-thread-messaging/client'
import { useEffect, useState } from 'react'
import css from './messaging.module.css'

interface Exchange {
  title: string | undefined
  missingPeer?: string
  step: number
  limit: number | 'unlimited'
  readOnly?: true
  pending: SessionSummary['pendingInteraction']
}

type Directory = SessionListState['byId']
type Lookup = (rows: Directory, id: SessionId) => readonly Exchange[] | undefined

// Match the Gateway's exact Runtime and Session selector against already-visible rows only.
function address(row: SessionSummary) {
  const local = parseClientSessionKey(row.id)
  const runtime = row.runtime?.runtimeId ?? local?.runtime.runtimeId
  const id = local?.sessionId ?? row.id
  if (runtime === undefined) return id
  const bytes = new TextEncoder().encode(JSON.stringify([runtime, id]))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

/**
 * Resolve each active delivery once per immutable directory, including its idle sender.
 * @returns A selector shared by the sidebar, hover cards and conversation panes.
 */
export function createActivityLookup(): Lookup {
  const cache = new WeakMap<Directory, Map<SessionId, Exchange[]>>()
  const addresses = new WeakMap<SessionSummary, string>()
  return (rows, id) => {
    let index = cache.get(rows)
    if (index) return index.get(id)
    index = new Map()
    cache.set(rows, index)
    const visible = Object.values(rows)
    const active = visible.flatMap((receiver) => {
      const links = receiver.projectionValues?.threadActivity
      return (receiver.running || receiver.pendingInteraction) && links?.length ? [{ receiver, links }] : []
    })
    if (!active.length) return undefined
    const peers = new Map<string, SessionSummary | undefined>()
    for (const row of visible) {
      const key = addresses.get(row) ?? address(row)
      addresses.set(row, key)
      // Older clients may have rows without a Runtime identifier. Never guess between duplicates.
      peers.set(key, peers.has(key) ? undefined : row)
    }
    const pairs = new Map<SessionId, Map<string, Exchange>>()
    for (const { receiver, links: activity } of active) {
      for (const { peer, step, limit, readOnly } of activity) {
        const owner = readOnly && receiver.parentId && isConsultation(parseClientSessionKey(receiver.id)?.sessionId ?? receiver.id)
          ? rows[receiver.parentId] : undefined
        const destination = owner ?? receiver
        const reverse = addresses.get(destination)
        const sender = peers.get(peer)
        const add = (self: SessionSummary, other: SessionSummary | undefined, key: string) => {
          const links = pairs.get(self.id) ?? new Map<string, Exchange>()
          if ((links.get(key)?.step ?? 0) < step) {
            links.set(key, { title: other?.title, step, limit, ...(readOnly && { readOnly }), pending: receiver.pendingInteraction,
              ...(!peers.has(key) && { missingPeer: key }) })
          }
          pairs.set(self.id, links)
        }
        add(receiver, sender, peer)
        if (owner) add(owner, sender, peer)
        if (sender && reverse) add(sender, destination, reverse)
      }
    }
    for (const [key, links] of pairs) index.set(key, [...links.values()])
    return index.get(id)
  }
}

type ActivityProps = PropsLocale<'threadMessaging'> & { lookup: Lookup }
type Row = PropsRuntime<'sidebar.session.row.trailing'> & ActivityProps
type Detail = (PropsRuntime<'conversation.session.header.titleMeta'> | PropsRuntime<'conversation.input.dock'>
  | PropsRuntime<'sidebar.session.row.hover'>) & ActivityProps & {
    placement: 'header' | 'compact' | 'hover'
    resolveTitle: (sessionId: SessionId, peer: string) => Promise<string | undefined>
  }

/**
 * Show a distinct mark beside both titles without opening or retaining either Session.
 * @param props - Row identity, directory selector and local copy.
 * @returns A live collaboration mark, or null outside an exchange.
 */
export function ThreadRow({ sessionId, useSessions, lookup, t }: Row) {
  const active = useSessions(state => lookup(state.byId, sessionId))
  return active ? (
    <span className={css.badge} data-thread-activity="row">
      <IconQueueOutline14 size={14} aria-hidden />{t(active.every(link => link.readOnly) ? 'consulting' : 'active')}
    </span>
  ) : null
}

/**
 * Describe the visible partner and current round in the pane and the row's hover card.
 * @param props - Session position, directory selector and local copy.
 * @returns The current exchange or a count. The header opens full details on hover, focus or tap.
 */
export function ThreadDetail(props: Detail) {
  const { sessionId, useSessions, lookup } = props
  const links = useSessions(state => lookup(state.byId, sessionId))
  if (!links?.length || (props.placement === 'header' && 'compact' in props && props.compact)) return null
  // A new step rechecks visibility and picks up renames. Unrelated directory updates keep the same lookup.
  const key = JSON.stringify([sessionId, ...links.map(item => [item.missingPeer, item.step])])
  return <ActivityLabel key={key} details={props} links={links} />
}

function ActivityLabel({ details, links }: { details: Detail; links: readonly Exchange[] }) {
  const { sessionId, resolveTitle, t, placement } = details
  const [missing] = useState(() => links.flatMap(item => item.missingPeer ? [item.missingPeer] : []))
  const [titles, setTitles] = useState<ReadonlyMap<string, string | undefined>>()
  useEffect(() => {
    if (!missing.length) return
    let active = true
    void Promise.all(missing.map(async peer => [peer, await resolveTitle(sessionId, peer)] as const))
      .then((rows) => { if (active) setTitles(new Map(rows)) })
    return () => { active = false }
  }, [missing, resolveTitle, sessionId])
  const exchanges = links.map(({ title, missingPeer, step, limit, pending, readOnly }) => {
    const round = Math.ceil(step / 2)
    const name = title ?? (missingPeer && titles?.get(missingPeer))
    const partner = name ? t(readOnly ? 'consultPartner' : 'partner', { title: name })
      : t(readOnly ? 'consultOther' : 'other')
    const phase = limit === 'unlimited' ? t('unlimited', { round }) : t('round', { round, limit })
    const mode = name && t(readOnly ? 'consultOther' : 'active')
    const status = pending === 'approval' || pending === 'plan-review' ? 'approval' : pending ? 'waiting' : 'running'
    const paused = status === 'approval' ? t('approval') : pending ? t('pending') : ''
    return { title: name || partner, partner, mode, phase, paused, status }
  })
  const label = exchanges.map(({ partner, phase, paused }) => [partner, phase, paused].filter(Boolean).join(' · ')).join('\n')
  if (placement === 'header') {
    const status = exchanges.some(item => item.status === 'approval') ? 'approval'
      : exchanges.some(item => item.status === 'waiting') ? 'waiting' : 'running'
    const short = status === 'approval' ? t('approval') : status === 'waiting' ? t('pending')
      : t(links.every(link => link.readOnly) ? 'consulting' : 'active')
    return (
      <Tooltip label={label} side="bottom" portal openOnClick>
        <button type="button" className={css.details} data-header-status={status} aria-label={label}>
          <span className={css.header} data-thread-activity="header" role="status" aria-label={label}>
            <IconQueueOutline14 size={14} aria-hidden />{short}{links.length > 1 && ' ×' + String(links.length)}
          </span>
        </button>
      </Tooltip>
    )
  }
  return (
    <span className={css[placement]} data-thread-activity={placement} role="status" aria-label={label}>
      <IconQueueOutline14 size={14} aria-hidden />
      <span className={css.links}>
        {links.length > 1 && placement !== 'hover' ? t('several', { count: links.length }) : (
          exchanges.map(({ title, mode, phase, paused }, i) => (
            <span key={i} className={css.exchange}>
              <bdi className={css.peer}>{title}</bdi>
              <span className={css.progress}>
                {mode && <><span>{mode}</span><span aria-hidden>·</span></>}
                <span className={css.phase}>{phase}</span>
                {paused && <span>{paused}</span>}
              </span>
            </span>
          ))
        )}
      </span>
    </span>
  )
}
