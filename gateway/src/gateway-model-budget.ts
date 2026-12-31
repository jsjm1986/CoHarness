/** Gateway-owned work retains kernel ownership; HTTP inference also shares node admission. */
import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ResourceOperationId } from '@deepseek-ai/dsh-resource-budget/types'
import { GatewayWriteEpochError } from './postgres/maintenance-service.ts'
import { kernelLease, type KernelLease } from './gateway-kernel-lease.ts'
import { NodeResourceBudget, type GatewayResourceOwner, type GatewayResourceOwnerId, type GatewayResourceLock,
  type NodeResourceRequest } from './node-resource-budget.ts'

/** Human-triggered work retains its initiating user; sweeps share the infrastructure user (zero). */
export interface GatewayModelRequest {
  readonly actorId: number
  readonly projectId: number
  readonly signal: AbortSignal
}

/** Callbacks execute in this process; this owner cannot prove independently surviving subprocesses stopped. */
export class GatewayModelBudget {
  private readonly stop = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly unfinished = new Map<NodeResourceRequest, 'not-started' | 'quiescent'>()
  private registration: Promise<void> = Promise.resolve()
  private sequence = 0
  private closed = false
  private leaveForRecovery = false
  private retired = false
  private lockClosed = false
  private disposed = false
  private closing: Promise<void> | undefined

  private constructor(private readonly budget: NodeResourceBudget, private readonly owner: GatewayResourceOwner,
    private readonly directory: string, private readonly handle: FileHandle, private readonly witness: GatewayResourceLock,
    private readonly kernel: KernelLease) {}

  /**
   * Recover only matching, unlocked inodes before registering this process's unique kernel lock.
   * @param budget - node-wide durable scheduler.
   * @param directory - private, stable node-local lock directory shared by Gateway processes.
   * @returns owner whose close operation must precede database pool disposal.
   */
  static async open(budget: NodeResourceBudget, directory: string): Promise<GatewayModelBudget> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    for (const owner of await budget.gateways()) {
      let handle: FileHandle
      try { handle = await open(join(directory, `${owner.ownerId}.lock`), constants.O_RDWR | constants.O_NOFOLLOW) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      try {
        if (!await sameInode(handle, directory, owner.ownerId, owner)) continue
        let kernel: KernelLease
        try { kernel = await kernelLease(handle.fd, join(directory, `${owner.ownerId}.lock`)) } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EADDRINUSE') continue
          throw error
        }
        try {
          if (!await sameInode(handle, directory, owner.ownerId, owner)) continue
          await budget.gatewayStopped(owner)
          await unlink(join(directory, `${owner.ownerId}.lock`))
        } finally { await kernel.release() }
      } finally { await handle.close() }
    }
    const ownerId = randomUUID() as GatewayResourceOwnerId
    const lockPath = join(directory, `${ownerId}.lock`)
    const handle = await open(lockPath, 'wx+', 0o600)
    let kernel: KernelLease | undefined
    try {
      kernel = await kernelLease(handle.fd, lockPath)
      const stat = await handle.stat({ bigint: true })
      const witness = { device: String(stat.dev), inode: String(stat.ino) }
      if (!await sameInode(handle, directory, ownerId, witness)) throw new Error('Gateway resource lock was replaced')
      const owner = await budget.registerGateway(ownerId, witness).catch(async (error: unknown) => {
        // The epoch check precedes the registration INSERT. Ambiguous acknowledgements keep their file.
        if (error instanceof GatewayWriteEpochError && await sameInode(handle, directory, ownerId, witness)) await unlink(lockPath)
        throw error
      })
      return new GatewayModelBudget(budget, owner, directory, handle, witness, kernel)
    } catch (error) {
      // A lost registration acknowledgement requires the same inode on recovery.
      try { await kernel?.release() }
      finally { await handle.close() }
      throw error
    }
  }

  /**
   * Wait fairly, then own a complete model callback and its accounting acknowledgement.
   * @param request - verified project and initiating actor, with caller cancellation.
   * @param execute - complete HTTP request/body consumer; must honor cancellation and join its work before settling.
   * @returns the callback result after quiescent accounting commits.
   */
  run<T>(request: GatewayModelRequest, execute: (signal: AbortSignal, operationId: ResourceOperationId) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Gateway model admission is closed'))
    const task = this.execute(request, execute)
    this.pending.add(task)
    void task.then(() => this.pending.delete(task), () => this.pending.delete(task))
    return task
  }

  /**
   * Retain this process's kernel witness through administrative work without reserving a model credit.
   * @param execute - complete local operation; all writes and cleanup must settle before it returns.
   * @returns its result; close joins the callback before retiring the durable process owner.
   */
  withOwnership<T>(execute: (owner: GatewayResourceOwner) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Gateway process ownership is closed'))
    const task = Promise.resolve().then(() => execute(this.owner))
    this.pending.add(task)
    void task.then(() => this.pending.delete(task), () => this.pending.delete(task))
    return task
  }

  /**
   * Stop admission after startup failed, when a restore may already have replaced the database.
   * Keep the file and durable owner for recovery by a successor that can prove the inode identity.
   * @returns Completion after local work settles and the kernel lease is released.
   */
  abandonStartup(): Promise<void> {
    if (!this.closing) this.leaveForRecovery = true
    return this.close()
  }

  /**
   * Join callbacks before releasing the kernel lease. A restore leaves the file for the next process.
   * Other accounting failures retain the lock for retry or recovery after process death.
   */
  close(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.closing !== undefined) return this.closing
    const task = this.closeOwned()
    this.closing = task
    void task.then(() => { this.closing = undefined }, () => { this.closing = undefined })
    return task
  }

  private async closeOwned(): Promise<void> {
    this.closed = true
    this.stop.abort(new Error('Gateway model admission is shutting down'))
    await Promise.allSettled([...this.pending])
    if (!this.leaveForRecovery) {
      try {
        for (const [operation, outcome] of this.unfinished) await this.finish(operation, outcome)
        if (!this.retired) {
          await this.budget.gatewayStopped(this.owner)
          this.retired = true
        }
      } catch (error) {
        if (!(error instanceof GatewayWriteEpochError)) throw error
        this.leaveForRecovery = true
      }
    }
    if (!this.lockClosed) {
      await this.handle.close()
      await this.kernel.release()
      this.lockClosed = true
    }
    if (this.leaveForRecovery) {
      this.disposed = true
      return
    }
    const path = join(this.directory, `${this.owner.ownerId}.lock`)
    try {
      const stat = await lstat(path, { bigint: true })
      if (stat.isFile() && String(stat.dev) === this.witness.device && String(stat.ino) === this.witness.inode) await unlink(path)
    } catch (error) {
      // Another recovery may have removed the same retired owner's file; replacement inodes stay untouched.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.disposed = true
  }

  private async execute<T>(request: GatewayModelRequest, execute: (signal: AbortSignal, operationId: ResourceOperationId) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([request.signal, this.stop.signal])
    let operation: NodeResourceRequest | undefined
    let started = false
    try {
      signal.throwIfAborted()
      const registered = this.registration.then(async () => {
        signal.throwIfAborted()
        operation = { requestId: randomUUID() as ResourceOperationId, sequence: ++this.sequence, kind: 'model',
          actorId: request.actorId, projectId: request.projectId, origin: 'runtime' }
        try { return await this.budget.request(this.owner, operation) } catch (error) {
          // Fence the serial counter even when a registration acknowledgement was lost.
          await this.finish(operation, 'not-started')
          throw error
        }
      })
      this.registration = registered.then(() => undefined, () => undefined)
      let status = await registered
      while (status.state === 'queued') {
        await delay(this.budget.config.sampleMs, undefined, { signal })
        status = await this.budget.status(this.owner, operation!)
      }
      signal.throwIfAborted()
      if (status.state !== 'active') throw new Error(`Gateway model admission ${status.state}`)
      started = true
      return await execute(signal, operation!.requestId)
    } finally {
      if (operation !== undefined) await this.finish(operation, started ? 'quiescent' : 'not-started')
    }
  }

  private async finish(operation: NodeResourceRequest, outcome: 'not-started' | 'quiescent'): Promise<void> {
    if (this.leaveForRecovery) return
    this.unfinished.set(operation, outcome)
    try {
      await this.budget.finish(this.owner, operation, outcome)
      this.unfinished.delete(operation)
    } catch (error) {
      this.closed = true
      this.stop.abort(new Error('Gateway model accounting could not confirm cleanup'))
      throw error
    }
  }
}

async function sameInode(handle: FileHandle, directory: string, ownerId: GatewayResourceOwnerId, witness: GatewayResourceLock): Promise<boolean> {
  const descriptor = await handle.stat({ bigint: true })
  let path: BigIntStats
  try { path = await lstat(join(directory, `${ownerId}.lock`), { bigint: true }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  return path.isFile() && String(descriptor.dev) === witness.device && String(descriptor.ino) === witness.inode
    && String(path.dev) === witness.device && String(path.ino) === witness.inode
}
