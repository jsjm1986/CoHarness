/** Registered link visitors. These credentials are never accepted by the workbench or Admin login. */
import { createHash, randomBytes } from 'node:crypto'
import type { GatewayConfig } from './config.ts'
import { LoginAdmission } from './login-admission.ts'
import { LOGIN_LOCK_WINDOW_MS, LOGIN_SOURCE_THRESHOLD, LOGIN_SOURCE_USERNAME_THRESHOLD, loginSource } from './login-source.ts'
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, verifyLoginPassword } from './password.ts'
import { transaction, type Queryable } from './postgres/database.ts'
import type { PostgresRuntimeContext } from './postgres/runtime-context.ts'

export const EXTERNAL_COOKIE = 'hgw_external'
export interface LinkIdentity {
  kind: 'internal' | 'external'
  sessionId: string
  username: string
  userId: string
  account: number | null
  expiresAt: Date
}
const digest = (token: string): Buffer => createHash('sha256').update(token).digest()

/** Registered external accounts and the shared audit directory for both kinds of links. */
export class ExternalUsers {
  private readonly admission: LoginAdmission
  constructor(private readonly context: PostgresRuntimeContext, private readonly cfg: Pick<GatewayConfig,'sessionTtlMs'|'loginAdmission'>) {
    this.admission = new LoginAdmission(cfg.loginAdmission)
  }

  /** Require a live session. An active internal account always takes precedence.
   * @param internal - Validated ordinary login token, if available.
   * @param external - Separate link-only credential.
   * @returns A verified identity or no access.
   */
  async resolve(internal?: string, external?: string): Promise<LinkIdentity | undefined> {
    const token = internal ?? external
    if (!token) return undefined
    return (await this.context.pool.query<LinkIdentity>(
      `SELECT kind,session_id AS "sessionId",user_id AS "userId",username,account::int,expires_at AS "expiresAt"
       FROM harness.link_identities WHERE organization_id=$1 AND token_hash=$2 AND kind=$3`,
      [this.context.organizationId,digest(token),internal ? 'internal' : 'external'])).rows[0]
  }

  /** Register or authenticate from a live guest link. Attempts are budgeted separately from member login.
   * @param form - Submitted credentials and explicit registration/login intent.
   * @param ip - Client address resolved through the configured trusted proxies.
   * @returns A fresh link-only cookie value or a localized error key.
   */
  async signIn(form: URLSearchParams, ip: string) {
    const name = form.get('username')?.trim().normalize('NFKC') ?? ''
    const password = form.get('password') ?? ''
    const intent = form.get('identity')
    if (intent !== 'register' && intent !== 'login') return 'invalid'
    const register = intent === 'register'
    if (!/^[\p{L}\p{N}_.-]{2,40}$/u.test(name) || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) return 'invalid'
    const { bucket,distinguishable } = loginSource(ip)
    const org = this.context.organizationId
    const db = this.context.pool
    return this.admission.run(async () => {
      const allowed = await transaction(db, async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[org,bucket ?? ''])
        await client.query(`DELETE FROM harness.external_attempts WHERE organization_id=$1
          AND occurred_at<=now()-$2*interval '1 millisecond'`,[org,LOGIN_LOCK_WINDOW_MS])
        const attempt = await client.query(`INSERT INTO harness.external_attempts(organization_id,bucket,username)
          SELECT $1,$2,lower($3) FROM harness.external_attempts WHERE organization_id=$1 AND bucket=$2
          HAVING count(*) FILTER(WHERE username=lower($3))<$4 AND (NOT $5 OR count(*)<$6)`,
          [org,bucket ?? '',name,LOGIN_SOURCE_USERNAME_THRESHOLD,distinguishable,LOGIN_SOURCE_THRESHOLD])
        return attempt.rowCount === 1
      })
      if (!allowed) return 'busy' as const
      let userId: string
      if (register) {
        const created = (await db.query<{id:string}>(`INSERT INTO harness.external_users(organization_id,username,password_hash)
          VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`,[org,name,await hashPassword(password)])).rows[0]
        if (!created) return 'taken' as const
        userId = created.id
      } else {
        const user = (await db.query<{id:string;password_hash:string}>(`SELECT id,password_hash FROM harness.external_users
          WHERE organization_id=$1 AND lower(username)=lower($2) AND disabled_at IS NULL`,[org,name])).rows[0]
        if (!await verifyLoginPassword(user?.password_hash,password) || !user) return 'denied' as const
        userId = user.id
      }
      const token = randomBytes(32).toString('base64url')
      const granted = await transaction(db, async client => {
        if (!(await client.query('SELECT 1 FROM harness.external_users WHERE id=$1 AND disabled_at IS NULL FOR UPDATE',[userId])).rowCount) return false
        if (!register) {
          await client.query(`DELETE FROM harness.external_attempts WHERE organization_id=$1 AND bucket=$2 AND username=lower($3)`,
            [org, bucket ?? '', name])
        }
        await client.query(`INSERT INTO harness.external_sessions(user_id,token_hash,expires_at)
          VALUES ($1,$2,now()+$3*interval '1 millisecond')`,[userId,digest(token),this.cfg.sessionTtlMs])
        return true
      })
      return granted ? { token,userId,register } : 'denied' as const
    })
  }

  /** Discard expired logins and attempts without removing accounts or activity. */
  async purgeExpired(): Promise<void> {
    await this.context.pool.query(`WITH expired AS (
        DELETE FROM harness.external_sessions s USING harness.external_users u
        WHERE u.id=s.user_id AND u.organization_id=$1 AND s.expires_at<=now())
      DELETE FROM harness.external_attempts WHERE organization_id=$1 AND occurred_at<=now()-$2*interval '1 millisecond'`,
      [this.context.organizationId, LOGIN_LOCK_WINDOW_MS])
  }

  private async withdraw(db: Queryable, userId?: string, token?: string) {
    await db.query(`WITH removed AS (
      DELETE FROM harness.external_sessions s USING harness.external_users u
      WHERE s.user_id=u.id AND u.organization_id=$1 AND (u.id=$2 OR s.token_hash=$3) RETURNING s.id)
      UPDATE harness.session_share_guests SET revoked_at=now(),viewer_disabled=($2::uuid IS NOT NULL) WHERE organization_id=$1 AND viewer_kind='external'
      AND viewer_session IN (SELECT id FROM removed) AND revoked_at IS NULL`,
      [this.context.organizationId,userId,token ? digest(token) : null])
  }

  /** End just this browser's external login and its guest streams.
   * @param token - Current external cookie.
   */
  async logout(token: string): Promise<void> {
    await this.withdraw(this.context.pool,undefined,token)
  }

  /** Disable or re-enable a visitor. Re-enabling requires a new sign-in.
   * @param id - External id in this organization.
   * @param enabled - Whether new logins are allowed.
   * @returns Whether the external account exists.
   */
  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    return transaction(this.context.pool,async db => {
      const result = await db.query(`UPDATE harness.external_users SET disabled_at=CASE WHEN $3 THEN NULL ELSE now() END
        WHERE organization_id=$1 AND id=$2`,[this.context.organizationId,id,enabled])
      if (result.rowCount && !enabled) await this.withdraw(db,id)
      return result.rowCount === 1
    })
  }

  /** Retrieve recent accounts and visits without credentials, source paths or file contents.
   * @param viewer - Optional account filter.
   * @param before - Older visit page cursor.
   * @param search - External username filter.
   * @returns Directory and the latest matching activity.
   */
  async directory(viewer: string | null, before: string | null, search: string) {
    const org = this.context.organizationId
    const users = await this.context.pool.query(
      `SELECT u.id,u.username,u.created_at AS "createdAt",u.disabled_at AS "disabledAt",
        count(v.id)::int AS visits,max(v.occurred_at) AS "lastVisit"
       FROM harness.external_users u LEFT JOIN harness.link_visits v ON v.organization_id=u.organization_id AND v.viewer_id=u.id
       WHERE u.organization_id=$1 AND strpos(lower(u.username),lower($2))>0 GROUP BY u.id ORDER BY u.created_at DESC LIMIT 100`,[org,search])
    const visits = await this.context.pool.query(
      `SELECT v.id::text,v.occurred_at AS "occurredAt",v.action,v.revision,v.viewer_kind AS kind,
        coalesce(e.username,u.username::text) AS username,coalesce(a.filename,s.session_title,s.label) AS title,
        v.share_id AS "shareId",p.username::text AS publisher
       FROM harness.link_visits v
       LEFT JOIN harness.external_users e ON e.id=v.viewer_id AND v.viewer_kind='external'
       LEFT JOIN harness.users u ON u.id=v.viewer_id AND v.viewer_kind='internal'
       LEFT JOIN harness.artifact_shares a ON a.id=v.share_id AND v.action<>'session'
       LEFT JOIN harness.session_shares s ON s.id=v.share_id AND v.action='session'
       LEFT JOIN harness.users p ON p.id=coalesce(a.publisher_id,s.sharer_user_id)
       WHERE v.organization_id=$1 AND ($2::uuid IS NULL OR v.viewer_id=$2) AND ($3::bigint IS NULL OR v.id<$3)
       ORDER BY v.id DESC LIMIT 101`,[org,viewer,before])
    return { users: users.rows,visits: visits.rows.slice(0,100),more: visits.rows.length>100 }
  }
}
