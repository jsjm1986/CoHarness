/** Versioned answers owned by the same PostgreSQL database and Session as the originating question. */
import { openQuestionOrigin } from './project-decision-origin.ts'
import { linkDecisionTurn } from './project-decision-continuation.ts'
import type { ProjectDecisionExecution } from './execution-identity.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { PoolClient } from 'pg'
import type { ConversationEvent, ConversationRuntimeScope } from './postgres/conversation-repository.ts'

type Schema = 'harness' | 'node_content'
const id = z
  .string()
  .min(1)
  .max(256)
  .refine(value => !value.includes('\0'))
const question = z.strictObject({
  id,
  question: z.string().min(1),
  detail: z.string().optional(),
  header: z.string().optional(),
  options: z.array(z.strictObject({ label: z.string().min(1), description: z.string().optional() })).optional(),
  multiSelect: z.boolean().optional(),
})
const questions = z
  .array(question)
  .min(1)
  .refine(items => new Set(items.map(item => item.id)).size === items.length)
const answer = z.strictObject({ id, selected: z.array(z.string()), custom: z.string().optional() })
const operation = { expectedVersion: z.number().int().positive(), submissionId: id }
/** The account API accepts one version-qualified command; receipts retain the original acknowledgement. */
export const projectDecisionMutation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('answer'), ...operation, answers: z.array(answer).min(1) }),
  z.strictObject({ kind: z.literal('withdraw'), ...operation }),
  z.strictObject({
    kind: z.literal('invalidate'),
    ...operation,
    reason: z.string().refine(value => value.trim().length > 0 && !value.includes('\0')),
  }),
])
export type ProjectDecisionMutation = z.infer<typeof projectDecisionMutation>
export type ProjectDecisionQuestion = z.infer<typeof question>
export type ProjectDecisionAnswer = z.infer<typeof answer>
export interface ProjectDecisionParticipant {
  userId: number
  username: string
  displayName: string
  role: 'admin' | 'user'
  scope: { kind: 'project'; projectId: number; projectName: string; mode: 'rw' }
}
export interface ProjectDecisionReply {
  id: string
  role: 'user'
  source: {
    kind: 'user-question-reply'
    callId: string
    outcome: 'answered'
    participant: ProjectDecisionParticipant
    gatewayExecutionInput: string
    projectDecision: { id: string; version: number }
  }
  content: [{ type: 'text'; text: string }]
}
type State = 'open' | 'received' | 'adopted'
export interface ProjectDecisionReceipt {
  decisionId: string
  submissionId: string
  version: number
  state: 'open' | 'received'
  actorUserId: number
}
export interface ProjectDecisionView {
  decisionId: string
  sessionId: string
  rootSessionId: string
  callId: string
  questions: ProjectDecisionQuestion[]
  scopeId?: string
  version: number
  state: State
  answer?: { version: number; actorUserId: number; actorDisplayName?: string; answers: ProjectDecisionAnswer[] }
  historical: boolean
  continuation: 'pending' | 'completed' | 'needs-review'
  adoptedEventSeq?: number
  canWrite: boolean
  canManage: boolean
  canAnswer: boolean
  canWithdraw: boolean
  canVoid: boolean
}
/** An answer conflict is recoverable by refreshing this Session's current question. */
export class ProjectDecisionError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
  ) {
    super(code)
    this.name = 'ProjectDecisionError'
  }
}
export interface RuntimeProjectDecision
  extends Omit<ProjectDecisionView, 'canWrite' | 'canManage' | 'canWithdraw' | 'canAnswer' | 'canVoid'> {
  reply?: ProjectDecisionReply
}
const invalid = () => new ProjectDecisionError(400, 'project-decision/invalid')
const conflict = () => new ProjectDecisionError(409, 'project-decision/conflict')
const denied = () => new ProjectDecisionError(403, 'project-decision/forbidden')
const missing = () => new ProjectDecisionError(404, 'project-decision/not-found')
// Presentation is separate from the exact questions checked against the logged tool call.
const opening = z.strictObject({
  decisionId: id, callId: id, questions, scopeId: id.optional(),
  choices: z.strictObject({
    kind: id, questionId: id,
    options: z.array(z.strictObject({
      label: z.string().min(1), name: id, id, scope: id, description: z.strictObject({ en: id, zh: id }),
    })),
  }).optional(),
})
const reply = z.object({
  id,
  source: z.object({
    kind: z.literal('user-question-reply'),
    callId: id,
    outcome: z.literal('answered'),
    participant: z.object({ userId: z.number().int().positive() }),
    gatewayExecutionInput: z.uuid(),
    projectDecision: z.strictObject({ id, version: z.number().int().positive() }),
  }),
  content: z.tuple([z.strictObject({ type: z.literal('text'), text: z.string() })]),
})
/** @param event - candidate Session envelope. @returns whether appending requires the project question store. */
export function isProjectDecisionEvent(event: ConversationEvent): boolean {
  if (event.type === 'project-question/opened' || event.type === 'project-question/continuation') return true
  if (event.type !== 'user/message' || typeof event.data !== 'object' || !event.data || !('source' in event.data))
    return false
  const source = event.data.source
  return typeof source === 'object' && source !== null && 'projectDecision' in source
}
function validateAnswers(asked: ProjectDecisionQuestion[], items: ProjectDecisionAnswer[]): void {
  const byId = new Map(items.map(item => [item.id, item]))
  if (items.length !== asked.length || byId.size !== items.length) throw invalid()
  for (const q of asked) {
    const item = byId.get(q.id)
    if (!item) throw invalid()
    const choices = new Set(q.options?.map(option => option.label))
    const hasCustom = item.custom !== undefined && item.custom.trim().length > 0
    if (
      (!hasCustom && item.selected.length === 0) ||
      (item.custom !== undefined && !hasCustom) ||
      new Set(item.selected).size !== item.selected.length ||
      item.selected.some(label => !choices.has(label)) ||
      (!q.multiSelect && item.selected.length + Number(hasCustom) > 1)
    )
      throw invalid()
  }
}
interface DecisionRow {
  decision_id: string
  session_id: string
  root_session_id: string
  call_id: string
  questions: ProjectDecisionQuestion[]
  scope_id: string | null
  version: number
  state: State
  adopted_event_seq: string | null
  actor_id: string | null
  actor_public_id: string | null
  answers: ProjectDecisionAnswer[] | null
  historical: boolean
  input_id: string | null
  participant: ProjectDecisionParticipant | null
  continuation: ProjectDecisionView['continuation']
}
const columns =
  'd.decision_id,d.session_id,d.root_session_id,d.call_id,d.questions,d.scope_id,d.version,d.state,d.adopted_event_seq,v.actor_id,v.actor_public_id,v.answers,v.input_id,v.participant,d.continuation,d.historical'
function decisionFrom(schema: Schema): string {
  return `FROM ${schema}.project_decisions d LEFT JOIN ${schema}.project_decision_versions v
    ON (v.organization_id,v.runtime_id,v.decision_id,v.version)=(d.organization_id,d.runtime_id,d.decision_id,d.version)`
}
const coordinates = 'd.organization_id=$1 AND d.runtime_id=$2 AND d.project_id=$3'
interface Location extends ConversationRuntimeScope {
  projectId: string
}
function keys(scope: Location): string[] {
  return [scope.organizationId, scope.runtimeId, scope.projectId]
}
function sessionDecision(
  tx: PoolClient,
  schema: Schema,
  scope: Location,
  sessionId: string,
  decisionId: string,
  updating = true,
) {
  return tx.query<DecisionRow>(
    `SELECT ${columns} ${decisionFrom(schema)} WHERE ${coordinates}
    AND d.session_id=$4 AND d.decision_id=$5 AND NOT EXISTS (SELECT FROM ${schema}.conversation_archive_records a
      WHERE a.organization_id=d.organization_id AND a.runtime_id=d.runtime_id AND a.root_session_id=d.root_session_id
      AND (a.state IN ('trash','purged') OR a.restored_at IS NULL)) ${updating ? 'FOR UPDATE OF d' : ''}`,
    [...keys(scope), sessionId, decisionId],
  )
}
interface Actor {
  userId: number
  actorId: string
  canWrite: boolean
  canManage: boolean
}
function canonicalReply(row: DecisionRow): ProjectDecisionReply | undefined {
  if (!row.input_id || !row.participant || !row.answers) return undefined
  return {
    id: row.input_id,
    role: 'user',
    source: {
      kind: 'user-question-reply',
      callId: row.call_id,
      outcome: 'answered',
      participant: row.participant,
      gatewayExecutionInput: row.input_id,
      projectDecision: { id: row.decision_id, version: row.version },
    },
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          kind: 'answer_to_pending_question',
          tool: 'ask_user_question',
          callId: row.call_id,
          questions: row.questions,
          answers: row.answers,
          answeredBy: { userId: row.participant.userId, displayName: row.participant.displayName },
        }),
      },
    ],
  }
}
function view(row: DecisionRow): Omit<RuntimeProjectDecision, 'reply'> {
  const actorDisplayName = row.participant?.displayName.trim() ? row.participant.displayName : row.participant?.username
  return {
    decisionId: row.decision_id,
    sessionId: row.session_id,
    rootSessionId: row.root_session_id,
    callId: row.call_id,
    questions: row.questions,
    version: row.version,
    state: row.state,
    historical: row.historical,
    continuation: row.continuation,
    ...(row.scope_id === null ? {} : { scopeId: row.scope_id }),
    ...(row.answers === null
      ? {}
      : {
          answer: {
            version: row.version,
            actorUserId: Number(row.actor_public_id),
            ...(actorDisplayName ? { actorDisplayName } : {}),
            answers: row.answers,
          },
        }),
    ...(row.adopted_event_seq === null ? {} : { adoptedEventSeq: Number(row.adopted_event_seq) }),
  }
}
interface VisibleRow extends DecisionRow {
  creator_user_id: string
  visibility: string
}
interface Reader {
  actorId: string
  administrator: boolean
  canWrite: boolean
}
type Query = { sessionId?: string; decisionId?: string }
function visibleRows(tx: PoolClient, schema: Schema, scope: Location, query: Query, actor?: Reader) {
  let runtimeFilter = ''
  if (!actor) {
    runtimeFilter = 'AND NOT d.historical'
    if (query.sessionId === undefined && query.decisionId === undefined) {
      runtimeFilter += " AND d.continuation='pending' AND d.state IN ('received','adopted')"
    }
  }
  return tx.query<VisibleRow>(
    `SELECT ${columns},r.creator_user_id,r.visibility ${decisionFrom(schema)}
    JOIN ${schema}.conversation_sessions c ON (c.organization_id,c.runtime_namespace,c.id)=(d.organization_id,d.runtime_id::text,d.session_id)
    JOIN ${schema}.conversation_sessions r ON (r.organization_id,r.runtime_namespace,r.id)=(d.organization_id,d.runtime_id::text,d.root_session_id)
    WHERE ${coordinates} ${runtimeFilter}
      AND c.project_id=d.project_id AND r.project_id=d.project_id AND c.root_session_id=r.id
      AND c.status<>'deleted' AND r.status<>'deleted' AND NOT EXISTS (SELECT FROM ${schema}.conversation_archive_records a
        WHERE a.organization_id=d.organization_id AND a.runtime_id=d.runtime_id AND a.root_session_id=r.id
          AND (a.state IN ('trash','purged') OR a.restored_at IS NULL))
      AND ($4::text IS NULL OR d.session_id=$4) AND ($5::text IS NULL OR d.decision_id=$5)
      AND ($6::boolean OR r.creator_user_id=$7::uuid OR r.visibility='project')
    ORDER BY d.session_id COLLATE "C",d.opened_seq,d.decision_id COLLATE "C"`,
    [
      ...keys(scope),
      query.sessionId ?? null,
      query.decisionId ?? null,
      !actor || actor.administrator,
      actor?.actorId ?? null,
    ],
  )
}
/** @param tx - fenced Runtime reader. @param schema - owning schema. @param scope - verified standard project.
 * @param query - optional Session or decision selector. Without a selector, only actionable received or adopted versions are returned.
 * @returns current project decisions and their stable execution input identities.
 */
export async function readRuntimeDecisions(
  tx: PoolClient,
  schema: Schema,
  scope: Location,
  query: Query,
): Promise<RuntimeProjectDecision[]> {
  return (await visibleRows(tx, schema, scope, query)).rows.map(row => {
    const result = view(row),
      reply = canonicalReply(row)
    return reply ? { ...result, reply } : result
  })
}
/** @param tx - current account read. @param schema - owning schema. @param scope - authorized project.
 * @param query - optional Session filter. @param actor - current membership. @param eligible - effective current writer on this root.
 * @returns readable questions and the actions this account may take.
 */
export async function readAccountDecisions(
  tx: PoolClient,
  schema: Schema,
  scope: Location,
  query: Query,
  actor: Reader,
  eligible: (userId: number, row: { creator_user_id: string; visibility: string }) => Promise<boolean>,
): Promise<ProjectDecisionView[]> {
  const rows = (await visibleRows(tx, schema, scope, query, actor)).rows
  const result: ProjectDecisionView[] = []
  for (const row of rows) {
    const canWrite = actor.canWrite && !row.historical
    const canManage = canWrite && (actor.administrator || row.creator_user_id === actor.actorId)
    result.push({
      ...view(row),
      canWrite,
      canManage,
      canAnswer: canWrite && row.state === 'open',
      canWithdraw: canWrite && row.state === 'received' && row.actor_id === actor.actorId,
      canVoid:
        canManage &&
        row.state === 'received' &&
        row.actor_id !== actor.actorId &&
        !(await eligible(Number(row.actor_public_id), row)),
    })
  }
  return result
}
interface VersionRow {
  version: number
  actor_id: string
  actor_public_id: string
  action: ProjectDecisionMutation['kind']
  answers: ProjectDecisionAnswer[] | null
  reason: string | null
}
function receipt(decisionId: string, submissionId: string, row: VersionRow): ProjectDecisionReceipt {
  return {
    decisionId,
    submissionId,
    version: row.version,
    state: row.action === 'answer' ? 'received' : 'open',
    actorUserId: Number(row.actor_public_id),
  }
}
/** Record an account command after its caller locks the current Session and membership on its owner.
 * @param tx - owning content transaction. @param schema - selected storage layout. @param scope - exact project and allocation.
 * @param sessionId - requested Session. @param decisionId - originating question. @param actor - current root permissions.
 * @param mutation - versioned account command. @param participant - current attributed writer. @param writerEligible - whether the answer's original actor still has root write authority.
 * @returns the immutable receipt and whether this transaction changed the ledger.
 */
export async function changeProjectDecision(
  tx: PoolClient,
  schema: Schema,
  scope: Location,
  sessionId: string,
  decisionId: string,
  actor: Actor,
  mutation: ProjectDecisionMutation,
  participant: () => Promise<ProjectDecisionParticipant>,
  writerEligible: (writer: number) => Promise<boolean>,
): Promise<{ receipt: ProjectDecisionReceipt; changed: boolean }> {
  const row = (await sessionDecision(tx, schema, scope, sessionId, decisionId, actor.canWrite)).rows[0]
  if (!row) throw missing()
  if (row.historical) throw denied()
  const key = [scope.organizationId, scope.runtimeId, decisionId, mutation.submissionId]
  const prior = (
    await tx.query<VersionRow>(
      `SELECT version,actor_id,actor_public_id,action,answers,reason FROM ${schema}.project_decision_versions
    WHERE organization_id=$1 AND runtime_id=$2 AND decision_id=$3 AND submission_id=$4`,
      key,
    )
  ).rows[0]
  const answers = mutation.kind === 'answer' ? mutation.answers : null
  const reason = mutation.kind === 'invalidate' ? mutation.reason : null
  if (prior) {
    if (prior.actor_id !== actor.actorId || Number(prior.actor_public_id) !== actor.userId) throw denied()
    if (
      prior.version !== mutation.expectedVersion + 1 ||
      prior.action !== mutation.kind ||
      prior.reason !== reason ||
      !isDeepStrictEqual(prior.answers, answers)
    )
      throw actor.canWrite ? conflict() : denied()
    return { receipt: receipt(decisionId, mutation.submissionId, prior), changed: false }
  }
  if (!actor.canWrite) throw denied()
  if (mutation.expectedVersion !== row.version || row.state !== (mutation.kind === 'answer' ? 'open' : 'received'))
    throw conflict()
  if (mutation.kind === 'answer') validateAnswers(row.questions, mutation.answers)
  if (mutation.kind === 'withdraw' && row.actor_id !== actor.actorId) throw denied()
  if (
    mutation.kind === 'invalidate' &&
    (!actor.canManage || !mutation.reason.trim() || (await writerEligible(Number(row.actor_public_id))))
  )
    throw denied()
  const author = mutation.kind === 'answer' ? await participant() : null
  const version = row.version + 1
  const result = (
    await tx.query<VersionRow>(
      `INSERT INTO ${schema}.project_decision_versions
    (organization_id,runtime_id,decision_id,submission_id,version,action,actor_id,actor_public_id,answers,reason,input_id,participant)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::json,$10,CASE WHEN $6='answer' THEN gen_random_uuid() END,$11::json) ON CONFLICT (organization_id,runtime_id,submission_id) DO NOTHING RETURNING version,actor_id,actor_public_id,action,answers,reason`,
      [
        ...key,
        version,
        mutation.kind,
        actor.actorId,
        actor.userId,
        answers === null ? null : JSON.stringify(answers),
        reason,
        author === null ? null : JSON.stringify(author),
      ],
    )
  ).rows[0]
  if (!result) throw conflict()
  await tx.query(
    `UPDATE ${schema}.project_decisions d SET version=$5,state=$6 WHERE ${coordinates} AND decision_id=$4`,
    [...keys(scope), decisionId, version, mutation.kind === 'answer' ? 'received' : 'open'],
  )
  return { receipt: receipt(decisionId, mutation.submissionId, result), changed: true }
}
/** Persist an opening or attach the one exact accepted human message to its current received version.
 * @param tx - transaction inserting the Session events and append receipt. @param schema - owning database schema.
 * @param scope - organization, project and Runtime. @param sessionId - actual Session. @param rootId - inherited root.
 * @param batchId - immutable append key. @param event - reserved event or marked user reply. @param attest - enter its execution scope in this transaction.
 */
export async function recordProjectDecisionEvent(
  tx: PoolClient,
  schema: Schema,
  scope: Location,
  sessionId: string,
  rootId: string,
  batchId: string,
  event: ConversationEvent,
  attest: (input: ProjectDecisionExecution) => Promise<void>,
): Promise<void> {
  if (event.type === 'project-question/continuation') {
    if (!(await linkDecisionTurn(tx, schema, scope, sessionId, event)))
      throw new ProjectDecisionError(409, 'project-decision/continuation-conflict')
    return
  }
  if (event.type === 'project-question/opened') {
    if (rootId !== sessionId) throw denied()
    const parsed = opening.safeParse(event.data)
    if (!parsed.success) throw invalid()
    const { decisionId, callId, questions: asked, scopeId } = parsed.data
    if (!scopeId || !z.uuid().safeParse(scopeId).success) throw denied()
    const origin = await openQuestionOrigin(tx, schema, scope, sessionId, event.seq, callId, asked)
    if (!origin) throw invalid()
    await attest({ kind: 'opening', scopeId })
    const result = await tx.query(
      `INSERT INTO ${schema}.project_decisions
      (organization_id,runtime_id,project_id,decision_id,session_id,root_session_id,call_id,questions,scope_id,opened_seq,opening_turn,opening_step)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::json,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [
        ...keys(scope),
        decisionId,
        sessionId,
        rootId,
        callId,
        JSON.stringify(asked),
        scopeId,
        event.seq,
        origin.turn,
        origin.step,
      ],
    )
    if (result.rowCount !== 1) throw conflict()
    return
  }
  const parsed = reply.safeParse(event.data)
  if (!parsed.success || event.surfaceOp !== 'append') throw invalid()
  const { source } = parsed.data
  const { id: decisionId, version } = source.projectDecision
  const row = (await sessionDecision(tx, schema, scope, sessionId, decisionId)).rows[0]
  if (
    !row ||
    row.historical ||
    row.continuation === 'needs-review' ||
    row.root_session_id !== rootId ||
    row.state !== 'received' ||
    row.version !== version ||
    row.call_id !== source.callId ||
    Number(row.actor_public_id) !== source.participant.userId ||
    !row.answers
  )
    throw conflict()
  const canonical = canonicalReply(row)
  if (!canonical || !isDeepStrictEqual(event.data, canonical)) throw conflict()
  if (!row.scope_id || !row.actor_id) throw denied()
  await attest({
    kind: 'adoption',
    scopeId: row.scope_id,
    actorId: row.actor_id,
    inputId: canonical.id,
    messageId: canonical.id,
    contentHash: createHash('sha256').update(JSON.stringify(canonical.content)).digest('hex'),
  })
  await tx.query(
    `UPDATE ${schema}.project_decisions d SET state='adopted',adopted_event_seq=$5,adopted_batch_id=$6
    WHERE ${coordinates} AND decision_id=$4`,
    [...keys(scope), decisionId, event.seq, batchId],
  )
}
