import { RuntimeCapacity, RuntimeCapacityError, type RuntimeCapacityLease, type RuntimeCapacitySnapshot } from './runtime-capacity.ts'
import { operationPhase, timeOperation } from './operation-timing.ts'
import type { GatewayResourceOwner, NodeResourceBudget } from './node-resource-budget.ts'
import type { GatewayModelBudget } from './gateway-model-budget.ts'
import type { RuntimeId, RuntimeNodeId } from './runtime-catalog.ts'
import { personalRuntimeLayout, type PersonalRuntimeStorage } from './runtime-layout.ts'
import { prepareRuntimeProfileDirectory } from './user-data.ts'
import { personalRuntimeSystemUser } from './user-name.ts'
import { prepareProjectRuntimeData } from './project-runtime-data.ts'
import { LinuxRuntimeDirectory, removeLinuxRuntimeEntry, replaceLinuxRuntimeFile } from './linux-runtime-directory.ts'
import type { Branded } from '@deepseek-ai/dsh-brand'
import { CollaborationDeniedError } from './collaboration.ts'
import { requireSqliteAdministrator } from './administrator-authority.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { connect } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { RuntimeLaunchProgress, RuntimeLaunchTiming, type RuntimeLaunchFailure } from './runtime-launch-timing.ts'
import type { PluginDesiredState, PostgresPluginState } from './plugin-state.ts'
import type { PluginSelectionId, PluginStartGuard, PendingSelection } from './plugin-start-guard.ts'
import { LocalRuntimeOwnerEvidenceMissingError, LocalRuntimeRebootRequiredError } from './local-runtime-control.ts'
import type { RuntimeStartIntent, RuntimeTarget } from './runtime-instance-types.ts'
import type { UserRow } from './auth.ts'
import type { GatewayConfig } from './config.ts'
import type { ProjectKind, ProjectOrigin } from './projects.ts'
import {
  LocalLauncher,
  RuntimeLaunchCleanupError,
  type InstanceProc,
  type Launcher,
  type RuntimePolicyIdentity,
  type RuntimeRecoveryPolicy,
} from './launcher.ts'
import type { RuntimeDrain, RuntimeDrainEntry, RuntimeDrainReport, RuntimeShutdownOutcome } from './runtime-shutdown.ts'
import {
  RUNTIME_READINESS_NONCE_HEADER,
  RUNTIME_READINESS_PATH,
  RUNTIME_READINESS_REQUEST_HEADER,
  runtimeReadinessRequestProof,
  runtimeReadinessResponseProof,
  runtimeIdleResponseProof,
  sameRuntimeReadinessProof,
} from './runtime-readiness.ts'
import { assertProjectImportPathAllowed } from './project-directories.ts'
import { readResponseJson } from './response-budget.ts'
import {
  ADMIN_GUARD_PATCH_FILENAME,
  computeLaunchStamps,
  policyPatchText,
  type LaunchStampSet,
  type LaunchVariant,
} from './launch-stamp.ts'

const POLL_INTERVAL_MS = 150
const READINESS_POLL_SCHEDULE_MS = [25, 50, 75, 100, POLL_INTERVAL_MS] as const
const STOP_GRACE_MS = 5000
/** Bound on a single loopback probe; an unanswered port stays conservative-occupied. */
const PORT_PROBE_TIMEOUT_MS = 1000
/** Allocation retries when a freshly assigned port is itself foreign-occupied. */
const PORT_REASSIGN_ATTEMPTS = 3
const STOP_ALL_CONCURRENCY = 8
const MANAGED_CREDENTIALS_FILENAME = '.credentials.yaml'
/**
 * Profile every managed runtime instance boots (`dsh web` in `dshCommand`).
 * Policy packages materialize inside this profile's own `node_modules`: the
 * runtime profile resolver scans profile-local directories before the shared
 * `profiles/node_modules` fallback position, which a runtime-mode generation
 * intentionally never reads.
 */
export const INSTANCE_PROFILE = 'web'

interface InstanceOwner extends PersonalRuntimeStorage {
  kind: 'user' | 'project'
  id: number
  username: string
  homePath: string
  dshHome?: string
  name?: string
  /** Reserved project category for project owners. */
  projectKind?: 'standard' | 'steward'
  /** Stored creation source; user-managed directories retain their dedicated root policy. */
  projectOrigin?: ProjectOrigin
}

/**
 * Recheck a persisted project directory before launch or document access.
 * @param cfg - local deployment directory and launcher policy.
 * @param path - stored project directory.
 * @param origin - stored creation source; omitted legacy callers use administrator policy.
 * @param kind - persisted project category, used for the reserved Steward workspace.
 * @returns the validated canonical directory.
 */
export function validateProjectRuntimePath(cfg: GatewayConfig, path: string, origin: ProjectOrigin = 'admin', kind?: ProjectKind): string {
  let canonical: string
  try {
    canonical = realpathSync(path)
    if (!statSync(canonical).isDirectory()) throw new Error('project-runtime-path-not-directory')
  } catch (error) {
    if (error instanceof Error && error.message === 'project-runtime-path-not-directory') throw error
    throw new Error('project-runtime-path-unavailable', { cause: error })
  }
  // Project rows are stored canonically. A replaced final component must not
  // silently redirect the next runtime to another tree. The host's `/var`
  // alias may itself resolve to `/private/var`, so raw path spellings cannot
  // be compared here; the canonical path is checked against policy below.
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error('project-runtime-path-changed')
  } catch (error) {
    if (error instanceof Error && error.message === 'project-runtime-path-changed') throw error
    throw new Error('project-runtime-path-unavailable', { cause: error })
  }
  // Local development projects may intentionally live inside the checkout
  // (the local launcher has no mount namespace). Systemd launches must repeat
  // the full reserved/root policy immediately before constructing BindPaths.
  if (cfg.launcher === 'systemd') {
    assertProjectImportPathAllowed(cfg, canonical, { allowUserProjectsRoot: origin === 'user', assignedSteward: kind === 'steward' })
  }
  return canonical
}

export type { RuntimeStartIntent, RuntimeTarget } from './runtime-instance-types.ts'
export type RuntimeTargetInput = RuntimeTarget | number

/** Personal launch facts retain account identity separately from the selected Runtime. */
export type PersonalRuntime = UserRow & PersonalRuntimeStorage & {dshHome?:string}

/** Existing account/project launch facts with optional exact Runtime addressing. */
export type RuntimeSubject = PersonalRuntime | ProjectRuntime

/** Ready endpoint and exact identity; legacy local repositories omit the RuntimeId. */
export interface RuntimeEndpoint {
  port: number
  generation: number
  runtimeId?: RuntimeId
}

/** One durable assignment read; an endpoint still requires supervision and activity admission. */
export interface RuntimeInstanceSnapshot {
  /** Reserved project retained for administrative inspection only. */
  steward?: true
  target: RuntimeTarget
  state: string
  port: number
  generation: number
  /** Stamp `beginStart` recorded for the live generation; null marks a pre-stamp legacy row. */
  launchStamp: string | null
  /** Wall time `beginStart` wrote for this generation in Unix epoch milliseconds; 0 when unrecorded. */
  startedAt: number
}

/**
 * Preserve the selected Runtime when resolving its business owner.
 * @param subject - current account or project launch facts.
 * @returns owner coordinates and the exact identity when supplied.
 */
export function runtimeTargetOf(subject: RuntimeSubject): RuntimeTarget {
  return { kind: 'username' in subject ? 'user' : 'project', id: subject.id,
    ...(subject.runtimeId === undefined ? {} : { runtimeId: subject.runtimeId }) }
}

/** Current personal account facts that determine process identity and launch privileges. */
export type PersonalRuntimePolicy = Pick<UserRow, 'id' | 'username' | 'homePath' | 'role' | 'status'> & PersonalRuntimeStorage & {dshHome?:string}

/** Server-generated identity of one process-owned destructive operation. */
export type RuntimeStopOperationId = Branded<'RuntimeStopOperationId'>

/** Assignment captured atomically with a durable destructive-operation registration. */
export interface RuntimeStopLease {
  readonly runtimeId: RuntimeId
  /** Present for PostgreSQL operations retained by a kernel-owned Gateway generation. */
  readonly operationId?: RuntimeStopOperationId
  readonly generation: number
  readonly wasStopped: boolean
}

/** Project facts required to launch its shared runtime. */
export interface ProjectRuntime {
  kind: 'project'
  id: number
  name: string
  path: string
  /** Exact assigned environment; omission requires a unique local project assignment. */
  runtimeId?: RuntimeId
  /** Legacy metadata only. The repository's project kind excludes maintenance from managed starts. */
  steward?: boolean
}

/** Fully resolved launch facts passed to policy projection and launch drivers. */
export interface RuntimeLaunchContext extends RuntimePolicyIdentity {
  target: RuntimeTarget
  user?: PersonalRuntime
  project?: ProjectRuntime
}

/** Host facts embedded into each private runtime credential. */
export interface RuntimeSecurityConfig {
  principalPublicKey: string
  /** Derive the private reconnect challenge key for exactly one Runtime credential digest. */
  reconnectProbeKey?: (credentialHash: string) => string
  /** Computer owning managed launches. Legacy launchers can omit the computer identity. */
  nodeId?: RuntimeNodeId
}

/**
 * A new operation or WebSocket lease raced with a serialized runtime stop.
 * Execution callers must reacquire the runtime and retry with a fresh generation
 * rather than sending work to the stopped process. Browser asset requests refuse
 * the lost lease without starting or replacing a generation.
 */
export class RuntimeLeaseUnavailableError extends Error {
  readonly code = 'RUNTIME_LEASE_UNAVAILABLE'

  constructor(target: RuntimeTarget) {
    super(`runtime ${target.kind}:${String(target.id)} is not ready for a new lease`)
    this.name = 'RuntimeLeaseUnavailableError'
  }
}

/** Current start-eligibility row, optionally carrying instance coordinates fetched in the same query. */
export interface RuntimeStartEligibility {
  /** A reserved allocation cannot be started or attached as a managed chat. */
  steward?: true
  selection?: PendingSelection | 'held'
  stopReason: RuntimeStopReason | null
  port?: number
  state?: string
  generation?: number
  launchStamp?: string | null
}

/** Durable reason for a stopped runtime; a new runtime has no stop reason. */
export type RuntimeStopReason = 'manual' | 'idle' | 'shutdown' | 'failed' | 'access-change'

/** Uncertain startup after a managed selection. Cancellation and admission failures leave the selection pending. */
export type SelectionFailure = 'profile-changed' | 'readiness-timeout' | 'process-exited' | 'ignore'
/** Administrator stop or restart, or quiescence for data-changing work. */
export type RuntimeStopPurpose = 'control' | 'restart' | 'destructive' | 'content-publication'
/** One deduplicated start with separate bounded admission and readiness results. */
export interface RuntimeStartRequest {
  /** Resolves after bounded queue acceptance, immediate capacity reservation or warm reuse. */
  readonly admission: Promise<void>
  /** Resolves after readiness or qualified warm reuse; cold starts retain deadline and cancellation through publication. */
  readonly completion: Promise<RuntimeEndpoint>
}

/** Opaque receipt for one accepted preparation; never authorizes another start. */
export type RuntimePreparationId = Branded<'RuntimePreparationId'>

/** A preparation either has a supervised endpoint or is still awaiting the accepted start. */
export type RuntimePreparation = { kind: 'ready'; endpoint: RuntimeEndpoint } | { kind: 'pending'; id: RuntimePreparationId }

interface PreparationReceipt {
  id: RuntimePreparationId
  request: RuntimeStartRequest
  result?: { ok: true; generation: number } | { ok: false; error: unknown }
}

/** Runtime admission cannot override an unavailable owner or a durable stop decision. */
export class RuntimeStartBlockedError extends Error {
  readonly code: 'INSTANCE_STOPPED' | 'INSTANCE_UNAVAILABLE'
  /**
   * @param reason - durable stop, plugin review, maintenance or unavailable assignment.
   * @param message - actionable recovery instructions when availability requires process reconciliation.
   * @param options - underlying failure retained for server diagnostics.
   */
  constructor(readonly reason: RuntimeStopReason | 'plugin-review' | 'maintenance' | 'stale-epoch' | 'unavailable' | null, message?: string, options?: ErrorOptions) {
    super(message ?? (reason === 'plugin-review'
      ? 'Plugin changes require review before startup. Ask an administrator to check this space’s plugins. / 启动已暂停，请联系管理员检查此空间的插件设置。'
      : reason === 'unavailable'
      ? 'Runtime start is unavailable. Check the owner status, membership and instance assignment.'
      : reason === 'maintenance' || reason === 'stale-epoch'
      ? 'Runtime start is unavailable during maintenance or after a database restore.'
      : 'The runtime requires an explicit start by an authorized user.'), options)
    this.name = 'RuntimeStartBlockedError'
    this.code = reason === 'plugin-review' || reason === 'maintenance' || reason === 'stale-epoch' || reason === 'unavailable' ? 'INSTANCE_UNAVAILABLE' : 'INSTANCE_STOPPED'
  }
}

function supervisionUnavailable(cause: unknown): RuntimeStartBlockedError {
  const message = cause instanceof LocalRuntimeRebootRequiredError || cause instanceof LocalRuntimeOwnerEvidenceMissingError
    ? cause.message : 'Runtime supervision is unavailable. Retry after its state is confirmed.'
  return new RuntimeStartBlockedError('unavailable', message, { cause })
}

/** Administrator control named a process generation that has already changed. */
export class RuntimeGenerationConflictError extends Error {
  readonly code = 'INSTANCE_GENERATION_CHANGED'
  constructor() { super('The Runtime generation changed. Read its current state before issuing another control operation.'); this.name = 'RuntimeGenerationConflictError' }
}

/** The exact Runtime assignment is absent from the node's catalog. */
export class RuntimeAssignmentMissingError extends Error {
  /** @param target - exact assignment and owner that were absent. */
  constructor(target: RuntimeTarget) {
    super(`no instance row for ${target.kind} ${String(target.id)}`)
    this.name = 'RuntimeAssignmentMissingError'
  }
}

/** Keep only known failure categories. Plugin and supervisor messages may contain credentials. */
function launchReason(error: unknown): string {
  if (error instanceof RuntimeCapacityError) return 'capacity-' + error.reason
  if (error instanceof RuntimeStartBlockedError) return error.reason ?? 'blocked'
  if (error instanceof RuntimeLaunchCleanupError) return 'cleanup-unconfirmed'
  if (error instanceof LocalRuntimeOwnerEvidenceMissingError) return 'owner-unconfirmed'
  if (error instanceof LocalRuntimeRebootRequiredError) return 'reboot-required'
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
  return code && ['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'EADDRINUSE', 'EMFILE', 'ENOMEM', 'ERR_MODULE_NOT_FOUND'].includes(code)
    ? code : 'unknown'
}

/** A destructive stop failed during supervision, stopped publication or accounting. */
export class RuntimeStopError extends Error {
  readonly code = 'INSTANCE_STOP_FAILED'
  /** @param cause - supervision, storage or accounting failure retained for operator diagnostics. */
  constructor(cause: unknown) {
    super('Runtime stop could not be completed. Check its state before retrying.', { cause })
    this.name = 'RuntimeStopError'
  }
}

/** Result returned only after the named generation's process range is fenced. */
export interface RuntimeStopReceipt {
  /** Generation stopped by this operation. */
  generation: number
  /** Evidence that the Host finished and verified its Session writes before exit. */
  shutdownOutcome: RuntimeShutdownOutcome
}

/** Per-target stop restrictions and optional node-drain observation. */
interface RuntimeTerminationOptions {
  expectedGeneration?: number | undefined
  holdStopping?: boolean
  stoppedBeforeAdmission?: number | undefined
  administratorUserId?: number | undefined
  idleCutoff?: number
  reconnect?: boolean
  drain?: {
    expired(): boolean
    terminated(outcome: RuntimeShutdownOutcome): void
  }
}

function targetOf(input: RuntimeTargetInput): RuntimeTarget {
  return typeof input === 'number' ? { kind: 'user', id: input } : input
}

/** Role axes a launch descriptor determines; the recorded stamp follows the same axes. */
const launchVariantOf = (runtime: Pick<RuntimeLaunchContext, 'kind' | 'user' | 'project'>): LaunchVariant => ({
  admin: runtime.user?.role === 'admin',
  kind: runtime.kind,
  steward: runtime.kind === 'project' && runtime.project?.steward === true,
})

function targetKey(input: RuntimeTargetInput): string {
  const target = targetOf(input)
  return `${target.kind}:${String(target.id)}${target.runtimeId === undefined ? '' : `:${target.runtimeId}`}`
}

function targetFromKey(key: string): RuntimeTarget {
  const [kind, rawId, runtimeId] = key.split(':')
  const id = Number(rawId)
  if ((kind !== 'user' && kind !== 'project') || !Number.isSafeInteger(id)) throw new Error(`invalid runtime process key ${key}`)
  return { kind, id, ...(runtimeId === undefined ? {} : { runtimeId: runtimeId as RuntimeId }) }
}

/** Keep leases from different runtime generations independent after a forced stop. */
function leaseKey(target: RuntimeTarget, generation: number | undefined): string {
  return generation === undefined ? targetKey(target) : `${targetKey(target)}@${String(generation)}`
}

/** Durable instance rows required by {@link InstanceManager}. */
export interface InstanceRepository {
  /** Check physical project storage before a new process can write its profile or consume a startup lease. */
  checkProjectStorage?(target:RuntimeTarget):Promise<void|(()=>Promise<void>)>

  /** Initialize missing assignments without treating startup as process termination. */
  initialize(): Promise<void>
  /**
   * Resolve one local assignment before process keys or mutations are selected.
   * @param target - exact identity or existing owner selector.
   * @returns current exact assignment; missing or ambiguous selectors refuse admission.
   * @remarks Omitted by legacy repositories whose owner uniquely identifies their sole local assignment.
   */
  resolveTarget?(target: RuntimeTarget): Promise<RuntimeTarget>
  /**
   * Read assignment, state, port and generation from one database snapshot without starting a process.
   * @param target - exact identity or an unambiguous local owner selector.
   * @returns the current row, or null when a legacy local owner has no assignment; ambiguous selectors fail.
   */
  snapshotOf(target: RuntimeTarget): Promise<RuntimeInstanceSnapshot | null>
  /** @returns existing processes assigned to this node, including incomplete starts and stops. */
  activeTargets(): Promise<RuntimeTarget[]>
  portOf(target: RuntimeTarget): Promise<number>
  stateOf(target: RuntimeTarget): Promise<string>
  stopReasonOf(target: RuntimeTarget): Promise<RuntimeStopReason | null>
  /**
   * @param target - exact runtime assignment to check without mutating it.
   * @returns current eligible owner/instance policy, or null when unavailable; beginStart rechecks it atomically.
   */
  startEligibility(target: RuntimeTarget): Promise<RuntimeStartEligibility | null>
  generationOf(target: RuntimeTarget): Promise<number>
  /**
   * @param target - runtime assignment.
   * @param generation - expected generation; a replacement refuses this read.
   * @returns its bearer digest, or null for a stopped or pre-credential legacy assignment.
   */
  credentialHashOf(target: RuntimeTarget, generation: number): Promise<string | null>
  /**
   * @param target - runtime assignment.
   * @param generation - expected generation; a replacement refuses this read.
   * @returns the stamp recorded for that generation, or null when none was minted.
   */
  launchStampOf(target: RuntimeTarget, generation: number): Promise<string | null>
  /**
   * @param target - runtime assignment.
   * @param generation - expected generation; a replacement refuses this read.
   * @returns host kernel boot UUID recorded when this generation started, or null when absent.
   */
  bootIdOf?(target: RuntimeTarget, generation: number): Promise<string | null>
  /** Record activity for this allocation, optionally restricted to its exact generation. */
  touch(target: RuntimeTarget, at: number, generation?: number): Promise<void>
  /**
   * Retain the assignment writer lock before freshly checking owner, node and ready-generation eligibility and committing activity.
   * Expected lock contention waits within the database statement timeout; no reference may be retained on failure.
   * @param target - exact assignment or an unambiguous local owner selector.
   * @param at - activity time in milliseconds.
   * @param generation - captured generation; omission accepts the current generation.
   * @returns whether admission committed; refusal leaves activity unchanged.
   */
  admitLease(target: RuntimeTarget, at: number, generation?: number): Promise<boolean>
  /**
   * Claim stop intent for an obsolete managed binding after its work has settled.
   * The process owner must verify idle work and release held references before making this claim.
   * @param target - exact assignment or an unambiguous local owner.
   * @param generation - captured process generation; a replacement refuses the claim.
   * @param administratorUserId - initiating administrator when supplied; omission permits trusted lifecycle cleanup.
   * @param retainRunning - preserve existing running intent and publish infrastructure failure for reconcile.
   * @returns whether the captured stale assignment committed stop intent; local and current connections remain unchanged.
   */
  markExpiredConnectionStopping(target: RuntimeTarget, generation: number, administratorUserId?: number, retainRunning?: boolean): Promise<boolean>
  /**
   * Check durable allocation admission after stop intent has fenced the generation.
   * @param target - local assignment under stop.
   * @param generation - the captured generation.
   * @returns true only when the generation is still stopping and never received allocation admission.
   */
  unallocatedStopping?(target: RuntimeTarget, generation: number): Promise<boolean>
  /**
   * Claim an eligible stopped assignment atomically; incomplete or ready assignments refuse another start.
   * @param target - runtime owner assigned to this node.
   * @param at - start time in milliseconds.
   * @param runtimeTokenHash - digest of the fresh generation's bearer.
   * @param intent - start policy; passive by default.
   * @param administratorUserId - initiating administrator retained through the claim; omission permits trusted lifecycle maintenance.
   * @param recordActivity - false requires a recoverable infrastructure stop and keeps `last_activity_at` unchanged during unattended warmup; true by default.
   * @param launchStamp - content-addressed launch identity recorded with the generation; omission stores NULL, fencing the row as a pre-stamp legacy.
   * @param bootId - host boot identity persisted with the generation, or null when the launcher provides no boot identity.
   * @param selectionId - candidate admitted before the capacity wait. Omission requires an unguarded assignment.
   * @returns the claimed generation.
   */
  beginStart(target: RuntimeTarget, at: number, runtimeTokenHash: Buffer, intent?: RuntimeStartIntent, administratorUserId?: number, recordActivity?: boolean, launchStamp?: string, bootId?: string | null, selectionId?: PluginSelectionId): Promise<number>
  /**
   * Bind an admitted allocation to the exact pending selection before creating a process.
   * @param target - assignment admitted to start.
   * @param generation - current startup generation.
   * @param selectionId - candidate from the generation claim.
   */
  markPluginAttempt?(target: RuntimeTarget, generation: number, selectionId: PluginSelectionId): Promise<void>
  /** Release the tested selection only after the readiness update returned within the launch budget.
   * @param target - claimed assignment.
   * @param generation - authenticated generation.
   * @param selectionId - candidate tested by that generation.
   */
  finishPluginAttempt?(target: RuntimeTarget, generation: number, selectionId: PluginSelectionId): Promise<void>
  /** Restore an unconfirmed attempt before terminating a process whose readiness receipt arrived late.
   * @param target - claimed assignment.
   * @param generation - generation whose receipt failed.
   * @param selection - candidate whose process was allocated.
   * @param failure - evidence to keep if another Gateway confirms the stop.
   */
  retainPluginAttempt?(target: RuntimeTarget, generation: number, selection: PendingSelection, failure?: SelectionFailure): Promise<void>
  markReady(target: RuntimeTarget, generation: number): Promise<void>
  idleTargets(cutoff: number): Promise<RuntimeTarget[]>
  /** Re-check one idle candidate without rescanning the whole instance table. */
  idleTarget(target: RuntimeTarget, cutoff: number): Promise<boolean>
  /**
   * Assignments on this node whose infrastructure stop or obsolete connection permits automatic recovery.
   * @param activityCutoff - earliest last-activity timestamp that still qualifies.
   * @returns desired-running targets stopped by shutdown or failure, recently used legacy stops, and ready assignments on an obsolete managed connection.
   */
  warmTargets?(activityCutoff: number): Promise<RuntimeTarget[]>
  /**
   * Move the assignment to a freshly allocated node-local port when its
   * assigned port is held by a process that ownership evidence cannot reclaim.
   * @param target - exact local assignment to re-address.
   * @returns the new port, or undefined when reassignment is unsupported and the occupied port must fail the start.
   */
  reassignPort?(target: RuntimeTarget): Promise<number | undefined>
  /**
   * @param target - assignment to stop.
   * @param generation - captured generation; never a replacement.
   * @param reason - durable stop reason, manual by default.
   * @param actorUserId - when supplied, require the current administrator and a deletable target in the same transaction; omission is trusted lifecycle maintenance.
   * @returns whether the captured generation still owns the assignment.
   */
  markStopping(target: RuntimeTarget, generation: number, reason?: RuntimeStopReason, actorUserId?: number): Promise<boolean>
  /**
   * Claim the exact idle generation while checking activity and outstanding resources atomically.
   * @param target - exact local assignment or an unambiguous legacy owner.
   * @param generation - generation whose Host confirmed idle readiness.
   * @param cutoff - latest activity timestamp eligible for automatic release.
   * @returns false while work, newer activity or another generation must be retained; omission disables automatic release.
   */
  markIdleStopping?(target: RuntimeTarget, generation: number, cutoff: number): Promise<boolean>
  /**
   * Authorize explicit lifecycle control without granting destructive data access.
   * @param administratorUserId - server-authenticated initiating administrator.
   * @returns completion after current organization/account/membership authority is confirmed.
   */
  authorizeAdministrator(administratorUserId: number): Promise<void>
  /**
   * Retain current administrator authority through stop intent; reserved projects remain controllable.
   * @param target - assignment on this node.
   * @param generation - captured generation; a replacement remains unchanged.
   * @param reason - durable stop reason.
   * @param administratorUserId - initiating administrator.
   * @returns whether the captured assignment accepted stop intent.
   */
  markControlStopping(target: RuntimeTarget, generation: number, reason: RuntimeStopReason, administratorUserId: number): Promise<boolean>
  /**
   * @param target - assignment whose full process range stopped.
   * @param generation - confirmed generation; never a replacement.
   * @param reason - optional reason overriding a non-manual stop.
   * @param failure - launch evidence for the admitted selection. Missing evidence during failed reconciliation requires review.
   * @param released - selection whose final acknowledgement arrived too late for this start.
   * @returns whether the generation was published stopped; a replacement remains unchanged.
   */
  markStopped(target: RuntimeTarget, generation: number, reason?: RuntimeStopReason, failure?: SelectionFailure,
    released?: PendingSelection): Promise<boolean>
  /**
   * Claim a distributed stop operation before cancelling starts; absent only for local test repositories.
   * @param target - current assignment on this node.
   * @param operationId - unique server-generated operation identifier.
   * @param owner - kernel-backed Gateway process generation retained until release.
   * @param actorUserId - authenticated administrator; omission permits trusted lifecycle maintenance.
   * @param expectedGeneration - optional reviewed generation, checked before reserving or changing the assignment.
   * @param purpose - process-only control retains administrator admission; destructive work also retains project mutation protection.
   * @returns the identity and generation protected until release or proved Gateway retirement.
   */
  acquireStopLease?(target: RuntimeTarget, operationId: RuntimeStopOperationId, owner: GatewayResourceOwner, actorUserId?: number, expectedGeneration?: number, purpose?: RuntimeStopPurpose): Promise<RuntimeStopLease>
  /**
   * Release only the exact operation, including after its live assignment was removed.
   * @param operationId - registration issued by acquireStopLease.
   * @param owner - the same retained process generation.
   * @returns completion after the durable operation is removed.
   */
  releaseStopLease?(operationId: RuntimeStopOperationId, owner: GatewayResourceOwner): Promise<void>
  /** Persist process quiescence after confirmed termination and before destructive work. */
  confirmStopLease?(operationId: RuntimeStopOperationId, owner: GatewayResourceOwner): Promise<void>
  owner(target: RuntimeTarget, purpose?:'supervisor-identity'): Promise<InstanceOwner | null>
  /** @param target - local project assignment. @returns its kind without reading node-local content metadata. */
  projectKindOf?(target: RuntimeTarget): Promise<ProjectKind | undefined>
  /** Enumerate this owner's local assignments for invalidation and configuration projection. */
  targetsForOwner?(target: RuntimeTarget): Promise<RuntimeTarget[]>
  /**
   * Resolve current launch privileges for an eligible account on this node.
   * @param id - personal account identifier.
   * @param administratorUserId - when supplied, retain this actor's current authority through the same owner-policy read.
   * @param runtimeId - when supplied, require that exact assignment; omission requires a unique local personal Runtime.
   * @returns current process identity and role, or null after account, membership, organization or assignment withdrawal.
   */
  personalPolicy(id: number, administratorUserId?: number, runtimeId?: RuntimeId): Promise<PersonalRuntimePolicy | null>
}

class SqliteInstanceRepository implements InstanceRepository {
  constructor(private readonly db: Database.Database) {}

  initialize(): Promise<void> { return Promise.resolve() }

  async activeTargets(): Promise<RuntimeTarget[]> {
    const rows = this.db.prepare("SELECT user_id FROM instances WHERE state IN ('ready','starting','stopping')").all() as Array<{ user_id: number }>
    return rows.map(row => ({ kind: 'user', id: row.user_id }))
  }

  private userId(target: RuntimeTarget): number {
    if (target.kind !== 'user') throw new Error('SQLite test repository has no project runtimes')
    return target.id
  }

  async portOf(target: RuntimeTarget): Promise<number> {
    const userId = this.userId(target)
    const row = this.db.prepare(`SELECT port FROM instances WHERE user_id = ?`).get(userId) as
      { port: number } | undefined
    if (row === undefined) throw new Error(`no instance row for user ${userId}`)
    return row.port
  }

  async snapshotOf(target: RuntimeTarget): Promise<RuntimeInstanceSnapshot | null> {
    const userId = this.userId(target)
    const row = this.db.prepare('SELECT state,port,launch_stamp,started_at FROM instances WHERE user_id=?').get(userId) as
      { state: string; port: number; launch_stamp: string | null; started_at: number | null } | undefined
    return row === undefined ? null : {
      target: { kind: 'user', id: userId }, state: row.state, port: row.port, generation: 1, launchStamp: row.launch_stamp,
      startedAt: row.started_at ?? 0,
    }
  }

  async stateOf(target: RuntimeTarget): Promise<string> {
    const userId = this.userId(target)
    const row = this.db.prepare(`SELECT state FROM instances WHERE user_id = ?`).get(userId) as
      { state: string } | undefined
    return row?.state ?? 'stopped'
  }

  async generationOf(target: RuntimeTarget): Promise<number> {
    this.userId(target)
    return 1
  }

  async credentialHashOf(target: RuntimeTarget, _generation: number): Promise<string | null> {
    this.userId(target)
    return null
  }

  async launchStampOf(target: RuntimeTarget, _generation: number): Promise<string | null> {
    const row = this.db.prepare('SELECT launch_stamp FROM instances WHERE user_id = ?').get(this.userId(target)) as
      { launch_stamp: string | null } | undefined
    return row?.launch_stamp ?? null
  }

  async bootIdOf(target: RuntimeTarget, _generation: number): Promise<string | null> {
    const row = this.db.prepare('SELECT boot_id FROM instances WHERE user_id = ?').get(this.userId(target)) as
      { boot_id: string | null } | undefined
    return row?.boot_id ?? null
  }

  async stopReasonOf(target: RuntimeTarget): Promise<RuntimeStopReason | null> {
    const row = this.db.prepare('SELECT stop_reason FROM instances WHERE user_id = ?').get(this.userId(target)) as
      { stop_reason: RuntimeStopReason | null } | undefined
    if (row === undefined) throw new Error(`no instance row for user ${target.id}`)
    return row.stop_reason
  }

  async touch(target: RuntimeTarget, at: number, generation?: number): Promise<void> {
    const userId = this.userId(target)
    this.db.prepare(`UPDATE instances SET last_activity_at = MAX(COALESCE(last_activity_at, 0), ?)
      WHERE user_id = ? AND (? IS NULL OR ? = 1)`).run(at, userId, generation ?? null, generation ?? null)
  }

  async admitLease(target: RuntimeTarget, at: number, generation?: number): Promise<boolean> {
    const userId = this.userId(target)
    return this.db.prepare(`UPDATE instances SET last_activity_at=?
      WHERE user_id=? AND state='ready' AND (? IS NULL OR ?=1)
        AND EXISTS(SELECT 1 FROM users WHERE id=? AND status='active' AND deleted_at IS NULL)`)
      .run(at, userId, generation ?? null, generation ?? null, userId).changes === 1
  }

  async markExpiredConnectionStopping(_target: RuntimeTarget, _generation: number, _administratorUserId?: number): Promise<boolean> {
    return false
  }

  async beginStart(target: RuntimeTarget, at: number, _runtimeTokenHash: Buffer, intent: RuntimeStartIntent = 'passive', administratorUserId?: number, recordActivity = true, launchStamp?: string, bootId?: string | null): Promise<number> {
    const userId = this.userId(target)
    const claim = () => {
      if (administratorUserId !== undefined) requireSqliteAdministrator(this.db, administratorUserId)
      return this.db.prepare(`UPDATE instances SET desired_state='running', state = 'starting', stop_reason = NULL, started_at = ?,
      last_activity_at = CASE WHEN ? THEN ? ELSE last_activity_at END, launch_stamp = ?, boot_id = ?
      WHERE user_id = ? AND state = 'stopped' AND (? = 'explicit' OR (stop_reason IS NOT 'manual' AND (? <> 'webhook' OR stop_reason = 'idle')))
        AND EXISTS(SELECT 1 FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL)`)
      .run(at, recordActivity ? 1 : 0, at, launchStamp ?? null, bootId ?? null, userId, intent, intent, userId)
    }
    const updated = administratorUserId === undefined ? claim() : this.db.transaction(claim).immediate()
    if (updated.changes !== 1) {
      const eligible = await this.startEligibility(target), reason = eligible?.stopReason
      const blockedIntent = intent !== 'explicit' && (reason === 'manual' || intent === 'webhook' && reason !== 'idle')
      throw new RuntimeStartBlockedError(eligible !== null && blockedIntent ? eligible.stopReason : 'unavailable')
    }
    return 1
  }

  async startEligibility(target: RuntimeTarget): Promise<{ stopReason: RuntimeStopReason | null } | null> {
    const row = this.db.prepare(`SELECT i.stop_reason FROM instances i JOIN users u ON u.id=i.user_id
      WHERE i.user_id=? AND u.status='active' AND u.deleted_at IS NULL`).get(this.userId(target)) as
      { stop_reason: RuntimeStopReason | null } | undefined
    return row === undefined ? null : { stopReason: row.stop_reason }
  }

  async markReady(target: RuntimeTarget, _generation: number): Promise<void> {
    const userId = this.userId(target)
    const updated = this.db.prepare(`UPDATE instances SET state = 'ready' WHERE user_id = ? AND state = 'starting' AND stop_reason IS NULL`).run(userId)
    if (updated.changes !== 1) throw new RuntimeStartBlockedError(await this.stopReasonOf(target))
  }

  async idleTargets(cutoff: number): Promise<RuntimeTarget[]> {
    const rows = this.db.prepare(
      `SELECT user_id FROM instances WHERE state = 'ready' AND last_activity_at < ?`,
    ).all(cutoff) as Array<{ user_id: number }>
    return rows.map(row => ({ kind: 'user' as const, id: row.user_id }))
  }

  async idleTarget(target: RuntimeTarget, cutoff: number): Promise<boolean> {
    const userId = this.userId(target)
    const row = this.db.prepare(
      `SELECT 1 AS present FROM instances WHERE user_id = ? AND state = 'ready' AND last_activity_at < ? LIMIT 1`,
    ).get(userId, cutoff) as { present: number } | undefined
    return row !== undefined
  }

  async warmTargets(activityCutoff: number): Promise<RuntimeTarget[]> {
    const rows = this.db.prepare(
      `SELECT user_id FROM instances WHERE state = 'stopped'
        AND stop_reason IN ('shutdown','failed') AND (desired_state='running' OR last_activity_at > ?) ORDER BY last_activity_at DESC`,
    ).all(activityCutoff) as Array<{ user_id: number }>
    return rows.map(row => ({ kind: 'user' as const, id: row.user_id }))
  }

  async reassignPort(target: RuntimeTarget): Promise<number | undefined> {
    const userId = this.userId(target)
    return this.db.transaction(() => {
      const high = (this.db.prepare(`SELECT MAX(port) AS high FROM instances`).get() as { high: number | null }).high
      const port = (high ?? 0) + 1
      const updated = this.db.prepare(`UPDATE instances SET port = ? WHERE user_id = ?`).run(port, userId)
      return updated.changes === 0 ? undefined : port
    })()
  }

  async markStopping(target: RuntimeTarget, generation: number, reason: RuntimeStopReason = 'manual', actorUserId?: number): Promise<boolean> {
    return this.db.transaction(() => {
      if (actorUserId !== undefined) requireSqliteAdministrator(this.db, actorUserId)
      if (generation !== 1) return false
      const userId = this.userId(target)
      return this.db.prepare(`UPDATE instances SET state = 'stopping',
        desired_state=CASE WHEN ? IN ('shutdown','failed') AND COALESCE(stop_reason,'') NOT IN ('manual','idle','access-change') THEN desired_state ELSE 'stopped' END,
        stop_reason=CASE WHEN stop_reason='manual' OR (? IN ('shutdown','failed') AND stop_reason IN ('idle','access-change')) THEN stop_reason ELSE ? END
        WHERE user_id = ?`).run(reason, reason, reason, userId).changes === 1
    }).immediate()
  }

  async markIdleStopping(target: RuntimeTarget, generation: number, cutoff: number): Promise<boolean> {
    if (generation !== 1) return false
    return this.db.transaction(() => this.db.prepare(`UPDATE instances SET state='stopping', desired_state='stopped',
      stop_reason=CASE WHEN stop_reason='manual' THEN 'manual' ELSE 'idle' END
      WHERE user_id=? AND state='ready' AND last_activity_at < ?`).run(this.userId(target), cutoff).changes === 1).immediate()
  }

  async authorizeAdministrator(administratorUserId: number): Promise<void> {
    this.db.transaction(() => requireSqliteAdministrator(this.db, administratorUserId)).immediate()
  }

  markControlStopping(target: RuntimeTarget, generation: number, reason: RuntimeStopReason, administratorUserId: number): Promise<boolean> {
    return this.markStopping(target, generation, reason, administratorUserId)
  }

  async markStopped(target: RuntimeTarget, generation: number, reason?: RuntimeStopReason): Promise<boolean> {
    if (generation !== 1) return false
    const userId = this.userId(target)
    return this.db.prepare(`UPDATE instances SET state = 'stopped', pid = NULL, boot_id = NULL,
      desired_state=CASE WHEN COALESCE(?,stop_reason) IN ('shutdown','failed') AND COALESCE(stop_reason,'') NOT IN ('manual','idle','access-change') THEN desired_state ELSE 'stopped' END,
      stop_reason=CASE WHEN stop_reason='manual' OR (? IN ('shutdown','failed') AND stop_reason IN ('idle','access-change')) THEN stop_reason ELSE COALESCE(?,stop_reason) END WHERE user_id = ?`)
      .run(reason ?? null, reason ?? null, reason ?? null, userId).changes === 1
  }

  async owner(target: RuntimeTarget): Promise<InstanceOwner | null> {
    const userId = this.userId(target)
    const row = this.db.prepare(`SELECT id, username, home_path FROM users WHERE id = ?`).get(userId) as
      | { id: number; username: string; home_path: string }
      | undefined
    return row === undefined ? null : { kind: 'user', id: row.id, username: row.username, homePath: row.home_path }
  }

  async personalPolicy(id: number, administratorUserId?: number): Promise<PersonalRuntimePolicy | null> {
    const read = () => {
      if (administratorUserId !== undefined) requireSqliteAdministrator(this.db, administratorUserId)
      const row = this.db.prepare(`SELECT u.id,u.username,u.home_path,u.role,u.status FROM users u
        JOIN instances i ON i.user_id=u.id WHERE u.id=? AND u.status='active' AND u.deleted_at IS NULL`).get(id) as
        { id: number; username: string; home_path: string; role: UserRow['role']; status: 'active' } | undefined
      return row === undefined ? null : { id: row.id, username: row.username, homePath: row.home_path, role: row.role, status: row.status }
    }
    return administratorUserId === undefined ? read() : this.db.transaction(read).immediate()
  }
}

export class InstanceManager {
  private readonly launcher: Launcher
  private readonly repository: InstanceRepository
  private readonly initialized: Promise<void>
  private readonly capacity: RuntimeCapacity
  private readonly residentLeases = new Map<string, RuntimeCapacityLease>()
  private readonly pendingStarts = new Map<string, RuntimeStartRequest>()
  private readonly preparations = new Map<string, PreparationReceipt>()
  private closedStartRequest: RuntimeStartRequest | undefined
  private shutdownDrain: RuntimeDrain | undefined
  private readonly startControllers = new Map<string, Set<AbortController>>()
  private readonly addressQueue = new Map<string, Promise<void>>()
  private readonly procs = new Map<string, InstanceProc>()
  private readonly procGenerations = new WeakMap<InstanceProc, number>()
  // An exit callback can finish a failed launch when the first termination or publication failed.
  private readonly unconfirmedSelections = new WeakMap<InstanceProc, { released: PendingSelection; failure?: SelectionFailure }>()
  private readonly procTokens = new WeakMap<InstanceProc, string>()
  private readonly wsRefs = new Map<string, number>()
  /** Aggregate WebSocket leases by runtime, independent of generation. */
  private readonly wsTotals = new Map<string, number>()
  /** Active HTTP/data-plane operations that must keep a runtime warm. */
  private readonly operationRefs = new Map<string, number>()
  /** Aggregate operation leases by runtime, independent of generation. */
  private readonly operationTotals = new Map<string, number>()
  /** Last durable activity touch timestamp per runtime generation for coalescing write bursts. */
  private readonly lastTouchAt = new Map<string, number>()
  /** Latest locally observed completion activity deferred by touch throttling, flushed before idle reaping. */
  private readonly pendingTouch = new Map<string, { at: number; generation: number }>()
  /** Per-runtime operation chain: serializes start vs stop so a reap cannot orphan a fresh spawn. */
  private readonly ops = new Map<string, Promise<unknown>>()
  /** Consecutive-failure backoff per target; a sustained ready observation clears the streak. */
  private readonly reconcileRecovery = new Map<string, { failures: number; retryAt: number; readySince?: number }>()
  private readonly launchFailures = new Map<string, RuntimeLaunchFailure>()
  /** Registered by the Gateway's trusted protection plugin. */
  startGuard?: Pick<PluginStartGuard, 'matches'> & Pick<PostgresPluginState, 'bindNodeProjection'>
  /** Gateway maintenance admission and writer accounting around the complete start operation. */
  startAdmission?: (operation: () => Promise<RuntimeEndpoint>) => Promise<RuntimeEndpoint>

  /**
   * Materialize directory grants and plugin policy before launch or stopped recovery inspection.
   * Recovery inspection leaves applied revisions unchanged because no process
   * has consumed the projection. A node-content launch binds its unapplied revision before writing files.
   */
  beforeStart?: (runtime: RuntimeLaunchContext, purpose: 'launch' | 'recovery-inspection',
    bindNodeProjection?: (projection: { revision: string; state: PluginDesiredState }) => Promise<void>) => void | Promise<void>
  /** Verify disaster recovery approval after ordinary policy projection and before allocating a process. */
  prepareRecovery?: (runtime: RuntimeLaunchContext) => Promise<RuntimeRecoveryPolicy | undefined>
  /** Refresh versioned policy projections before a ready runtime serves work. */
  beforeUse?: (subject: RuntimeSubject) => void | Promise<void>

  /** Verify retained local process ownership without provisioning, signalling or changing durable state; release only confirmed-stale in-memory capacity.
   * @param target - exact assigned Runtime; its caller retains the durable admission barrier while inspecting data.
   * @returns after all supervisor generations are confirmed quiescent; absent or uncertain evidence rejects.
   */
  async assertRuntimeQuiescent(target:RuntimeTarget):Promise<void>{
    await this.initialized
    const resolved=await this.address(target),key=targetKey(resolved)
    if(this.ops.has(key)||this.procs.has(key)||this.startControllers.has(key)
      ||(this.operationTotals.get(key)??0)>0||(this.wsTotals.get(key)??0)>0||!this.launcher.assertQuiescent)
      throw new RuntimeStartBlockedError('unavailable','Runtime quiescence is not confirmed.')
    await this.serialize(resolved,async()=>{
      const snapshot=await this.repository.snapshotOf(resolved)
      if(!snapshot)throw new RuntimeStartBlockedError('unavailable','Runtime assignment is unavailable.')
      let runtimeKey:string
      if(resolved.kind==='project')runtimeKey='project-'+String(resolved.id)
      else{
        const owner=await this.repository.owner(resolved,'supervisor-identity')
        if(!owner||owner.kind!=='user')throw new RuntimeStartBlockedError('unavailable')
        runtimeKey=personalRuntimeLayout(this.cfg,{...owner,runtimeId:resolved.runtimeId}).runtimeKey
      }
      await this.launcher.assertQuiescent!({kind:resolved.kind,ownerId:resolved.id,runtimeKey})
      const current=await this.repository.snapshotOf(resolved)
      if(!current||current.generation!==snapshot.generation||current.state!==snapshot.state)throw new RuntimeStartBlockedError('unavailable','Runtime generation changed during quiescence inspection.')
      this.releaseResident(key)
    })
  }

  /**
   * Materialize the managed profile for offline recovery inspection without starting or stopping a process.
   * @param target - exact recovered assignment; the caller retains the cross-process file lock and queued SQL start barrier after verifying the stopped state.
   * @returns after managed bundles and normal policy projections are ready for inspection.
   */
  async prepareRecoveryProfile(target: RuntimeTarget): Promise<void> {
    await this.initialized
    const resolved = await this.address(target)
    const key = targetKey(resolved)
    if (this.ops.has(key) || this.procs.has(key) || this.residentLeases.has(key)) {
      throw new RuntimeStartBlockedError('unavailable', 'Recovery profile preparation requires an idle stopped Runtime.')
    }
    await this.serialize(resolved, async () => {
      const snapshot = await this.repository.snapshotOf(resolved)
      if (snapshot?.state !== 'stopped') throw new RuntimeStartBlockedError('unavailable', 'Recovery profile preparation requires a stopped Runtime.')
      const subject = await this.warmSubject(resolved)
      if (subject === undefined) throw new RuntimeStartBlockedError('unavailable')
      const runtime = { ...await this.launchContext(subject), generation: snapshot.generation }
      if (runtime.kind === 'project' && this.cfg.launcher === 'systemd') {
        await prepareProjectRuntimeData(this.cfg, runtime.ownerId, runtime.systemUser, INSTANCE_PROFILE, AbortSignal.timeout(this.cfg.readinessTimeoutMs),runtime.dshHome)
      }
      this.prepareRuntimeProfile(runtime)
      await this.beforeStart?.(runtime, 'recovery-inspection')
    })
  }

  /** Stamps this build mints; computed once because the digest walks the code closure. */
  private launchStamps: LaunchStampSet | undefined

  constructor(
    source: Database.Database | InstanceRepository,
    private readonly cfg: GatewayConfig,
    launcher?: Launcher,
    private readonly security: RuntimeSecurityConfig = { principalPublicKey: '' },
    private readonly resources?: Pick<NodeResourceBudget, 'stopped' | 'registered' | 'admitRuntimeStart'>,
    private readonly processOwner?: Pick<GatewayModelBudget, 'withOwnership'>,
    assignments: 'initialize' | 'existing' = 'initialize',
  ) {
    this.repository = 'prepare' in source ? new SqliteInstanceRepository(source) : source
    this.launcher = launcher ?? new LocalLauncher(cfg)
    this.capacity = new RuntimeCapacity(cfg.runtimeCapacity)
    this.initialized = this.adoptProcesses(assignments)
  }

  // The serving Gateway owns missing assignments separately, after its first open heartbeat.
  private async adoptProcesses(assignments: 'initialize' | 'existing'): Promise<void> {
    if (assignments === 'initialize') await this.repository.initialize()
    for (const target of await this.repository.activeTargets()) {
      const key = targetKey(target)
      this.residentLeases.set(key, this.capacity.adopt(key))
    }
  }

  /** @returns node-local process admission counts; excludes AI, tool and child-process resource usage. */
  capacitySnapshot(): RuntimeCapacitySnapshot { return this.capacity.snapshot() }

  /**
   * @param target - exact local assignment.
   * @param generation - generation observed by the inventory read.
   * @returns the last failed launch for this generation while the Gateway retains it.
   */
  launchFailure(target: RuntimeTarget, generation: number): RuntimeLaunchFailure | undefined {
    const failure = this.launchFailures.get(targetKey(target))
    return failure?.generation === generation ? failure : undefined
  }

  private releaseResident(key: string): void {
    this.residentLeases.get(key)?.release()
    this.residentLeases.delete(key)
  }

  /**
   * @returns the stamp set minted on first use; a computation failure means
   * the launch inputs are unreadable and compatibility cannot be decided.
   */
  private stamps(): LaunchStampSet {
    return this.launchStamps ??= computeLaunchStamps(this.cfg, this.security.principalPublicKey, INSTANCE_PROFILE, this.security.nodeId)
  }

  /**
   * @param launchStamp - stamp a durable row recorded for its live generation.
   * @returns whether this build still mints that stamp; a null stamp is never compatible.
   */
  private stampCompatible(launchStamp: string | null): boolean {
    return launchStamp !== null && this.stamps().stamps.has(launchStamp)
  }

  private cancelStarts(target: RuntimeTargetInput): void {
    const resolved = targetOf(target), owner = `${resolved.kind}:${resolved.id}`
    for (const [key, controllers] of this.startControllers) {
      if (key !== owner && (resolved.runtimeId === undefined ? !key.startsWith(`${owner}:`) : key !== targetKey(resolved))) continue
      for (const controller of controllers) controller.abort()
    }
  }

  private async address(input: RuntimeTargetInput, cleanup = false): Promise<RuntimeTarget> {
    await this.initialized
    const target = targetOf(input)
    if (this.repository.resolveTarget === undefined) return { kind: target.kind, id: target.id }
    if (cleanup && target.runtimeId !== undefined) return target
    try { return await this.repository.resolveTarget(target) }
    catch (error) {
      if (!cleanup || !(error instanceof RuntimeStartBlockedError)) throw error
      const owner = `${target.kind}:${target.id}`
      const retained = [...new Set([...this.procs.keys(), ...this.residentLeases.keys()])]
        .filter(key => key === owner || key.startsWith(`${owner}:`))
      if (retained.length !== 1) throw error
      return targetFromKey(retained[0]!)
    }
  }

  private dispatch<T>(input: RuntimeTargetInput, operation: (target: RuntimeTarget) => Promise<T>, cleanup = false): Promise<T> {
    const target = targetOf(input), owner = `${target.kind}:${target.id}`
    const prior = this.addressQueue.get(owner) ?? Promise.resolve()
    // Release selection ordering once work enters its exact Runtime queue.
    const scheduled = prior.then(async () => ({ completion: operation(await this.address(target, cleanup)) }))
    const done = scheduled.then(() => undefined, () => undefined)
    this.addressQueue.set(owner, done)
    void done.then(() => { if (this.addressQueue.get(owner) === done) this.addressQueue.delete(owner) })
    return scheduled.then(({ completion }) => completion)
  }

  async portOf(target: RuntimeTargetInput): Promise<number> {
    await this.initialized
    return this.repository.portOf(targetOf(target))
  }

  /**
   * Resolve an existing selector without starting or probing a process.
   * @param target - exact Runtime identity or an unambiguous local owner.
   * @returns the assignment used by lifecycle and signed-operation callers.
   */
  resolveTarget(target: RuntimeTargetInput): Promise<RuntimeTarget> { return this.address(target) }

  /**
   * Find local assignments and retained lifecycle work for one account or project.
   * @param input - owner invalidated by a current organization policy change.
   * @returns exact Runtime identities; no process is contacted or started.
   */
  async targetsForOwner(input: RuntimeTargetInput): Promise<RuntimeTarget[]> {
    await this.initialized
    const target = targetOf(input)
    const assigned = this.repository.targetsForOwner === undefined
      ? await this.repository.owner(target) === null ? [] : [await this.address(target)]
      : await this.repository.targetsForOwner(target)
    const keys = new Set(assigned.map(targetKey))
    const prefix = `${target.kind}:${target.id}`
    for (const key of [...this.procs.keys(), ...this.residentLeases.keys(), ...this.startControllers.keys()]) {
      if (key === prefix || key.startsWith(`${prefix}:`)) keys.add(key)
    }
    return [...keys].map(targetFromKey)
  }

  /**
   * Resolve an assignment's local directories without starting it.
   * @param input - exact Runtime or unambiguous local owner, after caller authorization.
   * @returns persisted storage selection and supervisor identity.
   */
  async storageOf(input: RuntimeTargetInput): Promise<PersonalRuntimeStorage & { homePath: string; dshHome: string; runtimeKey: string; retainedData?: true }> {
    await this.initialized
    const requested = targetOf(input)
    const target = this.repository.resolveTarget !== undefined && requested.runtimeId !== undefined
      ? requested : await this.address(input)
    const owner = await this.repository.owner(target)
    if (owner === null) throw new RuntimeStartBlockedError('unavailable')
    const layout = owner.kind === 'user' ? personalRuntimeLayout(this.cfg, { ...owner, runtimeId: target.runtimeId })
      : { runtimeKey: `project-${owner.id}`, dshHome: join(this.cfg.projectRuntimesRoot, String(owner.id), 'dsh') }
    return { ...layout, dshHome:owner.dshHome??layout.dshHome, homePath: owner.homePath, runtimeId: target.runtimeId, storageLayout: owner.storageLayout, provisioning: owner.provisioning,
      ...(owner.dshHome===undefined?{}:{retainedData:true as const}) }
  }

  async stateOf(target: RuntimeTargetInput): Promise<string> {
    await this.initialized
    const requested = targetOf(target)
    try {
      const resolved = this.repository.resolveTarget !== undefined && requested.runtimeId !== undefined
        ? requested : await this.address(target)
      return this.repository.stateOf(resolved)
    } catch (error) {
      if (error instanceof RuntimeStartBlockedError && error.reason === 'unavailable') return 'stopped'
      throw error
    }
  }

  /**
   * Determine whether this node owns an assignment or retains its local lifecycle work.
   * @param target - account/project target from an organization-wide notification.
   * @returns true for a local assignment, tracked process, resident reservation or pending start.
   */
  async owns(target: RuntimeTargetInput): Promise<boolean> {
    await this.initialized
    const resolved = targetOf(target), owner = `${resolved.kind}:${resolved.id}`
    const retained = [...this.procs.keys(), ...this.residentLeases.keys(), ...this.startControllers.keys()]
      .some(key => key === targetKey(resolved) || resolved.runtimeId === undefined && key.startsWith(`${owner}:`))
    return retained
      || await this.repository.owner(resolved) !== null
  }

  async generationOf(target: RuntimeTargetInput): Promise<number> {
    await this.initialized
    return this.repository.generationOf(targetOf(target))
  }

  /** Read the durable stop reason without starting the target. */
  async stopReasonOf(target: RuntimeTargetInput): Promise<RuntimeStopReason | null> {
    await this.initialized
    return this.repository.stopReasonOf(targetOf(target))
  }

  /**
   * Whether this process still holds a live child for a `ready` row.
   * A crashed or externally killed child leaves the row `ready`; callers must
   * treat that as not live and go through {@link ensureRunning}. Supervisor
   * launchers whose units outlive the Gateway lazily re-attach the surviving
   * unit so admin reads answer from the real process; a handle is published
   * only while the durable state and captured generation still match.
   * @param target - runtime target
   * @returns true only while the row is `ready` and a tracked or attached runtime has not exited
   * @throws RuntimeStartBlockedError when supervision cannot establish liveness; existing occupation is retained.
   */
  async isLive(target: RuntimeTargetInput): Promise<boolean> {
    return await this.liveEndpoint(target) !== null
  }

  /**
   * Read one coherent endpoint and verify its captured generation through the supervisor and node accounting.
   * This observation grants no lease; forwarding must admit activity for the returned generation.
   * @param target - exact Runtime assignment or an unambiguous local owner.
   * @returns the supervised ready endpoint, or null after confirmed absence; unavailable supervision throws.
   */
  async liveEndpoint(target: RuntimeTargetInput): Promise<(RuntimeEndpoint & { target: RuntimeTarget }) | null> {
    await this.initialized
    const snapshot = await this.repository.snapshotOf(targetOf(target))
    if (snapshot === null || snapshot.steward || snapshot.state !== 'ready') return null
    // An incompatible process retains its work; new forwarding waits for an explicit safe restart.
    if (!this.stampCompatible(snapshot.launchStamp)) return null
    return this.supervisedEndpoint(snapshot)
  }

  /** Observe process ownership without authorizing this build to forward new work to it. */
  private async supervisedEndpoint(snapshot: RuntimeInstanceSnapshot): Promise<(RuntimeEndpoint & { target: RuntimeTarget }) | null> {
    const resolved = snapshot.target, generation = snapshot.generation
    const key = targetKey(resolved)
    let proc = this.procs.get(key)
    if (proc === undefined && this.launcher.attach !== undefined) {
      try {
        proc = await this.attachSurvivor(resolved, generation, await this.repository.credentialHashOf(resolved, generation))
      } catch (error: unknown) {
        console.error(`[gateway] failed to attach ${key} survivor:`, error)
        throw new RuntimeStartBlockedError('unavailable', 'Runtime supervision is unavailable. Retry after its state is confirmed.')
      }
      // A serialized stop or restart may have won while the supervisor
      // answered; never publish a handle whose durable state moved on.
      const current = proc === undefined ? null : await this.repository.snapshotOf(resolved)
      if (proc !== undefined && current?.state === 'ready'
        && current.generation === generation && current.port === snapshot.port) {
        this.trackProcess(resolved, generation, proc)
      } else {
        proc = undefined
      }
    }
    if (proc === undefined || this.procGenerations.get(proc) !== generation) return null
    if (this.resources !== undefined) {
      if (!await this.resources.registered(resolved, generation)) return null
    }
    let alive: boolean
    if (proc.isAlive !== undefined) {
      try { alive = await proc.isAlive() } catch (error) {
        console.error(`[gateway] Runtime supervisor liveness unavailable for ${key}:`, error)
        throw supervisionUnavailable(error)
      }
    } else alive = !proc.hasExited()
    return alive ? { port: snapshot.port, generation, target: resolved,
      ...(resolved.runtimeId === undefined ? {} : { runtimeId: resolved.runtimeId }) } : null
  }

  async touch(target: RuntimeTargetInput): Promise<void> {
    await this.initialized
    const resolved = await this.address(target)
    await this.serialize(resolved, async () => {
      await this.repository.touch(resolved, Date.now())
    })
  }

  async wsRef(target: RuntimeTargetInput, delta: 1 | -1, generation?: number): Promise<void> {
    await this.changeLease(this.wsRefs, this.wsTotals, target, delta, generation)
  }

  /** Hold a runtime lease across a long request so idle reaping cannot stop it. */
  async operationRef(target: RuntimeTargetInput, delta: 1 | -1, generation?: number): Promise<void> {
    await this.changeLease(this.operationRefs, this.operationTotals, target, delta, generation)
  }

  /**
   * Retain an already supervised generation for an immutable resource read without recording activity.
   * @param runtimeId - exact allocation selected by the authenticated request; no owner fallback is performed.
   * @param qualify - fresh governance read performed after local lifecycle and supervisor waits.
   * @returns current admission and an idempotent disposer, or null without a tracked local generation; never attaches, starts, stops or replaces a process.
   */
  async retainAsset<T extends { snapshot: RuntimeInstanceSnapshot }>(runtimeId: RuntimeId, qualify: () => Promise<T>): Promise<{ admission: T; release(): void } | null> {
    await this.initialized
    const target = [...this.procs.keys()].map(targetFromKey).find(candidate => candidate.runtimeId === runtimeId)
    if (target === undefined) return null
    return this.retainTrackedGeneration(target, qualify)
  }

  /**
   * Retain an existing exact generation across one explicitly selected Session operation.
   * @param target - requested Runtime and owner, resolved by the normal route if absent locally.
   * @param qualify - authorize the generation after the local supervisor check, with optional start activity.
   * @returns a release that records completion activity, or null if ordinary preparation is necessary.
   */
  async retainReadySession<T extends { snapshot: RuntimeInstanceSnapshot }>(
    target: RuntimeTarget & { runtimeId: RuntimeId }, qualify: (generation: number) => Promise<T | null>,
  ): Promise<{ admission: T; release(): Promise<void> } | null> {
    await this.initialized
    if (!this.procs.has(targetKey(target))) return null
    const retained = await this.retainTrackedGeneration(target, qualify)
    if (retained === null) return null
    let released = false
    return { admission: retained.admission, release: async () => {
      if (released) return
      released = true
      try {
        await this.touchThrottled(target, retained.admission.snapshot.generation)
      } finally { retained.release() }
    } }
  }

  private async retainTrackedGeneration<T extends { snapshot: RuntimeInstanceSnapshot }>(
    target: RuntimeTarget, qualify: (generation: number) => Promise<T | null>,
  ): Promise<{ admission: T; release(): void } | null> {
    const processKey = targetKey(target)
    const entered = operationPhase('runtimeQueue')
    const { proc, generation, release } = await this.serialize(target, async () => {
      entered()
      const proc = this.procs.get(processKey)
      if (this.closedStartRequest !== undefined || proc === undefined) throw new RuntimeLeaseUnavailableError(target)
      const generation = this.procGenerations.get(proc)
      if (generation === undefined) throw new RuntimeLeaseUnavailableError(target)
      return { proc, generation, release: this.holdOperationReference(target, generation) }
    })
    let retained = false
    try {
      let alive: boolean
      try { alive = await timeOperation('runtimeLiveness', async () => proc.isAlive === undefined ? !proc.hasExited() : proc.isAlive()) }
      catch { throw new RuntimeLeaseUnavailableError(target) }
      if (!alive || this.procs.get(processKey) !== proc) throw new RuntimeLeaseUnavailableError(target)
      const admission = await qualify(generation)
      if (admission === null) return null
      const { snapshot } = admission
      if (this.closedStartRequest !== undefined || this.procs.get(processKey) !== proc || proc.hasExited()
        || targetKey(snapshot.target) !== processKey || snapshot.state !== 'ready'
        || this.procGenerations.get(proc) !== snapshot.generation || !this.stampCompatible(snapshot.launchStamp)) {
        throw new RuntimeLeaseUnavailableError(target)
      }
      retained = true
      return { admission, release }
    } finally {
      if (!retained) release()
    }
  }

  private holdOperationReference(target: RuntimeTarget, generation: number): () => void {
    const key = leaseKey(target, generation)
    this.operationRefs.set(key, (this.operationRefs.get(key) ?? 0) + 1)
    this.adjustLeaseTotal(this.operationTotals, target, 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const previous = this.operationRefs.get(key) ?? 0
      if (previous <= 1) this.operationRefs.delete(key)
      else this.operationRefs.set(key, previous - 1)
      this.adjustLeaseTotal(this.operationTotals, target, -Math.min(1, previous))
    }
  }

  /** Commit durable admission before retaining a reference; releases remain applied when activity storage fails. */
  private async changeLease(
    references: Map<string, number>, totals: Map<string, number>, target: RuntimeTargetInput, delta: 1 | -1, generation?: number,
  ): Promise<void> {
    await this.initialized
    const selected = targetOf(target)
    const resolved = delta === 1 && selected.runtimeId !== undefined && this.repository.resolveTarget !== undefined
      ? selected : await this.address(selected, delta === -1)
    if (generation !== undefined) {
      const handoff = await this.serialize(resolved, async () => {
        if (delta === -1) {
          const key = leaseKey(resolved, generation)
          const count = references.get(key) ?? 0
          if (count <= 1) references.delete(key)
          else references.set(key, count - 1)
          if (count > 0) this.adjustLeaseTotal(totals, resolved, -1)
          return { kind: 'finish' as const, write: this.holdActivityWrite(resolved) }
        }
        const proc = this.procs.get(targetKey(resolved))
        if (proc === undefined) return { kind: 'untracked' as const }
        if (this.closedStartRequest !== undefined || this.procGenerations.get(proc) !== generation) {
          throw new RuntimeLeaseUnavailableError(resolved)
        }
        return { kind: 'admit' as const, proc, write: this.holdActivityWrite(resolved) }
      })
      if (handoff.kind !== 'untracked') {
        try {
          if (handoff.kind === 'finish') {
            await this.touchThrottled(resolved, generation)
          } else {
            const admitted = await this.repository.admitLease(resolved, Date.now(), generation)
            if (!admitted || this.closedStartRequest !== undefined || this.procs.get(targetKey(resolved)) !== handoff.proc
              || handoff.proc.hasExited()) throw new RuntimeLeaseUnavailableError(resolved)
            const key = leaseKey(resolved, generation)
            references.set(key, (references.get(key) ?? 0) + 1)
            this.adjustLeaseTotal(totals, resolved, 1)
          }
        } finally { handoff.write() }
        return
      }
    }
    await this.serialize(resolved, async () => {
      if (delta === 1 && !await this.repository.admitLease(resolved, Date.now(), generation)) {
        throw new RuntimeLeaseUnavailableError(resolved)
      }
      const key = leaseKey(resolved, generation)
      const prior = references.get(key) ?? 0
      const next = Math.max(0, prior + delta)
      if (next === 0) references.delete(key)
      else references.set(key, next)
      this.adjustLeaseTotal(totals, resolved, next - prior)
      if (delta === -1) await this.repository.touch(resolved, Date.now())
    })
  }

  private holdActivityWrite(target: RuntimeTarget): () => void {
    this.adjustLeaseTotal(this.operationTotals, target, 1)
    return () => this.adjustLeaseTotal(this.operationTotals, target, -1)
  }

  private touchThrottleWindowMs(): number {
    return this.cfg.idleTimeoutMs >= 10_000 ? Math.min(30_000, Math.floor(this.cfg.idleTimeoutMs / 10)) : 0
  }

  /** Coalesce completion activity for the current generation and retain failed writes for idle checks. */
  private async touchThrottled(target: RuntimeTarget, generation: number): Promise<void> {
    const runtimeKey = targetKey(target)
    const proc = this.procs.get(runtimeKey)
    if (proc !== undefined && this.procGenerations.get(proc) !== generation) return
    const existing = this.pendingTouch.get(runtimeKey)
    if (proc === undefined && existing !== undefined && existing.generation > generation) return

    const now = Date.now()
    const windowMs = this.touchThrottleWindowMs()
    const generationKey = leaseKey(target, generation)
    const previous = this.lastTouchAt.get(generationKey)
    if (windowMs > 0 && previous !== undefined && now - previous < windowMs) {
      if (existing === undefined || existing.generation !== generation || existing.at < now) {
        this.pendingTouch.set(runtimeKey, { at: now, generation })
      }
      return
    }
    this.lastTouchAt.set(generationKey, now)
    const attemptedAt = existing?.generation === generation && existing.at > now ? existing.at : now
    this.pendingTouch.set(runtimeKey, { at: attemptedAt, generation })
    try {
      await this.repository.touch(target, attemptedAt, generation)
      const current = this.pendingTouch.get(runtimeKey)
      if (current?.generation === generation && current.at <= attemptedAt) this.pendingTouch.delete(runtimeKey)
    } catch (error) {
      if (this.lastTouchAt.get(generationKey) === now) {
        if (previous === undefined) this.lastTouchAt.delete(generationKey)
        else this.lastTouchAt.set(generationKey, previous)
      }
      throw error
    }
  }

  /** Run `fn` after any in-flight start/stop for this runtime has settled. */
  private serialize<T>(target: RuntimeTargetInput, fn: () => Promise<T>): Promise<T> {
    const key = targetKey(target)
    const prev = this.ops.get(key) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(() => undefined, () => undefined)
    this.ops.set(key, tail)
    void tail.then(() => {
      if (this.ops.get(key) === tail) this.ops.delete(key)
    })
    return run
  }

  private async personalSubject(subject: PersonalRuntime, administratorUserId?: number): Promise<PersonalRuntime> {
    const policy = await this.repository.personalPolicy(subject.id, administratorUserId, subject.runtimeId)
    if (policy === null) throw new RuntimeStartBlockedError('unavailable')
    const {dshHome:_requestedHome,...account}=subject
    return { ...account, ...policy }
  }

  private async personalPolicyMatches(user: PersonalRuntime, administratorUserId?: number): Promise<boolean> {
    const current = await this.repository.personalPolicy(user.id, administratorUserId, user.runtimeId)
    return current !== null && current.role === user.role && current.username === user.username
      && current.homePath === user.homePath && current.status === user.status && current.runtimeId === user.runtimeId
      && current.storageLayout === user.storageLayout && current.dshHome === user.dshHome
  }

  private async launchContext(subject: RuntimeSubject, selectedPort?: number): Promise<Omit<RuntimeLaunchContext, 'generation'>> {
    if ('username' in subject) {
      const target = runtimeTargetOf(subject)
      const user = await this.personalSubject(subject)
      return {
        kind: 'user',
        ownerId: user.id,
        target,
        user,
        username: user.username,
        runtimeKey: personalRuntimeLayout(this.cfg, user).runtimeKey,
        systemUser: personalRuntimeSystemUser(this.cfg, user.username),
        privileged: user.role === 'admin',
        port: selectedPort ?? await this.portOf(target),
        homePath: user.homePath,
        dshHome: user.dshHome??personalRuntimeLayout(this.cfg, user).dshHome,
        ...(user.dshHome===undefined?{}:{retainedData:true as const}),
      }
    }
    const target = runtimeTargetOf(subject)
    // Re-read the owner row at the launch boundary. The request that supplied
    // `subject` may have crossed a project rename/mount update; launching a
    // stale path would bypass the current project ownership record.
    const owner = await this.repository.owner(target)
    if (owner === null || owner.kind !== 'project' || owner.id !== subject.id
      || resolve(owner.homePath) !== resolve(subject.path)) {
      throw new Error(`project runtime ${String(subject.id)} ownership changed before launch`)
    }
    if (owner.projectKind === 'steward') throw new CollaborationDeniedError('steward-reserved')
    const projectPath = validateProjectRuntimePath(this.cfg, subject.path, owner.projectOrigin, owner.projectKind)
    return {
      kind: 'project',
      ownerId: subject.id,
      target,
      project: { ...subject, path: projectPath, steward: false },
      username: `project-${String(subject.id)}`,
      runtimeKey: `project-${String(subject.id)}`,
      systemUser: this.cfg.projectRuntimeUser,
      privileged: false,
      resident: false,
      port: selectedPort ?? await this.portOf(target),
      homePath: projectPath,
      dshHome: owner.dshHome??join(this.cfg.projectRuntimesRoot, String(subject.id), 'dsh'),
      ...(owner.dshHome===undefined?{}:{retainedData:true as const}),
    }
  }

  /**
   * Await readiness with the start-request authority and deduplication rules.
   * @param subject - authorized personal or project owner facts.
   * @param intent - passive, explicit or webhook start policy.
   * @param administratorUserId - initiating administrator for Admin control; omission permits trusted lifecycle maintenance.
   * @returns the authenticated ready port and generation.
   */
  ensureRunning(subject: RuntimeSubject, intent: RuntimeStartIntent = 'passive', administratorUserId?: number): Promise<RuntimeEndpoint> {
    return this.startRequest(subject, intent, administratorUserId).completion
  }

  /**
   * Admit an explicit Session preparation with an optional bounded short-wait for fast cold starts.
   * @param subject - freshly authorized exact Runtime owner.
   * @param continuation - receipt of an accepted start; cannot start or replace a generation.
   * @param waitMs - bounded milliseconds to wait for an in-flight start to settle before returning a pending receipt; 0 returns immediately.
   * @param signal - caller disconnect cancellation during the bounded short-wait; never cancels the underlying Runtime start.
   * @returns a verified endpoint or a receipt for the same outstanding start.
   */
  async prepareSessionRuntime(subject: RuntimeSubject, continuation?: RuntimePreparationId,
    waitMs = 0, signal?: AbortSignal): Promise<RuntimePreparation> {
    const target = runtimeTargetOf(subject), key = targetKey(target)
    let receipt = this.preparations.get(key)
    if (continuation !== undefined) {
      if (receipt?.id !== continuation) throw new RuntimeStartBlockedError('unavailable', 'Runtime preparation expired. Start a new preparation explicitly.')
    } else {
      const endpoint = await this.liveEndpoint(target)
      if (endpoint !== null) return { kind: 'ready', endpoint }
      const request = this.startRequest(subject, 'explicit')
      receipt = this.preparations.get(key)
      if (receipt?.request !== request) {
        receipt = { id: randomUUID() as RuntimePreparationId, request }
        this.preparations.set(key, receipt)
        const owned = receipt
        void request.completion.then(endpoint => { owned.result = { ok: true, generation: endpoint.generation } },
          (error: unknown) => { owned.result = { ok: false, error } })
      }
    }
    await receipt.request.admission
    if (this.preparations.get(key) !== receipt) throw new RuntimeStartBlockedError('unavailable', 'Runtime preparation expired. Start a new preparation explicitly.')
    if (receipt.result === undefined && waitMs > 0 && signal?.aborted !== true) {
      const waitAbort = new AbortController()
      const timerSignal = signal === undefined ? waitAbort.signal : AbortSignal.any([signal, waitAbort.signal])
      try {
        await Promise.race([
          receipt.request.completion.then(() => undefined, () => undefined),
          delay(waitMs, undefined, { signal: timerSignal }).catch(() => undefined),
        ])
      } finally {
        waitAbort.abort()
      }
      if (this.preparations.get(key) !== receipt) throw new RuntimeStartBlockedError('unavailable', 'Runtime preparation expired. Start a new preparation explicitly.')
    }
    if (receipt.result === undefined) return { kind: 'pending', id: receipt.id }
    if (!receipt.result.ok) throw receipt.result.error
    const endpoint = await this.liveEndpoint(target)
    if (this.preparations.get(key) !== receipt || endpoint === null || endpoint.generation !== receipt.result.generation) {
      if (this.preparations.get(key) === receipt) this.preparations.delete(key)
      throw new RuntimeStartBlockedError('unavailable', 'The prepared Runtime generation is no longer ready. Start a new preparation explicitly.')
    }
    return { kind: 'ready', endpoint }
  }

  /**
   * Request a Runtime start while allowing HTTP callers to observe admission before readiness.
   * @param subject - authorized user or project whose Runtime is required.
   * @param intent - passive, explicit or webhook start policy.
   * @param administratorUserId - initiating administrator for Admin control; omission permits trusted lifecycle maintenance.
   * @returns one shared operation per target, intent and initiating administrator while its start remains unsettled.
   */
  startRequest(subject: RuntimeSubject, intent: RuntimeStartIntent = 'passive', administratorUserId?: number, options?: { recordActivity?: boolean }): RuntimeStartRequest {
    if (this.closedStartRequest !== undefined) return this.closedStartRequest
    const key = targetKey(runtimeTargetOf(subject))
    const recordActivity = options?.recordActivity !== false
    const requestKey = `${key}:${intent}${administratorUserId === undefined ? '' : `:administrator:${String(administratorUserId)}`}${recordActivity ? '' : ':noactivity'}`
    const pending = this.pendingStarts.get(requestKey)
    if (pending !== undefined) return pending
    const controller = new AbortController()
    let controllers = this.startControllers.get(key)
    if (controllers === undefined) this.startControllers.set(key, controllers = new Set())
    controllers.add(controller)
    let accept!: () => void
    let refuse!: (error: unknown) => void
    const admission = new Promise<void>((resolve, reject) => { accept = resolve; refuse = reject })
    // ensureRunning consumers observe readiness only; keep the optional admission result contained.
    void admission.catch(() => {})
    const timing = this.cfg.performanceEnabled ? new RuntimeLaunchTiming(Date.now(), performance.now()) : undefined
    const execute = (): Promise<RuntimeEndpoint> => this.dispatch(runtimeTargetOf(subject), target => this.ensureRunningNow(
      { ...subject, runtimeId: target.runtimeId }, intent, controller.signal, accept, administratorUserId, recordActivity, timing))
    const run = (timing === undefined ? execute() : timing.run(execute)).then(result => {
      timing?.close()
      accept()
      return result
    }, error => {
      timing?.close()
      refuse(error)
      throw error
    })
    const operation: RuntimeStartRequest = { admission, completion: run }
    this.pendingStarts.set(requestKey, operation)
    void run.finally(() => {
      if (this.pendingStarts.get(requestKey) === operation) this.pendingStarts.delete(requestKey)
      controllers.delete(controller)
      if (controllers.size === 0) this.startControllers.delete(key)
    }).catch(() => {})
    return operation
  }

  private ensureRunningNow(subject: RuntimeSubject, intent: RuntimeStartIntent, signal: AbortSignal, accept: () => void,
    administratorUserId: number | undefined, recordActivity: boolean, timing?: RuntimeLaunchTiming): Promise<RuntimeEndpoint> {
    const target = runtimeTargetOf(subject)
    timing?.mark('targetResolved')
    return this.serialize(target, async () => {
      timing?.mark('lifecycleAcquired')
      await this.initialized
      if (this.closedStartRequest !== undefined) throw new RuntimeCapacityError('cancelled')
      if (administratorUserId !== undefined) await this.repository.authorizeAdministrator(administratorUserId)
      let eligibility = await this.repository.startEligibility(target)
      if (eligibility?.steward) throw new CollaborationDeniedError('steward-reserved')
      if (eligibility === null) {
        const previous = await this.repository.snapshotOf(target)
        if (previous?.steward) throw new CollaborationDeniedError('steward-reserved')
        if (previous !== null) {
          const key = targetKey(target)
          const busy = () => (this.operationTotals.get(key) ?? 0) > 0 || (this.wsTotals.get(key) ?? 0) > 0
          if (previous.state !== 'ready' || busy() || !this.stampCompatible(previous.launchStamp)
            || await this.supervisedEndpoint(previous) === null
            || await this.confirmHostIdle(target, previous.generation) !== previous.generation
            || busy() || signal.aborted) {
            throw new RuntimeStartBlockedError('unavailable', 'The previous Runtime has not confirmed that its work has finished.')
          }
        }
        if (previous === null || !await this.repository.markExpiredConnectionStopping(target, previous.generation, administratorUserId, !recordActivity)) {
          throw new RuntimeStartBlockedError('unavailable')
        }
        const stopped = await this.terminate(target, recordActivity ? 'access-change' : 'failed', { expectedGeneration: previous.generation, administratorUserId, reconnect: true })
        eligibility = stopped?.generation === previous.generation ? await this.repository.startEligibility(target) : null
        if (eligibility === null) {
          throw new RuntimeStartBlockedError('unavailable')
        }
      }
      const port = eligibility.port ?? await this.portOf(target)
      const proc = this.procs.get(targetKey(target))
      const state = eligibility.state ?? await this.stateOf(target)
      if (state === 'ready') {
        let live = proc
        if (live === undefined && this.launcher.attach !== undefined) {
          // Supervisor-owned runtimes survive a Gateway restart. Rebuild the
          // process handle before deciding to launch a new generation; doing
          // so preserves the runtime token and avoids needlessly restarting a
          // healthy survivor.
          try {
            const generation = eligibility.generation ?? await this.repository.generationOf(target)
            live = this.launcher.attach({ ...await this.launchContext(subject), generation,
              credentialHash: await this.repository.credentialHashOf(target, generation),
              bootId: await this.repository.bootIdOf?.(target, generation) ?? null })
            this.trackProcess(target, generation, live)
          } catch (error: unknown) {
            // Without a handle the existing process cannot be confirmed stopped.
            console.error(`[gateway] failed to re-attach ${targetKey(target)} survivor:`, error)
            live = undefined
          }
        }
        let alive = false
        if (live !== undefined) {
          try {
            alive = live.isAlive !== undefined ? await live.isAlive() : !live.hasExited()
          } catch (error: unknown) {
            console.error(`[gateway] survivor liveness probe failed for ${targetKey(target)}:`, error)
            throw supervisionUnavailable(error)
          }
        }
        if (alive) {
          if (live && this.unconfirmedSelections.has(live)) throw new RuntimeStartBlockedError('plugin-review')
          const syncLive = live === proc && live?.isAlive === undefined
          const generation = syncLive && eligibility.generation !== undefined
            ? eligibility.generation : await this.repository.generationOf(target)
          if (live === undefined || this.procGenerations.get(live) !== generation) {
            throw new RuntimeStartBlockedError('unavailable', 'Runtime supervision changed. Retry after its current generation is confirmed.')
          }
          if (this.resources !== undefined && !await this.resources.registered(target, generation)) {
            throw new RuntimeStartBlockedError('unavailable', 'Runtime resource admission is unavailable. Restart this Runtime before using it.')
          }
          const launchStamp = syncLive && eligibility.launchStamp !== undefined
            ? eligibility.launchStamp : await this.repository.launchStampOf(target, generation)
          if (!this.stampCompatible(launchStamp)) {
            throw new RuntimeStartBlockedError('unavailable',
              'This Runtime process is retained and awaiting a safe upgrade. Gateway restarts can interrupt tasks. Ask an administrator to confirm a safe stopping point before stopping and restarting it.')
          } else {
            const current = 'username' in subject ? await this.personalSubject(subject, administratorUserId) : subject
            if (administratorUserId !== undefined && !('username' in current)) await this.repository.authorizeAdministrator(administratorUserId)
            await this.beforeUse?.(current)
            if (administratorUserId !== undefined) {
              if ('username' in current) {
                if (!await this.personalPolicyMatches(current, administratorUserId)) {
                  throw new RuntimeStartBlockedError('unavailable', 'Runtime account policy changed during refresh. Retry with current authority.')
                }
              } else await this.repository.authorizeAdministrator(administratorUserId)
            }
            return { port, generation, ...(target.runtimeId === undefined ? {} : { runtimeId: target.runtimeId }) }
          }
        }
        // A dead root can leave descendants running; release only after confirmed termination.
        if (live === undefined && this.residentLeases.has(targetKey(target))) {
          throw new RuntimeStartBlockedError('unavailable', 'The runtime has an unconfirmed existing process. Stop it successfully before starting it again.')
        }
        if (live !== undefined) {
          const generation = this.procGenerations.get(live)
          if (generation === undefined) throw new Error(`Runtime ${targetKey(target)} has no confirmed process generation`)
          if (administratorUserId !== undefined) await this.repository.authorizeAdministrator(administratorUserId)
          await live.terminate(STOP_GRACE_MS)
          const unconfirmed = this.unconfirmedSelections.get(live)
          await this.publishQuiescence(target, generation, 'failed', unconfirmed?.failure, unconfirmed?.released)
        }
        this.procs.delete(targetKey(target))
        this.releaseResident(targetKey(target))
        const refreshed = await this.repository.startEligibility(target)
        if (refreshed === null) throw new RuntimeStartBlockedError('unavailable')
        eligibility = refreshed
      }
      if (this.residentLeases.has(targetKey(target))) {
        throw new RuntimeStartBlockedError('unavailable', 'The runtime has an incomplete start or stop. Stop it successfully before starting it again.')
      }
      if (intent !== 'explicit') {
        if (eligibility.state !== undefined) {
          if (eligibility.stopReason === 'manual' || intent === 'webhook' && eligibility.stopReason !== 'idle') {
            throw new RuntimeStartBlockedError(eligibility.stopReason)
          }
        } else {
          const reason = await this.repository.stopReasonOf(target)
          if (reason === 'manual' || intent === 'webhook' && reason !== 'idle') {
            const eligible = await this.repository.startEligibility(target)
            if (eligible === null) throw new RuntimeStartBlockedError('unavailable')
            if (eligible.stopReason === 'manual' || intent === 'webhook' && eligible.stopReason !== 'idle') {
              throw new RuntimeStartBlockedError(eligible.stopReason)
            }
          }
        }
      }
      const { selection } = eligibility
      if (selection === 'held' || (selection && (!this.startGuard || !this.repository.markPluginAttempt
        || !this.repository.finishPluginAttempt || !this.repository.retainPluginAttempt))) {
        throw new RuntimeStartBlockedError('plugin-review')
      }
      const progress = timing ?? new RuntimeLaunchProgress()
      progress.mark('capacityRequested')
      let reserved = false
      try {
        const request = this.capacity.request(targetKey(target), signal)
        accept()
        const lease = await request.lease
        this.residentLeases.set(targetKey(target), lease)
        reserved = true
        progress.mark('capacityGranted')
        if (signal.aborted) throw new RuntimeCapacityError('cancelled')
        const start = async () => {
          progress.mark('startAdmitted')
          if (administratorUserId !== undefined) await this.repository.authorizeAdministrator(administratorUserId)
          const descriptor = await this.launchContext(subject, port)
          progress.mark('contextReady')
          return this.start(descriptor, intent, signal, progress, selection, administratorUserId, recordActivity)
        }
        const result = await (this.startAdmission === undefined ? start() : this.startAdmission(start))
        lease.ready()
        this.launchFailures.delete(targetKey(target))
        timing?.finish(target, intent, 'ready')
        return result
      } catch (error) {
        // Failed termination retains the process handle and its reservation.
        if (reserved && !this.procs.has(targetKey(target))) this.releaseResident(targetKey(target))
        const generation = progress.generation ?? eligibility.generation
        if (generation !== undefined && !signal.aborted && !(error instanceof RuntimeCapacityError && error.reason === 'cancelled')) {
          this.launchFailures.set(targetKey(target), {
            generation, claimed: progress.generation !== undefined, failedAt: new Date().toISOString(),
            lastCompleted: progress.lastCompleted, readinessProbes: progress.readinessProbes,
            reason: progress.readinessFailure ?? launchReason(error),
          })
        }
        timing?.finish(target, intent, signal.aborted ? 'cancelled' : 'failed')
        throw error
      }
    })
  }

  private removeInstalledPolicyPackage(packagePath: string, linuxParent?: LinuxRuntimeDirectory): void {
    const entry = lstatSync(packagePath, { throwIfNoEntry: false })
    if (entry === undefined) return
    if (!entry.isDirectory() && !entry.isSymbolicLink()) throw new Error(`policy package target is not a directory: ${packagePath}`)
    if (linuxParent !== undefined) {
      removeLinuxRuntimeEntry(linuxParent, basename(packagePath))
      return
    }
    if (entry.isSymbolicLink()) {
      unlinkSync(packagePath)
      return
    }
    rmSync(packagePath, { recursive: true })
  }

  private materializePolicyPackage(sourceDir: string, targetDir: string, patchFiles: string[], linuxParent?: LinuxRuntimeDirectory): void {
    const manifest = join(sourceDir, 'package.json')
    const lib = join(sourceDir, 'lib')
    if (!existsSync(manifest) || !existsSync(lib)) {
      throw new Error(`policy package is incomplete: ${sourceDir}`)
    }
    for (const patchFile of patchFiles) {
      if (!existsSync(patchFile)) throw new Error(`policy package patch not found: ${patchFile}`)
    }

    const stagingDir = join(
      dirname(targetDir),
      `.${basename(targetDir)}-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
    )
    mkdirSync(stagingDir, { mode: 0o700 })
    let staged: LinuxRuntimeDirectory | undefined
    try {
      staged = linuxParent?.child(basename(stagingDir))
      if (staged !== undefined) {
        const info = staged.stat()
        if (info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o700) {
          throw new Error('Policy staging directory must belong to the Gateway account')
        }
      }
      const destination = staged?.path ?? stagingDir
      copyFileSync(manifest, join(destination, 'package.json'))
      cpSync(lib, join(destination, 'lib'), { recursive: true, dereference: true })
      // Display metadata resolves through the materialized copy, so the locale
      // dictionaries ship beside lib; without them the plugin list falls back
      // to the raw manifest name and description.
      const localeDir = join(sourceDir, 'locale')
      if (existsSync(localeDir)) cpSync(localeDir, join(destination, 'locale'), { recursive: true, dereference: true })
      const bundlePatch = join(sourceDir, 'cordis.patch.yml')
      const copiedPatches = new Set(existsSync(bundlePatch) ? [bundlePatch, ...patchFiles] : patchFiles)
      const adminPatch = join(sourceDir, ADMIN_GUARD_PATCH_FILENAME)
      if (existsSync(adminPatch)) copiedPatches.add(adminPatch)
      for (const patchFile of copiedPatches) {
        copyFileSync(patchFile, join(destination, basename(patchFile)))
      }
      this.preparePolicyArtifactAccess(destination)
      this.removeInstalledPolicyPackage(targetDir, linuxParent)
      staged?.assertCurrent(stagingDir)
      renameSync(stagingDir, targetDir)
    } catch (error) {
      this.removeInstalledPolicyPackage(stagingDir, linuxParent)
      throw error
    } finally {
      staged?.close()
    }
  }

  /** Policy code must be readable by the assigned Unix account inside its private Runtime home. */
  private preparePolicyArtifactAccess(directory: string): void {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      const entry = lstatSync(path)
      if (entry.isDirectory()) this.preparePolicyArtifactAccess(path)
      else if (entry.isFile()) chmodSync(path, (entry.mode & 0o111) === 0 ? 0o644 : 0o755)
      else throw new Error(`policy artifact is not a regular file or directory: ${path}`)
    }
    chmodSync(directory, 0o755)
  }

  /**
   * Mount the mandatory model-governance bundle and, when configured, the
   * independent directory-guard bundle. Their patch sequences are composed
   * into the one home-level patch file dsh loads. Turning the directory guard
   * off must never turn model authorization or usage accounting off.
   */
  private prepareRuntimeProfile(runtime: RuntimeLaunchContext): void {
    const { dshHome } = runtime
    if (this.cfg.launcher !== 'systemd') {
      this.mountPolicyBundles(runtime, prepareRuntimeProfileDirectory(dshHome, INSTANCE_PROFILE, runtime.retainedData))
      this.seedDefaultEnv(runtime)
      return
    }
    const home = LinuxRuntimeDirectory.open(dshHome, !runtime.retainedData)
    try {
      const profile = home.descendant(['profiles', INSTANCE_PROFILE, 'node_modules', '@deepseek-ai'], home.stat())
      try {
        this.mountPolicyBundles(runtime, profile.path, home, profile)
      } finally {
        profile.close()
      }
      this.seedDefaultEnv(runtime, home)
      home.assertCurrent(dshHome)
    } finally {
      home.close()
    }
  }

  private mountPolicyBundles(
    runtime: RuntimeLaunchContext, packageParent: string, linuxHome?: LinuxRuntimeDirectory, linuxProfile?: LinuxRuntimeDirectory,
  ): void {
    const governanceDir = this.cfg.modelGovernancePackage
    const governancePatch = join(governanceDir, 'cordis.patch.yml')
    if (!existsSync(join(governanceDir, 'package.json')) || !existsSync(governancePatch)) {
      throw new Error(`model-governance package is incomplete: ${governanceDir}`)
    }

    const dshHome = runtime.dshHome
    // Policy copies placed in the shared `profiles/node_modules` fallback by
    // earlier releases are unreachable under runtime resolution; drop them.
    this.removeLegacyPolicyPackages(dshHome, linuxHome)
    try {
      // Policy copies live in the instance profile's own node_modules. Peer
      // imports inside them resolve through the runtime resolver's package
      // generation (the dsh installation closure), so only the policy packages
      // themselves — which no manifest declares — need a physical copy here.
      const governancePackage = join(packageParent, 'dsh-model-governance')
      this.materializePolicyPackage(governanceDir, governancePackage, [governancePatch], linuxProfile)
      const guardPatch = this.cfg.guardPatch
      const guardPackage = join(packageParent, 'dsh-directory-guard')
      this.removeInstalledPolicyPackage(guardPackage, linuxProfile)
      if (guardPatch !== '') {
        if (!existsSync(guardPatch)) {
          throw new Error(`directory-guard patch not found: ${guardPatch} (set HGW_GUARD_PATCH=off to disable)`)
        }
        const guardDir = dirname(guardPatch)
        const guardPatchFiles = [guardPatch]
        if (runtime.user?.role === 'admin') {
          const adminPatch = join(guardDir, ADMIN_GUARD_PATCH_FILENAME)
          if (!existsSync(adminPatch)) {
            throw new Error(`directory-guard admin patch not found: ${adminPatch}`)
          }
          guardPatchFiles.push(adminPatch)
        }
        this.materializePolicyPackage(guardDir, guardPackage, guardPatchFiles, linuxProfile)
      }
      if (runtime.project?.steward === true) {
        // The resident steward mounts its operator tools from a deployment
        // package, exactly like the model-governance mount: the patch file
        // declares the plugin entries and permission presets the package owns.
        const stewardPackage = this.cfg.steward.toolsPackage
        const stewardPatch = join(stewardPackage, 'cordis.patch.yml')
        if (!existsSync(join(stewardPackage, 'package.json')) || !existsSync(stewardPatch)) {
          throw new Error(`steward tools package is incomplete: ${stewardPackage}`)
        }
        this.materializePolicyPackage(
          stewardPackage,
          join(packageParent, 'dsh-steward-tools'),
          [stewardPatch],
          linuxProfile,
        )
      }
      const variant = launchVariantOf(runtime)
      const verificationDir = join(packageParent, 'dsh-experimental-tool-verify-host')
      this.removeInstalledPolicyPackage(verificationDir, linuxProfile)
      if (variant.kind === 'project' && !variant.steward && this.cfg.verificationPackage) {
        this.materializePolicyPackage(this.cfg.verificationPackage, verificationDir, [], linuxProfile)
      }
      const nativeWindowDir = join(packageParent, 'dsh-experimental-cua-window')
      this.removeInstalledPolicyPackage(nativeWindowDir, linuxProfile)
      if (this.cfg.desktopId !== undefined) {
        // The provisioned driver package is materialized beside the policy
        // plugins so the runtime resolves it from the instance profile's
        // node_modules; `dsh-computer-use` arrives through the installation
        // fallback as a peer of the mounted gateway-execution.
        this.materializePolicyPackage(
          this.cfg.desktopDriverPackage,
          this.cfg.windowDriver ? nativeWindowDir : join(packageParent, 'dsh-experimental-computer-use-cua-driver-mcp'),
          [],
          linuxProfile,
        )
      }
      const patch = policyPatchText(this.cfg, variant)
      if (linuxHome === undefined) writeFileSync(join(dshHome, 'cordis.patch.yml'), patch)
      else replaceLinuxRuntimeFile(linuxHome, 'cordis.patch.yml', patch, 0o600, linuxHome.stat())
    } catch (error) {
      throw new Error(`policy bundle mount failed for ${runtime.runtimeKey ?? runtime.username}: ${String(error)}`)
    }
  }

  private removeLegacyPolicyPackages(dshHome: string, linuxHome?: LinuxRuntimeDirectory): void {
    let legacy: LinuxRuntimeDirectory | undefined
    try {
      legacy = linuxHome?.descendant(['profiles', 'node_modules', '@deepseek-ai'])
    } catch (error) {
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    try {
      const path = legacy?.path ?? join(dshHome, 'profiles', 'node_modules', '@deepseek-ai')
      for (const name of ['dsh-model-governance', 'dsh-directory-guard', 'dsh-steward-tools', 'dsh-experimental-computer-use-cua-driver-mcp']) {
        this.removeInstalledPolicyPackage(join(path, name), legacy)
      }
    } finally {
      legacy?.close()
    }
  }

  /**
   * Copy the company default credentials file to the instance's
   * `$DSH_HOME/.env` (the dsh user-env layer). Refreshed every start so a
   * rotated company key propagates. Personal runtimes retain their managed
   * override; project runtimes remove it and expose credential writes as read-only.
   */
  private seedDefaultEnv(runtime: RuntimeLaunchContext, linuxHome?: LinuxRuntimeDirectory): void {
    if (runtime.kind === 'project') {
      rmSync(join(linuxHome?.path ?? runtime.dshHome, MANAGED_CREDENTIALS_FILENAME), { force: true })
    }
    const source = this.cfg.defaultEnvFile
    if (source === '') return
    if (!existsSync(source)) throw new Error(`default env file not found: ${source} (unset HGW_DEFAULT_ENV_FILE to disable)`)
    const dshHome = runtime.dshHome
    if (linuxHome !== undefined) {
      replaceLinuxRuntimeFile(linuxHome, '.env', readFileSync(source), 0o600, linuxHome.stat())
      return
    }
    if(!runtime.retainedData)mkdirSync(dshHome, { recursive: true })
    copyFileSync(source, join(dshHome, '.env'))
    if (process.platform !== 'win32') {
      const owner = lstatSync(dshHome)
      chownSync(join(dshHome, '.env'), owner.uid, owner.gid)
      chmodSync(join(dshHome, '.env'), 0o600)
    }
  }

  private async start(
    descriptor: Omit<RuntimeLaunchContext, 'generation'>,
    intent: RuntimeStartIntent,
    signal: AbortSignal,
    progress: RuntimeLaunchProgress,
    selection: PendingSelection | undefined,
    administratorUserId?: number,
    recordActivity = true,
  ): Promise<RuntimeEndpoint> {
    const now = Date.now()
    const runtimeToken = randomBytes(32).toString('base64url')
    const runtimeTokenHash = createHash('sha256').update(runtimeToken).digest()
    const verifyPreparedStorage=await this.repository.checkProjectStorage?.(descriptor.target)
    if (this.repository.checkProjectStorage !== undefined) progress.mark('storageChecked')
    const claimedPort = await this.reclaimInstancePort(descriptor.target, descriptor.port, signal)
    progress.mark('portReady')
    // Minted before the claim so an unmintable variant fails without consuming
    // a generation. The attempt still publishes quiescence for the existing
    // generation — the failed-start cleanup downstream of `beginStart` cannot
    // run, and without the event queued resource work would sleep forever.
    let launchStamp: string
    let bootId: string | null = null
    try {
      launchStamp = this.stamps().stampFor(launchVariantOf(descriptor))
      progress.mark('stampReady')
      bootId = await this.launcher.kernelBootId?.(signal) ?? null
    } catch (error) {
      const existing = await this.repository.generationOf(descriptor.target)
      await this.publishQuiescence(descriptor.target, existing, 'failed').catch((publishError: unknown) => {
        console.error(`[gateway] failed to publish quiescence after launch-preparation failure for ${targetKey(descriptor.target)}:`, publishError)
      })
      throw error
    }
    const generation = await this.repository.beginStart(
      descriptor.target,
      now,
      runtimeTokenHash,
      intent,
      administratorUserId,
      recordActivity,
      launchStamp,
      bootId,
      selection?.id,
    )
    const runtime: RuntimeLaunchContext = { ...descriptor, port: claimedPort, generation }
    progress.generation = generation
    progress.mark('generationClaimed')
    const key = targetKey(runtime.target)
    let proc: InstanceProc | undefined
    let profileChanged = false
    let released: PendingSelection | undefined
    const verifySelection = async (projected: boolean) => {
      if (!selection) return
      if (!this.startGuard) throw new RuntimeStartBlockedError('plugin-review')
      if (!await this.startGuard.matches(runtime.dshHome, selection, projected)) {
        profileChanged = true
        throw new RuntimeStartBlockedError('plugin-review', 'Plugin files require review. Ask an administrator to check this space’s plugins. / 请联系管理员检查此空间的插件设置。')
      }
    }
    try {
      if (runtime.kind === 'project' && this.cfg.launcher === 'systemd') {
        await prepareProjectRuntimeData(this.cfg, runtime.ownerId, runtime.systemUser, INSTANCE_PROFILE, signal,runtime.dshHome)
        progress.mark('projectDataReady')
      }
      this.prepareRuntimeProfile(runtime)
      progress.mark('profileReady')
      if (selection) await verifySelection(false)
      if (verifyPreparedStorage && this.startGuard) {
        const guard = this.startGuard
        await this.beforeStart?.(runtime, 'launch', async projection => {
          const candidate = await guard.bindNodeProjection(runtime.target, generation, runtime.dshHome, projection, selection)
          if (candidate === 'held') {
            profileChanged = true
            throw new RuntimeStartBlockedError('plugin-review')
          }
          if (!selection) {
            selection = candidate
            await verifySelection(false)
          }
        })
      } else await this.beforeStart?.(runtime, 'launch')
      if (this.beforeStart !== undefined) progress.mark('policiesReady')
      const recoveryPolicy = await this.prepareRecovery?.(runtime)
      if (this.prepareRecovery !== undefined) progress.mark('recoveryReady')
      await verifyPreparedStorage?.()
      if (verifyPreparedStorage !== undefined) progress.mark('storageVerified')
      if (signal.aborted) throw new RuntimeCapacityError('cancelled')
      const gatewayCredential = JSON.stringify({
        version: 1,
        gatewayUrl: `http://127.0.0.1:${String(this.cfg.port)}`,
        organization: this.cfg.organizationSlug,
        runtime: { ...runtime.target, generation },
        ...this.cfg.pluginInstallSources === undefined ? {} : { pluginInstallSources: this.cfg.pluginInstallSources },
        ...(runtime.kind === 'project' ? {
          approvedPluginMarketIndexes: this.cfg.projectPluginMarketIndexes,
          trustedWebProxyOrigins: this.cfg.trustedProjectWebProxyOrigins,
        } : {}),
        ...(this.security.nodeId === undefined ? {} : { nodeId: this.security.nodeId }),
        token: runtimeToken,
        reconnectProbeKey: this.security.reconnectProbeKey?.(runtimeTokenHash.toString('hex')),
        principalPublicKey: this.security.principalPublicKey,
        ...(this.cfg.streamPrincipalRenewal.enabled ? { streamPrincipalRenewal: this.cfg.streamPrincipalRenewal } : {}),
      })
      const resources = this.resources
      const launch = {
        ...runtime, credentialHash: runtimeTokenHash.toString('hex'), gatewayCredential, signal,
        ...(recoveryPolicy === undefined ? {} : { recoveryPolicy }),
        beforeAllocation: async () => {
          progress.mark('allocationRequested')
          await resources?.admitRuntimeStart(runtime.target, generation, signal)
          if (resources !== undefined) progress.mark('creditGranted')
          if (runtime.user !== undefined) {
            if (!await this.personalPolicyMatches(runtime.user, administratorUserId)) {
              throw new RuntimeStartBlockedError('unavailable', 'Runtime account policy changed before allocation. Retry with current authority.')
            }
          } else if (administratorUserId !== undefined) await this.repository.authorizeAdministrator(administratorUserId)
          if (signal.aborted) throw new RuntimeCapacityError('cancelled')
          if (selection) {
            await verifySelection(true)
            await this.repository.markPluginAttempt!(runtime.target, generation, selection.id)
            if (signal.aborted) throw new RuntimeCapacityError('cancelled')
          }
          progress.mark('allocationAuthorized')
        },
      }
      try {
        proc = await (progress instanceof RuntimeLaunchTiming && this.launcher instanceof LocalLauncher
          ? this.launcher.start(launch, progress) : this.launcher.start(launch))
      } catch (launchError: unknown) {
        if (launchError instanceof RuntimeLaunchCleanupError) {
          proc = launchError.process
          this.procGenerations.set(proc, generation)
          this.procs.set(key, proc)
        }
        throw launchError
      }
      const exitIndicated = this.trackProcess(runtime.target, generation, proc)
      progress.mark('launcherReturned')

      const deadline = performance.now() + this.cfg.readinessTimeoutMs
      const launched = proc
      this.procTokens.set(launched, runtimeToken)
      const withinDeadline = (): boolean => {
        if (signal.aborted) throw new RuntimeCapacityError('cancelled')
        if (performance.now() >= deadline) return false
        if (!exitIndicated()) return true
        progress.readinessFailure = 'process-exited'
        return false
      }
      const readinessNonce = randomBytes(32).toString('base64url')
      const readinessIdentity = {
        kind: runtime.kind,
        id: runtime.ownerId,
        generation,
        runtimeId: runtime.target.runtimeId,
      } as const
      const readinessRequest = runtimeReadinessRequestProof(runtimeToken, readinessNonce, readinessIdentity)
      const readinessExpected = runtimeReadinessResponseProof(runtimeToken, readinessNonce, readinessIdentity)
      let pollAttempt = 0
      while (withinDeadline()) {
        let authenticated = false
        try {
          const remaining = deadline - performance.now()
          if (remaining <= 0) break
          const probeTimeoutMs = Math.max(1, Math.floor(Math.min(1000, remaining)))
          const authority = `127.0.0.1:${String(claimedPort)}`
          progress.readinessProbes += 1
          const response = await fetch(`http://${authority}${RUNTIME_READINESS_PATH}`, {
            method: 'GET',
            headers: {
              host: authority,
              [RUNTIME_READINESS_NONCE_HEADER]: readinessNonce,
              [RUNTIME_READINESS_REQUEST_HEADER]: readinessRequest,
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
          })
          if (response.ok) {
            const value: unknown = await readResponseJson(response, this.cfg.upstreamResponseLimitBytes)
            const body = typeof value === 'object' && value !== null && !Array.isArray(value)
              ? value as Record<string, unknown>
              : undefined
            const identity = typeof body?.runtime === 'object' && body.runtime !== null && !Array.isArray(body.runtime)
              ? body.runtime as Record<string, unknown>
              : undefined
            if (body?.version !== 1
              || identity?.kind !== readinessIdentity.kind
              || identity?.id !== readinessIdentity.id
              || identity?.generation !== readinessIdentity.generation
              || identity?.runtimeId !== readinessIdentity.runtimeId
              || !sameRuntimeReadinessProof(readinessExpected, body.proof)) {
              throw new Error('runtime readiness identity proof did not match the launched instance')
            }
            authenticated = true
          } else await response.body?.cancel()
        } catch (_unavailableReadinessProbe) {
          // Transport, response data and challenge proofs can remain unavailable during startup.
        }
        if (!withinDeadline()) break
        if (authenticated) {
          progress.mark('readinessAuthenticated')
          const registered = this.resources === undefined || await this.resources.registered(runtime.target, generation)
          if (!withinDeadline()) break
          if (registered) {
            if (this.resources !== undefined) progress.mark('registrationVerified')
            await this.repository.markReady(runtime.target, generation)
            progress.mark('readyPublished')
            if (!withinDeadline()) break
            if (selection) {
              released = selection
              await this.repository.finishPluginAttempt!(runtime.target, generation, selection.id)
              if (!withinDeadline()) break
            }
            return { port: claimedPort, generation, ...(runtime.target.runtimeId === undefined ? {} : { runtimeId: runtime.target.runtimeId }) }
          }
        }
        const remaining = deadline - performance.now()
        if (remaining <= 0) break
        const nextDelayMs = READINESS_POLL_SCHEDULE_MS[Math.min(pollAttempt, READINESS_POLL_SCHEDULE_MS.length - 1)]!
        pollAttempt += 1
        try { await delay(Math.min(nextDelayMs, remaining), undefined, { signal }) }
        catch (error) {
          if (signal.aborted) throw new RuntimeCapacityError('cancelled')
          throw error
        }
      }
      progress.readinessFailure ??= 'readiness-timeout'
      throw new Error(`instance for ${runtime.runtimeKey ?? runtime.username} failed to become ready on port ${claimedPort}`)
    } catch (error) {
      // A failed post-beginStart path must never strand the durable row in
      // `starting`; terminate the child first, then publish the stopped state.
      const failure = signal.aborted || (error instanceof RuntimeCapacityError && error.reason === 'cancelled')
        ? 'ignore' : profileChanged ? 'profile-changed' : progress.readinessFailure
      let terminated = proc === undefined
      if (proc !== undefined) {
        if (selection && (released || failure !== 'ignore')) {
          this.unconfirmedSelections.set(proc, { released: selection, failure })
          try { await this.repository.retainPluginAttempt!(runtime.target, generation, selection, failure) }
          catch (recordError: unknown) {
            console.error(`[gateway] failed to persist an unconfirmed selection for ${key}:`, recordError)
          }
        }
        try { await proc.terminate(STOP_GRACE_MS); terminated = true } catch (cleanupError: unknown) {
          console.error(`[gateway] failed to terminate instance ${key}:`, cleanupError)
        }
      }
      if (terminated) {
        try {
          await this.publishQuiescence(runtime.target, generation, 'failed', failure, released)
          if (this.procs.get(key) === proc) this.procs.delete(key)
        } catch (cleanupError: unknown) {
          console.error(`[gateway] failed to roll back instance ${key}:`, cleanupError)
        }
      }
      throw error
    }
  }

  /**
   * Verify the assigned instance port is bindable before spending a generation.
   * The row being started is already stopped — its credential hash was cleared,
   * so no owner evidence can attribute a holder; dead-leader orphan groups are
   * reaped on the control path instead. An occupied port therefore belongs to
   * a process outside ownership evidence, and the instance moves to a freshly
   * allocated port instead of looping EADDRINUSE through the readiness deadline.
   * @param target - Runtime assignment whose port may be reassigned.
   * @param port - assigned instance port.
   * @param signal - caller cancellation.
   * @returns the port the child must bind — unchanged or freshly allocated.
   */
  private async reclaimInstancePort(target: RuntimeTarget, port: number, signal: AbortSignal): Promise<number> {
    if (await this.instancePortFree(port, signal)) return port
    for (let attempt = 0; attempt < PORT_REASSIGN_ATTEMPTS; attempt += 1) {
      const reassigned = await this.repository.reassignPort?.(target)
      if (reassigned === undefined) {
        throw new Error(`instance port ${String(port)} for ${targetKey(target)} is occupied and cannot be reassigned`)
      }
      if (await this.instancePortFree(reassigned, signal)) {
        console.error(`[gateway] instance port ${String(port)} for ${targetKey(target)} is held by a foreign process; reassigned to ${String(reassigned)}`)
        return reassigned
      }
    }
    throw new Error(`instance ports for ${targetKey(target)} remained occupied after ${String(PORT_REASSIGN_ATTEMPTS)} reassignments`)
  }

  /**
   * Probe whether a real process serves the instance's loopback port. Refused
   * or immediately dropped connections mean nothing owns it — including a
   * forwarding relay with no upstream, which closes the probe untouched. Any
   * bytes or a connection still held at the deadline count as an occupant so
   * a spawn never binds blindly over a stale holder.
   */
  private async instancePortFree(port: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) throw new RuntimeCapacityError('cancelled')
    return await new Promise<boolean>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port })
      let bytes = 0
      const finish = (free: boolean) => { clearTimeout(timer); signal.removeEventListener('abort', aborted); socket.destroy(); resolve(free) }
      const aborted = () => { clearTimeout(timer); socket.destroy(); reject(new RuntimeCapacityError('cancelled')) }
      const timer = setTimeout(() => finish(false), PORT_PROBE_TIMEOUT_MS)
      signal.addEventListener('abort', aborted, { once: true })
      socket.on('data', (chunk: Buffer) => { bytes += chunk.length; finish(false) })
      socket.once('error', (error: NodeJS.ErrnoException) => {
        // A refused connection is the only unconditional 'free' verdict; a
        // reset after accept still means a listener dropped an empty probe.
        finish(error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' && bytes === 0)
      })
      socket.once('close', () => finish(bytes === 0))
    })
  }

  async reapIdle(): Promise<number> {
    await this.initialized
    const cutoff = Date.now() - this.cfg.idleTimeoutMs
    const targets = await this.repository.idleTargets(cutoff)
    let stopped = 0
    const seen = new Set<string>()
    for (const target of targets) {
      const key = targetKey(target)
      if (seen.has(key)) continue
      seen.add(key)
      const didStop = await this.serialize(target, async () => {
        const pending = this.pendingTouch.get(key)
        if (pending !== undefined) {
          if (pending.at > cutoff) {
            await this.repository.touch(target, pending.at, pending.generation)
            this.lastTouchAt.set(leaseKey(target, pending.generation), pending.at)
          }
          if (this.pendingTouch.get(key) === pending) this.pendingTouch.delete(key)
        }
        // Re-check the durable idle predicate after waiting for queued touch
        // and lease operations. The initial query is only a candidate scan.
        const stillIdle = await this.repository.idleTarget(target, cutoff)
        if (!stillIdle
          || (this.wsTotals.get(targetKey(target)) ?? 0) > 0
          || (this.operationTotals.get(targetKey(target)) ?? 0) > 0) return false
        const generation = await this.confirmHostIdle(target)
        if (generation === undefined) return false
        if (!await this.repository.idleTarget(target, cutoff)) return false
        return await this.terminate(target, 'idle', { expectedGeneration: generation, idleCutoff: cutoff }) !== undefined
      })
      if (didStop) stopped += 1
    }
    return stopped
  }

  /**
   * Reconcile durable rows with observed processes on this node. Ready rows
   * whose process can no longer be confirmed alive are published `failed`;
   * desired-running and recently used legacy stops restart through ordinary passive
   * admission. An obsolete managed connection also recovers through passive
   * admission once the Host confirms idle work. Manual, access-change and on-demand idle stops are never
   * reverted, and reconcile retries a consecutive failure streak behind an
   * exponential backoff instead of stopping permanently or churning every tick.
   * @returns per-tick counts for operator visibility.
   */
  async reconcile(): Promise<{ failed: number; warmed: number; deferred: number }> {
    await this.initialized
    const summary = { failed: 0, warmed: 0, deferred: 0 }
    for (const key of [...this.residentLeases.keys()]) {
      const target = targetFromKey(key)
      try {
        const snapshot = await this.repository.snapshotOf(target)
        if (snapshot === null) continue
        if (snapshot.state === 'stopping') {
          // A gateway restart abandons in-flight terminations; finish the stop
          // on the serialized lane under the row's recorded reason — fenced to
          // the observed generation so a racing replacement is never cancelled
          // or stopped, and a `manual` stop never warms back.
          const settled = await this.dispatch(target, resolved => this.serialize(resolved, async () => {
            const current = await this.repository.snapshotOf(resolved)
            if (current === null || current.state !== 'stopping' || current.generation !== snapshot.generation) return false
            const reason = await this.repository.stopReasonOf(resolved) ?? 'failed'
            return await this.terminate(resolved, reason, { expectedGeneration: snapshot.generation }) !== undefined
          }), true)
          if (!settled) continue
          summary.failed += 1
          continue
        }
        if (snapshot.state !== 'ready') {
          // An expired start enters termination on its generation's lifecycle
          // lane. The deadline does not establish process quiescence.
          if (snapshot.state !== 'starting' || Date.now() - snapshot.startedAt <= this.cfg.readinessTimeoutMs) continue
          const settled = await this.dispatch(target, resolved => this.serialize(resolved, async () => {
            const current = await this.repository.snapshotOf(resolved)
            if (current === null || current.state !== 'starting' || current.generation !== snapshot.generation) return false
            if (Date.now() - current.startedAt <= this.cfg.readinessTimeoutMs) return false
            return await this.terminate(resolved, 'failed', { expectedGeneration: snapshot.generation }) !== undefined
          }), true)
          if (!settled) continue
          summary.failed += 1
          this.recordReconcileFailure(key)
          continue
        }
        const tracked = this.procs.get(key)
        let dead = false
        if (tracked !== undefined) {
          try {
            dead = tracked.isAlive === undefined ? tracked.hasExited() : !await tracked.isAlive()
          } catch { /* unavailable supervision is not death evidence */ }
        } else {
          let endpoint: Awaited<ReturnType<InstanceManager['liveEndpoint']>> = null
          try { endpoint = await this.supervisedEndpoint(snapshot) }
          catch (error) {
            if (!(error instanceof RuntimeStartBlockedError)) throw error
            continue
          }
          if (endpoint !== null) { this.noteReconcileAlive(key); continue }
          // An unregistered row is a resource-publication gap, not death evidence.
          dead = this.resources === undefined || await this.resources.registered(snapshot.target, snapshot.generation)
        }
        if (!dead) { this.noteReconcileAlive(key); continue }
        const settled = await this.dispatch(target, resolved => this.serialize(resolved, async () => {
          // The probe ran outside the per-target slot; a racing start may have
          // replaced the dead generation — act only on the observed one, and
          // never abort the in-flight starts a `stop()` call would cancel.
          const current = await this.repository.snapshotOf(resolved)
          if (current === null || current.state !== 'ready' || current.generation !== snapshot.generation) return false
          return await this.terminate(resolved, 'failed', { expectedGeneration: snapshot.generation }) !== undefined
        }), true)
        if (!settled) continue
        summary.failed += 1
        this.recordReconcileFailure(key)
      } catch (error) {
        console.error(`[gateway] reconcile probe for ${key} failed:`, error)
      }
    }
    const cutoff = Date.now() - this.cfg.reconcile.warmWindowMs
    for (const target of await this.repository.warmTargets?.(cutoff) ?? []) {
      const key = targetKey(target)
      const recovery = this.reconcileRecovery.get(key)
      if (recovery !== undefined && Date.now() < recovery.retryAt) { summary.deferred += 1; continue }
      try {
        const subject = await this.warmSubject(target)
        if (subject === undefined) continue
        await this.startRequest(subject, 'passive', undefined, { recordActivity: false }).completion
        summary.warmed += 1
      } catch (error) {
        if (error instanceof RuntimeStartBlockedError || error instanceof RuntimeCapacityError) {
          // Eligibility and admission-pressure refusals consumed no
          // generation; defer one base interval without growing the streak.
          const entry = recovery ?? { failures: 0, retryAt: 0 }
          entry.retryAt = Date.now() + this.cfg.reconcile.backoffBaseMs
          this.reconcileRecovery.set(key, entry)
          summary.deferred += 1
          continue
        }
        console.error(`[gateway] reconcile warm for ${key} failed:`, error)
        this.recordReconcileFailure(key)
      }
    }
    return summary
  }

  /**
   * Track continuous liveness for a target with a recorded failure streak;
   * staying ready past the stable window closes the streak.
   */
  private noteReconcileAlive(key: string): void {
    const entry = this.reconcileRecovery.get(key)
    if (entry === undefined) return
    entry.readySince ??= Date.now()
    if (Date.now() - entry.readySince >= this.cfg.reconcile.stableMs) this.reconcileRecovery.delete(key)
  }

  /**
   * Count a confirmed death or launch failure and delay the next automatic
   * attempt exponentially — never permanently, so a crash-looping runtime
   * still recovers instead of waiting for the next Gateway boot.
   */
  private recordReconcileFailure(key: string): void {
    const entry = this.reconcileRecovery.get(key) ?? { failures: 0, retryAt: 0 }
    entry.failures += 1
    delete entry.readySince
    const shift = Math.min(entry.failures - 1, 20)
    entry.retryAt = Date.now() + Math.min(this.cfg.reconcile.backoffMaxMs, this.cfg.reconcile.backoffBaseMs * 2 ** shift)
    this.reconcileRecovery.set(key, entry)
  }

  /**
   * Build the launch subject for a warmable target from its current owner
   * row. Personal policy refills account facts at admission, so id and
   * username suffice to address it.
   */
  private async warmSubject(target: RuntimeTarget): Promise<RuntimeSubject | undefined> {
    const owner = await this.repository.owner(target)
    if (owner === null || owner.projectKind === 'steward') return undefined
    if (target.kind === 'user') {
      return { id: owner.id, username: owner.username, homePath: owner.homePath, runtimeId: target.runtimeId } as PersonalRuntime
    }
    return { kind: 'project', id: target.id, name: owner.name ?? '', path: owner.homePath,
      ...(target.runtimeId === undefined ? {} : { runtimeId: target.runtimeId }) }
  }

  private async confirmHostIdle(target: RuntimeTarget, expiredGeneration?: number): Promise<number | undefined> {
    const proc = this.procs.get(targetKey(target))
    if (proc === undefined) return undefined
    const generation = this.procGenerations.get(proc)
    if (generation === undefined || (expiredGeneration !== undefined && generation !== expiredGeneration)) return undefined
    try {
      const snapshot = await this.repository.snapshotOf(target)
      if (snapshot === null || snapshot.state !== 'ready' || snapshot.generation !== generation) return undefined
      const reconnect = expiredGeneration !== undefined && this.security.reconnectProbeKey !== undefined
      let token = this.procTokens.get(proc)
      if (reconnect) {
        const digest = await this.repository.credentialHashOf(target, generation)
        if (digest === null) return undefined
        token = this.security.reconnectProbeKey?.(digest)
      }
      if (token === undefined) return undefined
      const identity = { kind: target.kind, id: target.id, generation }
      const nonce = (reconnect ? 'reconnect.' : '') + randomBytes(32).toString('base64url')
      const authority = `127.0.0.1:${String(snapshot.port)}`
      const response = await fetch(`http://${authority}${RUNTIME_READINESS_PATH}`, {
        redirect: 'error',
        headers: { host: authority, [RUNTIME_READINESS_NONCE_HEADER]: nonce,
          [RUNTIME_READINESS_REQUEST_HEADER]: runtimeReadinessRequestProof(token, nonce, identity) },
        signal: AbortSignal.timeout(this.cfg.runtimeRequestTimeoutMs),
      })
      if (response.status !== 200) { await response.body?.cancel(); return undefined }
      const value = await readResponseJson(response, 4096)
      if (typeof value !== 'object' || value === null) return undefined
      const body = value as { version?: unknown; runtime?: { kind?: unknown; id?: unknown; generation?: unknown; runtimeId?: unknown };
        idle?: { policy?: unknown; canStop?: unknown; proof?: unknown } }
      if (body.version !== 1 || body.runtime?.kind !== target.kind || body.runtime.id !== target.id
        || body.runtime.generation !== generation || body.runtime.runtimeId !== target.runtimeId
        || (body.idle?.policy !== 'on-demand' && !(reconnect && body.idle?.policy === 'resident'))
        || body.idle.canStop !== true || this.procs.get(targetKey(target)) !== proc) return undefined
      return sameRuntimeReadinessProof(runtimeIdleResponseProof(token, nonce, identity, body.idle.policy, true), body.idle.proof)
        ? generation : undefined
    } catch (error) {
      console.warn('[gateway] idle confirmation unavailable; retaining Runtime until a later successful check',
        { runtime: targetKey(target), generation, error: error instanceof Error ? error.name : 'unknown' })
      return undefined
    }
  }

  /**
   * Stop an assignment after current administrative admission when supplied.
   * @param target - runtime assigned to this node.
   * @param reason - durable stop reason.
   * @param administratorUserId - checked before queued-start cancellation and again at stop intent; omission permits trusted maintenance.
   * @returns stopped generation and Session shutdown evidence after process and accounting confirmation.
   */
  async stop(target: RuntimeTargetInput, reason: RuntimeStopReason = 'manual', administratorUserId?: number): Promise<RuntimeStopReceipt> {
    if (administratorUserId !== undefined) {
      await this.initialized
      await this.repository.authorizeAdministrator(administratorUserId)
    }
    if (targetOf(target).kind === 'project' && await this.isSteward(targetOf(target))) throw new CollaborationDeniedError('steward-reserved')
    this.cancelStarts(target)
    return this.dispatch(target, resolved => this.serialize(resolved, async () => {
      if (administratorUserId !== undefined) await this.repository.authorizeAdministrator(administratorUserId)
      const receipt = await this.terminate(resolved, reason, { administratorUserId })
      if (receipt === undefined) throw new RuntimeStopError(new Error('Runtime generation changed during stop'))
      return receipt
    }), true)
  }

  /**
   * Settle an owner's current assignments and any retained local generations before acknowledging an access change.
   * @param owner - account or project from the committed access revision.
   * @returns completion after confirmed process cleanup; uncertain local ownership rejects.
   */
  async stopForAccessChange(owner: RuntimeTarget): Promise<void> {
    for (const target of await this.targetsForOwner(owner)) {
      this.cancelStarts(target)
      await this.dispatch(target, resolved => this.serialize(resolved, async () => {
        try {
          const receipt = await this.terminate(resolved, 'access-change')
          if (receipt === undefined) throw new RuntimeGenerationConflictError()
        } catch (error) {
          if (!(error instanceof RuntimeAssignmentMissingError) || resolved.runtimeId === undefined) throw error
          const key = targetKey(resolved)
          const proc = this.procs.get(key)
          if (proc !== undefined) {
            const generation = this.procGenerations.get(proc)
            if (generation === undefined) throw new Error(`Runtime ${key} has no confirmed process generation`)
            await proc.terminate(STOP_GRACE_MS)
            await this.reclaimResources(resolved, proc)
            if (this.procs.get(key) !== proc && this.procs.has(key)) throw new RuntimeGenerationConflictError()
            this.forgetReferences(resolved, generation, true)
            this.procs.delete(key)
            this.releaseResident(key)
          } else if (this.residentLeases.has(key)) {
            throw new Error(`Runtime ${key} termination cannot be confirmed`)
          }
          this.preparations.delete(key)
        }
      }), true)
    }
  }

  /**
   * Confirm quiescence and retain the stop operation through the callback; only confirmed termination permits stopped publication on failure.
   * @param target - runtime whose starts and stops remain serialized
   * @param operation - work receiving the stop receipt and the database lease when available
   * @param actorUserId - authenticated administrator checked with the initial stop transition before cancellation or termination; omission permits trusted lifecycle maintenance.
   * @param expectedGeneration - reviewed process generation; a mismatch refuses before cancelling starts or reserving a destructive operation.
   * @param purpose - operation recorded on the lease. Reserved maintenance projects reject all stop purposes.
   * @returns the operation result
   */
  async withStopped<T>(target: RuntimeTargetInput, operation: (lease: RuntimeStopLease | undefined, receipt: RuntimeStopReceipt) => Promise<T>, actorUserId?: number, expectedGeneration?: number,
    purpose: RuntimeStopPurpose = 'destructive'): Promise<T> {
    await this.initialized
    const selected = targetOf(target)
    if (await this.isSteward(selected)) throw new CollaborationDeniedError('steward-reserved')
    if (purpose === 'content-publication' && (this.repository.acquireStopLease === undefined || this.repository.confirmStopLease === undefined)) {
      throw new RuntimeStopError(new Error('Content publication requires process-owned quiescence confirmation.'))
    }
    if (this.repository.acquireStopLease !== undefined) {
      if (this.processOwner === undefined || this.repository.releaseStopLease === undefined) {
        throw new RuntimeStopError(new Error('Distributed destructive operations require Gateway process ownership'))
      }
      let entered = false
      return this.processOwner.withOwnership(async owner => {
        entered = true
        const operationId = randomUUID() as RuntimeStopOperationId
        let lease: RuntimeStopLease
        try {
          await this.initialized
          lease = await this.repository.acquireStopLease!(targetOf(target), operationId, owner, actorUserId, expectedGeneration, purpose)
        }
        catch (error) {
          if (error instanceof CollaborationDeniedError || error instanceof RuntimeGenerationConflictError) throw error
          throw new RuntimeStopError(error)
        }
        let outcome: { kind: 'success'; value: T } | { kind: 'failure'; error: unknown }
        try { outcome = { kind: 'success', value: await this.withStoppedOperation({ ...targetOf(target), runtimeId: lease.runtimeId }, operation, lease,
          undefined, () => this.repository.confirmStopLease?.(operationId, owner)) } }
        catch (error) { outcome = { kind: 'failure', error } }
        try { await this.repository.releaseStopLease!(operationId, owner) }
        catch (error) {
          if (outcome.kind === 'failure') throw new AggregateError([outcome.error, error], 'Destructive work and operation release failed')
          throw new RuntimeStopError(error)
        }
        if (outcome.kind === 'failure') throw outcome.error
        return outcome.value
      }).catch((error: unknown) => {
        if (!entered) throw new RuntimeStopError(error)
        throw error
      })
    }
    let stoppedBeforeAdmission: number | undefined
    if (actorUserId !== undefined || expectedGeneration !== undefined) {
      try {
        await this.initialized
        const generation = await this.repository.generationOf(targetOf(target))
        if (expectedGeneration !== undefined && generation !== expectedGeneration) throw new RuntimeGenerationConflictError()
        if (await this.repository.stateOf(targetOf(target)) === 'stopped') stoppedBeforeAdmission = generation
        if (!await this.repository.markStopping(targetOf(target), generation, 'manual', actorUserId)) {
          throw new RuntimeStartBlockedError('unavailable', 'The Runtime generation changed before termination. Retry the operation.')
        }
      } catch (error) {
        if (error instanceof CollaborationDeniedError || error instanceof RuntimeGenerationConflictError) throw error
        throw new RuntimeStopError(error)
      }
    }
    return this.withStoppedOperation(target, operation, undefined, stoppedBeforeAdmission)
  }

  private async withStoppedOperation<T>(target: RuntimeTargetInput, operation: (lease: RuntimeStopLease | undefined, receipt: RuntimeStopReceipt) => Promise<T>, lease?: RuntimeStopLease,
    stoppedBeforeAdmission?: number, confirm?: () => void | Promise<void>): Promise<T> {
    this.cancelStarts(target)
    return this.dispatch(target, resolved => this.serialize(resolved, async () => {
      let receipt: RuntimeStopReceipt | undefined
      try { receipt = await this.terminate(resolved, 'manual', { expectedGeneration: lease?.generation, holdStopping: true,
        stoppedBeforeAdmission: lease?.wasStopped === true ? lease.generation : stoppedBeforeAdmission }) }
      catch (error) {
        if (error instanceof CollaborationDeniedError) throw error
        throw new RuntimeStopError(error)
      }
      if (receipt === undefined) throw new RuntimeStopError(new Error('Runtime generation changed before destructive work'))
      await confirm?.()
      let outcome: { kind: 'success'; value: T } | { kind: 'failure'; error: unknown }
      try { outcome = { kind: 'success', value: await operation(lease, receipt) } }
      catch (error) { outcome = { kind: 'failure', error } }
      try {
        await this.repository.markStopped(resolved, receipt.generation, 'manual')
        await this.resources?.stopped(resolved, receipt.generation)
      }
      catch (error) {
        if (outcome.kind === 'failure') throw new AggregateError([outcome.error, error], 'Destructive work and stopped-state publication failed')
        throw new RuntimeStopError(error)
      }
      if (outcome.kind === 'failure') throw outcome.error
      return outcome.value
    }), true)
  }

  /**
   * Terminate via the tracked handle, or re-attach first for an instance a
   * previous gateway process started (systemd survivors). Assumes the caller
   * holds the per-user op slot.
   */
  private async terminate(
    target: RuntimeTarget, reason: RuntimeStopReason, options: RuntimeTerminationOptions = {},
  ): Promise<RuntimeStopReceipt | undefined> {
    await this.initialized
    const { expectedGeneration, holdStopping = false, stoppedBeforeAdmission, administratorUserId, idleCutoff, drain } = options
    const key = targetKey(target)
    let proc = this.procs.get(key)
    const generation = expectedGeneration ?? await this.repository.generationOf(target)
    if (proc !== undefined && this.procGenerations.get(proc) === undefined) throw new Error(`Runtime ${key} has no confirmed process generation`)
    if (proc !== undefined && this.procGenerations.get(proc) !== generation) {
      if (expectedGeneration !== undefined) return
      if (administratorUserId !== undefined) await this.repository.authorizeAdministrator(administratorUserId)
      await proc.terminate(STOP_GRACE_MS)
      await this.reclaimResources(target, proc)
      this.forgetReferences(target, this.procGenerations.get(proc)!, false)
      if (this.procs.get(key) === proc) this.procs.delete(key)
      proc = undefined
    }
    const recover = proc === undefined && this.launcher.attach !== undefined
      && (this.residentLeases.has(key) || (await this.repository.stateOf(target) !== 'stopped' && stoppedBeforeAdmission !== generation))
    const credentialHash = recover
      ? await this.repository.credentialHashOf(target, generation) : null
    if (drain?.expired() === true) return undefined
    const current = reason === 'idle'
      ? idleCutoff !== undefined && await this.repository.markIdleStopping?.(target, generation, idleCutoff) === true
      : administratorUserId === undefined ? await this.repository.markStopping(target, generation, reason)
        : await this.repository.markControlStopping(target, generation, reason, administratorUserId)
    if (!current && (reason === 'idle' || drain !== undefined)) return undefined
    if (!current && expectedGeneration === undefined) {
      throw new RuntimeStartBlockedError('unavailable', 'The Runtime generation changed before termination. Retry the operation.')
    }
    if (!current && proc === undefined) return
    if (current) this.preparations.delete(key)
    if (recover) {
      proc = await this.attachSurvivor(target, generation, credentialHash)
      if (proc !== undefined && !this.procs.has(key)) this.procs.set(key, proc)
    }
    if (proc === undefined && (this.residentLeases.has(key) || drain !== undefined)) {
      throw new Error(`Runtime ${key} termination cannot be confirmed`)
    }
    if (drain?.expired() === true) return undefined
    const graceMs = this.cfg.launcher === 'local' && (reason === 'manual' || reason === 'shutdown' || options.reconnect === true)
      ? this.cfg.localRuntimeShutdownGraceMs : STOP_GRACE_MS
    let shutdownOutcome: RuntimeShutdownOutcome = 'unconfirmed'
    let allocationRuledOut = false
    try { shutdownOutcome = await proc?.terminate(graceMs) ?? 'unconfirmed' }
    catch (error) {
      if (!(error instanceof LocalRuntimeOwnerEvidenceMissingError) || reason !== 'failed' || !current
        || this.resources === undefined || !await this.repository.unallocatedStopping?.(target, generation)) throw error
      allocationRuledOut = true
    }
    drain?.terminated(shutdownOutcome)
    await this.resources?.stopped(target, generation, 'retain')
    const unconfirmed = proc && this.unconfirmedSelections.get(proc)
    const published = current && (holdStopping || (unconfirmed
      ? await this.repository.markStopped(target, generation, reason, unconfirmed.failure, unconfirmed.released)
      : await this.repository.markStopped(target, generation)))
    if (drain !== undefined && !published) throw new RuntimeGenerationConflictError()
    if (!holdStopping) await this.resources?.stopped(target, generation)
    if (this.procs.get(key) === proc || !this.procs.has(key)) {
      this.procs.delete(key)
      this.releaseResident(key)
    }
    this.forgetReferences(target, generation, published)
    if (proc !== undefined && shutdownOutcome !== 'confirmed' && !allocationRuledOut) {
      console.warn('[gateway] Runtime stopped with incomplete Session shutdown evidence', { runtime: key, generation, reason, shutdownOutcome })
    }
    return { generation, shutdownOutcome }
  }

  private forgetReferences(target: RuntimeTarget, generation: number, includeUnversioned: boolean): void {
    const generationKey = leaseKey(target, generation)
    this.lastTouchAt.delete(generationKey)
    const runtimeKey = targetKey(target)
    if (includeUnversioned || this.pendingTouch.get(runtimeKey)?.generation === generation) {
      this.pendingTouch.delete(runtimeKey)
    }
    for (const [references, totals] of [[this.wsRefs, this.wsTotals], [this.operationRefs, this.operationTotals]] as const) {
      for (const key of [...(includeUnversioned ? [runtimeKey] : []), generationKey]) {
        this.adjustLeaseTotal(totals, target, -(references.get(key) ?? 0))
        references.delete(key)
      }
    }
  }

  /** Reclaim the generation owned by this handle, never a newer database generation. */
  private async reclaimResources(target: RuntimeTarget, proc: InstanceProc): Promise<void> {
    if (this.resources === undefined) return
    const generation = this.procGenerations.get(proc)
    if (generation === undefined) throw new Error(`Runtime ${targetKey(target)} has no confirmed accounting generation`)
    await this.resources.stopped(target, generation)
  }

  /** Deny new work before freeing credits, then wake queues again after the stopped row commits. */
  private async publishQuiescence(target: RuntimeTarget, generation: number, reason: RuntimeStopReason,
    failure?: SelectionFailure, released?: PendingSelection): Promise<void> {
    await this.repository.markStopping(target, generation, reason)
    await this.resources?.stopped(target, generation, 'retain')
    await this.repository.markStopped(target, generation, reason, failure, released)
    await this.resources?.stopped(target, generation)
  }

  /**
   * Rebuild the process identity of a supervisor-owned unit this Gateway did
   * not launch. Read-only against the instance row: no state transition,
   * credential rotation, or policy/profile write happens here.
   */
  private async attachSurvivor(target: RuntimeTarget, generation: number, credentialHash: string | null): Promise<InstanceProc | undefined> {
    const row = await this.repository.owner(target)
    if (row === null) return undefined
    const layout = row.kind === 'user' ? personalRuntimeLayout(this.cfg, { ...row, runtimeId: target.runtimeId }) : undefined
    const runtimeKey = layout?.runtimeKey ?? `project-${String(row.id)}`
    const steward = row.projectKind === 'steward' && this.cfg.steward.enabled
    const proc = this.launcher.attach!({
      generation,
      credentialHash,
      bootId: await this.repository.bootIdOf?.(target, generation) ?? null,
      kind: row.kind,
      ownerId: row.id,
      username: row.username,
      runtimeKey,
      systemUser: row.kind === 'user' ? `harness-${row.username}`
        : steward ? this.cfg.steward.runtimeUser : this.cfg.projectRuntimeUser,
      privileged: steward,
      resident: steward,
      port: await this.portOf(target),
      homePath: row.homePath,
      dshHome: row.dshHome??layout?.dshHome ?? join(this.cfg.projectRuntimesRoot, String(row.id), 'dsh'),
    })
    this.procGenerations.set(proc, generation)
    return proc
  }

  private trackProcess(target: RuntimeTarget, generation: number, proc: InstanceProc): () => boolean {
    const key = targetKey(target)
    this.procGenerations.set(proc, generation)
    this.procs.set(key, proc)
    const tracked = () => this.closedStartRequest === undefined && this.procs.get(key) === proc
    const exited = proc.exited ?? proc.observeExit?.(tracked)
    let notified = false
    void exited?.then(() => {
      if (!tracked()) return
      // The stop runs behind startup on the same lane. Readiness can stop polling before quiescence is confirmed.
      notified = true
      return this.serialize(target, async () => {
        if (tracked()) await this.terminate(target, 'failed', { expectedGeneration: generation })
      })
    }).catch((error: unknown) => { console.error(`[gateway] Runtime exit cleanup failed for ${key}:`, error) })
    return () => notified || proc.hasExited()
  }

  /** Apply one generation's lease delta to the O(1) runtime aggregate. */
  private adjustLeaseTotal(
    totals: Map<string, number>,
    target: RuntimeTarget,
    delta: number,
  ): void {
    if (delta === 0) return
    const key = targetKey(target)
    const next = Math.max(0, (totals.get(key) ?? 0) + delta)
    if (next === 0) totals.delete(key)
    else totals.set(key, next)
  }

  /**
   * Refuse new starts and cancel pending admission before the Gateway drains accepted writers.
   * Existing Runtime processes remain available until {@link stopAll} joins and stops them.
   */
  beginShutdown(): void {
    if (this.closedStartRequest !== undefined) return
    this.preparations.clear()
    const refused = Promise.reject<never>(new RuntimeCapacityError('closed'))
    void refused.catch((_closedStartRefusal: unknown) => {
      // Shutdown owns this refusal even when no subsequent caller observes either result.
    })
    this.closedStartRequest = { admission: refused, completion: refused }
    this.capacity.close()
    for (const controllers of this.startControllers.values()) for (const controller of controllers) controller.abort()
  }

  /**
   * Mint launch stamps before serving and inspect retained generations without interrupting work.
   * Incompatible or unknown launch identities refuse new forwarding until an explicit restart.
   * @returns compatible and pending-upgrade counts; neither category proves process quiescence.
   */
  async inspectUpgradeSurvivors(): Promise<{ compatible: number; pending: number }> {
    await this.initialized
    const targets = [...new Set([...this.procs.keys(), ...this.residentLeases.keys()])].map(key => targetFromKey(key))
    let stamps: LaunchStampSet
    try {
      stamps = this.stamps()
    } catch (error) {
      // Without a minted set every stamp is undecidable; keep survivors and
      // let per-request attach fences surface the launch-input failure.
      console.error('[gateway] launch stamps unavailable; survivors retained:', error)
      return { compatible: 0, pending: targets.length }
    }
    let compatible = 0
    for (const target of targets) {
      try {
        const snapshot = await this.repository.snapshotOf(target)
        if (snapshot !== null && snapshot.launchStamp !== null && stamps.stamps.has(snapshot.launchStamp)) compatible += 1
      } catch (error) {
        console.error(`[gateway] launch stamp read failed for ${targetKey(target)}:`, error)
      }
    }
    return { compatible, pending: targets.length - compatible }
  }

  /**
   * Terminate every adopted or tracked supervisor-owned target on this node.
   * @param reason - durable stop reason published for each drained target.
   * @returns completion after every target settled; rejects with the first failure.
   */
  async drainSurvivors(reason: RuntimeStopReason = 'shutdown'): Promise<void> {
    await this.initialized
    const targets = [...new Set([...this.procs.keys(), ...this.residentLeases.keys()])].map(key => targetFromKey(key))
    const failures = await this.drainTargets(targets, reason)
    if (failures.length > 0) throw failures[0]
  }

  /**
   * Drain every tracked and assigned node-local Runtime after closing start admission.
   * @returns a shared drain operation with per-generation stop evidence and a partial deadline report.
   */
  drainForShutdown(): RuntimeDrain {
    if (this.shutdownDrain !== undefined) return this.shutdownDrain
    this.beginShutdown()
    const records = new Map<string, RuntimeDrainEntry>()
    let inventory: RuntimeDrainReport['inventory'] = 'pending'
    let inventoryError: string | undefined
    let expired = false
    const describeFailure = (error: unknown): string => error instanceof Error ? error.name : 'UnknownError'
    const remember = (target: RuntimeTarget): void => {
      const key = targetKey(target)
      if (records.has(key)) return
      const proc = this.procs.get(key)
      const generation = proc === undefined ? null : this.procGenerations.get(proc) ?? null
      records.set(key, { target, generation, state: 'queued' })
    }
    const rememberOwned = (): void => {
      for (const key of new Set([...this.procs.keys(), ...this.residentLeases.keys()])) remember(targetFromKey(key))
    }
    const report = (): RuntimeDrainReport => {
      const runtimes = [...records.keys()].sort().map(key => records.get(key)!)
      return {
        inventory,
        ...inventoryError === undefined ? {} : { inventoryError },
        deadlineExceeded: expired,
        succeeded: !expired && inventory === 'complete'
          && runtimes.every(entry => entry.state === 'retained' || entry.state === 'stopped' && entry.shutdownOutcome === 'confirmed'),
        runtimes,
      }
    }
    rememberOwned()
    const completion = (async (): Promise<RuntimeDrainReport> => {
      try {
        await this.initialized
        await Promise.allSettled([...this.pendingStarts.values()].map(operation => operation.completion))
        if (expired) return report()
        records.clear()
        rememberOwned()
        for (const target of await this.repository.activeTargets()) remember(target)
        inventory = 'complete'
      } catch (error) {
        inventory = 'failed'
        inventoryError = describeFailure(error)
      }
      const targets = [...records.values()].map(entry => entry.target)
      await this.forEachDrainTarget(targets, async target => {
        const key = targetKey(target)
        const entry = records.get(key)!
        if (expired) return
        try {
          const retained = await this.isSteward(target)
          const generation = entry.generation ?? await this.repository.generationOf(target)
          records.set(key, { target, generation, state: retained ? 'retained' : 'queued' })
        } catch (error) {
          records.set(key, { target, generation: null, state: 'failed', error: describeFailure(error) })
        }
      })
      await this.forEachDrainTarget(targets, async target => {
        const key = targetKey(target)
        const entry = records.get(key)!
        if (expired || entry.state !== 'queued' || entry.generation === null) return
        const { generation } = entry
        let shutdownOutcome: RuntimeShutdownOutcome | undefined
        records.set(key, { target, generation, state: 'stopping' })
        try {
          await this.serialize(target, async () => {
            if (expired) return
            if (await this.repository.generationOf(target) !== generation) throw new RuntimeGenerationConflictError()
            if (expired) return
            const receipt = await this.terminate(target, 'shutdown', { expectedGeneration: generation, drain: {
              expired: () => expired,
              terminated: outcome => {
                shutdownOutcome = outcome
                records.set(key, { target, generation, state: 'stopping', shutdownOutcome: outcome })
              },
            } })
            if (receipt === undefined) {
              if (expired) return
              throw new RuntimeGenerationConflictError()
            }
            const snapshot = await this.repository.snapshotOf(target)
            if (snapshot?.generation !== generation || snapshot.state !== 'stopped') throw new RuntimeGenerationConflictError()
            records.set(key, { target, generation, state: 'stopped', shutdownOutcome: receipt.shutdownOutcome })
          })
        } catch (error) {
          records.set(key, { target, generation, state: 'failed', error: describeFailure(error),
            ...shutdownOutcome === undefined ? {} : { shutdownOutcome } })
        }
      })
      return report()
    })()
    return this.shutdownDrain = { completion, expire: () => { expired = true; return report() } }
  }

  /** Visit all targets with bounded concurrency. Callers contain each target's errors. */
  private async forEachDrainTarget(targets: readonly RuntimeTarget[], operation: (target: RuntimeTarget, workerIndex: number) => Promise<void>): Promise<void> {
    let cursor = 0
    const worker = async (workerIndex: number): Promise<void> => {
      for (;;) {
        const index = cursor
        cursor += 1
        const target = targets[index]
        if (target === undefined) return
        await operation(target, workerIndex)
      }
    }
    await Promise.all(Array.from(
      { length: Math.min(STOP_ALL_CONCURRENCY, targets.length) },
      (_, index) => worker(index),
    ))
  }

  private async isSteward(target: RuntimeTarget): Promise<boolean> {
    await this.initialized
    if (target.kind !== 'project') return false
    const kind = this.repository.projectKindOf === undefined ? (await this.repository.owner(target))?.projectKind
      : await this.repository.projectKindOf(target)
    return kind === 'steward'
  }

  /** Stop each target with bounded concurrency, collecting per-target failures. */
  private async drainTargets(targets: RuntimeTarget[], reason: RuntimeStopReason): Promise<unknown[]> {
    const failures = Array.from({ length: STOP_ALL_CONCURRENCY }, (): unknown[] => [])
    await this.forEachDrainTarget(targets, async (target, workerIndex) => {
      try {
        if (reason === 'shutdown' && await this.isSteward(target)) return
        await this.stop(target, reason)
      } catch (error) { failures[workerIndex]!.push(error) }
    })
    return failures.flat()
  }

  /**
   * Drain tracked and recovered local runtimes despite individual failures; retain configured supervisor units.
   * @param retainLocalSurvivors - skip terminating local-launcher survivors; graceful shutdown retains them for next-boot reattachment.
   * @returns completion after all workers settle; rejects with the first failed worker's original error
   */
  async stopAll(retainLocalSurvivors = false): Promise<void> {
    this.beginShutdown()
    await this.initialized
    await Promise.allSettled([...this.pendingStarts.values()].map(operation => operation.completion))
    // Graceful shutdown terminates locally owned children unless retention is
    // configured; supervisor units retain their independent lifecycle across a
    // Gateway restart regardless.
    if (this.launcher.instancesOutliveGateway || retainLocalSurvivors) return
    const targets = [...new Set([...this.procs.keys(), ...this.residentLeases.keys()])].map(key => targetFromKey(key))
    const failures = await this.drainTargets(targets, 'shutdown')
    if (failures.length > 0) throw failures[0]
  }
}
