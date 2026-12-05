import { createHash, randomBytes } from 'node:crypto'
import type { GatewayConfig } from '../config.ts'
import type { LoginDenied, LoginResult, StreamSessionQualification, UserRow, VerifiedPassword } from '../auth.ts'
import { verifyLoginPassword } from '../password.ts'
import { LoginAdmission } from '../login-admission.ts'
import { LOGIN_LOCK_WINDOW_MS, LOGIN_SOURCE_THRESHOLD, LOGIN_SOURCE_USERNAME_THRESHOLD, loginSource, type LoginSource } from '../login-source.ts'
import { transaction, type Queryable } from './database.ts'
import { publicNumber, type PostgresRuntimeContext } from './runtime-context.ts'

/** Matches attempts in source bucket `$3` (a CIDR), or attempts without an address when `$3` is null. */
const SAME_SOURCE = '(source_ip <<= $3::inet OR ($3::inet IS NULL AND source_ip IS NULL))'
const LOCKED = `EXISTS (SELECT 1 FROM harness.login_attempts
    WHERE organization_id=$1 AND username=$2 AND ${SAME_SOURCE}
      AND occurred_at > statement_timestamp()-($4::double precision * interval '1 millisecond') AND succeeded=false
    OFFSET ${String(LOGIN_SOURCE_USERNAME_THRESHOLD - 1)})
  OR ($5::boolean AND EXISTS (SELECT 1 FROM harness.login_attempts
    WHERE organization_id=$1 AND source_ip <<= $3::inet
      AND occurred_at > statement_timestamp()-($4::double precision * interval '1 millisecond') AND succeeded=false
    OFFSET ${String(LOGIN_SOURCE_THRESHOLD - 1)}))`

interface PostgresAuthUser {
  public_id: string
  username: string
  display_name: string
  role: 'admin' | 'member'
  status: 'active' | 'disabled'
  membership_status: 'active' | 'disabled'
  home_path: string
  must_change_password: boolean
  auto_review_eligible: boolean
  password_hash: string
  deleted_at: Date | null
}

/** The preflight result also represents anonymous and locked requests. */
type LoginSnapshot = { locked: boolean } & (PostgresAuthUser | { public_id: null })
type LockoutParameters = [organization: string, username: string, bucket: string | null, windowMs: number, distinguishable: boolean]

/** Login identity including the internal database key required by sessions. */
interface PostgresAuthIdentity extends PostgresAuthUser {
  id: string
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token).digest()
}

/** Use one advisory-lock bucket for case-insensitive PostgreSQL usernames. */
function loginKey(username: string): string {
  return username.toLowerCase()
}

function userRow(row: Omit<PostgresAuthUser, 'password_hash'>): UserRow {
  return {
    id: publicNumber(row.public_id, 'user'),
    username: row.username,
    displayName: row.display_name,
    role: row.role === 'admin' ? 'admin' : 'user',
    status: row.status === 'active' && row.membership_status === 'active' ? 'active' : 'disabled',
    homePath: row.home_path,
    mustChangePassword: row.must_change_password,
    autoReviewEligible: row.auto_review_eligible,
  }
}

/** PostgreSQL-backed authentication and sliding sessions for one organization. */
export class PostgresAuthService {
  private readonly loginTails = new Map<string, Promise<unknown>>()
  private readonly loginAdmission: LoginAdmission

  constructor(
    private readonly context: PostgresRuntimeContext,
    private readonly cfg: GatewayConfig,
  ) {
    this.loginAdmission = new LoginAdmission(cfg.loginAdmission)
  }

  private serializeLogin<T>(canonicalUsername: string, operation: () => Promise<T>): Promise<T> {
    const key = `${this.context.organizationId}\u0000${canonicalUsername}`
    const previous = this.loginTails.get(key) ?? Promise.resolve()
    const current = previous.then(operation, operation)
    const tail = current.then(() => undefined, () => undefined)
    this.loginTails.set(key, tail)
    void tail.then(() => {
      if (this.loginTails.get(key) === tail) this.loginTails.delete(key)
    })
    return current
  }

  private async loginSnapshot(client: Queryable, parameters: LockoutParameters): Promise<LoginSnapshot> {
    const result = await client.query<LoginSnapshot>(`SELECT admission.locked, credential.*
      FROM (SELECT ${LOCKED} AS locked) admission
      LEFT JOIN LATERAL (SELECT u.public_id::text,u.username::text,
        u.display_name,u.status,u.deleted_at,u.home_path,m.role,m.status membership_status,
        c.must_change_password,c.password_hash,u.auto_review_eligible
        FROM harness.users u
        JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id
        JOIN harness.password_credentials c ON c.user_id=u.id
        WHERE u.organization_id=$1 AND u.username=$2
          AND (SELECT status FROM harness.organizations WHERE id=$1)='active') credential ON NOT admission.locked`, parameters)
    return result.rows[0]!
  }

  private async lockLogin(client: Queryable, canonicalUsername: string, source: LoginSource): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`gateway-login:${this.context.organizationId}:${canonicalUsername}`])
    // All login attempts take the username lock before the source lock.
    if (source.distinguishable) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`gateway-login-source:${this.context.organizationId}:${source.bucket}`])
    }
  }

  async login(username: string, password: string, ip: string, userAgent: string): Promise<LoginResult> {
    return this.authenticate(username, password, ip, async (client, current, address) => {
      const token = randomBytes(32).toString('base64url')
      await client.query(`WITH issued AS MATERIALIZED (SELECT clock_timestamp() at)
        INSERT INTO harness.auth_sessions(
        organization_id,user_id,token_hash,created_at,expires_at,absolute_expires_at,last_seen_at,source_ip,user_agent
        ) SELECT $1,$2,$3,at,at+($4::double precision * interval '1 millisecond'),
          at+($5::double precision * interval '1 millisecond'),at,$6,$7 FROM issued`,
      [this.context.organizationId, current.id, tokenHash(token), this.cfg.sessionTtlMs, this.cfg.sessionAbsoluteTtlMs, address, userAgent])
      return { token, user: userRow(current) }
    })
  }

  /** @param username - signed-in account. @param password - current password. @param ip - trusted login source.
   * @returns accepted credential or the ordinary login rejection, without opening a session.
   */
  async confirmPassword(username: string, password: string, ip: string): Promise<VerifiedPassword | LoginDenied> {
    return this.authenticate(username, password, ip, (_client, current) => ({
      userId: publicNumber(current.public_id, 'user'), hash: current.password_hash,
    }))
  }

  private async authenticate<T>(username: string, password: string, ip: string,
    accept: (client: Queryable, current: PostgresAuthIdentity, address: string | null) => T | Promise<T>,
  ): Promise<T | LoginDenied> {
    return this.loginAdmission.run(async () => {
      // citext uses database locale folding for equivalent usernames.
      const canonical = await this.context.pool.query<{ username: string }>('SELECT lower($1::text) username', [username])
      const canonicalUsername = canonical.rows[0]!.username
      const source = loginSource(ip)
      return this.serializeLogin(canonicalUsername, () => this.loginAdmitted(canonicalUsername, username, password, source, accept))
    })
  }

  private async loginAdmitted<T>(canonicalUsername: string, username: string, password: string, source: LoginSource,
    accept: (client: Queryable, current: PostgresAuthIdentity, address: string | null) => T | Promise<T>,
  ): Promise<T | Exclude<LoginDenied, 'busy'>> {
    const parameters: LockoutParameters = [this.context.organizationId, username, source.bucket, LOGIN_LOCK_WINDOW_MS, source.distinguishable]
    let snapshot = await this.loginSnapshot(this.context.pool, parameters)
    if (snapshot.locked) {
      // A lock observed before admission can expire while a previous attempt commits.
      snapshot = await transaction(this.context.pool, async client => {
        await this.lockLogin(client, canonicalUsername, source)
        return this.loginSnapshot(client, parameters)
      })
      if (snapshot.locked) return 'locked'
    }
    const row = snapshot.public_id === null ? undefined : snapshot
    const hash = row?.status === 'active' && row.membership_status === 'active' && row.deleted_at === null
      ? row.password_hash : undefined
    const accepted = await verifyLoginPassword(hash, password)
    const address = source.address
    return transaction(this.context.pool, async (client) => {
      await this.lockLogin(client, canonicalUsername, source)
      // Lock the identity rows before touching login_attempts: a user
      // mutation holds FOR UPDATE on u,m and then deletes attempts, so
      // taking attempt-row locks first here would let a two-table cycle form.
      const user = row === undefined ? { rows: [] as PostgresAuthIdentity[] }
        : await client.query<PostgresAuthIdentity>(
        `SELECT u.id::text AS id,u.public_id::text,u.username::text,u.display_name,u.status,u.deleted_at,u.home_path,
          m.role,m.status membership_status,c.must_change_password,c.password_hash,u.auto_review_eligible
         FROM harness.users u
         JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id
         JOIN harness.password_credentials c ON c.user_id=u.id
         WHERE u.organization_id=$1 AND u.public_id=$2
           AND (SELECT status FROM harness.organizations WHERE id=$1)='active'
         FOR SHARE OF u,m,c`,
        [this.context.organizationId, row.public_id],
      )
      const current = user.rows[0]
      await client.query(`DELETE FROM harness.login_attempts
        WHERE organization_id=$1 AND occurred_at <= clock_timestamp()-($2::double precision * interval '1 millisecond')`,
      [this.context.organizationId, LOGIN_LOCK_WINDOW_MS])
      const lockout = await client.query<{ locked: boolean }>(`SELECT ${LOCKED} AS locked`, parameters)
      if (lockout.rows[0]!.locked) return 'locked' as const
      if (!accepted || row === undefined) {
        await client.query(`INSERT INTO harness.login_attempts(
          organization_id,username,source_ip,occurred_at,succeeded
        ) VALUES($1,$2,$3,clock_timestamp(),false)`,
        [this.context.organizationId, username, address])
        return 'invalid' as const
      }
      await client.query(`DELETE FROM harness.login_attempts
        WHERE organization_id=$1 AND username=$2 AND ${SAME_SOURCE} AND succeeded=false`,
      [this.context.organizationId, username, source.bucket])
      // The identity was re-read under the transaction lock above. Password
      // verification happened before the lock; a concurrent role, display
      // name, membership, or credential change must not be reflected by the
      // token returned from this login attempt.
      if (current === undefined || current.status !== 'active' || current.membership_status !== 'active'
        || current.deleted_at !== null || current.password_hash !== row.password_hash) {
        await client.query(`INSERT INTO harness.login_attempts(
          organization_id,username,source_ip,occurred_at,succeeded
        ) VALUES($1,$2,$3,clock_timestamp(),false)`,
        [this.context.organizationId, username, address])
        return 'invalid' as const
      }
      return accept(client, current, address)
    })
  }

  async validate(token: string): Promise<UserRow | null> { return this.validateSession(token, false) }

  /** Recheck the browser account and this computer grant from the same post-renewal authorization snapshot.
   * @param token - current browser session. @returns the active account or null after expiry, revocation, or loss of computer use.
   */
  validateOnComputer(token: string): Promise<UserRow | null> { return this.validateSession(token, true) }

  private async validateSession(token: string, requireComputer: boolean): Promise<UserRow | null> {
    const hash = tokenHash(token)
    await this.context.pool.query(`WITH locked AS MATERIALIZED (
        SELECT id,expires_at,absolute_expires_at FROM harness.auth_sessions
        WHERE organization_id=$1 AND token_hash=$2 AND revoked_at IS NULL
          AND expires_at > clock_timestamp() AND absolute_expires_at > clock_timestamp()
          AND (last_seen_at <= clock_timestamp() - ($4::double precision * interval '1 millisecond')
            OR expires_at > absolute_expires_at)
        FOR UPDATE
      ) UPDATE harness.auth_sessions s
        SET last_seen_at=clock_timestamp(),
          expires_at=LEAST(clock_timestamp()+($3::double precision * interval '1 millisecond'),s.absolute_expires_at)
        FROM harness.users u
        JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id
        JOIN harness.password_credentials c ON c.user_id=u.id
        CROSS JOIN locked
        WHERE s.organization_id=$1 AND s.id=locked.id AND s.user_id=u.id AND u.organization_id=s.organization_id
          AND s.revoked_at IS NULL AND locked.expires_at > clock_timestamp() AND locked.absolute_expires_at > clock_timestamp()
          AND u.status='active' AND u.deleted_at IS NULL AND m.status='active'
          AND (SELECT status FROM harness.organizations WHERE id=$1)='active'`,
      [this.context.organizationId, hash, this.cfg.sessionTtlMs, Math.min(this.cfg.sessionRenewIntervalMs, this.cfg.sessionTtlMs / 2)])
    // Authority comes from a fresh snapshot after renewal releases the session lock.
    const result = await this.context.pool.query<PostgresAuthUser>(`SELECT
        u.public_id::text,u.username::text,u.display_name,u.status,u.deleted_at,u.home_path,
        m.role,m.status membership_status,c.must_change_password,u.auto_review_eligible
      FROM harness.auth_sessions s
      JOIN harness.users u ON u.id=s.user_id AND u.organization_id=s.organization_id
      JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id
      JOIN harness.password_credentials c ON c.user_id=u.id
      WHERE s.organization_id=$1 AND s.token_hash=$2 AND s.revoked_at IS NULL
        AND s.expires_at > clock_timestamp() AND s.absolute_expires_at > clock_timestamp()
        AND u.status='active' AND u.deleted_at IS NULL AND m.status='active'
        AND (SELECT status FROM harness.organizations WHERE id=$1)='active'
        AND (NOT $3::boolean OR harness.computer_use_allowed($1,u.id,$4) AND harness.entry_node_visible($1,$4,$4))`,
    [this.context.organizationId, hash, requireComputer, this.context.nodeId])
    const row = result.rows[0]
    return row === undefined ? null : userRow(row)
  }

  /**
   * Read current login eligibility without locking, touching or extending the session.
   * @param token - original login token retained by an active event socket.
   * @returns the active user and existing earliest login deadline, or null when ineligible.
   */
  async qualifyForStream(token: string): Promise<StreamSessionQualification | null> {
    return this.readStreamQualification(token, this.context.pool, false)
  }

  /**
   * Qualify an existing event socket against the current login and its owning computer.
   * @param token - the socket's original login token.
   * @param control - reserved PostgreSQL connection source for stream renewal.
   * @returns current account authority and the existing login deadline.
   */
  async qualifyForStreamOnComputer(token: string, control: Queryable): Promise<StreamSessionQualification | null> {
    return this.readStreamQualification(token, control, true)
  }

  private async readStreamQualification(token: string, queryable: Queryable, requireComputer: boolean): Promise<StreamSessionQualification | null> {
    const result = await queryable.query<Omit<PostgresAuthUser, 'password_hash'> & { expires_at: Date; absolute_expires_at: Date }>(
      `SELECT s.expires_at,s.absolute_expires_at,u.public_id::text,u.username::text,
        u.display_name,u.status,u.deleted_at,u.home_path,m.role,m.status membership_status,
        c.must_change_password,u.auto_review_eligible
       FROM harness.auth_sessions s
       JOIN harness.users u ON u.id=s.user_id AND u.organization_id=s.organization_id
       JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id
       JOIN harness.password_credentials c ON c.user_id=u.id
       WHERE s.organization_id=$1 AND s.token_hash=$2 AND s.revoked_at IS NULL
         AND s.expires_at>now() AND s.absolute_expires_at>now()
         AND EXISTS (SELECT 1 FROM harness.organizations o WHERE o.id=$1 AND o.status='active')
         AND (NOT $3::boolean OR harness.computer_use_allowed($1,u.id,$4) AND harness.entry_node_visible($1,$4,$4))`,
      [this.context.organizationId, tokenHash(token), requireComputer, this.context.nodeId],
    )
    const row = result.rows[0]
    if (row === undefined || row.status !== 'active' || row.membership_status !== 'active'
      || row.deleted_at !== null || row.must_change_password) return null
    return { user: userRow(row), expiresAt: Math.min(row.expires_at.getTime(), row.absolute_expires_at.getTime()) }
  }

  async revoke(token: string): Promise<void> {
    // A due session renewal takes FOR UPDATE on this row;
    // a logout racing that renewal must outlast the brief lock instead of
    // surfacing lock_not_available (55P03) as a 500.
    let lastError: unknown
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await this.context.pool.query(`UPDATE harness.auth_sessions
          SET revoked_at=now(),revoked_reason='logout'
          WHERE organization_id=$1 AND token_hash=$2 AND revoked_at IS NULL`,
        [this.context.organizationId, tokenHash(token)])
        return
      } catch (error) {
        if (error === null || typeof error !== 'object' || !('code' in error)
          || String(error.code) !== '55P03' || attempt === 3) throw error
        lastError = error
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
      }
    }
    throw lastError
  }
}
