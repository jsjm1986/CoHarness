/**
 * Instance launch drivers behind one seam. `LocalLauncher` (macOS dev) spawns
 * independently recoverable POSIX process groups; `SystemdLauncher` (Linux
 * production) renders one per-user confinement unit per start — grants become
 * kernel mount-namespace binds — and drives it through systemctl. A start
 * returns an {@link InstanceProc} handle; readiness stays the
 * InstanceManager's HTTP poll. systemctl runs through the injectable `run`
 * option so the driver's command sequence is unit-tested off a Linux host.
 * System accounts are deployment provisioning concerns (deploy/provision-user.sh).
 * InstanceManager prepares assigned Linux project-profile ownership before invoking the driver.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { GatewayConfig } from './config.ts'
import { scrubbedGatewayChildEnv } from './child-environment.ts'
import { runGatewayChildCommand } from './child-command.ts'
import { LocalRuntimeControl } from './local-runtime-control.ts'
import {
  LocalRuntimeOwnerStore, localRuntimeOwnerStores, pruneSupersededPreviousBootRecords,
  type LocalRuntimeOwnerLease, type LocalRuntimeOwnerRecord,
} from './local-runtime-owner.ts'
import {
  bootstrapLocalDarwinSupervisor, localDarwinLaunchdLabel, probeLocalDarwinCoalition,
  type LocalDarwinCoalitionProbe,
} from './local-runtime-darwin.ts'
import { probeLocalLinuxScope } from './local-runtime-linux.ts'
import { localBootstrapMessage, localKernelBootId, localSupervisorStagesSchema } from './local-runtime-protocol.ts'
import { nodeControlPaths } from './node-control-paths.ts'
import { RuntimeCapacityError } from './runtime-capacity.ts'
import type { RuntimeLaunchTiming } from './runtime-launch-timing.ts'
import { readSystemdShutdownReceipt, signalShutdownOutcome, systemdRuntimeShutdownReceipt, type RuntimeShutdownOutcome } from './runtime-shutdown.ts'
import { renderUserUnit, unitName, type GrantEntry, type SystemdOptions } from './systemd.ts'
import { DEFAULT_SYSTEMD_PROJECT_SUPERVISOR, readSystemdProjectSupervisor } from './systemd-project-supervisor.ts'

/** Owner-record poll cadence for launchd-owned supervisors, which give the Gateway no child `exit` event. */
const DARWIN_OWNER_EXIT_POLL_MS = 250

/**
 * Notify the Gateway when a tracked supervisor leaves `running` so lifecycle cleanup can confirm termination.
 * @param control - exact-generation controller whose owner record is observed.
 * @param intervalMs - delay between owner-record reads.
 * @param tracked - whether the Gateway still owns observation of this handle.
 * @returns after an exit indication or the end of observation. Read failures are retried while tracked.
 */
export function watchLocalOwnerExit(control: LocalRuntimeControl, intervalMs: number, tracked: () => boolean): Promise<void> {
  return new Promise<void>(resolve => {
    const poll = (): void => {
      if (!tracked() || control.hasExited()) { resolve(); return }
      void control.store.read().then(record => {
        if (!tracked() || record === undefined || record.phase !== 'running') { resolve(); return }
        setTimeout(poll, intervalMs).unref()
      }, () => { if (tracked()) setTimeout(poll, intervalMs).unref(); else resolve() })
    }
    setTimeout(poll, intervalMs).unref()
  })
}

/** Stable process identity and filesystem facts for one runtime. */
export interface RuntimeProcessIdentity {
  /** Runtime owner category. */
  kind: 'user' | 'project'
  /** Public numeric id of the runtime owner. */
  ownerId: number
  username: string
  /** Stable process/unit key. */
  runtimeKey: string
  /** Exact Linux account for systemd. */
  systemUser: string
  /** Whether the runtime receives administrator filesystem policy. */
  privileged?: boolean
  /** Whether the supervisor must keep this runtime alive (Restart=always). */
  resident?: boolean
  port: number
  /** Absolute writable home (also the instance cwd / workspace root). */
  homePath: string
  /** Absolute `$DSH_HOME` for this instance. */
  dshHome: string
  /** Both private paths come from a verified node-local recovery binding and must already exist. */
  retainedData?: true
}

/** Non-secret runtime facts available to policy projection. */
export interface RuntimePolicyIdentity extends RuntimeProcessIdentity {
  /** Monotonic instance generation assigned to this start. */
  generation: number
}

/** Supervisor identity remains distinct when a database restore reuses a generation number. */
export interface RuntimeSupervisorIdentity extends RuntimePolicyIdentity {
  /** SHA-256 of the issued bearer; null denotes a stopped or pre-credential legacy assignment. */
  credentialHash: string | null
  /** Host kernel boot UUID recorded when this generation started; null when absent. */
  bootId?: string | null
}

/** Gateway-owned recovery policy pinned before the Runtime imports plugins. */
export interface RuntimeRecoveryPolicy {
  /** Private immutable file delivered only to the selected process. */
  policyFile: string
  /** SHA-256 of the exact policy bytes approved for this start. */
  policySha256: string
}

/** Launch-only facts, including the credential delivered through a private channel. */
export interface LaunchRuntime extends RuntimeSupervisorIdentity {
  credentialHash: string
  gatewayCredential: string
  /** Absent for ordinary starts; recovery cannot inherit this from ambient environment. */
  recoveryPolicy?: RuntimeRecoveryPolicy
  /** Await node admission immediately before process allocation; absent in independent compositions. */
  beforeAllocation?: () => Promise<void>
  /** Cancellation remains live through asynchronous preparation and supervisor handoff. */
  signal?: AbortSignal
}

/** Handle over one launched instance. */
export interface InstanceProc {
  /** Resolve after the complete process range stops and delayed allocation is fenced. Return its Session shutdown evidence when available. */
  terminate(graceMs: number): Promise<RuntimeShutdownOutcome | void>
  /**
   * Whether the underlying process is known to have exited. A systemd unit is
   * not tracked through this handle (systemd supervises it), so callers should
   * prefer {@link isAlive} when the launcher supplies one.
   */
  hasExited(): boolean
  /** Process-owner exit notification; callers still await termination of any remaining descendants. */
  exited?: Promise<void>
  /** @param tracked - observation lifetime. @returns when exit is indicated or tracking ends. */
  observeExit?(tracked: () => boolean): Promise<void>
  /** Optional supervisor-backed liveness probe for processes not owned directly. */
  isAlive?(): Promise<boolean>
}

/** A failed launch whose process termination still needs confirmation by the lifecycle owner. */
export class RuntimeLaunchCleanupError extends Error {
  /**
   * @param process - handle retained until its termination succeeds.
   * @param cause - launch or cleanup failure.
   */
  constructor(readonly process: InstanceProc, cause: unknown) {
    super('Runtime launch cleanup could not be confirmed', { cause })
  }
}

/** One instance launch driver. */
export interface Launcher {
  /** Launch one instance. Rejection confirms cleanup, or carries a RuntimeLaunchCleanupError retaining the handle. */
  start(runtime: LaunchRuntime): Promise<InstanceProc>
  /**
   * Re-attach to an exact generation this gateway process did not start (present
   * after a Gateway failure). Recovery support is independent of graceful
   * shutdown retention.
   */
  attach?(runtime: RuntimeSupervisorIdentity): InstanceProc
  /** Whether graceful Gateway shutdown retains supervisor-owned instances for later reattachment. */
  readonly instancesOutliveGateway: boolean
  /** Read-only proof for every retained generation of this Runtime; omission means quiescence cannot be established. */
  assertQuiescent?(runtime:Pick<RuntimeProcessIdentity,'kind'|'ownerId'|'runtimeKey'>):Promise<void>
  /** Positively observed host kernel boot UUID for local supervision; persisted alongside generation claim. */
  kernelBootId?(signal?: AbortSignal): Promise<string>
}

/** Local driver with independently recoverable generation ownership. */
export class LocalLauncher implements Launcher {
  readonly instancesOutliveGateway = false
  private readonly homes = new Map<string, LocalRuntimeControl>()
  private cachedBootId: string | undefined
  private cachedDarwinProbe: LocalDarwinCoalitionProbe | null | undefined

  constructor(private readonly cfg: GatewayConfig) {}

  attach(runtime: RuntimeSupervisorIdentity): InstanceProc {
    const control = this.control(runtime)
    return process.platform === 'darwin' ? this.observeDarwinExit(control) : control
  }

  private observeDarwinExit(control: LocalRuntimeControl): InstanceProc {
    return Object.assign(control, { observeExit: (tracked: () => boolean) => watchLocalOwnerExit(control, DARWIN_OWNER_EXIT_POLL_MS, tracked) })
  }

  async assertQuiescent(runtime:Pick<RuntimeProcessIdentity,'kind'|'ownerId'|'runtimeKey'>):Promise<void>{
    const stores=await localRuntimeOwnerStores(nodeControlPaths(this.cfg.stateRoot).localRuntime,{node:this.cfg.computeNodeName,...runtime})
    for(const store of stores)await new LocalRuntimeControl(store,this.cfg.readinessTimeoutMs).assertQuiescent()
  }

  private control(runtime: RuntimeSupervisorIdentity): LocalRuntimeControl {
    if (runtime.credentialHash === null) throw new Error('Legacy local runtime ownership cannot be recovered automatically')
    return new LocalRuntimeControl(new LocalRuntimeOwnerStore(nodeControlPaths(this.cfg.stateRoot).localRuntime, {
      node: this.cfg.computeNodeName, kind: runtime.kind, ownerId: runtime.ownerId, runtimeKey: runtime.runtimeKey,
      generation: runtime.generation, credentialHash: runtime.credentialHash,
    }), this.cfg.readinessTimeoutMs, undefined, runtime.bootId)
  }

  /**
   * Read and cache the current host kernel boot UUID, pruning superseded stopped
   * earlier-boot owner records once per Gateway process.
   * @param signal - optional launch cancellation signal.
   * @returns canonical kernel boot UUID.
   */
  async kernelBootId(signal?: AbortSignal): Promise<string> {
    if (this.cachedBootId !== undefined) return this.cachedBootId
    const bootId = await localKernelBootId(signal).catch((error: unknown) => {
      if (signal?.aborted) throw new RuntimeCapacityError('cancelled')
      throw error
    })
    this.cachedBootId = bootId
    await pruneSupersededPreviousBootRecords(nodeControlPaths(this.cfg.stateRoot).localRuntime, bootId).catch((error: unknown) => {
      console.warn('[gateway] superseded previous-boot Runtime record cleanup failed', { error })
    })
    return bootId
  }

  /**
   * @param runtime - exact generation and private bootstrap inputs.
   * @param timing - collect milestones and request supervisor diagnostics when supplied; otherwise leave timing off.
   * @returns the generation's control handle after the supervisor acknowledges startup.
   */
  async start(runtime: LaunchRuntime, timing?: RuntimeLaunchTiming): Promise<InstanceProc> {
    if (runtime.signal?.aborted) throw new RuntimeCapacityError('cancelled')
    const previous = this.homes.get(runtime.dshHome)
    if (previous !== undefined) { await previous.terminate(0); this.homes.delete(runtime.dshHome) }
    timing?.mark('localBootIdStarted')
    const bootId = await this.kernelBootId(runtime.signal)
    timing?.mark('localBootIdReady')
    const control = this.control(runtime)
    const lease = await control.store.acquire()
    let allocationAttempted = false
    let supervisor: ChildProcess | undefined
    try {
      timing?.mark('localLeaseAcquired')
      const linuxScopeMode = await probeLocalLinuxScope(this.cfg.upstreamTimeoutMs, runtime.signal)
      let darwinProbe: LocalDarwinCoalitionProbe | undefined
      if (process.platform === 'darwin') {
        if (this.cachedDarwinProbe === undefined) {
          const probed = await probeLocalDarwinCoalition(this.cfg.upstreamTimeoutMs, runtime.signal).catch((error: unknown) => {
            if (runtime.signal?.aborted) throw new RuntimeCapacityError('cancelled')
            throw error
          })
          if (runtime.signal?.aborted) throw new RuntimeCapacityError('cancelled')
          this.cachedDarwinProbe = probed ?? null
        }
        darwinProbe = this.cachedDarwinProbe ?? undefined
      }
      const nativeRange = process.platform === 'win32'
        ? 'windows-job'
        : linuxScopeMode !== undefined
          ? 'linux-slice'
          : darwinProbe !== undefined
            ? 'darwin-coalition'
            : undefined
      const record = await lease.create(bootId, nativeRange)
      timing?.mark('localReservationWritten')
      const spec = localBootstrapMessage({
        kind: 'start', directory: control.store.directory, identity: control.store.identity, record,
        ...linuxScopeMode === undefined ? {} : { linuxScopeMode },
        ...darwinProbe === undefined ? {} : { darwinGatewayCoalitionId: darwinProbe.gatewayCoalitionId },
        ...timing === undefined ? {} : { reportTiming: true },
        command: this.cfg.dshCommand.map(a => a.replaceAll('{port}', String(runtime.port))),
        cwd: runtime.homePath, dshHome: runtime.dshHome, credential: runtime.gatewayCredential,
        logCapBytes: this.cfg.runtimeLogCapBytes, controlTimeoutMs: this.cfg.upstreamTimeoutMs,
        env: {
          // os.homedir() reads USERPROFILE on Windows and HOME elsewhere; both
          // are set so `~/documents` and friends resolve to the runtime owner.
          ...scrubbedGatewayChildEnv(), HOME: runtime.homePath, DSH_HOME: runtime.dshHome,
          ...(process.platform === 'win32' ? { USERPROFILE: runtime.homePath } : {}),
          DSH_DIRECTORY_GRANTS: join(runtime.dshHome, 'directory-grants.json'),
          DSH_MANAGED_DATA_MANIFEST: join(runtime.dshHome, 'managed-data.jsonl'), DSH_GATEWAY_CREDENTIAL_FD: '3',
          ...(process.platform === 'linux' ? { MALLOC_ARENA_MAX: '2' } : {}),
          NODE_COMPILE_CACHE: join(this.cfg.stateRoot, 'compile-cache'),
          TSX_TSCONFIG_PATH: join(this.cfg.dshRepoRoot, 'tsconfig.base.json'),
          ...(runtime.recoveryPolicy === undefined ? {} : {
            HGW_RECOVERY_POLICY_FILE: runtime.recoveryPolicy.policyFile,
            HGW_RECOVERY_POLICY_SHA256: runtime.recoveryPolicy.policySha256,
          }),
        },
      })
      const source = import.meta.url.endsWith('.ts')
      const entry = fileURLToPath(new URL(`./local-runtime-supervisor.${source ? 'ts' : 'js'}`, import.meta.url))
      const supervisorArgs = [...(source ? ['--import', import.meta.resolve('tsx/esm')] : []), entry, String(this.cfg.readinessTimeoutMs)]
      const supervisorEnv = {
        ...scrubbedGatewayChildEnv(),
        NODE_COMPILE_CACHE: join(this.cfg.stateRoot, 'compile-cache'),
        TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.run.json', import.meta.url)),
      }
      await runtime.beforeAllocation?.()
      if (await control.store.cancelled() || runtime.signal?.aborted) throw new RuntimeCapacityError('cancelled')
      let diagnostic: { stages: unknown } | undefined
      let exited: Promise<void> | undefined
      if (nativeRange === 'darwin-coalition') {
        diagnostic = await this.launchDarwinSupervisor({
          directory: control.store.directory,
          record,
          spec,
          lease,
          command: [process.execPath, ...supervisorArgs],
          cwd: this.cfg.dshRepoRoot,
          env: supervisorEnv,
          timing,
          signal: runtime.signal,
          onAllocated: () => { allocationAttempted = true },
        })
      } else {
        allocationAttempted = true
        // Windows cannot inherit the lease descriptor: the supervisor claims the
        // named-pipe lease itself, so no fd slot is passed and the launcher
        // releases its pipe as soon as the bootstrap is delivered.
        const stdio: ('ignore' | 'ipc' | number)[] = ['ignore', 'ignore', 'ignore', 'ipc']
        if (process.platform !== 'win32') stdio.push(lease.fd)
        timing?.mark('localSupervisorSpawnStarted')
        const child = supervisor = spawn(process.execPath, supervisorArgs, {
          cwd: this.cfg.dshRepoRoot, detached: true, stdio, env: supervisorEnv,
        })
        if (timing !== undefined && child.pid !== undefined) timing.mark('localSupervisorSpawned')
        exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
        diagnostic = await new Promise<{ stages: unknown } | undefined>((resolve, reject) => {
          const aborted = () => failed(new RuntimeCapacityError('cancelled'))
          const settled = () => { clearTimeout(timer); runtime.signal?.removeEventListener('abort', aborted) }
          const failed = (error: unknown) => { settled(); reject(error) }
          const timer = setTimeout(() => failed(new Error('Local runtime supervisor startup timed out')), this.cfg.readinessTimeoutMs)
          child.once('error', failed)
          child.once('exit', () => failed(new Error('Local runtime supervisor exited during startup')))
          child.on('message', (message: unknown) => {
            if (typeof message === 'object' && message !== null && 'kind' in message
              && 'nonce' in message && message.nonce === record.nonce) {
              if (message.kind === 'windows-job-unavailable') {
                failed(new Error('Windows Runtime start requires an available dedicated Job Object'))
                return
              }
              if (message.kind !== 'ready') return
              settled()
              resolve(spec.reportTiming === true && 'localSupervisorStagesMs' in message ? { stages: message.localSupervisorStagesMs } : undefined)
            }
          })
          runtime.signal?.addEventListener('abort', aborted, { once: true })
          if (runtime.signal?.aborted) aborted()
          else child.send(spec, error => {
            if (error !== null) failed(error)
            else if (process.platform === 'win32') void lease.close()
          })
        })
        child.unref()
      }
      if (timing !== undefined) {
        timing.mark('localSupervisorReady')
        if (diagnostic !== undefined) {
          const parsed = localSupervisorStagesSchema.safeParse(diagnostic.stages)
          if (parsed.success) timing.localSupervisorStagesMs = parsed.data
        }
      }
      if (runtime.signal?.aborted) throw new RuntimeCapacityError('cancelled')
      await lease.close()
      this.homes.set(runtime.dshHome, control)
      return exited === undefined ? this.observeDarwinExit(control) : Object.assign(control, { exited })
    } catch (error) {
      const failures: unknown[] = [error]
      try { if (supervisor?.connected) supervisor.disconnect() } catch (failure) { failures.push(failure) }
      try { await lease.close() } catch (failure) { if (failure !== error) failures.push(failure) }
      if (allocationAttempted) {
        try { await control.terminate(0) } catch (cleanupError) {
          throw new RuntimeLaunchCleanupError(control, new AggregateError([...failures, cleanupError], 'Local runtime startup and cleanup failed'))
        }
      }
      if (failures.length > 1) throw new AggregateError(failures, 'Local runtime startup and descriptor cleanup failed')
      throw error
    }
  }

  private async launchDarwinSupervisor(options: {
    directory: string
    record: LocalRuntimeOwnerRecord
    spec: ReturnType<typeof localBootstrapMessage>
    lease: LocalRuntimeOwnerLease
    command: readonly string[]
    cwd: string
    env: Record<string, string>
    timing: RuntimeLaunchTiming | undefined
    signal: AbortSignal | undefined
    onAllocated: () => void
  }): Promise<{ stages: unknown } | undefined> {
    const bootstrapToken = randomBytes(32).toString('base64url')
    const expectedAuth = Buffer.from(`Bearer ${bootstrapToken}`)
    const bootstrapTokenPath = join(options.directory, `.bootstrap-${randomUUID()}.token`)
    const tokenHandle = await open(bootstrapTokenPath, 'wx', 0o600)
    try { await tokenHandle.writeFile(`${bootstrapToken}\n`, 'utf8') } finally { await tokenHandle.close() }

    let bootstrapServed = false
    let settled = false
    let settleCleanup: (() => void) | undefined
    let resolveReady!: (value: { stages: unknown } | undefined) => void
    let rejectReady!: (error: unknown) => void
    const readyPromise = new Promise<{ stages: unknown } | undefined>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    readyPromise.catch(() => {
      // Prevent unhandled rejection if bootstrap or abort rejects before readyPromise is awaited.
    })
    const finishSuccess = (value: { stages: unknown } | undefined): void => {
      if (settled) return
      settled = true
      settleCleanup?.()
      resolveReady(value)
    }
    const finishFailure = (error: unknown): void => {
      if (settled) return
      settled = true
      settleCleanup?.()
      rejectReady(error)
    }

    const handleBootstrapRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
      const supplied = Buffer.from(request.headers.authorization ?? '')
      if (request.method !== 'POST' || (request.url !== '/bootstrap' && request.url !== '/ready')
        || supplied.length !== expectedAuth.length || !timingSafeEqual(supplied, expectedAuth)) {
        response.writeHead(403, { connection: 'close' }).end()
        request.resume()
        return
      }
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of request) {
        bytes += Buffer.byteLength(chunk as Buffer)
        if (bytes > 65_536) {
          response.writeHead(413, { connection: 'close' }).end()
          request.destroy()
          return
        }
        chunks.push(Buffer.from(chunk as Buffer))
      }
      if (request.url === '/bootstrap') {
        if (bootstrapServed) {
          response.writeHead(403, { connection: 'close' }).end()
          return
        }
        bootstrapServed = true
        try {
          await options.lease.close()
        } catch (closeError) {
          response.writeHead(500, { connection: 'close' }).end()
          finishFailure(closeError)
          return
        }
        const body = JSON.stringify(options.spec)
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          connection: 'close',
        }).end(body)
        return
      }
      let parsed: unknown
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
        response.writeHead(400, { connection: 'close' }).end()
        return
      }
      if (typeof parsed !== 'object' || parsed === null || !('kind' in parsed) || !('nonce' in parsed)
        || parsed.kind !== 'ready' || parsed.nonce !== options.record.nonce) {
        response.writeHead(400, { connection: 'close' }).end()
        return
      }
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end('{"ok":true}')
      finishSuccess(options.spec.reportTiming === true && 'localSupervisorStagesMs' in parsed
        ? { stages: parsed.localSupervisorStagesMs } : undefined)
    }

    const server = createHttpServer((request, response) => {
      void handleBootstrapRequest(request, response).catch(() => response.destroy())
    })
    server.requestTimeout = this.cfg.readinessTimeoutMs
    server.headersTimeout = this.cfg.readinessTimeoutMs
    server.keepAliveTimeout = Math.min(this.cfg.readinessTimeoutMs, 1000)
    server.maxConnections = 4

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
      })
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('Local runtime bootstrap endpoint is unavailable')
      const aborted = () => finishFailure(new RuntimeCapacityError('cancelled'))
      const timer = setTimeout(() => finishFailure(new Error('Local runtime supervisor startup timed out')), this.cfg.readinessTimeoutMs)
      settleCleanup = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', aborted)
      }
      options.signal?.addEventListener('abort', aborted, { once: true })
      if (options.signal?.aborted) throw new RuntimeCapacityError('cancelled')
      options.onAllocated()
      options.timing?.mark('localSupervisorSpawnStarted')
      await bootstrapLocalDarwinSupervisor({
        directory: options.directory,
        label: localDarwinLaunchdLabel(options.record),
        command: options.command,
        cwd: options.cwd,
        env: {
          ...options.env,
          DSH_BOOTSTRAP_URL: `http://127.0.0.1:${address.port}/`,
          DSH_BOOTSTRAP_TOKEN_FILE: bootstrapTokenPath,
        },
        timeoutMs: this.cfg.readinessTimeoutMs,
        signal: options.signal,
      })
      options.timing?.mark('localSupervisorSpawned')
      return await readyPromise
    } finally {
      settleCleanup?.()
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(bootstrapTokenPath, { force: true })
    }
  }
}

/** Safe provisioning diagnostics for a Runtime that has not allocated a process. */
export class RuntimeAccountError extends Error {
  readonly code: 'RUNTIME_ACCOUNT_NOT_PROVISIONED' | 'RUNTIME_ACCOUNT_VERIFICATION_UNAVAILABLE'
  readonly status: 409 | 503

  constructor(account: string, reason: 'missing' | 'unavailable', options?: ErrorOptions) {
    super(reason === 'missing'
      ? `Linux runtime account "${account}" is not provisioned on this computer. Complete the configured runtime-account provisioning before starting this Runtime.`
      : `Linux runtime account "${account}" could not be verified. Check this computer's runtime-account provisioning.`, options)
    this.name = 'RuntimeAccountError'
    this.code = reason === 'missing' ? 'RUNTIME_ACCOUNT_NOT_PROVISIONED' : 'RUNTIME_ACCOUNT_VERIFICATION_UNAVAILABLE'
    this.status = reason === 'missing' ? 409 : 503
  }
}

/** Construction options for {@link SystemdLauncher}. */
export interface SystemdLauncherOptions {
  /** Unit-rendering facts shared by every user (see systemd.ts). */
  systemd: SystemdOptions
  /** Current effective grants for a username, rendered into mount binds. */
  grantsProvider: (runtime: RuntimePolicyIdentity) => GrantEntry[] | Promise<GrantEntry[]>
  /** Private host directory used as the source for systemd credentials. */
  credentialDir: string
  /** Unit directory the per-user unit files are written into. */
  unitDir?: string
  /** Validated deadline for each native systemctl client. */
  commandTimeoutMs: number
  /** Override systemctl execution; cancellation must join owned command closure. */
  run?: (args: string[], signal?: AbortSignal) => Promise<void>
  /** Read systemd unit properties without changing unit or process state; omitted uses the native bounded client. */
  query?: (args:string[])=>Promise<string>
  /** Verify the configured system account before writing credentials or allocating a process. */
  verifySystemUser?: (account: string, signal?: AbortSignal) => Promise<void>
}

/**
 * Linux production driver: render the user's confinement unit from the
 * current grants and drives its generation-specific unit. Stopped generations
 * retain an empty unit file, which systemd treats as masked, so delayed launch
 * commands cannot reactivate a process whose termination was confirmed.
 * Private credential sources remain available for service restarts until the
 * exact generation has confirmed stopped.
 */
export class SystemdLauncher implements Launcher {
  readonly instancesOutliveGateway = true
  private readonly unitDir: string
  private readonly run: (args: string[], signal?: AbortSignal) => Promise<void>
  private readonly verifySystemUser: (account: string, signal?: AbortSignal) => Promise<void>

  constructor(private readonly options: SystemdLauncherOptions) {
    this.unitDir = options.unitDir ?? '/etc/systemd/system'
    this.run = options.run ?? (async (args, signal) => {
      await runGatewayChildCommand('systemctl', ['--no-ask-password', '--no-pager', ...args], options.commandTimeoutMs, signal)
    })
    this.verifySystemUser = options.verifySystemUser ?? (async (account, signal) => {
      try { await runGatewayChildCommand('id', ['-u', '--', account], options.commandTimeoutMs, signal, 1024) }
      catch (error) {
        if (signal?.aborted) throw new RuntimeCapacityError('cancelled')
        const missing = error instanceof Error && 'code' in error && error.code === 1
        throw new RuntimeAccountError(account, missing ? 'missing' : 'unavailable', { cause: error })
      }
    })
  }

  async assertQuiescent(runtime:Pick<RuntimeProcessIdentity,'kind'|'ownerId'|'runtimeKey'>):Promise<void>{
    const legacy=unitName(runtime.runtimeKey),prefix=legacy.slice(0,-'.service'.length)+'@'
    const units=readdirSync(this.unitDir).filter(name=>name===legacy||name.startsWith(prefix)&&name.endsWith('.service'))
    if(!units.length)throw new Error('Systemd Runtime ownership evidence is missing')
    for(const unit of units){
      if(unit!==legacy&&!new RegExp('^'+prefix+'[1-9][0-9]*-[a-f0-9]{64}\\.service$','u').test(unit))throw new Error('Systemd Runtime generation identity is invalid')
      const args=['show','--property=ActiveState','--property=SubState','--property=ControlGroup','--property=MainPID','--property=ControlPID',
        '--property=LoadState','--property=Result','--property=ExecMainCode','--property=ExecMainStatus',unit]
      const output=this.options.query?await this.options.query(args):(await runGatewayChildCommand('systemctl',
        ['--no-ask-password','--no-pager',...args],this.options.commandTimeoutMs,undefined,4096)).stdout
      const fields=Object.fromEntries(output.trim().split('\n').map(line=>{const split=line.indexOf('=');return [line.slice(0,split),line.slice(split+1)]}))
      const inactive=fields.ActiveState==='inactive'&&fields.SubState==='dead'
      const checkpointExit=unit!==legacy&&fields.LoadState==='masked'&&fields.ActiveState==='failed'&&fields.SubState==='failed'
        &&fields.Result==='exit-code'&&fields.ExecMainCode==='1'&&signalShutdownOutcome(Number(fields.ExecMainStatus))!==undefined
      if((!inactive&&!checkpointExit)||fields.ControlGroup!==''||fields.MainPID!=='0'||fields.ControlPID!=='0')
        throw new Error('Systemd Runtime process range is active or unknown')
    }
  }

  async start(user: LaunchRuntime): Promise<InstanceProc> {
    if (user.signal?.aborted) throw new RuntimeCapacityError('cancelled')
    if (user.kind === 'project') {
      readSystemdProjectSupervisor(this.options.systemd.projectSupervisor ?? DEFAULT_SYSTEMD_PROJECT_SUPERVISOR)
    }
    await this.verifySystemUser(user.systemUser, user.signal)
    if (user.signal?.aborted) throw new RuntimeCapacityError('cancelled')
    // $DSH_HOME sits under the TemporaryFileSystem mask like the home, so it
    // must be re-bound writable too (session logs, settings, grants file);
    // the renderer itself only auto-binds the home.
    const { gatewayCredential, credentialHash, beforeAllocation, signal, recoveryPolicy: _recoveryPolicy, ...policyIdentity } = user
    const grants: GrantEntry[] = [
      { path: user.dshHome, mode: 'rw' },
      ...await this.options.grantsProvider(policyIdentity),
    ]
    if (signal?.aborted) throw new RuntimeCapacityError('cancelled')
    mkdirSync(this.options.credentialDir, { recursive: true, mode: 0o700 })
    const credentialPath = this.credentialPath(user)
    writeFileSync(credentialPath, gatewayCredential, { mode: 0o600, flag: 'wx' })
    let restartAttempted = false
    try {
      writeFileSync(
        join(this.unitDir, unitName(user.runtimeKey, user.generation, credentialHash)),
        renderUserUnit(user, grants, this.options.systemd, credentialPath,
          systemdRuntimeShutdownReceipt(user.dshHome, user.generation, credentialHash)),
        { flag: 'wx' },
      )
      await this.run(['daemon-reload'], signal)
      await beforeAllocation?.()
      if (signal?.aborted) throw new RuntimeCapacityError('cancelled')
      restartAttempted = true
      await this.run(['restart', unitName(user.runtimeKey, user.generation, credentialHash)], signal)
    } catch (error: unknown) {
      if (restartAttempted) throw new RuntimeLaunchCleanupError(this.attach(user), error)
      try { rmSync(credentialPath, { force: true }) } catch (cleanupError: unknown) {
        throw new AggregateError([error, cleanupError], 'Systemd preparation and credential cleanup failed')
      }
      throw error
    }
    return this.attach(user)
  }

  private credentialPath(user: RuntimeSupervisorIdentity & { credentialHash: string }): string {
    unitName(user.runtimeKey, user.generation, user.credentialHash)
    return join(this.options.credentialDir, `${user.runtimeKey}.${String(user.generation)}.${user.credentialHash}.credential`)
  }

  attach(user: RuntimeSupervisorIdentity): InstanceProc {
    const unit = user.credentialHash === null ? unitName(user.runtimeKey) : unitName(user.runtimeKey, user.generation, user.credentialHash)
    const legacy = unitName(user.runtimeKey)
    const units = [...new Set([unit, legacy])]
    let checking: Promise<boolean> | undefined
    const check = async () => await this.unitIsActive(unit)
      || (unit !== legacy && existsSync(join(this.unitDir, legacy)) && await this.unitIsActive(legacy))
    return {
      hasExited: () => false,
      isAlive: () => checking ??= check().finally(() => { checking = undefined }),
      terminate: async () => {
        // Legacy units are never launched by this driver.
        for (const name of units) this.maskGeneration(name)
        await this.run(['daemon-reload'])
        await this.run(['stop', ...units])
        if (user.credentialHash === null) return 'unconfirmed'
        const credential = this.credentialPath({ ...user, credentialHash: user.credentialHash })
        const receipt = systemdRuntimeShutdownReceipt(user.dshHome, user.generation, user.credentialHash)
        const outcome = await readSystemdShutdownReceipt(receipt, credential)
        rmSync(credential, { force: true })
        if (outcome !== 'unconfirmed') {
          await rm(receipt, { force: true }).catch(error => {
            console.warn('[gateway] stopped systemd Runtime receipt cleanup failed', { generation: user.generation, error })
          })
        }
        return outcome
      },
    }
  }

  private async unitIsActive(unit: string): Promise<boolean> {
    try { await this.run(['is-active', '--quiet', unit]); return true } catch (error) {
      // systemctl reserves 3 for an inactive unit and 4 for a missing unit.
      const code = (error as { code?: unknown }).code
      if (code === 3 || code === 4) return false
      throw error
    }
  }

  private maskGeneration(unit: string): void {
    const temporary = join(this.unitDir, `.${unit}.${randomUUID()}.tmp`)
    writeFileSync(temporary, '', { flag: 'wx' })
    try { renameSync(temporary, join(this.unitDir, unit)) } finally { rmSync(temporary, { force: true }) }
  }
}

/**
 * Construct the launcher the config selects; the systemd options factory is
 * evaluated only when the systemd driver is actually chosen.
 * @param cfg - gateway config (`launcher` field).
 * @param systemdOptions - lazily builds the systemd driver's options.
 * @returns the driver behind the shared seam.
 */
export function selectLauncher(cfg: GatewayConfig, systemdOptions: () => SystemdLauncherOptions): Launcher {
  return cfg.launcher === 'systemd'
    ? new SystemdLauncher(systemdOptions())
    : new LocalLauncher(cfg)
}
