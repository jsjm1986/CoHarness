/** Activity feed wire types, account-route fetch, and client-side grouping. */
import { addressRuntimeUrl, type SessionRuntimeTarget } from '@deepseek-ai/dsh-client-runtime/client'

/** One member-visible feed row as served by `GET /account/api/activity`. */
export interface ActivityItem {
  readonly kind: 'message' | 'answer'
  readonly sessionId: string
  readonly conversationTitle: string | null
  readonly actorUserId: number
  readonly actorLabel: string
  readonly occurredAt: string
  readonly seq: number | null
  readonly text: string
  readonly questionText?: string
  readonly outcome?: unknown
}

/**
 * Pair activity rows with keys for the current section.
 * @param rows - visible rows in display order.
 * @returns keyed rows for the feed views.
 */
export function keyedActivityRows(rows: readonly ActivityItem[]): { key: string; item: ActivityItem }[] {
  const counts = new Map<string, number>()
  return rows.map((item) => {
    const identity = JSON.stringify([item.sessionId, item.kind, item.seq, item.actorUserId,
      ...item.seq === null ? [item.occurredAt, item.questionText, item.text] : []])
    const occurrence = counts.get(identity) ?? 0
    counts.set(identity, occurrence + 1)
    return { item, key: `${identity}:${String(occurrence)}` }
  })
}

/** Page of feed rows; `nextBefore` resumes after the last row when present. */
export interface ActivityPage {
  readonly items: readonly ActivityItem[]
  readonly nextBefore?: string
  /** Current project members on an initial request, including members with no visible rows. */
  readonly members?: readonly ActivityMember[]
}

/** Display identity used by the activity filter. */
export interface ActivityMember {
  readonly userId: number
  readonly label: string
}

const PAGE_SIZE = 50

/** Account route status used to distinguish lost access from a failed refresh. */
export class ActivityRequestError extends Error {
  constructor(readonly status: number, operation: string) {
    super(`project ${operation} failed: ${String(status)}`)
  }
}

/** Keep account routes on their Session's allocation independently of the scope cookie. */
function activityUrl(path: string, target: SessionRuntimeTarget | undefined): string {
  if (target === undefined) return path
  const url = new URL(path, 'http://dsh.internal')
  addressRuntimeUrl(url, target)
  return url.pathname + url.search
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function optionalText(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function isActivityItem(value: unknown): value is ActivityItem {
  return record(value) && (value.kind === 'message' || value.kind === 'answer')
    && typeof value.sessionId === 'string' && value.sessionId.length > 0
    && (value.conversationTitle === null || typeof value.conversationTitle === 'string')
    && count(value.actorUserId) && value.actorUserId > 0 && typeof value.actorLabel === 'string'
    && timestamp(value.occurredAt) && (value.seq === null || count(value.seq))
    && typeof value.text === 'string' && optionalText(value.questionText)
}

function isActivityMember(value: unknown): value is ActivityMember {
  return record(value) && count(value.userId) && value.userId > 0 && typeof value.label === 'string'
}

/**
 * Read one page of the project activity feed through the account session.
 * @param before - cursor for the same filter, or undefined for the newest rows and roster.
 * @param signal - abort for superseded or disposed reads.
 * @param target - owning Session's Runtime; absence preserves standalone account routing.
 * @param member - contributor's public id, or null for all visible contributors.
 * @returns the normalized page; transport and payload failures reject.
 */
export async function fetchActivity(
  before: string | undefined, signal: AbortSignal, target: SessionRuntimeTarget | undefined, member: number | null = null,
): Promise<ActivityPage> {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) })
  if (before !== undefined) params.set('before', before)
  if (member !== null) params.set('member', String(member))
  const response = await fetch(activityUrl(`/account/api/activity?${params.toString()}`, target), { credentials: 'same-origin', signal })
  if (!response.ok) throw new ActivityRequestError(response.status, 'activity request')
  const body: unknown = await response.json()
  if (!record(body) || !Array.isArray(body.items) || !body.items.every(isActivityItem)) {
    throw new TypeError('project activity returned an invalid page')
  }
  const roster = body.members
  if (roster !== undefined && (!Array.isArray(roster) || !roster.every(isActivityMember))) throw new TypeError('project activity returned an invalid roster')
  return {
    items: body.items,
    ...(typeof body.nextBefore === 'string' ? { nextBefore: body.nextBefore } : {}),
    ...(roster === undefined ? {} : { members: roster }),
  }
}

/** One journal line attributed back to its source conversation. */
export interface ProgressItem {
  readonly text: string
  readonly actor?: string
  readonly sessionId?: string
  /** Exact source Runtime when the stored citation has one. */
  readonly runtimeId?: NonNullable<SessionRuntimeTarget['runtimeId']>
  readonly sessionTitle?: string
  readonly seq?: number
}

/** Structured digest payload inside a journal entry. */
export interface ProgressContent {
  readonly summary?: string
  readonly sections: {
    readonly decided: readonly ProgressItem[]
    readonly done: readonly ProgressItem[]
    readonly doing: readonly ProgressItem[]
    readonly blocked: readonly ProgressItem[]
  }
}

/** One journal entry as served by `GET /account/api/progress`. */
export interface ProgressEntry {
  readonly id: string
  readonly kind: 'current' | 'period'
  readonly periodKey?: string
  /** The stored coverage includes dates outside the named ISO week. */
  readonly spansWeeks?: true
  readonly content: ProgressContent
  readonly activityCount: number
  readonly periodStart?: string
  readonly periodEnd?: string
  readonly model?: string
  readonly generatedAt: string
}

/** Live digest state shown in the panel footer. */
export interface ProgressStatus {
  readonly enabled: boolean
  readonly pending: number
  readonly generating: boolean
  readonly lastRunAt?: string
  readonly lastError?: string
  readonly canGenerate: boolean
}

/** Journal page served by `GET /account/api/progress`. */
export interface ProgressPage {
  readonly enabled: boolean
  readonly current?: ProgressEntry
  readonly periods: readonly ProgressEntry[]
  readonly status: ProgressStatus
}

function isProgressItem(value: unknown): value is ProgressItem {
  return record(value) && typeof value.text === 'string' && optionalText(value.actor)
    && optionalText(value.sessionId) && optionalText(value.sessionTitle)
    && (value.runtimeId === undefined || (typeof value.runtimeId === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value.runtimeId)))
    && (value.seq === undefined || count(value.seq))
}

function isProgressSection(value: unknown): value is ProgressItem[] {
  return Array.isArray(value) && value.every(isProgressItem)
}

function isProgressEntry(value: unknown): value is ProgressEntry {
  if (!record(value) || !record(value.content) || !record(value.content.sections)) return false
  const { sections } = value.content
  return (value.kind === 'current' || value.kind === 'period') && typeof value.id === 'string'
    && count(value.activityCount) && timestamp(value.generatedAt)
    && (value.periodStart === undefined || timestamp(value.periodStart))
    && (value.periodEnd === undefined || timestamp(value.periodEnd))
    && optionalText(value.periodKey) && optionalText(value.model)
    && (value.spansWeeks === undefined || value.spansWeeks === true)
    && optionalText(value.content.summary) && ['decided', 'done', 'doing', 'blocked'].every(name => isProgressSection(sections[name]))
}

function isProgressPage(value: unknown): value is ProgressPage {
  if (!record(value) || !record(value.status)) return false
  const { status } = value
  return typeof value.enabled === 'boolean' && (value.current === undefined || isProgressEntry(value.current))
    && Array.isArray(value.periods) && value.periods.every(isProgressEntry)
    && typeof status.enabled === 'boolean' && count(status.pending) && typeof status.generating === 'boolean'
    && typeof status.canGenerate === 'boolean' && optionalText(status.lastError)
    && (status.lastRunAt === undefined || timestamp(status.lastRunAt))
}

/**
 * Test whether the page can act as the panel's initial reading view.
 * @param page - the loaded project journal.
 * @returns whether the page has a rolling summary or a published period.
 */
export function hasReadableProgress(page: ProgressPage): boolean {
  return page.current?.content.summary !== undefined || page.periods.length > 0
}

/**
 * Read the human-facing progress journal through the account session.
 * @param signal - abort for superseded or disposed reads, or an expired observation window.
 * @param target - owning Session's Runtime; absence preserves standalone account routing.
 * @returns the normalized page; transport and payload failures reject.
 */
export async function fetchProgress(signal: AbortSignal, target: SessionRuntimeTarget | undefined): Promise<ProgressPage> {
  const response = await fetch(activityUrl('/account/api/progress', target), { credentials: 'same-origin', signal })
  // The route is absent wherever the journal service is not mounted — present
  // that as a feature-off page instead of a transport failure.
  if (response.status === 400 || response.status === 404) {
    return {
      enabled: false, periods: [],
      status: { enabled: false, pending: 0, generating: false, canGenerate: false },
    }
  }
  if (!response.ok) throw new ActivityRequestError(response.status, 'progress request')
  const body: unknown = await response.json()
  if (!isProgressPage(body)) throw new TypeError('project progress returned an invalid page')
  return body
}

/** Result of a member-forced digest request. */
export type ProgressGenerateResult = { readonly started: true }
  | { readonly started: false; readonly reason: 'generating' | 'unavailable' }

/**
 * Ask the gateway to run one digest pass now, overriding the idle gates.
 * @param target - owning Session's Runtime; absence preserves standalone account routing.
 * @param signal - cancel the browser request when the view closes or its wait expires.
 * @returns whether a pass was admitted; refusals arrive in `reason`.
 */
export async function generateProgress(target: SessionRuntimeTarget | undefined, signal: AbortSignal): Promise<ProgressGenerateResult> {
  const response = await fetch(activityUrl('/account/api/progress/generate', target), { method: 'POST', credentials: 'same-origin', signal })
  if (!response.ok) throw new ActivityRequestError(response.status, 'progress generate')
  const result = await response.json() as { started?: unknown; reason?: unknown }
  if (result.started === true) return { started: true }
  if (result.started === false && (result.reason === 'generating' || result.reason === 'unavailable')) {
    return { started: false, reason: result.reason }
  }
  throw new TypeError('project progress returned an invalid generation result')
}

/** Grouping modes offered by the panel toolbar. */
export type ActivityGrouping = 'time' | 'conversation' | 'member'

/** Panel modes: the progress journal plus the raw-activity groupings. */
export type ActivityMode = 'progress' | ActivityGrouping

/** One rendered section: a header label plus its rows in feed order. */
export interface ActivitySection {
  readonly id: string
  readonly title: string
  /** Latest row timestamp (`occurredAt`), for recency labels on folded headers. */
  readonly latest?: string
  /** Time mode only: the day (`YYYY-MM-DD`) this section covers. */
  readonly day?: string
  /** Row surfaced as the collapsed summary: the newest answer, else the newest row. */
  readonly digest?: ActivityItem
  /** Distinct actors in feed order. */
  readonly actors: readonly { userId: number; label: string }[]
  /** Count of answer rows in this section. */
  readonly answers: number
  readonly rows: readonly ActivityItem[]
}

/**
 * Render a timestamp as `HH:mm`.
 * @param iso - row `occurredAt` timestamp.
 * @returns local hours and minutes, zero-padded.
 */
export function timeLabel(iso: string): string {
  const date = new Date(iso)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/**
 * Render a timestamp's local calendar day as `YYYY-MM-DD`.
 * @param iso - row `occurredAt` timestamp.
 * @returns local calendar date, zero-padded.
 */
export function dayLabel(iso: string): string {
  const date = new Date(iso)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** Latest activity timestamp within a section's rows. */
function latestOf(rows: ActivityRows): string {
  let latest = rows[0].occurredAt
  for (const row of rows) if (Date.parse(row.occurredAt) > Date.parse(latest)) latest = row.occurredAt
  return latest
}

/** Attach collapsed-view statistics (digest row, actors, answer count) to a section. */
type ActivityRows = [ActivityItem, ...ActivityItem[]]

function withStats(section: Omit<ActivitySection, 'digest' | 'actors' | 'answers' | 'rows'> & { rows: ActivityRows }): ActivitySection {
  let digest: ActivityItem | undefined
  let answers = 0
  const seen = new Map<number, string>()
  for (const row of section.rows) {
    if (row.kind === 'answer') {
      answers += 1
      if (digest === undefined) digest = row
    }
    if (!seen.has(row.actorUserId)) seen.set(row.actorUserId, row.actorLabel)
  }
  const pick = digest ?? section.rows[0]
  return {
    ...section,
    digest: pick,
    actors: [...seen.entries()].map(([userId, label]) => ({ userId, label })),
    answers,
  }
}

/** Group maps contain their first row at insertion, retaining its display metadata. */
function appendGroup(groups: Map<string, ActivityRows>, key: string, row: ActivityItem): void {
  const rows = groups.get(key)
  if (rows === undefined) groups.set(key, [row])
  else rows.push(row)
}

/**
 * Group feed rows into sections. `time` folds rows into one section per day;
 * `conversation` and `member` produce one section per distinct key, ordered by
 * latest activity.
 * @param items - feed rows in newest-first order.
 * @param grouping - active toolbar mode.
 * @param conversationTitle - fallback label for a null conversation title.
 * @returns ordered sections whose rows keep feed order.
 */
export function groupItems(
  items: readonly ActivityItem[],
  grouping: ActivityGrouping,
  conversationTitle: (sessionId: string) => string,
): ActivitySection[] {
  const titleOf = (item: ActivityItem): string => item.conversationTitle ?? conversationTitle(item.sessionId)
  if (grouping === 'time') {
    const days = new Map<string, ActivityRows>()
    for (const item of items) {
      const day = dayLabel(item.occurredAt)
      appendGroup(days, day, item)
    }
    return [...days.entries()].map(([day, rows]) =>
      withStats({ id: day, day, title: day, rows }))
  }
  const keyed = new Map<string, ActivityRows>()
  for (const item of items) {
    const key = grouping === 'conversation' ? item.sessionId : String(item.actorUserId)
    appendGroup(keyed, key, item)
  }
  return [...keyed.entries()]
    .map(([key, rows]) => ({ key, rows, latest: latestOf(rows) }))
    .sort((left, right) => Date.parse(right.latest) - Date.parse(left.latest))
    .map(({ key, rows, latest }) => {
      const first = rows[0]
      return withStats({
        id: key,
        title: grouping === 'conversation' ? titleOf(first) : first.actorLabel,
        latest,
        rows,
      })
    })
}

/** Conversation identity tones cycling deterministically by `sessionId`. */
export const CONV_TONES = ['toneBlue', 'toneGreen', 'toneAmber', 'toneRed', 'toneDeep'] as const

/**
 * Map a conversation to a stable tone index so one thread keeps one colour
 * across groupings and refreshes.
 * @param sessionId - wire session id carried by the feed row.
 * @returns index into {@link CONV_TONES}.
 */
export function convTone(sessionId: string): number {
  let sum = 0
  for (const char of sessionId) sum += Number(char.codePointAt(0))
  return sum % CONV_TONES.length
}

/**
 * Label a section day relative to today.
 * @param day - `YYYY-MM-DD` produced by {@link dayLabel}.
 * @param labels - localized `today` / `yesterday` words.
 * @returns `today`/`yesterday` words for recent days, else the raw date.
 */
export function relativeDayLabel(day: string, labels: { today: string; yesterday: string }): string {
  const { today, yesterday } = localCalendarDays()
  if (day === today) return labels.today
  if (day === yesterday) return `${labels.yesterday} · ${day.slice(5)}`
  return day
}

/** Viewer-local calendar days include daylight-saving changes. */
function localCalendarDays(): { today: string; yesterday: string } {
  const date = new Date()
  const today = dayLabel(date.toISOString())
  date.setDate(date.getDate() - 1)
  return { today, yesterday: dayLabel(date.toISOString()) }
}

/**
 * Label a row's latest activity for collapsed headers: `HH:mm` today,
 * `yesterday HH:mm` yesterday, else `MM-DD`.
 * @param iso - timestamp to label.
 * @param yesterdayLabel - localized yesterday word.
 * @returns short recency label.
 */
export function agoLabel(iso: string, yesterdayLabel: string): string {
  const day = dayLabel(iso)
  const { today, yesterday } = localCalendarDays()
  if (day === today) return timeLabel(iso)
  if (day === yesterday) return `${yesterdayLabel} ${timeLabel(iso)}`
  return day.slice(5)
}

/**
 * Extend the roster with contributors from visible historical activity.
 * @param items Feed rows to scan.
 * @param roster Known member identities. Omission starts with an empty list.
 * @returns Roster identities followed by new contributors in feed order.
 */
export function feedMembers(items: readonly ActivityItem[], roster: readonly ActivityMember[] = []): readonly ActivityMember[] {
  const seen = new Map(roster.map(member => [member.userId, member.label]))
  for (const item of items) if (!seen.has(item.actorUserId)) seen.set(item.actorUserId, item.actorLabel)
  return [...seen.entries()].map(([userId, label]) => ({ userId, label }))
}
