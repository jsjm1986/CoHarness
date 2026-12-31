/** File-only, versioned publications. Neither a link nor its id is a Session credential. */
import argon2 from 'argon2'
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { PoolClient } from 'pg'
import { contentIdentity } from './document-transfer.ts'
import type { LinkIdentity } from './external-users.ts'
import type { UserRow } from './auth.ts'
import { errorCodeForDiagnostics, transaction } from './postgres/database.ts'
import type { PostgresRuntimeContext } from './postgres/runtime-context.ts'
import {
  MAX_PASSCODE_FAILURES, MAX_PASSCODE_LENGTH, MIN_PASSCODE_LENGTH, MIN_SHARE_TTL_SECONDS,
  PASSCODE_ARGON_OPTIONS, PASSCODE_LOCK_WINDOW_MS, SessionShareError, type SessionSharePolicy,
} from './session-shares.ts'
import { previewType } from './artifact-view.ts'

const key = z.string().min(1).max(4096).refine(value => !value.includes('\0'))
const sourceFile = z.union([z.object({ docId: key }).strict(), z.object({ sessionId: key, path: key }).strict()])
const followed = z.object({ file:sourceFile,identity:key,version:key,binding:key }).strict()
const source = z.object({
  runtimeId: z.string().uuid().optional(),
  nodeId: z.string().uuid().optional(),
  scope: z.string().regex(/^(?:personal|project:[1-9]\d{0,14})$/u),
  file: sourceFile,
}).strict().refine(value => value.runtimeId !== undefined || value.nodeId !== undefined)
const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('inspect'), source, name: key.optional() }),
  z.object({ action: z.literal('create'), source, audience: z.enum(['members','user','guest']),
    recipientId: z.number().int().positive().optional(), passcode: z.string().min(MIN_PASSCODE_LENGTH).max(MAX_PASSCODE_LENGTH).optional(),
    follow: z.boolean().default(false), downloadable: z.boolean(), ttlSeconds: z.number().int().min(MIN_SHARE_TTL_SECONDS) }),
  z.object({ action: z.literal('update'), source, follow: z.boolean().default(false), id: z.string().uuid(), revision: z.number().int().positive() }),
  z.object({ action: z.literal('freeze'), id: z.string().uuid() }),
  z.object({ action: z.literal('revoke'), id: z.string().uuid() }),
])
type Source = z.infer<typeof source>
type ArtifactReader = (account: number, location: Source, path: string, method: 'GET' | 'HEAD') => Promise<Response>
interface Space { runtime_id: string; node_id: string; user_id: string }
type ReadSource = (path: string) => Promise<Response>
const digest = (data: string): Buffer => createHash('sha256').update(data).digest()
const fail = (status: number, code: string): never => { throw new SessionShareError(status, code, code) }
const summary = `a.id,a.filename,a.revision,a.audience,a.downloadable,a.expires_at AS "expiresAt",
  a.follow_source IS NOT NULL AS following,a.sync_issue AS "syncIssue",
  a.updated_at AS "updatedAt",a.revoked_at AS "revokedAt",a.access_count::int AS "accessCount",
  u.username::text AS publisher,t.username::text AS recipient,a.passcode_hash IS NOT NULL AS protected,
  a.revoked_at IS NULL AND a.expires_at>now() AS active`

/** Only ordinary, authenticated download paths can supply published bytes. */
function attachmentPath(space: Space, input: Source): string {
  const params = new URLSearchParams()
  const file = input.file
  let route: string
  if ('docId' in file) {
    route = '/api/documents/scope/content'
    params.set('id', file.docId)
    params.set('scope', input.scope)
    params.set('dshNode', space.node_id)
  } else {
    route = '/api/workspaceFiles.download'
    params.set('sessionId', file.sessionId)
    params.set('path', file.path)
    params.set('dshRuntime', space.runtime_id)
    params.set('dshTarget', input.scope)
  }
  return `${route}?${params}`
}

function sourceStamp(response: Response, input: Source) {
  if ('docId' in input.file) {
    const identity = contentIdentity(response)
    if (!identity) return fail(409,'source-unavailable')
    return { identity:identity.incarnationId,version:String(identity.revision) }
  }
  const identity = response.headers.get('x-dsh-workspace-source')
  const version = response.headers.get('x-dsh-workspace-version')
  if (!identity || !version || !/^[a-f0-9]{64}$/u.test(identity) || !/^[a-f0-9]{64}$/u.test(version)) {
    return fail(409,'source-unavailable')
  }
  return { identity,version }
}

function sourceState(head: Response, location: Source, saved: z.infer<typeof followed>) {
  if (head.status === 404 || head.status === 410) return 'missing' as const
  if (!head.ok) return 'retry' as const
  const stamp = sourceStamp(head,location)
  if (stamp.identity !== saved.identity) return 'missing' as const
  return stamp.version === saved.version ? null : 'changed' as const
}

function attachmentSize(head: Response): number | undefined {
  const { headers } = head
  const length = headers.get('content-length')
  if (head.status !== 200 || headers.has('content-range') || headers.has('content-encoding') || headers.has('transfer-encoding')
    || length === null || !/^[0-9]+$/u.test(length)) return undefined
  const size = Number(length)
  return Number.isSafeInteger(size) ? size : undefined
}

async function snapshot(response: Response, limit: number, follow?: Source) {
  const encoded = /^attachment;.*filename\*=UTF-8''([^;]+)$/iu.exec(response.headers.get('content-disposition') ?? '')?.[1]
  if (response.status !== 200 || !response.body || !encoded || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    if (response.status === 413 || Number(response.headers.get('content-length')) > limit) return fail(413,'too-large')
    return fail(response.status === 403 ? 403 : 409, 'source-unavailable')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) fail(413,'too-large')
    chunks.push(Buffer.from(chunk))
  }
  const filename = decodeURIComponent(encoded)
  if (filename.length > 255 || /[/\\\u0000-\u001f\u007f]/u.test(filename)) fail(409,'source-unavailable')
  if (response.headers.has('content-length') && size !== Number(response.headers.get('content-length'))) return fail(409,'source-unavailable')
  return { filename, bytes: Buffer.concat(chunks, size),stamp:follow ? sourceStamp(response,follow) : undefined }
}

/** Shared PostgreSQL admission and snapshot storage for all Gateway entry nodes. */
export class ArtifactShares {
  private syncCursor: string | null = null

  constructor(private readonly context: PostgresRuntimeContext, private readonly maxBytes: number) {}

  private async space(actor: UserRow, input: Source): Promise<Space> {
    const rows = (await this.context.pool.query<Space>(
      `SELECT user_id,node_id,runtime_id FROM harness.artifact_spaces
      WHERE organization_id=$1 AND account=$2 AND scope=$3 AND can_publish
        AND ($4::uuid IS NULL OR runtime_id=$4) AND ($5::uuid IS NULL OR node_id=$5) LIMIT 2`,
      [this.context.organizationId,actor.id,input.scope,input.runtimeId,input.nodeId])).rows
    if (rows.length !== 1) return fail(403,'not-publisher')
    return rows[0]!
  }

  /** Purge expired content while retaining the receipt for Admin activity. */
  async purgeExpired(): Promise<void> {
    await this.context.pool.query(`UPDATE harness.artifact_shares SET content=NULL WHERE organization_id=$1
      AND content IS NOT NULL AND expires_at<=now()`, [this.context.organizationId])
  }

  /** List only links the actor can withdraw. No token, content, path or passcode is returned.
   * @param actor - Account principal, omitted only by the Admin API.
   * @param inactive - Include expired and revoked receipts.
   * @param limit - Maximum receipts to show.
   * @param filter - Restrict to one source and publisher.
   * @returns Recent receipts, newest first.
   */
  async list(actor?: UserRow, inactive = false, limit = 100, filter?: { space: Space; hash: Buffer }) {
    return (await this.context.pool.query(
      `SELECT ${summary},u.public_id=$2 AS "ownLink" FROM harness.artifact_shares a
       JOIN harness.users u ON u.id=a.publisher_id LEFT JOIN harness.users t ON t.id=a.recipient_id
       WHERE a.organization_id=$1 AND ($2::bigint IS NULL OR u.public_id=$2 OR EXISTS
         (SELECT 1 FROM harness.artifact_spaces s WHERE s.runtime_id=a.runtime_id AND s.account=$2 AND s.project_owner))
         AND ($3 OR (a.revoked_at IS NULL AND a.expires_at>now()))
         AND ($4::uuid IS NULL OR (a.runtime_id=$4 AND a.source_hash=$5 AND u.public_id=$2))
       ORDER BY a.updated_at DESC LIMIT $6`,
      [this.context.organizationId,actor?.id,inactive,filter?.space.runtime_id,filter?.hash,limit])).rows
  }

  /** Invalidate the credential and remove its bytes together.
   * @param actor - Authenticated account, including Admin requests.
   * @param id - Receipt id from a management view.
   * @returns Whether an active record was withdrawn.
   */
  async revoke(actor: UserRow, id: string): Promise<boolean> {
    const result = await this.context.pool.query(
      `UPDATE harness.artifact_shares a SET revoked_at=now(),content=NULL
       FROM harness.users u JOIN harness.memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id AND m.status='active'
       WHERE a.organization_id=$1 AND a.id=$2 AND a.revoked_at IS NULL AND u.public_id=$3 AND u.organization_id=a.organization_id
         AND (u.id=a.publisher_id OR m.role='admin' OR EXISTS (SELECT 1 FROM harness.artifact_spaces s
           WHERE s.runtime_id=a.runtime_id AND s.user_id=u.id AND s.project_owner))`,
      [this.context.organizationId,id,actor.id])
    return result.rowCount === 1
  }

  /** Sync a bounded batch on the owning computer. No reader or browser credentials participate.
   * A failed read retains the last copy. The scheduler reports failed metadata checks after the remaining links run.
   * Failure to persist a retry or commit a publication rejects the sweep immediately.
   * If earlier checks failed, the report includes their operations and the final error code.
   * @param read - Re-authorize the publisher locally and read the exact attachment, or return unavailable.
   * @param signal - Stops new reads and publications. It does not undo a transaction already in progress.
   */
  async sync(read: ArtifactReader, signal: AbortSignal): Promise<void> {
    const failures = new Set<string>()
    const failed = (operation: string, error: unknown) => {
      failures.add(`${operation} (${errorCodeForDiagnostics(error)})`)
    }
    try {
      await this.syncPage(read,signal,failed)
    } catch (error) {
      if (!failures.size) throw error
      failed('batch stopped',error)
    }
    if (failures.size) {
      throw new Error(`File sync incomplete: ${[...failures].join(', ')}. Check the database and verify the affected links.`)
    }
  }

  private async syncPage(read: ArtifactReader, signal: AbortSignal, failed: (operation: string, error: unknown) => void): Promise<void> {
    // Keep an in-process page cursor so unchanged files cost no PostgreSQL writes.
    const rows = (await this.context.pool.query<{
      id: string; runtime_id: string; scope: string; account: string; publisher_id: string; source_hash: Buffer
      follow_source: unknown; filename: string; revision: number; sync_issue: string | null
    }>(`SELECT a.id,a.runtime_id,v.scope,u.public_id AS account,a.publisher_id,a.source_hash,
          a.follow_source,a.filename,a.revision,a.sync_issue
        FROM harness.artifact_shares a JOIN harness.available_artifacts v ON v.id=a.id
        JOIN harness.runtime_environments r ON r.id=a.runtime_id JOIN harness.users u ON u.id=a.publisher_id
        WHERE a.organization_id=$1 AND r.node_id=$2 AND a.follow_source IS NOT NULL AND a.content IS NOT NULL
          AND ($3::uuid IS NULL OR a.id>$3)
        ORDER BY a.id LIMIT 21`,[this.context.organizationId,this.context.nodeId,this.syncCursor])).rows
    const more = rows.length > 20
    if (more) rows.pop()
    this.syncCursor = more ? rows.at(-1)!.id : null
    for (const row of rows) {
      if (signal.aborted) break
      const binding = followed.safeParse(row.follow_source)
      const args = [row.id, row.revision, row.follow_source, this.context.organizationId]
      const guard = 'id=$1 AND revision=$2 AND follow_source=$3::jsonb AND organization_id=$4 AND content IS NOT NULL AND expires_at>now()'
      const checked = async (issue: 'missing' | 'retry' | null) => {
        if (issue === null && row.sync_issue === null) return
        await this.context.pool.query(`UPDATE harness.artifact_shares SET sync_issue=$5,
          follow_source=CASE WHEN $5='missing' THEN NULL ELSE follow_source END
          WHERE ${guard} AND (sync_issue IS DISTINCT FROM $5 OR $5='missing')`, [...args,issue])
      }
      if (!binding.success || !row.source_hash.equals(digest(JSON.stringify(binding.data.file)))) {
        await checked('missing')
        continue
      }
      const saved = binding.data
      const location = source.parse({ runtimeId:row.runtime_id,scope:row.scope,file:saved.file })
      const space = { user_id:row.publisher_id,runtime_id:row.runtime_id,node_id:this.context.nodeId }
      const path = attachmentPath(space,location)
      const request = (method: 'GET' | 'HEAD') => read(Number(row.account),location,path,method)
      let head: Response
      let state: ReturnType<typeof sourceState>
      try {
        head = await request('HEAD')
        await head.body?.cancel()
        state = sourceState(head,location,saved)
      } catch {
        // A sleeping Host or incomplete identity leaves the last successful publication intact.
        if (!signal.aborted) await checked('retry')
        continue
      }
      if (state !== 'changed') {
        try {
          await checked(state)
        } catch (error) {
          if (state === 'missing' || signal.aborted) {
            failed(state === 'missing' ? 'missing source' : 'status update',error)
          }
          if (signal.aborted) break
          if (state === 'retry') throw error
          await checked('retry')
        }
        continue
      }
      if (signal.aborted) break
      // Only a transaction checking the actual bytes under the publisher lock can admit a transfer.
      const size = row.sync_issue === 'retry' ? attachmentSize(head) : undefined
      if (size !== undefined) {
        if (size > this.maxBytes) continue
        try {
          if (!await this.hasCapacity(this.context.pool,space.user_id,row.id,size)) continue
        } catch (error) {
          failed('capacity check',error)
          continue
        }
        if (signal.aborted) break
      }
      let copy: Awaited<ReturnType<typeof snapshot>>
      try {
        copy = await snapshot(await request('GET'),this.maxBytes,location)
      } catch {
        // A concurrent save or a bounded read failure leaves the last publication intact.
        if (!signal.aborted) await checked('retry')
        continue
      }
      if (signal.aborted) break
      if (copy.filename !== row.filename || copy.stamp?.identity !== saved.identity) {
        await checked('missing')
        continue
      }
      const version = copy.stamp.version
      await transaction(this.context.pool, async db => {
        const fits = await this.fits(db,space.user_id,row.id,copy.bytes.length)
        if (!fits) {
          await db.query(`UPDATE harness.artifact_shares SET sync_issue='retry'
            WHERE ${guard} AND sync_issue IS DISTINCT FROM 'retry'`,args)
          return
        }
        await db.query(`UPDATE harness.artifact_shares SET content=$5,revision=revision+(content<>$5)::int,
          updated_at=CASE WHEN content<>$5 THEN now() ELSE updated_at END,
          follow_source=$6,sync_issue=NULL WHERE ${guard}
          AND EXISTS (SELECT 1 FROM harness.available_artifacts v
            JOIN harness.runtime_environments r ON r.id=v.runtime_id WHERE v.id=$1 AND r.node_id=$7)`,
        [...args,copy.bytes,{...saved,version},space.node_id])
      })
    }
  }

  private async fits(db: PoolClient, publisher: string, except: string | null, size: number): Promise<boolean> {
    await db.query('SELECT id FROM harness.users WHERE id=$1 FOR UPDATE',[publisher])
    return this.hasCapacity(db,publisher,except,size)
  }

  private async hasCapacity(db: Pick<PoolClient,'query'>, publisher: string, except: string | null, size: number): Promise<boolean> {
    const totals = (await db.query<{ size: string; count: string }>(
      `SELECT coalesce(sum(octet_length(content)),0) AS size,count(*) AS count FROM harness.artifact_shares
       WHERE organization_id=$1 AND publisher_id=$2 AND expires_at>now() AND content IS NOT NULL AND id IS DISTINCT FROM $3`,
      [this.context.organizationId,publisher,except])).rows[0]!
    return Number(totals.count)<100 && Number(totals.size)+size<=this.maxBytes*8
  }

  /** Apply a request after ordinary account and origin validation.
   * @param actor - Authenticated publisher or link manager.
   * @param raw - Untrusted JSON command.
   * @param policy - Current organization sharing rules.
   * @param read - Authenticated GET bound to this Gateway.
   * @returns Dialog data or a mutation receipt. Only creation returns the bearer address.
   */
  async account(actor: UserRow, raw: unknown, policy: SessionSharePolicy, read: ReadSource) {
    const parsed = command.safeParse(raw)
    if (!parsed.success) return fail(400,'invalid-request')
    const input = parsed.data
    if (input.action === 'list') return { items: await this.list(actor) }
    if (input.action === 'revoke') {
      if (!await this.revoke(actor,input.id)) return fail(404,'unavailable')
      return { id: input.id, action: input.action }
    }
    const org = this.context.organizationId
    if (input.action === 'freeze') {
      const row = (await this.context.pool.query<{ revision: number }>(
        `UPDATE harness.artifact_shares a SET follow_source=NULL,sync_issue=NULL,updated_at=now()
         FROM harness.users u WHERE a.id=$1 AND a.organization_id=$2 AND u.id=a.publisher_id AND u.public_id=$3
           AND a.follow_source IS NOT NULL AND a.content IS NOT NULL AND a.expires_at>now() RETURNING a.revision`,
        [input.id,org,actor.id])).rows[0]
      if (!row) return fail(409,'stale')
      return { id:input.id,action:input.action,revision:row.revision }
    }
    const location = input.source
    if (!policy.enabled || location.scope === 'personal' && !policy.allowPersonalShares) return fail(403,'disabled')
    const space = await this.space(actor,location)
    const hash = digest(JSON.stringify(location.file))
    if (input.action === 'inspect') {
      return { policy, preview: previewType(input.name ?? '') !== undefined, items: await this.list(actor,false,100,{ space,hash }) }
    }
    if (input.action === 'create') {
      if (input.downloadable && !policy.allowDownloads) return fail(403,'download-disabled')
      if (input.audience === 'guest' && !policy.allowGuestLinks) return fail(403,'disabled')
      if (input.audience === 'members' && location.scope === 'personal'
        || input.audience !== 'guest' && input.passcode !== undefined
        || (input.audience === 'user') !== (input.recipientId !== undefined)
        || input.recipientId === actor.id || input.ttlSeconds > policy.maxTtlSeconds) return fail(400,'invalid-request')
    }
    const { bytes,filename,stamp } = await snapshot(await read(attachmentPath(space,location)),this.maxBytes,input.follow ? location : undefined)
    const binding = stamp ? { file:location.file,...stamp,binding:randomBytes(16).toString('hex') } : null
    const passcode = input.action === 'create' && input.passcode !== undefined
      ? await argon2.hash(input.passcode,PASSCODE_ARGON_OPTIONS) : null
    return transaction(this.context.pool, async db => {
      await db.query('SELECT id FROM harness.organizations WHERE id=$1 FOR SHARE',[org])
      const current = (await db.query<{ allow_downloads: boolean }>(
        'SELECT allow_downloads FROM harness.session_share_policies WHERE organization_id=$1',[org])).rows[0]
      if (current?.allow_downloads === false && (previewType(filename) === undefined || input.action === 'create' && input.downloadable)) {
        return fail(403,'download-disabled')
      }
      // Serialize the per-publisher storage budget, never hold the lock while reading the Host.
      if (!await this.fits(db,space.user_id,input.action === 'update' ? input.id : null,bytes.length)) return fail(409,'quota')
      let id: string
      let path: string | undefined
      if (input.action === 'update') {
        const updated = await db.query<{id:string}>(
          `UPDATE harness.artifact_shares a SET content=$7,revision=a.revision+($9::jsonb IS NULL OR a.content<>$7)::int,
             updated_at=now(),follow_source=$9,sync_issue=NULL
           WHERE a.organization_id=$1 AND a.publisher_id=$2 AND a.runtime_id=$3 AND a.source_hash=$4
             AND a.id=$5 AND a.follow_source IS NULL AND a.revision=$6 AND a.filename=$8 AND a.revoked_at IS NULL AND a.expires_at>now()
           RETURNING a.id`,[org,space.user_id,space.runtime_id,hash,input.id,input.revision,bytes,filename,binding])
        if (!updated.rows[0]) return fail(409,'stale')
        id = updated.rows[0].id
      } else {
        if (!input.downloadable && previewType(filename) === undefined) return fail(400,'download-required')
        const token = `dsha_${randomBytes(32).toString('base64url')}`
        const created = await db.query<{id:string}>(
          `INSERT INTO harness.artifact_shares(organization_id,publisher_id,runtime_id,source_hash,token_hash,filename,
            content,audience,recipient_id,passcode_hash,downloadable,expires_at,follow_source)
           SELECT $1,$2,$3,$4,$5,$6,$7,$8,u.id,$10,$11,now()+make_interval(secs=>$12),$13
           FROM (SELECT 1) one LEFT JOIN harness.users u ON u.organization_id=$1 AND u.public_id=$9
           WHERE $9::bigint IS NULL OR u.id IS NOT NULL RETURNING id`,
          [org,space.user_id,space.runtime_id,hash,digest(token),filename,bytes,input.audience,input.recipientId,passcode,
            input.downloadable,input.ttlSeconds,binding])
        if (!created.rows[0]) return fail(404,'recipient')
        id = created.rows[0].id
        path = `/a/${token}`
      }
      const result = await db.query<{revision:number;expiresAt:Date}>(
        'SELECT revision,expires_at AS "expiresAt" FROM harness.available_artifacts WHERE id=$1',[id])
      if (!result.rows[0]) return fail(403,'disabled')
      return { id,path,action:input.action,following:input.follow,...result.rows[0] }
    })
  }

  /** Determine the login screen without exposing filenames or access codes.
   * @param token - Untrusted link credential.
   * @returns Whether registration or internal sign-in is required for a live link.
   */
  async audience(token: string): Promise<'guest' | 'internal' | undefined> {
    const row = (await this.context.pool.query<{audience:string}>(
      'SELECT audience FROM harness.available_artifacts WHERE organization_id=$1 AND token_hash=$2',
      [this.context.organizationId,digest(token)])).rows[0]
    return row && (row.audience === 'guest' ? 'guest' : 'internal')
  }

  /** Authorize each public view and download, including a fresh check after passcode verification.
   * @param token - Untrusted link credential.
   * @param actor - Link-only or internal login, verified again before release.
   * @param code - Code from a POST form, never the URL.
   * @param download - Request for original bytes.
   * @param watch - Opaque state of an already authorized page. Checks never return content or count as visits.
   * @returns A change signal, challenge, denial, or the authorized revision. Download-only landing pages omit file bytes.
   */
  async open(token: string, actor: LinkIdentity, code: string | null, download: boolean, watch?: string) {
    const args = [this.context.organizationId,digest(token),actor.account,actor.kind,actor.sessionId,actor.userId]
    const permitted = `coalesce((SELECT allow_downloads FROM harness.session_share_policies WHERE organization_id=$1),true)`
    const admission = `FROM harness.artifact_shares a JOIN harness.available_artifacts v ON v.id=a.id
      WHERE a.organization_id=$1 AND a.token_hash=$2 AND EXISTS (SELECT 1 FROM harness.link_identities i
        WHERE i.organization_id=a.organization_id AND i.kind=$4 AND i.session_id=$5 AND i.user_id=$6
          AND i.account IS NOT DISTINCT FROM $3::bigint) AND
       (a.audience='guest' OR (a.audience='user' AND EXISTS (SELECT 1 FROM harness.users u WHERE u.id=a.recipient_id AND u.public_id=$3))
       OR (a.audience='members' AND EXISTS (SELECT 1 FROM harness.artifact_spaces v WHERE v.runtime_id=a.runtime_id AND v.account=$3)))`
    const db = this.context.pool
    type State = { revision:number; downloadable:boolean; following:boolean; issue:string|null }
    const fingerprint = (id: string, value: State) => digest(JSON.stringify([id,actor.sessionId,value.revision,
      value.downloadable,value.following,value.issue])).toString('hex')
    const grant = (await db.query<State & { id:string; filename:string; passcode_hash:string|null }>(
      `SELECT a.id,a.filename,a.passcode_hash,(a.downloadable AND ${permitted}) AS downloadable,
        a.revision,a.follow_source IS NOT NULL AS following,a.sync_issue AS issue ${admission}`,args)).rows[0]
    if (!grant) {
      return 'unavailable'
    }
    const previewable = previewType(grant.filename) !== undefined
    const requiresDownload = download || !previewable
    if (requiresDownload && !grant.downloadable) return 'unavailable'
    if (watch !== undefined) return watch === fingerprint(grant.id,grant) ? 'unchanged' : 'changed'
    if (grant.passcode_hash !== null) {
      if (code === null) return 'passcode'
      const reserved = await db.query(`UPDATE harness.artifact_shares SET
        failures=CASE WHEN retry_at<=now() THEN 1 ELSE failures+1 END,
        retry_at=CASE WHEN retry_at IS NULL OR retry_at<=now() THEN now()+$2*interval '1 millisecond' ELSE retry_at END
        WHERE id=$1 AND (failures<$3 OR retry_at<=now())`,[grant.id,PASSCODE_LOCK_WINDOW_MS,MAX_PASSCODE_FAILURES])
      if (!reserved.rowCount) return 'locked'
      if (code.length > MAX_PASSCODE_LENGTH || !await argon2.verify(grant.passcode_hash,code)) return 'incorrect'
    }
    const result = await db.query<State & {filename:string;content:Buffer|null;expires_at:Date;scope:string}>(
      `WITH admitted AS (SELECT a.id AS target_id,v.scope ${admission}),
       opened AS (UPDATE harness.artifact_shares SET access_count=access_count+1,failures=0,retry_at=NULL
        FROM admitted WHERE id=admitted.target_id AND content IS NOT NULL AND revoked_at IS NULL
          AND filename=$9 AND (NOT $8 OR (downloadable AND ${permitted}))
        RETURNING id,admitted.scope,filename,CASE WHEN $10::boolean THEN content ELSE NULL END AS content,revision,(downloadable AND ${permitted}) AS downloadable,expires_at,follow_source IS NOT NULL AS following,sync_issue AS issue),
       recorded AS (INSERT INTO harness.link_visits(organization_id,viewer_kind,viewer_id,share_id,action,revision)
         SELECT $1,$4,$6,id,$7,revision FROM opened)
       SELECT scope,filename,content,revision,downloadable,expires_at,following,issue FROM opened`,[...args,download ? 'download' : 'view',requiresDownload,grant.filename,download || previewable])
    const page = result.rows[0]
    return page ? { ...page,watch:fingerprint(grant.id,page) } : 'unavailable'
  }
}
