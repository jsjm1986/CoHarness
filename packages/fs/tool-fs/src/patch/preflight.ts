/** Read-only simulation of patch effects; no internal read establishes model observation. */
import type { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FsInfo, FsTarget, FsTargetKey } from '@deepseek-ai/dsh-fs'
import { applyHunks, restoreEditText, splitEditText, type EditText } from '@deepseek-ai/dsh-fs-patch'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { FsSandboxController } from '../sandbox.ts'
import { sessionResolveOptions } from '../session-cwd.ts'
import { destinationIntent, patchFailure, sourceIntent } from './plan.ts'
import type { PatchFailure, PatchRefusal, PlannedOperation } from './types.ts'

interface SimulatedFile {
  exists: boolean
  info: FsInfo | undefined
  edit?: EditText
  contentBytes: number
  touched: boolean
}

class Preflight {
  private failurePath = ''
  private retainedBytes = 0
  private readonly states = new Map<FsTargetKey, SimulatedFile>()

  constructor(
    private readonly ctx: Context, private readonly sandbox: FsSandboxController, private readonly exec: ToolExecution,
    private readonly policy: SandboxExecutionPolicy | undefined,
  ) {}

  private async state(target: FsTarget): Promise<SimulatedFile> {
    const known = this.states.get(target.targetKey)
    if (known) return known
    const info = await this.ctx.fs.stat(target, this.exec.signal)
    const state = { exists: info !== undefined, info, touched: false, contentBytes: 0 }
    this.states.set(target.targetKey, state)
    return state
  }

  private regular(state: SimulatedFile, target: FsTarget): void {
    if (state.info !== undefined && state.info.type !== 'file') {
      throw new FsError(`cannot modify "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }
  }

  private async source(state: SimulatedFile, target: FsTarget, kind: 'delete' | 'edit' | 'move'): Promise<void> {
    const intent = state.touched ? undefined : await sourceIntent(this.ctx, this.exec, target, kind === 'delete' ? 'delete' : 'edit')
    if (!state.exists) throw new FsError(`cannot ${kind} "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    this.regular(state, target)
    if (intent !== undefined && intent.version !== state.info?.version) {
      throw new FsError(`cannot ${kind} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    }
  }

  private async destination(state: SimulatedFile, target: FsTarget): Promise<void> {
    const intent = state.touched ? undefined : await destinationIntent(this.ctx, this.exec, target)
    this.regular(state, target)
    if (intent?.kind === 'createIfAbsent' && state.exists) {
      throw new FsError(`cannot overwrite existing "${target.displayPath}" without reading it first`, 'FS_NOT_OBSERVED')
    }
    if (intent?.kind === 'replaceIfVersion' && (!state.exists || state.info?.version !== intent.version)) {
      throw new FsError(`cannot write "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    }
  }

  private async content(state: SimulatedFile, target: FsTarget): Promise<EditText> {
    if (state.edit === undefined) {
      const remaining = this.ctx.fs.editMaxBytes - this.retainedBytes
      const text = await this.ctx.fs.readEditText(target, this.exec.signal, remaining, { preserveBom: true })
      state.edit = splitEditText(text)
      state.contentBytes = Buffer.byteLength(state.edit.content)
      this.retainedBytes += state.contentBytes
    }
    // The retained text is normalized, but a later edit must read the stored bytes.
    if (!state.touched) return state.edit
    const raw = restoreEditText(state.edit.content, state.edit)
    const size = Buffer.byteLength(raw)
    const limit = this.ctx.fs.editMaxBytes
    if (size > limit) {
      throw new FsError(`cannot edit "${target.displayPath}": ${size} bytes exceeds the ${limit}-byte limit`, 'FS_TOO_LARGE')
    }
    return splitEditText(raw)
  }

  private overBudget(target: FsTarget): FsError {
    return new FsError(
      `cannot patch "${target.displayPath}": retained text exceeds the ${this.ctx.fs.editMaxBytes}-byte patch limit`, 'FS_TOO_LARGE',
    )
  }

  private publish(
    target: FsTarget, previousBytes: number, edit?: EditText, movedFrom?: { targetKey: FsTargetKey; contentBytes: number },
  ): void {
    const bytes = edit === undefined ? 0 : Buffer.byteLength(edit.content)
    const moved = movedFrom?.contentBytes ?? 0
    const retained = this.retainedBytes - previousBytes - moved + bytes
    if (retained > this.ctx.fs.editMaxBytes) throw this.overBudget(target)
    this.retainedBytes = retained
    this.states.set(target.targetKey, { exists: edit !== undefined, info: undefined, touched: true, contentBytes: bytes,
      ...(edit === undefined ? {} : { edit }) })
    if (movedFrom !== undefined) {
      this.states.set(movedFrom.targetKey, { exists: false, info: undefined, touched: true, contentBytes: 0 })
    }
  }

  /** Simulate one operation; a filesystem refusal becomes the operation's failure. */
  async check(operation: PlannedOperation): Promise<PatchFailure | undefined> {
    this.failurePath = operation.target.displayPath
    try { return await this.simulate(operation) } catch (error) {
      if (!(error instanceof FsError)) throw error
      return patchFailure(this.sandbox, this.exec, this.policy, error, this.failurePath)
    }
  }

  private async simulate(operation: PlannedOperation): Promise<PatchFailure | undefined> {
    if (operation.kind === 'move' && operation.target.targetKey === operation.destination.targetKey) {
      throw new FsError(`cannot move "${operation.target.displayPath}" to itself`, 'FS_SAME_TARGET')
    }
    if (operation.kind === 'delete' || operation.kind === 'move') {
      const info = await this.ctx.fs.lstat(operation.rawPath, await sessionResolveOptions(this.ctx, this.exec))
      if (info?.type === 'symlink') return { code: 'PATCH_SYMLINK_SOURCE',
        message: `cannot ${operation.kind} "${operation.target.displayPath}": path is a symbolic link — operate on its target path instead` }
    }
    const state = await this.state(operation.target)
    switch (operation.kind) {
      case 'add':
        await this.destination(state, operation.target)
        this.publish(operation.target, state.contentBytes, splitEditText(operation.content))
        return
      case 'delete':
        await this.source(state, operation.target, 'delete')
        this.publish(operation.target, state.contentBytes)
        return
      case 'update':
      case 'move': {
        await this.source(state, operation.target, operation.kind === 'move' ? 'move' : 'edit')
        let destination = state
        if (operation.kind === 'move') {
          this.failurePath = operation.destination.displayPath
          destination = await this.state(operation.destination)
          await this.destination(destination, operation.destination)
          this.failurePath = operation.target.displayPath
        }
        const current = await this.content(state, operation.target)
        const result = applyHunks(current.content, operation.hunks)
        if (!result.ok) {
          const first = result.failure.pattern.slice(0, 1).join('')
          const characters = Array.from(first)
          const preview = characters.length > 80 ? `${characters.slice(0, 80).join('')}…` : first
          return { code: 'FS_PATCH_MISMATCH', hunkLine: result.failure.hunkLineNumber,
            message: `cannot patch "${operation.target.displayPath}": hunk at patch line ${result.failure.hunkLineNumber} (${result.failure.stage}) does not match — ${preview}` }
        }
        const next = { ...current, content: result.after }
        if (operation.kind === 'move') {
          this.failurePath = operation.destination.displayPath
          this.publish(operation.destination, destination.contentBytes, next, {
            targetKey: operation.target.targetKey, contentBytes: state.contentBytes,
          })
        } else this.publish(operation.target, state.contentBytes, next)
        return
      }
      /* v8 ignore next -- Closed parsed-operation union; assertNever checks exhaustiveness at compile time. */
      default: return assertNever(operation)
    }
  }
}

/**
 * Collect every independent preflight refusal while simulating only admitted operations.
 * Sandbox containment is the provider's decision at commit, as for write and edit.
 * @param ctx - filesystem service owner; reads never emit observations.
 * @param sandbox - model-facing denial mapper.
 * @param exec - observation actor and cancellation signal.
 * @param policy - resolved confinement policy used to label refusals.
 * @param operations - complete resolved operation plan.
 * @returns refused operations in patch order; any refusal forbids the commit phase.
 */
export async function preflightPatch(
  ctx: Context, sandbox: FsSandboxController, exec: ToolExecution, policy: SandboxExecutionPolicy | undefined,
  operations: readonly PlannedOperation[],
): Promise<PatchRefusal[]> {
  const preflight = new Preflight(ctx, sandbox, exec, policy)
  const refusals: PatchRefusal[] = []
  for (const operation of operations) {
    const failure = await preflight.check(operation)
    if (failure !== undefined) refusals.push({ operation: operation.record, failure })
  }
  return refusals
}
