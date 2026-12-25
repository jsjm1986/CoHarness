import { GatewayInputError } from '../input-error.ts'
import { NodeContentCollaboration,type CollaborationContentStore } from '../node-content-collaboration.ts'
import {requireNodeContentRelations,type NodeContentCheckInput} from '../node-content-publication.ts'
import type { RuntimeId } from '../runtime-catalog.ts'
/**
 * Human-facing project progress journal. The digest sweep detects
 * shared-visible member activity in `conversation_*` (project-visible root
 * conversations only, never private or member-only rows), fires one
 * event-gated model pass per project, and stores synthesized entries in
 * `project_journal`. The domain is read-only for members through the account
 * routes; agent-facing memory is a separate runtime-owned domain that never
 * reads or writes this one.
 */
import type { Pool, PoolClient } from 'pg'
import { randomUUID } from 'node:crypto'
import { attributionHeaders } from '@deepseek-ai/dsh-llm'
import { transaction, type Queryable } from './database.ts'
import { NodeContentUnavailable,type NodeContentBinding,type NodeContentStore } from '../node-content-store.ts'
import { type PostgresRuntimeContext } from './runtime-context.ts'
import { CollaborationDeniedError } from '../collaboration.ts'
import type { GatewayModelGovernanceService } from '../services.ts'
import type { PostgresCollaborationService } from './collaboration-service.ts'
import type { GatewayModelBudget } from '../gateway-model-budget.ts'
import type { GatewayAccessMonitor } from '../access-invalidation.ts'
import { checkPostgresReadiness } from './runtime-context.ts'
import { readResponseBytes } from '../response-budget.ts'
import { ProgressReplayError, type PostgresProgressUsage, type ProgressModelRequest, type ProgressRequestOutcome } from './progress-usage.ts'
import { lockAdministrator } from './administrator-authority.ts'
import { imageModelSql } from './image-model-sql.ts'

/** One journal line attributed back to its source conversation. */
export interface ProgressItem {
  readonly text: string
  readonly actor?: string
  readonly sessionId?: string
  /** Runtime of the cited source; absent only for unassigned retained history. */
  readonly runtimeId?: RuntimeId
  readonly sessionTitle?: string
  readonly seq?: number
}

/** Structured digest payload stored in `project_journal.content`. */
export interface ProgressContent {
  readonly summary?: string
  readonly sections: {
    readonly decided: readonly ProgressItem[]
    readonly done: readonly ProgressItem[]
    readonly doing: readonly ProgressItem[]
    readonly blocked: readonly ProgressItem[]
  }
}

/** One journal entry as served to the member surface. */
export interface ProgressEntry {
  readonly id: string
  readonly kind: 'current' | 'period'
  readonly periodKey?: string
  /** The stored coverage includes dates outside the named ISO week. */
  readonly spansWeeks?: true
  readonly content: ProgressContent
  readonly activityCount: number
  /** Coverage window of the material rows this entry digested. */
  readonly periodStart?: string
  readonly periodEnd?: string
  readonly model?: string
  readonly generatedAt: string
}

/** Live digest state exposed to the panel footer. */
export interface ProgressStatus {
  /** A resolvable model route exists and the feature switch is on. */
  readonly enabled: boolean
  /** Member-visible activity rows still undigested. */
  readonly pending: number
  /** A pass is in flight for this project. */
  readonly generating: boolean
  readonly lastRunAt?: string
  readonly lastError?: string
  /** The calling member may force a pass. */
  readonly canGenerate: boolean
}

/** Full journal page served by `GET /account/api/progress`. */
export interface ProgressPage {
  readonly enabled: boolean
  readonly current?: ProgressEntry
  readonly periods: readonly ProgressEntry[]
  readonly status: ProgressStatus
}

/** Result of a member-forced digest request. */
export interface ProgressGenerateResult {
  readonly started: boolean
  readonly reason?: 'generating' | 'unavailable'
}

/** Digest gate, bound, and model-call knobs (env-overridable via GatewayConfig). */
export interface ProgressConfig {
  readonly enabled: boolean
  /**
   * Preferred digest route as `provider/model` (HGW_PROGRESS_MODEL). When set
   * it is tried first; it must resolve to an allowed served route for the
   * project or the digest reports itself unavailable rather than silently
   * billing an unpinned model.
   */
  readonly model?: string
  /** Member-visible rows required to fire, unless a decision row is present. */
  readonly minActivity: number
  /** Minimum quiet after the newest activity before a pass fires. */
  readonly idleMs: number
  /** Minimum spacing between committed passes of one project. */
  readonly intervalMs: number
  /** Candidate-activity scan bound in days. */
  readonly materialWindowDays: number
  /** Member/decision material rows inlined into one prompt. */
  readonly maxMaterialRows: number
  /** Agent-kind rows admitted into the same prompt. */
  readonly maxAssistantRows: number
  /** Newly generated items accepted per section in one week update. */
  readonly maxItemsPerSection: number
  /** Model output bound per pass. */
  readonly maxOutputTokens: number
  /** Model request deadline. */
  readonly requestTimeoutMs: number
  /** Maximum retained model response bytes. */
  readonly maxResponseBytes: number
  /** Settled request records replayed into billing per sweep. */
  readonly usageReplayBatchSize: number
  /** Generating lease; a stale lease is recovered by the next candidate pass. */
  readonly leaseMs: number
  /** Projects digested per sweep tick. */
  readonly sweepMaxProjects: number
  /** Sweep tick spacing; a tick is two indexed reads per active project. */
  readonly sweepMs: number
}

export const DEFAULT_PROGRESS_CONFIG: ProgressConfig = {
  enabled: true,
  minActivity: 8,
  idleMs: 30 * 60_000,
  intervalMs: 4 * 60 * 60_000,
  materialWindowDays: 35,
  maxMaterialRows: 200,
  maxAssistantRows: 60,
  maxItemsPerSection: 8,
  maxOutputTokens: 4096,
  requestTimeoutMs: 120_000,
  maxResponseBytes: 1024 * 1024,
  usageReplayBatchSize: 64,
  leaseMs: 10 * 60_000,
  sweepMaxProjects: 4,
  sweepMs: 60_000,
}

/** One shared-visible material row inlined into the digest prompt. */
interface MaterialRow {
  readonly kind: 'member' | 'decision' | 'agent'
  readonly runtimeId: RuntimeId | null
  readonly runtimeNamespace: string
  readonly sessionId: string
  readonly sessionTitle: string | null
  readonly actor: string | null
  readonly occurredAt: Date
  readonly timestamp: string
  readonly micros: bigint
  readonly entryId: string
  readonly seq: number
  readonly text: string
}

interface JournalProject { id:string; schema:'harness'|'node_content'; binding?:NodeContentBinding; nameVersion?:string }
interface StateRow {
  readonly watermark_ts: Date | null
  readonly watermark_session: string | null
  readonly watermark_runtime_namespace: string | null
  readonly watermark_seq: string | null
  readonly last_run_at: Date | null
  readonly generating_since: Date | null
  readonly last_error: string | null
}

interface JournalRow {
  readonly id: string
  readonly kind: 'current' | 'period'
  readonly period_key: string | null
  readonly content: ProgressContent
  readonly activity_count: number
  readonly period_start: Date | null
  readonly period_end: Date | null
  readonly model: string | null
  readonly generated_at: Date
}

interface JournalPeriodUpdate {
  readonly key: string
  readonly content: ProgressContent
  readonly memberCount: number
  readonly start: string
  readonly end: string
  readonly model: string
}

/**
 * The `visible` CTE: project-visible root conversations of one project, with
 * display titles (same derivation the activity feed uses).
 */
const VISIBLE_CTE = (schema:JournalProject['schema']):string=>`visible AS (
  SELECT r.organization_id,r.runtime_id,r.runtime_namespace,r.id,COALESCE(to_json(${schema}.human_session_title(r.title)), (SELECT ${schema}.conversation_search_text(search.content,search.content_nul_parts,80)
    FROM ${schema}.conversation_search search
    WHERE search.organization_id=r.organization_id AND search.runtime_namespace=r.runtime_namespace AND search.session_id=r.id AND search.role='user'
      AND ${schema}.human_session_title(search.content) IS NOT NULL
    ORDER BY search.occurred_at,search.event_seq LIMIT 1)) title
  FROM ${schema}.conversation_sessions r
  WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=r.root_session_id
    AND r.status<>'deleted' AND r.visibility='project'
)`

/** Count-only reads need source identities, without resolving display titles from message history. */
const VISIBLE_ROOTS_CTE = (schema:JournalProject['schema']):string=>`visible AS (SELECT r.organization_id,r.runtime_id,r.runtime_namespace,r.id FROM ${schema}.conversation_sessions r
  WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=r.root_session_id
    AND r.status<>'deleted' AND r.visibility='project')`

/** Exclude committed sources before joining and decoding their event JSON. */
const MEMBER_INPUTS = (schema:JournalProject['schema']):string=>`pending_messages AS MATERIALIZED (
  SELECT s.organization_id,s.runtime_id,s.runtime_namespace,s.session_id,s.event_seq,s.content,s.content_nul_parts,s.role FROM ${schema}.conversation_search s JOIN visible v ON v.organization_id=s.organization_id AND v.runtime_namespace=s.runtime_namespace AND v.id=s.session_id
  WHERE s.role='user' AND s.occurred_at>now()-($3::text||' days')::interval
    AND ${unconsumedSql(schema,'s.session_id', "'message:'||s.event_seq::text", 's.runtime_namespace')}
), pending_answers AS MATERIALIZED (
  SELECT c.organization_id,c.runtime_id,c.runtime_namespace,c.conversation_id,c.interaction_id,c.call_id,c.outcome,c.responder_user_id,c.responded_at,c.interaction_kind
    FROM ${schema}.conversation_interaction_responses c JOIN visible v ON v.organization_id=c.organization_id AND v.runtime_namespace=c.runtime_namespace AND v.id=c.conversation_id
  WHERE c.interaction_kind='question' AND ${schema==='harness'?"jsonb_typeof(c.outcome->'answers')='array'":'c.has_answers'}
    AND c.responded_at>now()-($3::text||' days')::interval
    AND ${unconsumedSql(schema,'c.conversation_id', "'question:'||c.interaction_id", 'c.runtime_namespace')}
)`

/** An adopted decision uses its reply event time, including replies in child sessions. */
const adoptedDecisionSource = (schema: JournalProject['schema']): string => `
  FROM ${schema}.project_decisions d
  JOIN ${schema}.project_decision_versions a
    ON (a.organization_id,a.runtime_id,a.decision_id,a.version)=(d.organization_id,d.runtime_id,d.decision_id,d.version)
  JOIN ${schema}.conversation_events e ON e.organization_id=d.organization_id AND e.runtime_namespace=d.runtime_namespace
    AND e.session_id=d.session_id AND e.seq=d.adopted_event_seq`

/** Member messages, claimed question answers and adopted decisions. */
const MEMBER_ROWS = (schema:JournalProject['schema']):string=>`
  SELECT 'decision' kind, c.organization_id,c.runtime_id,c.runtime_namespace,c.conversation_id session_id, COALESCE(res.seq,-1) seq,
    c.responded_at ts, NULL::json text, ${schema==='harness'?'to_json(u.display_name)':'NULL::json'} actor_label,c.responder_user_id responder,
    (call_args.query_fields->>'argumentsJson')::json question_args, c.outcome::json outcome,
    'question:'||c.interaction_id entry_id, c.conversation_id visible_root
  FROM pending_answers c
  JOIN visible v ON v.organization_id=c.organization_id AND v.runtime_namespace=c.runtime_namespace AND v.id=c.conversation_id
  ${schema==='harness'?'JOIN harness.users u ON u.id=c.responder_user_id AND u.organization_id=c.organization_id':''}
  LEFT JOIN ${schema}.conversation_events res ON res.organization_id=c.organization_id AND res.runtime_namespace=c.runtime_namespace AND res.session_id=c.conversation_id
    AND res.event_type='tool/result' AND res.query_fields->>'callId'=c.call_id
  LEFT JOIN ${schema}.conversation_events call_args ON call_args.organization_id=c.organization_id AND call_args.runtime_namespace=c.runtime_namespace AND call_args.session_id=c.conversation_id
    AND call_args.event_type='tool/call' AND call_args.query_fields->>'callId'=c.call_id
  WHERE c.interaction_kind='question'
  UNION ALL
  SELECT 'decision',d.organization_id,d.runtime_id,d.runtime_namespace,d.session_id,e.seq,e.occurred_at,
    NULL::json,a.participant->'displayName',NULL::uuid,to_json(json_build_object('questions',d.questions)::text),
    json_build_object('answers',a.answers),'project-question:'||d.decision_id||':'||d.version::text,d.root_session_id
  ${adoptedDecisionSource(schema)}
  JOIN visible v ON v.organization_id=d.organization_id AND v.runtime_namespace=d.runtime_namespace AND v.id=d.root_session_id
  WHERE d.project_id=$2 AND d.state='adopted' AND e.occurred_at>now()-($3::text||' days')::interval
    AND ${unconsumedSql(schema, 'd.session_id', "'project-question:'||d.decision_id||':'||d.version::text", 'd.runtime_namespace')}
  UNION ALL
  SELECT 'member',e.organization_id,e.runtime_id,e.runtime_namespace,e.session_id,e.seq,e.occurred_at ts,
    ${schema}.conversation_search_text(search_row.content,search_row.content_nul_parts,500) text,
    (e.query_fields->>'actorLabelJson')::json actor_label,NULL::uuid responder,
    NULL, NULL, 'message:'||e.seq::text,e.session_id
  FROM pending_messages search_row
  JOIN ${schema}.conversation_events e ON e.organization_id=search_row.organization_id AND e.runtime_namespace=search_row.runtime_namespace AND e.session_id=search_row.session_id AND e.seq=search_row.event_seq
  JOIN visible v ON v.organization_id=e.organization_id AND v.runtime_namespace=e.runtime_namespace AND v.id=e.session_id
  WHERE search_row.role='user' AND e.query_fields->>'actorUid' IS NOT NULL`

/** Fixed-size receipt key; the zero byte separates two PostgreSQL text values that cannot contain NUL. */
const MATERIAL_RECEIPT = materialReceiptSql('f.session_id', 'f.entry_id')

/** Arrival order and timestamp rounding cannot exclude an unconsumed source row. */
const UNCONSUMED = (schema:JournalProject['schema']):string=>unconsumedSql(schema,'f.session_id', 'f.entry_id', 'f.runtime_namespace')

function materialReceiptSql(session: string, entry: string): string {
  return `pg_catalog.sha256(pg_catalog.convert_to(${session},'UTF8')||pg_catalog.decode('00','hex')||pg_catalog.convert_to(${entry},'UTF8'))`
}

function unconsumedSql(schema:JournalProject['schema'],session: string, entry: string, runtimeNamespace: string): string {
  return `NOT EXISTS(SELECT 1 FROM ${schema}.project_journal_materials consumed
    WHERE consumed.organization_id=$1 AND consumed.project_id=$2 AND consumed.receipt=${materialReceiptSql(session, entry)}
      AND consumed.runtime_namespace=${runtimeNamespace} AND consumed.session_id=${session} AND consumed.entry_id=${entry})`
}

const MATERIAL_TIME = `to_char(f.ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') cursor_ts,
  floor(EXTRACT(EPOCH FROM f.ts)*1000000)::text ts_us`

interface MaterialKeyRow {
  readonly runtime_id: RuntimeId | null
  readonly runtime_namespace: string
  readonly session_id: string
  readonly seq: string
  readonly ts: Date
  readonly cursor_ts: string
  readonly ts_us: string
  readonly entry_id: string
}

/** Render one material row as a numbered prompt line. */
function materialLine(index: number, row: MaterialRow): string {
  const ts = row.occurredAt.toISOString().slice(5, 16).replace('T', ' ')
  const title = row.sessionTitle ?? '(untitled conversation)'
  const actor = row.actor ?? 'agent'
  const verb = row.kind === 'decision' ? 'decided' : row.kind === 'member' ? 'said' : 'reported'
  return `[${String(index)}] ${ts} · ${actor} · ${title} · ${verb}: ${row.text}`
}

/**
 * ISO-8601 week key (`YYYY-Www`) for the instant a period covers.
 * @param date instant inside the covered week
 * @returns period key such as `2026-W43`
 */
export function periodKeyOf(date: Date): string {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const weekday = day.getUTCDay() === 0 ? 7 : day.getUTCDay()
  day.setUTCDate(day.getUTCDate() + 4 - weekday)
  const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1))
  const week = Math.floor((day.getTime() - yearStart.getTime()) / 604_800_000) + 1
  return `${String(day.getUTCFullYear())}-W${String(week).padStart(2, '0')}`
}

/**
 * Validate model output and resolve its `refs` row indices into source
 * attributions. Unresolvable items are dropped; an output carrying neither a
 * summary nor a single valid item rejects so the pass retries later.
 * @param raw raw model response text
 * @param material material rows the prompt numbered 1..N
 * @param maxItems per-section item cap
 * @param active prior doing and blocked items numbered after the new rows, or none if the week has no prior context
 * @returns stored journal payload
 */
export function resolveDigestOutput(raw: string, material: readonly MaterialRow[], maxItems: number, active: readonly ProgressItem[] = []): ProgressContent {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('digest output carried no JSON object')
  const parsed: unknown = JSON.parse(raw.slice(start, end + 1))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('digest output is not a JSON object')
  }
  const body = parsed as Record<string, unknown>
  const item = (value: unknown, key: keyof ProgressContent['sections']): ProgressItem | undefined => {
    if (typeof value !== 'object' || value === null) return undefined
    const row = value as Record<string, unknown>
    if (typeof row.text !== 'string' || row.text.trim() === '') return undefined
    const text = row.text.trim()
    if (Array.isArray(row.refs)) for (const ref of row.refs) {
      if (!Number.isSafeInteger(ref) || ref < 1) continue
      const source = material[ref - 1]
      if (source !== undefined) return {
        text,
        ...(source.actor === null ? {} : { actor: source.actor }),
        sessionId: source.sessionId,
        ...(source.runtimeId === null ? {} : { runtimeId: source.runtimeId }),
        ...(source.sessionTitle === null ? {} : { sessionTitle: source.sessionTitle }),
        ...(source.seq < 0 ? {} : { seq: source.seq }),
      }
      const prior = active[ref - 1 - material.length]
      if (prior !== undefined && (key === 'blocked' || (key === 'doing' && prior.sessionId !== undefined))) return { ...prior, text }
    }
    return key === 'blocked' ? { text } : undefined
  }
  const section = (key: keyof ProgressContent['sections']): readonly ProgressItem[] => {
    const value = body[key] ?? (body.sections as Record<string, unknown> | undefined)?.[key]
    if (!Array.isArray(value)) return []
    return value.flatMap((entry) => {
      const resolved = item(entry, key)
      return resolved === undefined ? [] : [resolved]
    }).slice(0, maxItems)
  }
  const summary = typeof body.summary === 'string' && body.summary.trim() !== '' ? body.summary.trim() : undefined
  const sections = { decided: section('decided'), done: section('done'), doing: section('doing'), blocked: section('blocked') }
  if (summary === undefined && Object.values(sections).every(list => list.length === 0)) {
    throw new Error('digest output carried no usable summary or items')
  }
  return { ...(summary === undefined ? {} : { summary }), sections }
}

/** Preserve published historical items and append distinct newly cited facts. */
function appendJournalHistory(previous: readonly ProgressItem[] | undefined, fresh: readonly ProgressItem[]): readonly ProgressItem[] {
  const identity = (item: ProgressItem) => JSON.stringify([item.runtimeId, item.sessionId, item.seq, item.text])
  const items = new Map(previous?.map(item => [identity(item), item]))
  for (const item of fresh) {
    const key = identity(item)
    if (!items.has(key)) items.set(key, item)
  }
  return [...items.values()]
}

const DIGEST_INSTRUCTION = `You write the shared progress journal for the project "{project}". Project members read it to catch up without opening the chat history. This is not a conversation; address no one.

<previous_current>
{previousCurrent}
</previous_current>

<open_period period="{periodKey}">
{openPeriod}
</open_period>

<new_activity>
{material}
</new_activity>

Produce strict JSON only — no prose, no code fences:
{
  "summary": "<2-4 sentences: where the project stands now, in the material's language>",
  "decided": [{ "text": "<what was decided>", "refs": [1] }],
  "done": [{ "text": "<what was completed>", "refs": [3] }],
  "doing": [{ "text": "<work still in motion>", "refs": [2] }],
  "blocked": [{ "text": "<open blocker or unanswered question>", "refs": [] }]
}

Rules:
- Write weekly items only for the ISO week named by <open_period>.
- Report new decisions and completions with refs from <new_activity>. Already recorded decisions and completions are kept separately. Cite a new decision even when it reverses an earlier one.
- Report the week's still-active work and blockers. These may also cite the numbered active items from <open_period>. Every item needs a ref except blocked.
- "decided" = member-chosen answers and explicit member decisions; "done" = finished agent work or confirmed completions; "doing" = work in motion; "blocked" = unresolved blockers or questions awaiting answers.
- Update the rolling summary for the whole project. Observe the dates of newly delivered activity so older information does not supersede newer progress.
- Write in the language of the material. Do not invent facts, names, or outcomes.
- At most {maxItems} items per section, most significant first.`

interface DigestEndpoint {
  readonly provider: string
  readonly model: string
  readonly baseURL: string
  readonly apiKey: string | null
  readonly credentialSource: 'organization' | 'project'
  readonly headers: Headers
  readonly maxOutputTokens: number
}

/** Billing remains replayable; a failed acknowledgement must not start another provider attempt. */
class ProgressUsageDeliveryError extends Error {}

/** Access invalidation cancels this pass without trying a different provider. */
class ProgressAccessChangedError extends Error {}

/** Administrator-visible organization digest pin and enabled catalog candidates. */
export interface ProgressDigestModelSettings {
  /** Organization override; null delegates to deployment selection. */
  model: string | null
  /** Enabled organization-owned routes accepted by the pin mutation. */
  candidates: Array<{ provider: string; model: string }>
}

/** PostgreSQL-backed project progress digest service. */
export class PostgresProgressService {
  private readonly stop = new AbortController()
  private readonly pendingTasks = new Set<Promise<unknown>>()
  private readonly passes = new Set<{ projectId: number; actorId: number; controller: AbortController }>()
  private unsubscribeAccess: (() => void) | undefined
  private closed = false

  constructor(
    private readonly context: PostgresRuntimeContext,
    private readonly deps: {
      readonly collaboration: Pick<PostgresCollaborationService, 'projectForUser'>
      readonly nodeContent?: CollaborationContentStore & Pick<NodeContentStore,'readVolume'> | undefined
      readonly governance?: GatewayModelGovernanceService | undefined
      readonly budget?: Pick<GatewayModelBudget, 'run'> | undefined
      readonly usage?: (Pick<PostgresProgressUsage, 'prepare' | 'complete' | 'flush'> & Partial<Pick<PostgresProgressUsage,'verifyNodeContent'>>) | undefined
      readonly accessMonitor?: GatewayAccessMonitor | undefined
      /** Fresh maintenance and restored-data fence, evaluated after node admission. */
      readonly beforeDispatch?: (() => Promise<void>) | undefined
      /** Include manually started background work in maintenance quiescence. */
      readonly trackWrite?: (<T>(operation: () => Promise<T>) => Promise<T>) | undefined
      /** Reject results produced against a database generation replaced by restore. */
      readonly assertDataEpoch?: (() => Promise<void>) | undefined
    },
    private readonly config: ProgressConfig = DEFAULT_PROGRESS_CONFIG,
  ) {
    this.unsubscribeAccess = deps.accessMonitor?.subscribe(subject => {
      for (const request of this.passes) {
        if (subject.userId !== undefined && subject.userId !== request.actorId) continue
        if (subject.projectId !== undefined && subject.projectId !== request.projectId) continue
        request.controller.abort(new ProgressAccessChangedError('Project progress access changed'))
      }
    })
  }

  /** Check the live journal and its durable usage publisher on the selected node. */
  async verifyNodeContent(input:NodeContentCheckInput):Promise<void>{
    if(!this.deps.nodeContent || this.deps.usage?.verifyNodeContent===undefined || input.binding.nodeId!==this.context.nodeId
      || input.binding.organizationId!==this.context.organizationId) throw new NodeContentUnavailable()
    await this.deps.usage.verifyNodeContent(input)
    await requireNodeContentRelations(input.local,['project_journal','project_journal_state','project_journal_materials'])
    const project:JournalProject={id:input.binding.projectId,schema:'node_content',binding:input.binding}
    await this.pending(project,input.local)
    await this.entries(project,input.local)
  }

  private get pool(): Pool { return this.context.pool }

  /**
   * Serve the member-facing journal page: entries plus live status. Shared
   * entries are readable by every project member; `canGenerate` mirrors the
   * member's write authority.
   * @param projectId public project id
   * @param userId public user id
   * @returns journal page with status
   */
  async progressForUser(projectId: number, userId: number): Promise<ProgressPage> {
    const authority = await this.deps.collaboration.projectForUser(projectId,userId)
    if (!authority) throw new CollaborationDeniedError('not-member')
    const internal = await this.availableProject(projectId)
    const enabled = this.config.enabled && this.deps.budget !== undefined && this.deps.usage !== undefined
      && (await this.resolveEndpoints(projectId)).length > 0
    const read = async (data:Queryable,canGenerate:boolean):Promise<ProgressPage> => {
      const state = await this.stateRow(internal,data)
      const pending = await this.pending(internal,data)
      const entries = await this.entries(internal,data)
      return {enabled, current: entries.find(entry=>entry.kind==='current'), periods: entries.filter(entry=>entry.kind==='period'),
        status: {enabled,pending:pending.count,generating:this.generating(state),canGenerate,
          ...(state?.last_run_at == null ? {} : {lastRunAt:state.last_run_at.toISOString()}),
          ...(state?.last_error == null ? {} : {lastError:state.last_error})}}
    }
    if (internal.binding && this.deps.nodeContent) {
      return new NodeContentCollaboration(this.pool,this.deps.nodeContent,internal.binding).withProjectRead(userId,projectId,read)
    }
    return read(this.database(internal),authority.mode==='rw'||authority.administrator)
  }

  /**
   * Force one pass on behalf of a member. Read-only members and unavailable
   * routes refuse; an in-flight lease reports `generating`. The pass runs in
   * the background — the member surface polls `progressForUser` for status.
   * @param projectId public project id
   * @param userId public user id
   * @returns whether a pass was admitted
   */
  async generateNow(projectId: number, userId: number): Promise<ProgressGenerateResult> {
    if (this.closed) return { started: false, reason: 'unavailable' }
    return this.track(this.generateNowOwned(projectId, userId))
  }

  private async generateNowOwned(projectId: number, userId: number): Promise<ProgressGenerateResult> {
    const authority = await this.deps.collaboration.projectForUser(projectId, userId)
    if (authority === null) throw new CollaborationDeniedError('not-member')
    if (authority.mode !== 'rw' && !authority.administrator) throw new CollaborationDeniedError('forbidden')
    const internal = await this.availableProject(projectId)
    if (this.closed || !this.config.enabled || this.deps.budget === undefined || this.deps.usage === undefined
      || (await this.resolveEndpoints(projectId)).length === 0) {
      return { started: false, reason: 'unavailable' }
    }
    const lease = await this.acquire(internal)
    if (lease === null) return { started: false, reason: 'generating' }
    // runPass records last_error itself; only a failure of that recording path
    // escapes here, and it has nowhere else to land.
    void this.track(this.runPass(projectId, internal, lease, userId)).catch(error => {
      console.error('[gateway] project progress failure could not be recorded:', error)
    })
    return { started: true }
  }

  /**
   * Find projects with unconsumed shared material, apply sweep policy and run bounded passes.
   * A project with no new material does not reach the model.
   */
  async sweep(): Promise<void> {
    if (this.closed) return
    if (!this.config.enabled || this.deps.budget === undefined) return this.track(this.deps.usage?.flush() ?? Promise.resolve())
    return this.track(this.sweepOwned())
  }

  /** Stop future passes, cancel queued or running inference, and join every owned pass. */
  async close(): Promise<void> {
    this.closed = true
    this.stop.abort(new Error('Project progress is shutting down'))
    this.unsubscribeAccess?.()
    this.unsubscribeAccess = undefined
    while (this.pendingTasks.size > 0) await Promise.allSettled([...this.pendingTasks])
    await this.deps.usage?.flush()
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.pendingTasks.add(task)
    void task.then(() => this.pendingTasks.delete(task), () => this.pendingTasks.delete(task))
    return task
  }

  private async sweepOwned(): Promise<void> {
    try {
      await this.deps.usage?.flush()
    } catch (error) {
      if (!(error instanceof ProgressReplayError)) throw error
      console.error(`[gateway] project progress deferred ${error.errors.length} usage deliveries`)
    }
    const candidates = await this.candidates()
    let ran = 0
    for (const candidate of candidates) {
      if (this.closed) return
      if (ran >= this.config.sweepMaxProjects) return
      try {
        const project=candidate.publicId,internal=candidate
        const state = await this.stateRow(internal)
        if (this.generating(state)) continue
        const pending = await this.pending(internal)
        if (pending.count === 0) continue
        const now = Date.now()
        const quiet = pending.latest === null || now - pending.latest.getTime() >= this.config.idleMs
        const spaced = state?.last_run_at == null || now - state.last_run_at.getTime() >= this.config.intervalMs
        const enough = pending.hasDecision || pending.count >= this.config.minActivity
        if (!quiet || !spaced || !enough) continue
        const lease = await this.acquire(internal)
        if (lease === null) continue
        await this.runPass(project, internal, lease)
        ran += 1
      } catch (error) {
        // One broken project must not starve the rest of the sweep.
        console.error(`[gateway] project progress digest skipped ${candidate.id}:`, error)
      }
    }
  }

  /** Local-computer projects with shared-visible member activity inside the scan window. */
  private async candidates(): Promise<Array<JournalProject & {publicId:number}>> {
    const result = await this.pool.query<{ pid: string;public_id:string }>(`
      WITH live_projects AS (SELECT p.id FROM harness.projects p JOIN harness.organizations o ON o.id=p.organization_id
        WHERE p.organization_id=$1 AND p.status='active' AND o.status='active'
          AND harness.project_node_id(p.organization_id,p.id)=$3
          AND NOT EXISTS(SELECT FROM harness.project_content_placement b WHERE b.organization_id=p.organization_id AND b.project_id=p.id)
          AND EXISTS(SELECT 1 FROM harness.compute_nodes n WHERE n.id=$3 AND n.organization_id=$1 AND n.status='active'))
      SELECT pid,p.public_id::text FROM (
        SELECT r.project_id::text pid
        FROM harness.conversation_search s
        JOIN harness.conversation_sessions r ON r.organization_id=s.organization_id AND r.runtime_namespace=s.runtime_namespace AND r.id=s.session_id
        JOIN live_projects p ON p.id=r.project_id
        WHERE r.organization_id=$1 AND r.id=r.root_session_id AND r.status<>'deleted'
          AND r.visibility='project' AND r.project_id IS NOT NULL AND s.role='user'
          AND s.occurred_at > now() - ($2::text || ' days')::interval
        UNION ALL
        SELECT r.project_id::text
        FROM harness.conversation_interaction_responses c
        JOIN harness.conversation_sessions r ON r.organization_id=c.organization_id AND r.runtime_namespace=c.runtime_namespace AND r.id=c.conversation_id
        JOIN live_projects p ON p.id=r.project_id
        WHERE c.organization_id=$1 AND r.id=r.root_session_id AND r.status<>'deleted' AND r.visibility='project'
          AND c.interaction_kind='question' AND jsonb_typeof(c.outcome->'answers')='array'
          AND c.responded_at > now() - ($2::text || ' days')::interval
        UNION ALL
        SELECT d.project_id::text ${adoptedDecisionSource('harness')}
        JOIN live_projects p ON p.id=d.project_id
        JOIN harness.conversation_sessions r ON (r.organization_id,r.runtime_namespace,r.project_id,r.id)=
          (d.organization_id,d.runtime_namespace,d.project_id,d.root_session_id)
        WHERE d.organization_id=$1 AND d.state='adopted' AND r.id=r.root_session_id AND r.status<>'deleted'
          AND r.visibility='project' AND e.occurred_at > now() - ($2::text || ' days')::interval
      ) recent JOIN harness.projects p ON p.id=recent.pid::uuid AND p.organization_id=$1 GROUP BY pid,p.public_id`,
    [this.context.organizationId, String(this.config.materialWindowDays), this.context.nodeId])
    const visible:Array<JournalProject & {publicId:number}>=result.rows.map(row=>({id:row.pid,publicId:Number(row.public_id),schema:'harness'}))
    const placed=(await this.pool.query<{pid:string;public_id:string;key:NodeContentBinding & {nameVersion:string}}>(`SELECT b.project_id::text pid,p.public_id::text,
      harness.project_content_key(b.organization_id,b.project_id) key FROM harness.project_content_placement b
      JOIN harness.projects p ON (p.organization_id,p.id)=(b.organization_id,b.project_id) WHERE b.organization_id=$1 AND b.node_id=$2 AND p.status='active'`,
    [this.context.organizationId,this.context.nodeId])).rows
    if (!placed.length || !this.deps.nodeContent) return visible
    let active:Set<string>
    try {
      const recent=await this.deps.nodeContent.readVolume(async local=>(await local.query<{id:string}>(`WITH allowed AS(
        SELECT s.project_id,s.runtime_id,s.organization_id FROM jsonb_to_recordset($1::jsonb) k("organizationId" uuid,"projectId" uuid,"nodeId" uuid,"runtimeId" uuid,"volumeId" uuid,"writerEpoch" bigint)
        JOIN node_content.spaces s ON (s.organization_id,s.project_id,s.node_id,s.runtime_id,s.volume_id,s.writer_epoch)=
         (k."organizationId",k."projectId",k."nodeId",k."runtimeId",k."volumeId",k."writerEpoch") AND s.publication_state<>'retired' AND NOT EXISTS(SELECT FROM node_content.recovery_candidates rc
           WHERE rc.organization_id=s.organization_id AND rc.runtime_id=s.runtime_id AND rc.phase<>'active')),
        roots AS (SELECT r.organization_id,r.runtime_id,r.id,a.project_id FROM allowed a JOIN node_content.conversation_sessions r
         ON (r.organization_id,r.project_id,r.runtime_id)=(a.organization_id,a.project_id,a.runtime_id)
         WHERE r.id=r.root_session_id AND r.visibility='project' AND r.status<>'deleted')
        SELECT r.project_id id FROM roots r JOIN node_content.conversation_search t ON (t.organization_id,t.runtime_id,t.session_id)=(r.organization_id,r.runtime_id,r.id)
         WHERE t.role='user' AND t.occurred_at>now()-($2::text||' days')::interval
        UNION SELECT r.project_id FROM roots r JOIN node_content.conversation_interaction_responses q ON (q.organization_id,q.runtime_id,q.conversation_id)=(r.organization_id,r.runtime_id,r.id)
         WHERE q.interaction_kind='question' AND q.has_answers AND q.responded_at>now()-($2::text||' days')::interval
        UNION SELECT d.project_id ${adoptedDecisionSource('node_content')}
         JOIN roots r ON (r.organization_id,r.runtime_id,r.project_id,r.id)=(d.organization_id,d.runtime_id,d.project_id,d.root_session_id)
         WHERE d.state='adopted' AND e.occurred_at>now()-($2::text||' days')::interval`,
      [JSON.stringify(placed.map(p=>p.key)),String(this.config.materialWindowDays)])).rows)
      active=new Set(recent.map(r=>r.id))
    } catch(error) {
      if (!(error instanceof NodeContentUnavailable)) throw error
      return visible
    }
    for(const p of placed) if(active.has(p.pid)) visible.push({id:p.pid,publicId:Number(p.public_id),schema:'node_content',binding:p.key,nameVersion:p.key.nameVersion})
    return visible
  }

  private async availableProject(projectId:number):Promise<JournalProject> {
    const result=await this.pool.query<{id:string;node_id:string|null;runtime_id:RuntimeId;volume_id:string;writer_epoch:string;name_version:string}>(`SELECT p.id,p.logical_name_id name_version,b.node_id,b.runtime_id,b.volume_id,b.writer_epoch::text
      FROM harness.projects p LEFT JOIN harness.project_content_placement b ON b.organization_id=p.organization_id AND b.project_id=p.id
      WHERE p.organization_id=$1 AND p.public_id=$2 AND p.status='active'`,[this.context.organizationId,projectId])
    const row=result.rows[0]
    if (!row) throw new CollaborationDeniedError('not-member')
    if (row.node_id===null) return {id:row.id,schema:'harness'}
    if (row.node_id!==this.context.nodeId || this.deps.nodeContent===undefined) throw new NodeContentUnavailable('The project journal requires its owning volume.')
    return {id:row.id,schema:'node_content',nameVersion:row.name_version,binding:{organizationId:this.context.organizationId,projectId:row.id,nodeId:row.node_id,
      runtimeId:row.runtime_id,volumeId:row.volume_id,writerEpoch:row.writer_epoch}}
  }

  private database(project:JournalProject,write=false):Queryable {
    if (!project.binding) return this.pool
    const binding=project.binding,store=this.deps.nodeContent
    if (!store) throw new NodeContentUnavailable()
    return {query:(sql,values)=> {
      const execute=(tx:PoolClient)=>tx.query(sql,values===undefined?[]:[...values])
      return write?this.contentTransaction(project,execute):store.read(binding,execute)
    }}
  }

  private contentTransaction<T>(project:JournalProject,operation:(tx:PoolClient)=>Promise<T>):Promise<T> {
    const b=project.binding
    if (!b) return transaction(this.pool,operation)
    const store=this.deps.nodeContent
    if (!store) throw new NodeContentUnavailable()
    return transaction(this.pool,async control=>{
      const selected=await control.query(`SELECT FROM harness.project_content_placement b JOIN harness.projects p
        ON (p.organization_id,p.id)=(b.organization_id,b.project_id) JOIN harness.organizations o ON o.id=p.organization_id
        WHERE b.organization_id=$1 AND b.project_id=$2 AND b.runtime_id=$3 AND b.node_id=$4 AND b.volume_id=$5 AND b.writer_epoch=$6
          AND p.status='active' AND o.status='active' FOR SHARE OF b,p,o`,[b.organizationId,b.projectId,b.runtimeId,b.nodeId,b.volumeId,b.writerEpoch])
      if (selected.rowCount!==1) throw new NodeContentUnavailable('The project journal placement changed.')
      return store.write(b,operation)
    })
  }

  /** Unconsumed member-visible rows inside the source window, including delayed arrivals. */
  private async pending(internal: JournalProject,query=this.database(internal)): Promise<{ count: number; latest: Date | null; hasDecision: boolean }> {
    const result = await query.query<{ pending: number; latest: Date | null; decided: boolean }>(`
      WITH ${VISIBLE_ROOTS_CTE(internal.schema)}, ${MEMBER_INPUTS(internal.schema)}, feed AS (${MEMBER_ROWS(internal.schema)})
      SELECT count(*)::int pending, max(f.ts) latest, coalesce(bool_or(f.kind='decision'),false) decided
      FROM feed f WHERE f.ts > now() - ($3::text || ' days')::interval`,
    [this.context.organizationId, internal.id, String(this.config.materialWindowDays)])
    const row = result.rows[0]
    return { count: Number(row?.pending ?? 0), latest: row?.latest ?? null, hasDecision: row?.decided === true }
  }

  /**
   * Unconsumed material, oldest first, plus `limit`: the last
   * key a capped stream provably covers. When either stream hit its cap the
   * merged tail past `limit` may be missing rows, so callers consume only the
   * complete prefix and retain the rest for a later pass.
   */
  private async material(internal: JournalProject): Promise<{ rows: MaterialRow[]; limit: MaterialRow | null }> {
    const parameters = [this.context.organizationId, internal.id, String(this.config.materialWindowDays)]
    const members = await this.database(internal).query<MaterialKeyRow & {
      kind: 'decision' | 'member'; session_id: string; seq: string; ts: Date
      text: string | null; actor_label: string | null; outcome: unknown; question_args: string | null; responder:string|null
      title: string | null
    }>(`
      WITH ${VISIBLE_CTE(internal.schema)}, ${MEMBER_INPUTS(internal.schema)}, feed AS (${MEMBER_ROWS(internal.schema)})
      SELECT f.*, v.title, ${MATERIAL_TIME} FROM feed f JOIN visible v ON v.organization_id=f.organization_id AND v.runtime_namespace=f.runtime_namespace AND v.id=f.visible_root
      WHERE f.ts > now() - ($3::text || ' days')::interval
      ORDER BY f.ts, f.runtime_namespace COLLATE "C", f.session_id COLLATE "C", f.seq, f.entry_id COLLATE "C" LIMIT $4`,
    [...parameters, this.config.maxMaterialRows])
    const agents = await this.database(internal).query<MaterialKeyRow & {
      session_id: string; seq: string; ts: Date; text: string | null; title: string | null
    }>(`
      WITH ${VISIBLE_CTE(internal.schema)}, feed AS (
        SELECT 'agent' kind, e.organization_id,e.runtime_id,e.runtime_namespace,e.session_id, e.seq, e.occurred_at ts,
          ${internal.schema}.conversation_search_text(search_row.content,search_row.content_nul_parts,300) text, 'message:'||e.seq::text entry_id
        FROM ${internal.schema}.conversation_search search_row
        JOIN ${internal.schema}.conversation_events e ON e.organization_id=search_row.organization_id AND e.runtime_namespace=search_row.runtime_namespace AND e.session_id=search_row.session_id AND e.seq=search_row.event_seq
        JOIN visible v ON v.organization_id=e.organization_id AND v.runtime_namespace=e.runtime_namespace AND v.id=e.session_id
        WHERE search_row.role='assistant')
      SELECT f.*, v.title, ${MATERIAL_TIME} FROM feed f JOIN visible v ON v.organization_id=f.organization_id AND v.runtime_namespace=f.runtime_namespace AND v.id=f.session_id
      WHERE ${UNCONSUMED(internal.schema)}
        AND f.ts > now() - ($3::text || ' days')::interval
      ORDER BY f.ts, f.runtime_namespace COLLATE "C", f.session_id COLLATE "C", f.seq, f.entry_id COLLATE "C" LIMIT $4`,
    [...parameters, this.config.maxAssistantRows])
    const responders=internal.binding ? [...new Set(members.rows.flatMap(r=>r.responder?[r.responder]:[]))] : []
    const names=new Map<string,string>()
    if (responders.length) {
      const people=await this.pool.query<{id:string;display_name:string}>('SELECT id,display_name FROM harness.users WHERE organization_id=$1 AND id=ANY($2::uuid[])',[this.context.organizationId,responders])
      for (const p of people.rows) names.set(p.id,p.display_name)
    }
    const rows: MaterialRow[] = []
    for (const row of members.rows) {
      const text = row.kind === 'decision'
        ? `${questionText(row.question_args) ?? '(question)'} → ${answerSummary(row.outcome)}`
        : (row.text ?? '')
      rows.push({
        kind: row.kind, sessionId: row.session_id, sessionTitle: row.title,
        actor: row.actor_label ?? (row.responder?names.get(row.responder)??null:null), ...materialKey(row), text,
      })
    }
    for (const row of agents.rows) {
      rows.push({
        kind: 'agent', sessionId: row.session_id, sessionTitle: row.title,
        actor: null, ...materialKey(row), text: row.text ?? '',
      })
    }
    rows.sort(compareKeys)
    const lastMember = members.rows.length === this.config.maxMaterialRows ? members.rows[members.rows.length - 1] : undefined
    const lastAgent = agents.rows.length === this.config.maxAssistantRows ? agents.rows[agents.rows.length - 1] : undefined
    const limits: MaterialRow[] = []
    if (lastMember !== undefined) {
      limits.push({ kind: 'member', sessionId: lastMember.session_id, sessionTitle: null, actor: null, ...materialKey(lastMember), text: '' })
    }
    if (lastAgent !== undefined) {
      limits.push({ kind: 'agent', sessionId: lastAgent.session_id, sessionTitle: null, actor: null, ...materialKey(lastAgent), text: '' })
    }
    limits.sort(compareKeys)
    return { rows, limit: limits[0] ?? null }
  }

  /** Acquire or renew a generation only for an active project fixed to this computer. */
  private async acquire(internal: JournalProject): Promise<string | null> {
    const lease = randomUUID()
    const result = await this.database(internal,true).query(
      `INSERT INTO ${internal.schema}.project_journal_state(organization_id,project_id,generating_since,updated_at,generation_id)
       ${internal.binding ? "SELECT $1,project_id,now(),now(),$4 FROM node_content.spaces WHERE organization_id=$1 AND project_id=$2 AND node_id=$5"
          : "SELECT $1,id,now(),now(),$4 FROM harness.projects WHERE organization_id=$1 AND id=$2 AND status='active' AND harness.project_node_id(organization_id,id)=$5"}
       ON CONFLICT (project_id) DO UPDATE SET generating_since=now(),updated_at=now(),generation_id=excluded.generation_id
         WHERE ${internal.schema}.project_journal_state.generating_since IS NULL
            OR ${internal.schema}.project_journal_state.generating_since < now() - ($3::text || ' milliseconds')::interval`,
      [this.context.organizationId, internal.id, String(this.config.leaseMs), lease, this.context.nodeId])
    return result.rowCount === 1 ? lease : null
  }

  /**
   * Digest each UTC ISO week under one lease. Publish all weeks, the rolling
   * summary, and their source receipts together after every model call succeeds.
   */
  private runPass(publicId: number, internal: JournalProject, lease: string, actorId = 0): Promise<void> {
    const operation = () => this.runPassOwned(publicId, internal, lease, actorId)
    return this.deps.trackWrite === undefined ? operation() : this.deps.trackWrite(operation)
  }

  private async runPassOwned(publicId: number, internal: JournalProject, lease: string, actorId: number): Promise<void> {
    const pass = { projectId: publicId, actorId, controller: new AbortController() }
    const signal = AbortSignal.any([this.stop.signal, pass.controller.signal])
    try {
      await this.deps.accessMonitor?.synchronize()
      signal.throwIfAborted()
      this.passes.add(pass)
      const fetched = await this.material(internal)
      // A capped stream's tail may be missing rows; digest only the complete
      // prefix so no source receipt acknowledges undigested material.
      const receipts = fetched.limit === null
        ? fetched.rows
        : fetched.rows.filter(row => compareKeys(row, fetched.limit!) <= 0)
      const material = receipts.filter(row => row.text !== '')
      if (material.length === 0) {
        if (receipts.length === 0) await this.clearLease(internal, lease)
        else await this.contentTransaction(internal, async client => {
          await this.deps.assertDataEpoch?.()
          signal.throwIfAborted()
          await this.assertVisible(client, internal, receipts)
          await this.renewLease(client, internal, lease)
          await this.recordReceipts(client, internal, receipts)
          await this.clearLease(internal, lease, client)
          signal.throwIfAborted()
        })
        return
      }
      const endpoints = await this.resolveEndpoints(publicId)
      if (endpoints.length === 0) {
        const pin = await this.digestModelPin()
        throw new Error(pin === undefined
          ? 'no resolvable model route'
          : `configured digest model ${pin} is not an allowed served route`)
      }
      const [current, projectName] = await Promise.all([
        this.currentEntry(internal), this.projectName(internal),
      ])
      const weeklyRows = new Map<string, MaterialRow[]>()
      for (const row of material) {
        const key = periodKeyOf(row.occurredAt)
        const week = weeklyRows.get(key)
        if (week === undefined) weeklyRows.set(key, [row])
        else week.push(row)
      }
      const periods: JournalPeriodUpdate[] = []
      let rolling = current?.content
      const maxItems = this.config.maxItemsPerSection
      for (const [key, rows] of weeklyRows) {
        const previous = (await this.periodEntry(internal, key))?.content.sections
        const doing = previous?.doing ?? []
        const blocked = previous?.blocked ?? []
        const cite = (item: ProgressItem, index: number) => ({ ref: rows.length + index + 1, text: item.text })
        const active = [...doing, ...blocked]
        const values: Record<string, string> = {
          project: projectName ?? String(publicId),
          previousCurrent: rolling?.summary ?? '(none)',
          periodKey: key,
          openPeriod: JSON.stringify({
            decided: previous?.decided.slice(-maxItems) ?? [],
            done: previous?.done.slice(-maxItems) ?? [],
            doing: doing.map(cite),
            blocked: blocked.map((item, index) => cite(item, doing.length + index)),
          }),
          material: rows.map((row, index) => materialLine(index + 1, row)).join('\n'),
          maxItems: String(maxItems),
        }
        const prompt = DIGEST_INSTRUCTION.replace(/\{(project|previousCurrent|periodKey|openPeriod|material|maxItems)\}/g,
          (_match, name: string) => values[name]!)
        const { raw, model } = await this.runDigestModel(endpoints, signal,
          endpoint => this.callModel(publicId, internal, lease, rows, actorId, endpoint, prompt, signal))
        const content = resolveDigestOutput(raw, rows, maxItems, active)
        const summary = content.summary ?? rolling?.summary
        rolling = { ...content, ...(summary === undefined ? {} : { summary }) }
        periods.push({ key, model, memberCount: rows.filter(row => row.kind !== 'agent').length,
          start: rows[0]!.timestamp, end: rows.at(-1)!.timestamp,
          content: { ...content, sections: {
            ...content.sections,
            decided: appendJournalHistory(previous?.decided, content.sections.decided),
            done: appendJournalHistory(previous?.done, content.sections.done),
          } },
        })
      }
      await this.deps.accessMonitor?.synchronize()
      signal.throwIfAborted()
      const last = material.at(-1)!
      const memberRows = periods.reduce((total, period) => total + period.memberCount, 0)
      await this.contentTransaction(internal, async (client) => {
        await this.deps.assertDataEpoch?.()
        signal.throwIfAborted()
        await this.assertVisible(client, internal, receipts)
        await this.renewLease(client, internal, lease)
        await client.query(`INSERT INTO ${internal.schema}.project_journal(
            organization_id,project_id,kind,content,activity_count,model,generated_at,created_at,updated_at)
          VALUES($1,$2,'current',$3::json,$4,$5,now(),now(),now())
          ON CONFLICT (organization_id,project_id) WHERE kind='current'
          DO UPDATE SET content=excluded.content,activity_count=excluded.activity_count,
            model=excluded.model,generated_at=excluded.generated_at,invalidated_at=NULL,updated_at=now()`,
        [this.context.organizationId, internal.id, JSON.stringify(rolling), memberRows, periods.at(-1)!.model])
        for (const period of periods) {
          await client.query(`INSERT INTO ${internal.schema}.project_journal(
              organization_id,project_id,kind,period_key,content,activity_count,
              period_start,period_end,model,generated_at,created_at,updated_at)
            VALUES($1,$2,'period',$3,$4::json,$5,$6,$7,$8,now(),now(),now())
            ON CONFLICT (organization_id,project_id,period_key) WHERE kind='period'
            DO UPDATE SET content=excluded.content,
              activity_count=excluded.activity_count + CASE WHEN project_journal.invalidated_at IS NULL THEN project_journal.activity_count ELSE 0 END,
              period_start=CASE WHEN project_journal.invalidated_at IS NULL THEN LEAST(project_journal.period_start,excluded.period_start) ELSE excluded.period_start END,
              period_end=CASE WHEN project_journal.invalidated_at IS NULL THEN GREATEST(project_journal.period_end,excluded.period_end) ELSE excluded.period_end END,
              model=excluded.model,generated_at=excluded.generated_at,invalidated_at=NULL,updated_at=now()`,
          [this.context.organizationId, internal.id, period.key, JSON.stringify(period.content), period.memberCount,
            period.start, period.end, period.model])
        }
        await this.recordReceipts(client, internal, receipts)
        await client.query(`UPDATE ${internal.schema}.project_journal_state
          SET (watermark_ts,watermark_runtime_namespace,watermark_session,watermark_seq)=(
            SELECT ts,namespace,sid,seq FROM (VALUES(watermark_ts,watermark_runtime_namespace,watermark_session,watermark_seq),($3::timestamptz,$7::text,$4::text,$5::bigint))
              AS keys(ts,namespace,sid,seq) ORDER BY ts DESC NULLS LAST,namespace COLLATE "C" DESC NULLS LAST,sid COLLATE "C" DESC NULLS LAST,seq DESC NULLS LAST LIMIT 1),
            last_run_at=now(),generating_since=NULL,last_error=NULL,updated_at=now()
          WHERE organization_id=$1 AND project_id=$2 AND generation_id=$6`,
        [this.context.organizationId, internal.id,
          last.timestamp, last.sessionId, last.seq, lease, last.runtimeNamespace])
        signal.throwIfAborted()
      })
    } catch (error: unknown) {
      await this.deps.assertDataEpoch?.()
      await this.fail(internal, lease, error instanceof Error ? error.message : String(error))
    } finally { this.passes.delete(pass) }
  }

  private async runDigestModel(endpoints: readonly DigestEndpoint[], signal: AbortSignal,
    invoke: (endpoint: DigestEndpoint) => Promise<string>): Promise<{ raw: string; model: string }> {
    let failure: unknown = new Error('no resolvable model route')
    for (const endpoint of endpoints) {
      signal.throwIfAborted()
      try {
        return { raw: await invoke(endpoint), model: `${endpoint.provider}/${endpoint.model}` }
      } catch (error) {
        failure = error instanceof Error ? new Error(`${endpoint.provider}: ${error.message}`, { cause: error }) : error
        if (signal.aborted || error instanceof ProgressUsageDeliveryError) break
      }
    }
    throw failure
  }

  /**
   * Resolve the project's allowed served routes into callable endpoints in
   * catalog order. A pass tries them in sequence so one dead provider key or
   * unreachable upstream does not stall the digest.
   */
  private async resolveEndpoints(projectId: number): Promise<DigestEndpoint[]> {
    const governance = this.deps.governance
    if (governance === undefined) return []
    const policy = await governance.policyForProject(projectId)
    const endpoints: DigestEndpoint[] = []
    const seen = new Set<string>()
    for (const route of policy.models) {
      const key = JSON.stringify([route.provider, route.model])
      if (!route.allowed || seen.has(key)) continue
      seen.add(key)
      const provider = policy.providers.find(entry => entry.provider === route.provider)
      if (provider === undefined || provider.protocol !== 'openai-completions') continue
      const model = provider.models.find(entry => entry.id === route.model)
      if (model === undefined) continue
      const apiKey = provider.credentialRef === undefined || governance.resolveManagedCredential === undefined
        ? null
        : await governance.resolveManagedCredential({ kind: 'project', id: projectId }, provider.credentialRef)
      endpoints.push({ provider: route.provider, model: route.model, baseURL: provider.baseURL, apiKey,
        credentialSource: provider.scope === 'project' || provider.credentialRef?.startsWith('DSH_PROJECT_') === true ? 'project' : 'organization',
        headers: configuredHeaders(provider.profile?.headers),
        maxOutputTokens: Math.min(this.config.maxOutputTokens, model.maxTokens ?? this.config.maxOutputTokens) })
    }
    if (endpoints.length === 0) return endpoints
    const pin = await this.digestModelPin()
    if (pin !== undefined) {
      const preferred = endpoints.findIndex(
        endpoint => `${endpoint.provider}/${endpoint.model}` === pin)
      if (preferred < 0) return []
      endpoints.unshift(...endpoints.splice(preferred, 1))
    }
    return endpoints
  }

  /**
   * Effective digest route pin: the organization setting when an
   * administrator selected one, else the deployment's HGW_PROGRESS_MODEL.
   */
  private async digestModelPin(): Promise<string | undefined> {
    const row = await this.pool.query<{ digest_model: string | null }>(
      `SELECT digest_model FROM harness.organizations WHERE id=$1`, [this.context.organizationId])
    return row.rows[0]?.digest_model ?? this.config.model
  }

  /**
   * Administrator-facing digest route setting plus the enabled
   * openai-completions chat candidates the selector may offer.
   * @param actorUserId - authenticated public administrator id, retained through the read.
   * @returns current pin and candidate routes in `provider/model` form
   */
  async digestModelSettings(actorUserId: number): Promise<ProgressDigestModelSettings> {
    return transaction(this.pool, async client => {
      await lockAdministrator(client, this.context, actorUserId)
      return this.readDigestModelSettings(client)
    })
  }

  /** Read the catalog under the caller's retained administrator transaction. */
  private async readDigestModelSettings(client: PoolClient): Promise<ProgressDigestModelSettings> {
    const [setting, candidates] = await Promise.all([
      client.query<{ digest_model: string | null }>(
        `SELECT digest_model FROM harness.organizations WHERE id=$1`, [this.context.organizationId]),
      client.query<{ provider_key: string; model_key: string }>(
        `SELECT c.provider_key, c.model_key FROM harness.model_catalog c
         JOIN harness.model_providers p
           ON p.organization_id=c.organization_id AND p.provider_key=c.provider_key
         WHERE c.organization_id=$1 AND c.enabled AND p.status='enabled' AND p.protocol='openai-completions'
           AND NOT ${imageModelSql('p', 'c')}
         ORDER BY c.provider_key, c.model_key`, [this.context.organizationId]),
    ])
    return {
      model: setting.rows[0]!.digest_model,
      candidates: candidates.rows.map(row => ({ provider: row.provider_key, model: row.model_key })),
    }
  }

  /**
   * Store or clear the organization digest route pin. The value must name an
   * enabled organization-owned openai-completions candidate retained through commit.
   * @param model - exact catalog `provider/model`, or `null` to clear the organization pin.
   * @param actorUserId - authenticated public administrator id, retained through commit.
   * @returns accepted setting and catalog view from the same transaction.
   */
  async setDigestModel(model: string | null, actorUserId: number): Promise<ProgressDigestModelSettings> {
    return transaction(this.pool, async client => {
      // Serialize organization writers before retaining the administrator's share locks.
      await client.query('SELECT id FROM harness.organizations WHERE id=$1 FOR NO KEY UPDATE', [this.context.organizationId])
      await lockAdministrator(client, this.context, actorUserId)
      if (model !== null) {
        const found = await client.query(
          `SELECT 1 FROM harness.model_catalog c
           JOIN harness.model_providers p
             ON p.organization_id=c.organization_id AND p.provider_key=c.provider_key
           WHERE c.organization_id=$1 AND c.enabled AND p.status='enabled' AND p.protocol='openai-completions'
             AND NOT ${imageModelSql('p', 'c')}
             AND c.provider_key || '/' || c.model_key = $2 FOR SHARE OF c,p`,
          [this.context.organizationId, model])
        if (found.rowCount === 0) throw new GatewayInputError('digest-model-unavailable')
      }
      await client.query(
        `UPDATE harness.organizations SET digest_model=$2, updated_at=now() WHERE id=$1`,
        [this.context.organizationId, model])
      return this.readDigestModelSettings(client)
    })
  }

  /** One non-streaming OpenAI-completions request bounded by the request timeout. */
  private async callModel(projectId: number, internal: JournalProject, lease: string, material: readonly MaterialRow[],
    actorId: number, previous: DigestEndpoint, prompt: string, callerSignal: AbortSignal): Promise<string> {
    const budget = this.deps.budget
    const usageJournal = this.deps.usage
    if (budget === undefined || usageJournal === undefined) throw new Error('Project progress requires node admission and durable usage')
    return budget.run({ projectId, actorId, signal: callerSignal }, async (admissionSignal, operationId) => {
      await this.deps.accessMonitor?.synchronize()
      admissionSignal.throwIfAborted()
      await this.deps.beforeDispatch?.()
      await checkPostgresReadiness(this.context, admissionSignal)
      const active = await this.pool.query(`SELECT 1 FROM harness.projects WHERE organization_id=$1 AND public_id=$2 AND status='active' AND harness.project_node_id(organization_id,id)=$3 AND harness.project_node_id(organization_id,id)=$3`,
        [this.context.organizationId, projectId, this.context.nodeId])
      if (active.rowCount !== 1) throw new Error('Project is no longer active')
      await this.renewLease(this.database(internal,true), internal, lease)
      await this.contentTransaction(internal,tx=>this.assertVisible(tx, internal, material))
      if (actorId !== 0) {
        const authority = await this.deps.collaboration.projectForUser(projectId, actorId)
        if (authority === null || (authority.mode !== 'rw' && !authority.administrator)) throw new CollaborationDeniedError('forbidden')
      }
      const endpoint = (await this.resolveEndpoints(projectId)).find(endpoint => endpoint.provider === previous.provider && endpoint.model === previous.model)
      if (endpoint === undefined) throw new Error('Digest model route is no longer allowed')
      admissionSignal.throwIfAborted()
      const request: ProgressModelRequest = { model: endpoint.model, messages: [{ role: 'user', content: prompt }],
        max_tokens: endpoint.maxOutputTokens, temperature: 0.2, stream: false }
      const id = await usageJournal.prepare({ projectId, internalProjectId: internal.id, actorId, operationId,
        provider: endpoint.provider, credentialSource: endpoint.credentialSource, request },internal.binding)
      const signal = AbortSignal.any([admissionSignal, AbortSignal.timeout(this.config.requestTimeoutMs)])
      let status: ProgressRequestOutcome['status'] = 'failed', usage: ProgressRequestOutcome['usage'], response: string | undefined
      let failed: unknown
      try {
        signal.throwIfAborted()
        const headers = new Headers(endpoint.headers)
        headers.set('content-type', 'application/json')
        if (endpoint.apiKey !== null) headers.set('authorization', `Bearer ${endpoint.apiKey}`)
        for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
        const reply = await fetch(`${endpoint.baseURL.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST', headers,
          body: JSON.stringify(request), signal,
        })
        response = new TextDecoder().decode(await readResponseBytes(reply, this.config.maxResponseBytes))
        if (!reply.ok) throw new Error(`digest model request failed: ${String(reply.status)}`)
        const body: unknown = JSON.parse(response)
        const record = objectValue(body)
        usage = modelUsage(record?.usage)
        const choice = Array.isArray(record?.choices) ? objectValue(record.choices[0]) : undefined
        const content = objectValue(choice?.message)?.content
        if (typeof content !== 'string' || content === '') throw new Error('digest model returned no content')
        status = usage === undefined ? 'missing-usage' : 'succeeded'
        return content
      } catch (error) {
        failed = error
        if (signal.aborted) status = 'cancelled'
        if (admissionSignal.reason instanceof ProgressAccessChangedError) {
          throw new ProgressAccessChangedError('Project progress access changed', { cause: error })
        }
        throw error
      } finally {
        try {
          await usageJournal.complete(id, { status, ...(usage === undefined ? {} : { usage }),
            ...(response === undefined ? {} : { response }) },internal.binding)
          await usageJournal.flush(id,internal.binding)
        } catch (error) {
          throw new ProgressUsageDeliveryError('Digest usage remains pending delivery', {
            cause: failed === undefined ? error : new AggregateError([failed, error], 'Model request and usage delivery failed'),
          })
        }
      }
    })
  }

  /** Read the per-project digest state row, if any. */
  private async stateRow(internal: JournalProject,data=this.database(internal)): Promise<StateRow | undefined> {
    const result = await data.query<StateRow>(`SELECT watermark_ts,watermark_runtime_namespace,watermark_session,watermark_seq,
      last_run_at,generating_since,last_error FROM ${internal.schema}.project_journal_state
      WHERE organization_id=$1 AND project_id=$2`, [this.context.organizationId, internal.id])
    return result.rows[0]
  }

  /** Whether the state's lease is still live. */
  private generating(state: StateRow | undefined): boolean {
    if (state?.generating_since == null) return false
    return Date.now() - state.generating_since.getTime() < this.config.leaseMs
  }

  /** Journal rows of one project: current first, then periods newest-first. */
  private async entries(internal: JournalProject,query=this.database(internal)): Promise<ProgressEntry[]> {
    const result = await query.query<JournalRow>(`SELECT id,kind,period_key,content,activity_count,
      period_start,period_end,model,generated_at FROM ${internal.schema}.project_journal
      WHERE organization_id=$1 AND project_id=$2 AND invalidated_at IS NULL
      ORDER BY CASE kind WHEN 'current' THEN 0 ELSE 1 END, period_key DESC LIMIT 26`,
    [this.context.organizationId, internal.id])
    return result.rows.map(row => ({
      id: row.id,
      kind: row.kind,
      ...(row.period_key === null ? {} : { periodKey: row.period_key }),
      ...(row.period_key !== null && [row.period_start, row.period_end].some(date => date !== null && periodKeyOf(date) !== row.period_key)
        ? { spansWeeks: true as const } : {}),
      content: row.content,
      activityCount: row.activity_count,
      ...(row.period_start === null ? {} : { periodStart: row.period_start.toISOString() }),
      ...(row.period_end === null ? {} : { periodEnd: row.period_end.toISOString() }),
      ...(row.model === null ? {} : { model: row.model }),
      generatedAt: row.generated_at.toISOString(),
    }))
  }

  /** The period entry currently open for `periodKey`, if any. */
  private async periodEntry(internal: JournalProject, periodKey: string): Promise<JournalRow | undefined> {
    const result = await this.database(internal).query<JournalRow>(`SELECT id,kind,period_key,content,activity_count,
      period_start,period_end,model,generated_at FROM ${internal.schema}.project_journal
      WHERE organization_id=$1 AND project_id=$2 AND invalidated_at IS NULL AND kind='period' AND period_key=$3`,
    [this.context.organizationId, internal.id, periodKey])
    return result.rows[0]
  }

  /** The rolling current entry, if any. */
  private async currentEntry(internal: JournalProject): Promise<JournalRow | undefined> {
    const result = await this.database(internal).query<JournalRow>(`SELECT id,kind,period_key,content,activity_count,
      period_start,period_end,model,generated_at FROM ${internal.schema}.project_journal
      WHERE organization_id=$1 AND project_id=$2 AND invalidated_at IS NULL AND kind='current'`,
    [this.context.organizationId, internal.id])
    return result.rows[0]
  }

  private async projectName(internal: JournalProject): Promise<string | undefined> {
    const result=await this.database(internal).query<{name:string}>(internal.binding
      ? 'SELECT node_content.project_name_at($1,$2,$3,$4) name'
      : 'SELECT name FROM harness.projects WHERE organization_id=$1 AND id=$2',[this.context.organizationId,internal.id,...internal.binding?[internal.binding.runtimeId,internal.nameVersion]:[]])
    return result.rows[0]?.name
  }

  private async clearLease(internal: JournalProject, lease: string, client: Queryable = this.database(internal,true)): Promise<void> {
    await client.query(`UPDATE ${internal.schema}.project_journal_state
      SET generating_since=NULL,last_error=NULL,updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND generation_id=$3`,
    [this.context.organizationId, internal.id, lease])
  }

  /**
   * Record a pass failure and release the lease so a later sweep retries. The
   * failed attempt still stamps `last_run_at`, so the interval gate backs off
   * repeated failures instead of retrying on every sweep tick.
   */
  private async fail(internal: JournalProject, lease: string, message: string): Promise<void> {
    await this.database(internal,true).query(`UPDATE ${internal.schema}.project_journal_state
      SET generating_since=NULL,last_error=$3,last_run_at=now(),updated_at=now()
      WHERE organization_id=$1 AND project_id=$2 AND generation_id=$4`,
    [this.context.organizationId, internal.id, message.slice(0, 500), lease])
  }

  /** Retain or lock the exact digest generation before dispatch and before publishing either journal entry. */
  private async renewLease(client:Queryable, internal: JournalProject, lease: string): Promise<void> {
    const result = await client.query(`UPDATE ${internal.schema}.project_journal_state SET generating_since=now(),updated_at=now()
      WHERE organization_id=$1 AND project_id=$2 AND generation_id=$3 RETURNING project_id`,
    [this.context.organizationId, internal.id, lease])
    if (result.rowCount !== 1) throw new Error('Project progress generation was superseded')
  }

  /** Recheck shared source visibility after admission and lock it through the journal transaction. */
  private async assertVisible(client:Queryable, internal: JournalProject, material: readonly MaterialRow[]): Promise<void> {
    const identities = [...new Map(material.map(row => [JSON.stringify([row.runtimeNamespace, row.sessionId]), row])).values()]
    const result = await client.query(`SELECT source.id FROM
      unnest($3::text[],$4::text[]) selected(runtime_namespace,session_id)
      JOIN ${internal.schema}.conversation_sessions source ON source.organization_id=$1 AND source.project_id=$2
        AND source.runtime_namespace=selected.runtime_namespace AND source.id=selected.session_id
      WHERE source.id=source.root_session_id AND source.status<>'deleted' AND source.visibility='project'
        AND ${internal.binding ? 'EXISTS(SELECT FROM node_content.spaces p WHERE p.project_id=$2 AND p.organization_id=$1 AND p.node_id=$5)'
          : "EXISTS(SELECT FROM harness.projects p JOIN harness.organizations o ON o.id=p.organization_id WHERE p.id=$2 AND p.organization_id=$1 AND p.status='active' AND o.status='active' AND harness.project_node_id(p.organization_id,p.id)=$5)"}
      ORDER BY source.runtime_namespace COLLATE "C",source.id COLLATE "C" FOR SHARE OF source`,
    [this.context.organizationId, internal.id, identities.map(row => row.runtimeNamespace), identities.map(row => row.sessionId), this.context.nodeId])
    if (result.rows.length !== identities.length) throw new Error('Project progress material is no longer shared')
  }

  /** Commit exact source identities with the publication that consumed them. */
  private async recordReceipts(client:Queryable, internal: JournalProject, material: readonly MaterialRow[]): Promise<void> {
    if (material.length === 0) return
    await client.query(`INSERT INTO ${internal.schema}.project_journal_materials(organization_id,project_id,runtime_id,session_id,entry_id,receipt)
      SELECT $1,$2,f.runtime_id,f.session_id,f.entry_id,${MATERIAL_RECEIPT}
      FROM unnest($3::text[],$4::text[],$5::uuid[]) AS f(session_id,entry_id,runtime_id) ON CONFLICT DO NOTHING`,
    [this.context.organizationId, internal.id, material.map(row => row.sessionId), material.map(row => row.entryId), material.map(row => row.runtimeId)])
  }
}

/** Selected labels and custom text of a claimed answer, bounded to one line. */
function answerSummary(outcome: unknown): string {
  const answers = (outcome as { answers?: unknown } | null)?.answers
  if (!Array.isArray(answers)) return ''
  return answers.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return ''
    const item = entry as { selected?: unknown; custom?: unknown }
    const selected = Array.isArray(item.selected)
      ? item.selected.filter((label): label is string => typeof label === 'string').join('、')
      : ''
    return [selected, typeof item.custom === 'string' ? item.custom : '']
      .filter(text => text !== '').join('：')
  }).filter(text => text !== '').join('；').slice(0, 300)
}

/** Match PostgreSQL microsecond, bytewise Session, sequence and individual-entry ordering. */
function compareKeys(left: MaterialRow, right: MaterialRow): number {
  return (left.micros < right.micros ? -1 : left.micros > right.micros ? 1 : 0)
    || Buffer.compare(Buffer.from(left.runtimeNamespace), Buffer.from(right.runtimeNamespace))
    || Buffer.compare(Buffer.from(left.sessionId), Buffer.from(right.sessionId))
    || left.seq - right.seq
    || Buffer.compare(Buffer.from(left.entryId), Buffer.from(right.entryId))
}

function materialKey(row: MaterialKeyRow): Pick<MaterialRow, 'runtimeId' | 'runtimeNamespace' | 'occurredAt' | 'timestamp' | 'micros' | 'entryId' | 'seq'> {
  const seq = Number(row.seq)
  if (!Number.isSafeInteger(seq) || seq < -1) throw new Error('Progress material has an unsupported event sequence')
  return { runtimeId: row.runtime_id, runtimeNamespace: row.runtime_namespace, occurredAt: row.ts, timestamp: row.cursor_ts, micros: BigInt(row.ts_us), entryId: row.entry_id, seq }
}

/** Asked question texts from a serialized `tool/call` arguments payload. */
function questionText(raw: string | null): string | undefined {
  if (raw === null) return undefined
  try {
    const questions = (JSON.parse(raw) as { questions?: unknown }).questions
    if (!Array.isArray(questions)) return undefined
    const text = questions
      .map(entry => (entry as { question?: unknown }).question)
      .filter((question): question is string => typeof question === 'string' && question !== '')
      .join('；').slice(0, 300)
    return text === '' ? undefined : text
  } catch {
    return undefined
  }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** OpenAI-compatible prompt counts include cache reads; billing stores disjoint token buckets. */
function modelUsage(value: unknown): ProgressRequestOutcome['usage'] {
  const usage = objectValue(value)
  const input = usage?.prompt_tokens, output = usage?.completion_tokens
  const cached = usage?.prompt_cache_hit_tokens ?? objectValue(usage?.prompt_tokens_details)?.cached_tokens ?? 0
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0
    || typeof output !== 'number' || !Number.isSafeInteger(output) || output < 0
    || typeof cached !== 'number' || !Number.isSafeInteger(cached) || cached < 0 || cached > input
    || !Number.isSafeInteger(input + output)) return undefined
  return { inputTokens: input - cached, outputTokens: output, cacheReadTokens: cached }
}

/** Validate durable profile headers before a route can dispatch. */
function configuredHeaders(value: unknown): Headers {
  const headers = new Headers()
  if (value === undefined) return headers
  const record = objectValue(value)
  if (record === undefined) throw new Error('Digest provider headers must be a string map')
  for (const [name, content] of Object.entries(record)) {
    if (typeof content !== 'string') throw new Error('Digest provider header values must be strings')
    try { headers.set(name, content) } catch {
      throw new Error('Digest provider headers are not valid for HTTP')
    }
  }
  return headers
}
