/** The entry Gateway records each file delivery once, including shared-session recipients. */
import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PostgresRuntimeContext } from './postgres/runtime-context.ts'

const key = 'x-dsh-private-file-read'
const secret = randomBytes(32).toString('base64url')
/** Same-process document copies and publication reads never deliver bytes to the browser. */
export const privateFileRead = { [key]: secret }

interface Viewer { kind: 'internal' | 'external'; id: string; username: string }
/** One request's authorized attachment. Keep file bytes and the bearer out of the completion listener. */
export interface ArtifactReceipt {
  delivered?: { filename: string; revision: number; scope: string }
}

interface Transfer {
  source: 'browser' | 'workspace' | 'document' | 'session' | 'artifact'
  resource: string
  node?: string | null
  runtime?: string | null
  scope?: string | null
  session?: string | null
  artifact?: Buffer
}

function attachment(req: IncomingMessage, address: URL): Transfer | undefined {
  const internal = req.headers[key] === secret
  delete req.headers[key]
  if (internal || (req.method !== 'GET' && req.method !== 'HEAD')) return
  const q = address.searchParams
  const session = q.getAll('sessionId').at(-1)
  const target = { node: q.get('dshNode'), runtime: q.get('dshRuntime'), scope: q.get('dshTarget'), session }
  switch (address.pathname) {
    case '/api/session.export':
      return { ...target, source: 'session', resource: (session ?? 'session') + '.zip' }
    case '/api/workspaceFiles.download':
      return { ...target, source: 'workspace', resource: q.getAll('path').at(-1) ?? '' }
    case '/api/documents/content':
    case '/api/documents/scope/content':
      if (q.get('inline') === '1' && q.getAll('inline').length === 1) return
      return { ...target, source: 'document', scope: q.get('scope') ?? target.scope, resource: q.get('id') ?? '' }
    default: {
      const archive = /^\/admin\/api\/archives\/records\/([^/]+)\/export$/u.exec(address.pathname)
      if (archive) return { source: 'session', node: target.node, scope: 'admin', resource: archive[1] + '.json' }
      const review = /^\/admin\/api\/deployment\/project-content-migrations\/([1-9][0-9]*)\/retirement$/u.exec(address.pathname)
      if (review && q.get('download') === '1') {
        return { source: 'document', node: target.node, scope: 'admin', resource: 'project-' + review[1] + '-retirement.json' }
      }
      return
    }
  }
}

const field = (s?: string | null) => s?.replaceAll('\0','').slice(0,512)

/** Admit each ledger write against current maintenance state. An open response holds no writer. */
export class FileDownloads {
  constructor(
    private readonly context: PostgresRuntimeContext,
    private readonly admitWriter: <T>(operation: () => Promise<T>) => Promise<T>,
  ) {}

  /** Check a managed attachment, a browser export, or a request for the original shared file.
   * @param req - Incoming request at the entry node.
   * @param res - Response carrying the authorized stream.
   * @param url - Parsed address. Tokens and query strings are never logged.
   * @param actor - Authenticated user or collaboration recipient.
   * @param ip - Client address from the Gateway's trusted proxy rules.
   * @param options - Server-resolved share, bearer or browser export metadata.
   * @returns Whether this request may proceed to its normal file authorization.
   */
  async admit(req: IncomingMessage, res: ServerResponse, url: URL, actor: Viewer, ip: string,
    options: { share?: string; artifact?: string; browser?: string; receipt?: ArtifactReceipt } = {}): Promise<boolean> {
    const item: Transfer | undefined = options.artifact !== undefined
      ? { source: 'artifact', resource: '', artifact: createHash('sha256').update(options.artifact).digest() }
      : options.browser !== undefined ? { source: 'browser', resource: options.browser } : attachment(req, url)
    if (!item) return true
    const db = this.context.pool
    const org = this.context.organizationId
    const row = (await this.admitWriter(() => db.query<{ id: string; status: string }>(
      `WITH policy AS (SELECT coalesce((SELECT allow_downloads FROM harness.session_share_policies
         WHERE organization_id=$1),true) AS allowed)
       INSERT INTO harness.file_downloads(organization_id,viewer_kind,viewer_id,username,source,resource,
          node_id,runtime_id,scope,session_id,share_id,client_ip,revision,status,http_status,finished_at)
       SELECT $1,$2,$3,$4,$5,coalesce(a.filename,$6),coalesce(e.node_id::text,$7),coalesce(a.runtime_id::text,$8),
         $9,$10,coalesce(a.id,$11::uuid),$12,a.revision,CASE WHEN allowed THEN 'started' ELSE 'denied' END,
         CASE WHEN NOT allowed THEN 403 END,CASE WHEN NOT allowed THEN now() END
       FROM policy LEFT JOIN harness.artifact_shares a ON a.organization_id=$1 AND a.token_hash=$13
       LEFT JOIN harness.runtime_environments e ON e.id=a.runtime_id
       WHERE NOT allowed OR NOT $14 RETURNING id::text,status`,
      [org, actor.kind, actor.id, actor.username, item.source, field(item.resource), field(item.node), field(item.runtime),
        field(item.scope), field(item.session), options.share, ip, item.artifact, req.method === 'HEAD']))).rows[0]
    if (!row) return true
    res.setHeader('cache-control', 'private, no-store')
    if (row.status === 'denied') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end('{"error":"download-disabled"}')
      return false
    }
    const receipt = options.receipt
    const finish = (): void => {
      const http = res.headersSent ? res.statusCode : null
      const delivery = item.source === 'artifact' && res.writableFinished && http === 200 ? receipt?.delivered : undefined
      const status = !res.writableFinished ? 'interrupted'
        : http === 401 || http === 403 ? 'denied'
        : http === null || http < 200 || http >= 300 ? 'failed'
        : item.source === 'artifact' && !delivery ? 'failed'
        : item.source === 'browser' ? 'authorized' : 'sent'
      void this.admitWriter(() => db.query(`UPDATE harness.file_downloads SET status=$3,http_status=$4,finished_at=clock_timestamp(),
          revision=coalesce($5,revision),resource=coalesce($6,resource),scope=coalesce($7,scope)
        WHERE organization_id=$1 AND id=$2`, [org,row.id,status,http,delivery?.revision,delivery?.filename,delivery?.scope]))
        .catch(error => { console.error('[gateway] download completion not recorded', row.id, error) })
    }
    if (res.destroyed || res.writableFinished) finish()
    else res.once('close', finish)
    return true
  }

  /** Page through download attempts newest first. Filters never alter the organization scope.
   * @param query - Search text, optional status, time range and older-record cursor.
   * @returns A bounded batch with opaque links and no file contents.
   */
  async list(query: URLSearchParams) {
    const { rows } = await this.context.pool.query(
      `SELECT d.id::text,d.requested_at AS "requestedAt",d.finished_at AS "finishedAt",d.viewer_kind AS kind,
         d.viewer_id AS "viewerId",d.username,d.source,d.resource,d.node_id AS "nodeId",d.runtime_id AS "runtimeId",
         d.scope,d.session_id AS "sessionId",d.share_id AS "shareId",d.revision,d.client_ip AS ip,
         CASE WHEN d.source='artifact' AND d.revision IS NOT NULL THEN
           CASE WHEN d.status='sent' AND d.scope IS NOT NULL THEN 'sent' ELSE 'requested' END
         END AS "revisionAt",d.status,d.http_status AS "httpStatus"
       FROM harness.file_downloads d WHERE d.organization_id=$1 AND ($2::bigint IS NULL OR d.id<$2)
         AND ($3::text IS NULL OR d.status=$3) AND ($4::timestamptz IS NULL OR d.requested_at>=$4)
         AND ($5::timestamptz IS NULL OR d.requested_at<$5)
         AND ($6='' OR strpos(lower(concat_ws(' ',d.id,d.username,d.resource,d.viewer_id,d.share_id,d.runtime_id,
           d.session_id,d.client_ip,d.scope,d.node_id)),lower($6))>0)
       ORDER BY d.id DESC LIMIT 101`, [this.context.organizationId,query.get('before'),query.get('status'),
        query.get('from'),query.get('until'),field(query.get('q')) ?? ''])
    return { items: rows.slice(0,100), more: rows.length>100 }
  }
}
