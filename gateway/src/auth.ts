import type { RuntimeNodeId } from './runtime-catalog.ts'
import { createHash, randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { GatewayConfig } from './config.ts'
import { verifyLoginPassword } from './password.ts'
import { LOGIN_LOCK_WINDOW_MS, LOGIN_SOURCE_THRESHOLD, LOGIN_SOURCE_USERNAME_THRESHOLD, loginSource, type LoginSource } from './login-source.ts'
import { LoginAdmission } from './login-admission.ts'

export interface UserRow {
  id: number
  username: string
  displayName: string
  role: 'admin' | 'user'
  status: 'active' | 'disabled'
  homePath: string
  /** Computer that owns the selected local account home; absent when no local home exists. */
  homeNodeId?: RuntimeNodeId
  mustChangePassword: boolean
  /** Administrator-granted eligibility; never selects a Session permission preset. */
  autoReviewEligible: boolean
}

/** Existing login eligibility without renewing its idle or absolute deadline. */
export interface StreamSessionQualification {
  user: UserRow
  expiresAt: number
}

/** Result of a browser login attempt, including temporary process capacity exhaustion. */
export type LoginResult = { token: string; user: UserRow } | LoginDenied

/** Failure outcomes shared by sign-in and password confirmation. */
export type LoginDenied = 'invalid' | 'locked' | 'busy'

/** In-process proof of the exact credential accepted by password confirmation. */
export interface VerifiedPassword {
  userId: number
  hash: string
}

interface DbUser {
  id: number
  username: string
  password_hash: string
  display_name: string
  role: 'admin' | 'user'
  status: 'active' | 'disabled'
  home_path: string
  must_change_password: number
  auto_review_eligible: number
  deleted_at: number | null
}

export function toUserRow(row: DbUser): UserRow {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    homePath: row.home_path,
    mustChangePassword: row.must_change_password === 1,
    autoReviewEligible: row.auto_review_eligible === 1,
  }
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Case variants share the queue. SQLite still looks up each username with its original case. */
function loginKey(username: string): string {
  return username.toLowerCase()
}

export class AuthService {
  private readonly loginTails = new Map<string, Promise<unknown>>()
  private readonly loginAdmission: LoginAdmission

  constructor(private readonly db: Database.Database, private readonly cfg: GatewayConfig) {
    this.loginAdmission = new LoginAdmission(cfg.loginAdmission)
  }

  private serializeLogin<T>(username: string, operation: () => Promise<T>): Promise<T> {
    const key = loginKey(username)
    const previous = this.loginTails.get(key) ?? Promise.resolve()
    const current = previous.then(operation, operation)
    const tail = current.then(() => undefined, () => undefined)
    this.loginTails.set(key, tail)
    void tail.then(() => {
      if (this.loginTails.get(key) === tail) this.loginTails.delete(key)
    })
    return current
  }

  private loginLocked(username: string, source: LoginSource, now: number): boolean {
    const bucket = source.bucket ?? ''
    const threshold = now - LOGIN_LOCK_WINDOW_MS
    const failures = this.db.prepare(
      `SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND ip = ? AND ts > ?`,
    ).get(username, bucket, threshold) as { n: number }
    if (failures.n >= LOGIN_SOURCE_USERNAME_THRESHOLD) return true
    if (!source.distinguishable) return false
    const sourceFailures = this.db.prepare(
      `SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND ts > ?`,
    ).get(bucket, threshold) as { n: number }
    return sourceFailures.n >= LOGIN_SOURCE_THRESHOLD
  }

  async login(username: string, password: string, ip: string, userAgent: string): Promise<LoginResult> {
    return this.authenticate(username, password, ip, (current, now) => {
      const token = randomBytes(32).toString('base64url')
      this.db.prepare(
        `INSERT INTO auth_sessions(user_id, token_hash, created_at, expires_at, absolute_expires_at, last_seen_at, ip, user_agent)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(current.id, tokenHash(token), now, now + this.cfg.sessionTtlMs, now + this.cfg.sessionAbsoluteTtlMs, now, ip, userAgent)
      return { token, user: toUserRow(current) }
    })
  }

  /** @param username - signed-in account. @param password - current password. @param ip - trusted login source.
   * @returns accepted credential or the ordinary login rejection, without opening a session.
   */
  async confirmPassword(username: string, password: string, ip: string): Promise<VerifiedPassword | LoginDenied> {
    return this.authenticate(username, password, ip, current => ({ userId: current.id, hash: current.password_hash }))
  }

  private async authenticate<T>(username: string, password: string, ip: string, accept: (current: DbUser, now: number) => T): Promise<T | LoginDenied> {
    return this.loginAdmission.run(() => this.serializeLogin(username, async () => {
      const source = loginSource(ip)
      const bucket = source.bucket ?? ''
      if (this.loginLocked(username, source, Date.now())) return 'locked' as const
      const row = this.db.prepare(`SELECT * FROM users WHERE username = ?`).get(username) as DbUser | undefined
      const hash = row?.status === 'active' && row.deleted_at === null ? row.password_hash : undefined
      const passwordOk = await verifyLoginPassword(hash, password)
      // Failures lock one username only for the source that produced them, so
      // an anonymous client cannot lock the account for its real owner.
      return this.db.transaction(() => {
        const now = Date.now()
        this.db.prepare(`DELETE FROM login_attempts WHERE ts <= ?`).run(now - LOGIN_LOCK_WINDOW_MS)
        if (this.loginLocked(username, source, now)) return 'locked' as const

        // Password hashing is asynchronous, so the row checked before the
        // await may have been disabled or replaced in the meantime. Re-read
        // the authoritative row before creating a session.
        const current = this.db.prepare(`SELECT * FROM users WHERE username = ?`).get(username) as DbUser | undefined
        const accepted = passwordOk && row !== undefined && current !== undefined
          && current.id === row.id && current.password_hash === row.password_hash
          && current.status === 'active' && current.deleted_at === null
        if (!accepted || current === undefined) {
          this.db.prepare(`INSERT INTO login_attempts(username, ip, ts) VALUES(?, ?, ?)`).run(username, bucket, now)
          return 'invalid' as const
        }

        this.db.prepare(`DELETE FROM login_attempts WHERE username = ? AND ip = ?`).run(username, bucket)
        return accept(current, now)
      })()
    }))
  }

  validate(token: string): UserRow | null {
    return this.db.transaction(() => {
      const now = Date.now()
      const session = this.db.prepare(`SELECT * FROM auth_sessions WHERE token_hash = ?`).get(tokenHash(token)) as
        { id: number; user_id: number; expires_at: number; absolute_expires_at: number; last_seen_at: number } | undefined
      if (session === undefined || session.expires_at <= now || session.absolute_expires_at <= now) return null
      const user = this.db.prepare(`SELECT * FROM users WHERE id = ?`).get(session.user_id) as DbUser | undefined
      if (user === undefined || user.status !== 'active' || user.deleted_at !== null) return null
      const interval = Math.min(this.cfg.sessionRenewIntervalMs, this.cfg.sessionTtlMs / 2)
      if (session.last_seen_at <= now - interval || session.expires_at > session.absolute_expires_at) {
        this.db.prepare(`UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?`)
          .run(now, Math.min(now + this.cfg.sessionTtlMs, session.absolute_expires_at), session.id)
      }
      return toUserRow(user)
    })()
  }

  /**
   * Read a live login without updating activity or extending its lifetime.
   * @param token - original login token retained by an active event socket.
   * @returns the active user and existing earliest login deadline, or null when ineligible.
   */
  qualifyForStream(token: string): StreamSessionQualification | null {
    const now = Date.now()
    const session = this.db.prepare(`SELECT user_id,expires_at,absolute_expires_at FROM auth_sessions WHERE token_hash = ?`)
      .get(tokenHash(token)) as { user_id: number; expires_at: number; absolute_expires_at: number } | undefined
    if (session === undefined || session.expires_at <= now || session.absolute_expires_at <= now) return null
    const user = this.db.prepare(`SELECT * FROM users WHERE id = ?`).get(session.user_id) as DbUser | undefined
    if (user === undefined || user.status !== 'active' || user.deleted_at !== null || user.must_change_password === 1) return null
    return { user: toUserRow(user), expiresAt: Math.min(session.expires_at, session.absolute_expires_at) }
  }

  revoke(token: string): void {
    this.db.prepare(`DELETE FROM auth_sessions WHERE token_hash = ?`).run(tokenHash(token))
  }
}
