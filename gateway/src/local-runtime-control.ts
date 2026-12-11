/** Exact-generation local recovery without signalling a numeric PID from disk. */
import { request } from 'node:http'
import { performance } from 'node:perf_hooks'
import type { InstanceProc } from './launcher.ts'
import { LocalRuntimeOwnerStore, type LocalRuntimeOwnerLease, type LocalRuntimeOwnerRecord } from './local-runtime-owner.ts'
import { localKernelBootId } from './local-runtime-protocol.ts'
import {
  LocalDarwinObservationIncompleteError, localDarwinRuntimeEmpty, observeLocalDarwinRuntime, stopLocalDarwinRuntime,
} from './local-runtime-darwin.ts'
import { localLinuxRuntimeEmpty, stopLocalLinuxRuntime } from './local-runtime-linux.ts'
import { isDeadlineKilledCommand } from './child-command.ts'
import { win32RuntimeJobEmpty } from './local-runtime-win32-job.ts'
import { readRuntimeShutdownReceipt, type RuntimeShutdownOutcome } from './runtime-shutdown.ts'

const POLL_MS = 25
const SUPERVISOR_TEARDOWN_MARGIN_MS = 2_000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** A same-boot POSIX allocation without evidence of an owner-directed group stop. */
export class LocalRuntimeRebootRequiredError extends Error {
  readonly code = 'LOCAL_RUNTIME_REBOOT_REQUIRED'

  constructor() {
    super('The previous Runtime can still have running processes. Restart this computer to retire its allocation. Runtime capacity remains occupied.')
    this.name = 'LocalRuntimeRebootRequiredError'
  }
}

/** The owner record is absent and the controller cannot prove this allocation has stopped. */
export class LocalRuntimeOwnerEvidenceMissingError extends Error {
  readonly code = 'LOCAL_RUNTIME_OWNER_EVIDENCE_MISSING'

  /** @param recovery - whether restarting the computer can supply the missing termination evidence. */
  constructor(readonly recovery: 'restart-host' | 'verify-ownership') {
    super(recovery === 'restart-host'
      ? 'The local Runtime owner record is missing. Restart this computer to verify the previous generation has stopped.'
      : 'The local Runtime owner record is missing. Ask a node administrator to recover the verified ownership evidence.')
    this.name = 'LocalRuntimeOwnerEvidenceMissingError'
  }
}

/** Authenticated controller; unconfirmed cleanup remains a failed operation for capacity accounting. */
export class LocalRuntimeControl implements InstanceProc {
  private confirmedStopped = false
  private stopping: Promise<RuntimeShutdownOutcome> | undefined
  private bootIdentity: string | undefined
  private readonly recordedBootId: string | undefined

  /**
   * @param store - private local owner record store for this exact generation.
   * @param timeoutMs - control and native-range query timeout in milliseconds.
   * @param observeWindowsJob - injectable Windows Job Object observer/terminator.
   * @param recordedBootId - durable host kernel boot UUID recorded when this generation started; enables automatic retirement across a confirmed reboot even if the local owner record was lost.
   */
  constructor(readonly store: LocalRuntimeOwnerStore, private readonly timeoutMs: number,
    private readonly observeWindowsJob = process.platform === 'win32' ? win32RuntimeJobEmpty : undefined,
    recordedBootId?: string | null) {
    this.recordedBootId = recordedBootId !== null && recordedBootId !== undefined && UUID_PATTERN.test(recordedBootId)
      ? recordedBootId.toLowerCase()
      : undefined
  }

  hasExited(): boolean { return this.confirmedStopped }

  /** Prove an existing generation stopped without cancelling, publishing, signalling or reaping it.
   * @returns after its allocation lease is free and a stopped or prior-boot record proves no current writer.
   */
  async assertQuiescent():Promise<void>{
    const bootId=await this.kernelBoot(),lease=await this.store.acquireExisting(bootId)
    try{
      const record=await this.requiredRecord(bootId)
      if(record.bootId!==bootId)return
      this.requirePosixGroupStop(record)
      if(record.phase!=='stopped')throw new Error('Local runtime has no confirmed stopped receipt')
      if (this.observeWindowsJob !== undefined) {
        if (!this.windowsRangeEmpty(record)) throw new Error('Local runtime process range is still occupied')
      } else if (record.nativeRange === undefined && record.groupPid !== undefined && this.groupExists(record.groupPid)) {
        throw new Error('Local runtime process range is still occupied')
      }
      if(record.nativeRange==='linux-slice'&&!await localLinuxRuntimeEmpty(record,this.timeoutMs))throw new Error('Local runtime native scope is still occupied')
      if(record.nativeRange==='darwin-coalition'&&!await localDarwinRuntimeEmpty(record,this.timeoutMs))throw new Error('Local runtime native scope is still occupied')
    }finally{await lease.close()}
  }

  async isAlive(): Promise<boolean> {
    if (this.confirmedStopped) return false
    const bootId = await this.kernelBoot()
    const record = await this.store.read(bootId)
    if (record === undefined) {
      if (this.isRecordedPriorBoot(bootId)) {
        await this.store.cancel()
        this.confirmedStopped = true
        return false
      }
      throw this.missingOwner(bootId)
    }
    this.assertVerifiableWindowsOwner(record, bootId)
    if (record.phase === 'stopped' || record.bootId !== bootId) {
      if (await this.confirmStopped(bootId)) return false
      throw new Error('Local runtime stop evidence is still occupied')
    }
    try {
      const status = await this.call(record, 'status', 0, this.timeoutMs)
      const alive = status.runtimeAlive && status.phase === 'running'
      if (alive || this.observeWindowsJob === undefined && record.nativeRange === 'linux-slice') return alive
      throw new Error(this.observeWindowsJob === undefined
        ? 'Local Runtime stop has not been confirmed' : 'Windows Runtime stop has not been confirmed')
    } catch (error) {
      if (await this.confirmStopped(bootId)) return false
      throw error
    }
  }

  terminate(graceMs: number): Promise<RuntimeShutdownOutcome> {
    return this.stopping ??= this.stop(graceMs).catch(error => { this.stopping = undefined; throw error })
  }

  private async kernelBoot(): Promise<string> {
    return this.bootIdentity ??= await localKernelBootId()
  }

  private isRecordedPriorBoot(bootId: string): boolean {
    return this.recordedBootId !== undefined && this.recordedBootId !== bootId.toLowerCase()
  }

  private missingOwner(bootId: string): LocalRuntimeOwnerEvidenceMissingError {
    return new LocalRuntimeOwnerEvidenceMissingError(this.recordedBootId === bootId.toLowerCase() ? 'restart-host' : 'verify-ownership')
  }

  private assertVerifiableWindowsOwner(record: LocalRuntimeOwnerRecord, bootId: string): void {
    if (this.observeWindowsJob !== undefined && record.bootId === bootId
      && record.groupPid !== undefined && record.nativeRange !== 'windows-job') {
      throw new Error('Windows Runtime has no verifiable Job Object. Restart Windows to retire this generation.')
    }
  }

  private async requiredRecord(bootId: string): Promise<LocalRuntimeOwnerRecord> {
    const record = await this.store.read(bootId)
    if (record === undefined) throw this.missingOwner(bootId)
    this.assertVerifiableWindowsOwner(record, bootId)
    return record
  }

  private async stop(graceMs: number): Promise<RuntimeShutdownOutcome> {
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 86_400_000) throw new Error('Invalid local runtime termination grace')
    if (this.confirmedStopped) return readRuntimeShutdownReceipt(this.store.shutdownReceiptPath)
    await this.store.cancel()
    const bootId = await this.kernelBoot()
    const deadline = performance.now() + graceMs + this.timeoutMs
    let forceAfter = performance.now() + graceMs
    let requested = false
    for (;;) {
      const record = await this.store.read(bootId)
      if (record === undefined) {
        if (this.isRecordedPriorBoot(bootId)) {
          this.confirmedStopped = true
          return readRuntimeShutdownReceipt(this.store.shutdownReceiptPath)
        }
        throw this.missingOwner(bootId)
      }
      this.assertVerifiableWindowsOwner(record, bootId)
      if (await this.confirmStopped(bootId)) return readRuntimeShutdownReceipt(this.store.shutdownReceiptPath)
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw new Error('Local runtime termination could not be confirmed; capacity remains occupied')
      if (!requested && record.bootId === bootId && record.url !== undefined) {
        try {
          await this.call(record, 'stop', graceMs, Math.max(1, Math.min(remaining, this.timeoutMs)))
          requested = true
          // Once the live supervisor accepts `stop(graceMs)`, defer out-of-band
          // native-range kills past its grace window plus teardown margin so
          // the controller does not kill the runtime before the supervisor
          // persists its `timeout` or `forced` shutdown receipt.
          const teardownMarginMs = Math.min(SUPERVISOR_TEARDOWN_MARGIN_MS, Math.floor(this.timeoutMs / 2))
          forceAfter = Math.min(
            deadline - Math.floor(this.timeoutMs / 4),
            performance.now() + graceMs + teardownMarginMs,
          )
        } catch {
          // A lost response is not termination evidence; retry only the same authenticated generation.
        }
      }
      if (record.nativeRange === 'linux-slice' && record.bootId === bootId && performance.now() >= forceAfter) {
        try {
          await stopLocalLinuxRuntime(record, Math.max(1, Math.floor(Math.min(deadline - performance.now(), this.timeoutMs))))
        } catch (error) {
          // A deadline-killed native command is one more unconfirmed round; the
          // loop deadline alone reports the retained capacity.
          if (!isDeadlineKilledCommand(error)) throw error
        }
      }
      if (record.nativeRange === 'darwin-coalition' && record.bootId === bootId && performance.now() >= forceAfter) {
        try {
          await stopLocalDarwinRuntime(record, Math.max(1, Math.floor(Math.min(deadline - performance.now(), this.timeoutMs))))
        } catch (error) {
          if (!(error instanceof LocalDarwinObservationIncompleteError) && !isDeadlineKilledCommand(error)) throw error
        }
      }
      if (record.nativeRange === 'windows-job' && record.bootId === bootId && record.groupPid !== undefined
        && performance.now() >= forceAfter) {
        this.observeWindowsJob?.(record.nonce, 'terminate')
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, Math.max(1, deadline - performance.now()))))
    }
  }

  private async confirmStopped(bootId: string): Promise<boolean> {
    let lease: LocalRuntimeOwnerLease
    try { lease = await this.store.acquireExisting(bootId) } catch (error) {
      if (['EAGAIN', 'EWOULDBLOCK', 'EADDRINUSE'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        return false
      }
      throw error
    }
    try {
      const current = await this.requiredRecord(bootId)
      if (current.bootId !== bootId) {
        await this.store.cancel()
        await lease.confirmPreviousBootStop(bootId)
        this.confirmedStopped = true
        return true
      }
      this.requirePosixGroupStop(current)
      if (this.observeWindowsJob !== undefined) {
        if (!this.windowsRangeEmpty(current)) return false
      } else if (current.nativeRange === undefined && current.groupPid !== undefined && this.groupExists(current.groupPid)) {
        // A recovered numeric process group can only rule out quiescence.
        // The live supervisor signals its own group after authenticating the stop request.
        return false
      }
      if (current.nativeRange === 'linux-slice') {
        try {
          if (!await localLinuxRuntimeEmpty(current, this.timeoutMs)) return false
          await stopLocalLinuxRuntime(current, this.timeoutMs)
        } catch (error) {
          // A deadline-killed slice query could not confirm absence.
          if (!isDeadlineKilledCommand(error)) throw error
          return false
        }
      }
      if (current.nativeRange === 'darwin-coalition') {
        try {
          const observed = await observeLocalDarwinRuntime(current, this.timeoutMs)
          if (!observed.processesEmpty) return false
          if (observed.serviceLoaded) await stopLocalDarwinRuntime(current, this.timeoutMs)
        } catch (error) {
          if (!(error instanceof LocalDarwinObservationIncompleteError) && !isDeadlineKilledCommand(error)) throw error
          return false
        }
      }
      await this.store.cancel()
      if (current.phase !== 'stopped') {
        const stopping = current.phase === 'reserved' || current.phase === 'stopping' ? current
          : await lease.publish({ ...current, phase: 'stopping' })
        await lease.publish({ ...stopping, phase: 'stopped' })
      }
      this.confirmedStopped = true
      return true
    } finally { await lease.close() }
  }

  private requirePosixGroupStop(record: LocalRuntimeOwnerRecord): void {
    if (this.observeWindowsJob === undefined && record.nativeRange === undefined
      && record.groupPid !== undefined && record.posixGroupStop !== true) throw new LocalRuntimeRebootRequiredError()
  }

  private windowsRangeEmpty(record: LocalRuntimeOwnerRecord): boolean {
    // A supervisor must publish its endpoint before spawning the Runtime.
    return record.groupPid === undefined || this.observeWindowsJob!(record.nonce, 'observe')
  }

  private groupExists(pid: number): boolean {
    try { process.kill(-pid, 0); return true } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') return false
      if (code === 'EPERM') return true
      throw error
    }
  }

  private call(record: LocalRuntimeOwnerRecord, operation: 'status' | 'stop', graceMs: number, timeoutMs: number): Promise<{ phase: string; runtimeAlive: boolean }> {
    if (record.url === undefined) return Promise.reject(new Error('Local runtime owner has not published its control endpoint'))
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ nonce: record.nonce, operation, graceMs })
      const outgoing = request(record.url!, { method: 'POST', headers: {
        authorization: `Bearer ${record.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close',
      } }, response => {
        const chunks: Buffer[] = []; let bytes = 0
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 4096) { outgoing.destroy(new Error('Local runtime control response exceeds its byte limit')); return }
          chunks.push(chunk)
        })
        response.once('error', reject)
        response.once('close', () => { if (!response.complete) reject(new Error('Local runtime control response closed before completion')) })
        response.once('end', () => {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { nonce?: unknown; phase?: unknown; runtimeAlive?: unknown }
            if (response.statusCode !== 200 || result.nonce !== record.nonce || typeof result.phase !== 'string'
              || typeof result.runtimeAlive !== 'boolean') throw new Error('Local runtime control did not confirm its owner')
            resolve({ phase: result.phase, runtimeAlive: result.runtimeAlive })
          } catch (error) { reject(error) }
        })
      })
      const timer = setTimeout(() => outgoing.destroy(new Error('Local runtime control timed out')), timeoutMs)
      outgoing.once('error', reject); outgoing.once('close', () => clearTimeout(timer)); outgoing.end(body)
    })
  }
}
