/**
 * Persistent ACP member support: an `LlmAdapter` route whose every model call
 * spawns one ACP child process, attaches to the member's durable ACP session
 * (`session/load` when bound, `session/new` on the first turn), issues one
 * prompt, and disposes the process. The durable ACP session outlives the
 * process. Resume reattaches by session id; replayed message chunks do not
 * prove the outcome of an interrupted prompt.
 *
 * `session/load` is an OPTIONAL ACP capability: the provider probes it during
 * `prepareContinuable` so an agent that cannot resume rejects the member at
 * creation instead of failing its first turn.
 *
 * @module @deepseek-ai/dsh-subagent-acp/member
 */

import { Readable as NodeReadable, Writable as NodeWritable } from 'node:stream'
import {
  client as createClient,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
} from '@agentclientprotocol/sdk'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type {
  ExternalBindingStore,
  ExternalMemberSession,
  ExternalMemberTransport,
  ExternalMemberTransportSource,
  ExternalPendingPrompt,
  ExternalRecovery,
  ExternalTurnOutcome,
} from '@deepseek-ai/dsh-subagent/external'
import { externalMemberTurn } from '@deepseek-ai/dsh-subagent/external'
import {
  acpContentText,
  disposeAcpChild,
  toAcpPrompt,
  type PermissionPolicy,
} from './run.ts'

/** The default member model route on `ctx.llm`. */
export const ACP_MEMBER_ROUTE = 'acp-member'
/** The `model` value member children resolve when the deployment pins none. */
export const ACP_MEMBER_MODEL = 'acp'

/** Deployment-owned member transport settings (resolved by the provider). */
export interface AcpMemberConfig {
  /** The executable to spawn for each member turn (the ACP agent). */
  command: string
  /** Arguments passed to {@link command}. */
  args: string[]
  /** Member ACP session workspace (`cwd` on `session/new`/`session/load`). */
  cwd: string
  /** Auto-answer policy for the child's permission prompts. */
  permission: PermissionPolicy
  /** Extra environment for the member child process. */
  env: Record<string, string>
  /** EOF quiesce window on dispose. */
  disposeEofGraceMs: number
  /** Termination-escalation grace on dispose. */
  disposeGraceMs: number
}

/** Let the process owner begin teardown even when a peer ignores cancellation. */
async function requestWithAbort<T>(signal: AbortSignal, issue: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const cancellation = Promise.withResolvers<never>()
  const abort = (): void => { cancellation.reject(signal.reason) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = await Promise.race([cancellation.promise, Promise.resolve().then(() => {
      signal.throwIfAborted()
      return issue()
    })])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/**
 * One open ACP member session: a live child process bound to a durable ACP
 * session id. Disposal ends the process; the ACP session persists on the
 * agent's side for the next `session/load`.
 */
class AcpMemberSession implements ExternalMemberSession {
  /** Assistant text of the in-flight `session/prompt`. */
  private turnText: string[] = []
  private liveSessionId: string | undefined
  private loading = false
  private disposal: Promise<void> | undefined

  private readonly child: SubprocessHandle
  private readonly connection: ClientConnection
  private readonly config: AcpMemberConfig

  constructor(child: SubprocessHandle, connection: ClientConnection, config: AcpMemberConfig) {
    this.child = child
    this.connection = connection
    this.config = config
  }

  get externalId(): string | undefined {
    return this.liveSessionId
  }

  /**
   * Issue the member prompt and collect the turn's assistant text. ACP
   * reports output only through `agent_message_chunk` notifications during
   * `session/prompt`; the response itself carries no text.
   */
  async *turn(prompt: string, signal: AbortSignal): AsyncIterable<string | ExternalTurnOutcome> {
    const sessionId = this.liveSessionId
    if (sessionId === undefined) {
      throw new Error('subagent-acp member: prompt issued before the ACP session opened')
    }
    if (signal.aborted) {
      throw new Error('subagent-acp member: turn aborted before the prompt was issued')
    }
    this.turnText = []
    const result = await requestWithAbort(signal, () => this.connection.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: toAcpPrompt([{ type: 'text', text: prompt }]),
    }, { cancellationSignal: signal }))
    if (result.stopReason !== 'end_turn') throw new Error(`subagent-acp member turn ended with ${result.stopReason}`)
    yield { text: this.turnText.join('') }
  }

  /** Replayed ACP chunks have no request identity or terminal result to prove completion. */
  recover(_pending: ExternalPendingPrompt, _signal: AbortSignal): Promise<ExternalRecovery> {
    return Promise.resolve({ kind: 'unknown' })
  }

  /** Cancel the remote turn best-effort, then quiesce/terminate the child. */
  dispose(): Promise<void> {
    return this.disposal ??= (async () => {
      const sessionId = this.liveSessionId
      if (sessionId !== undefined) {
        void this.connection.agent.notify(methods.agent.session.cancel, { sessionId })
          .catch(() => { /* a dead child cannot answer cancel */ })
      }
      try {
        await disposeAcpChild(this.child, this.config.disposeEofGraceMs)
      } finally {
        this.connection.close()
      }
    })()
  }

  /** Internal: mark the window where `session/load` replays the transcript. */
  beginLoad(): void {
    this.loading = true
  }

  /** Internal: close the replay window after `session/load` resolves. */
  endLoad(): void {
    this.loading = false
  }

  /** Internal: stamp the ACP session id once `session/new`/`session/load` returns. */
  bindSession(sessionId: string): void {
    this.liveSessionId = sessionId
  }

  /** Internal: fold one `session/update` notification into transcript or turn text. */
  pushUpdate(sessionId: string, update: { sessionUpdate: string; content?: unknown }): void {
    if (this.liveSessionId !== undefined && sessionId !== this.liveSessionId) return
    if (update.sessionUpdate !== 'user_message_chunk' && update.sessionUpdate !== 'agent_message_chunk') {
      return
    }
    const text = acpContentText(update.content as Parameters<typeof acpContentText>[0])
    if (text === '') return
    if (this.loading) return
    if (update.sessionUpdate === 'agent_message_chunk') this.turnText.push(text)
  }
}

/** A live spawned child with its connection and member-session view. */
interface MemberConnection {
  readonly connection: ClientConnection
  readonly session: AcpMemberSession
  /** Whether the agent advertised `loadSession` in `initialize`. */
  readonly loadSession: boolean
}

/**
 * Spawn-per-turn ACP transport. `open` stands up the child process, completes
 * the ACP handshake, and either loads the bound session or creates a fresh
 * one; the caller disposes the returned session after its turn.
 */
export class AcpMemberTransport implements ExternalMemberTransport {
  private readonly config: AcpMemberConfig
  private readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle | Promise<SubprocessHandle>

  constructor(config: AcpMemberConfig, spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle | Promise<SubprocessHandle>) {
    this.config = config
    this.spawn = spawn
  }

  /**
   * Verify the configured ACP agent advertises `loadSession` — the continuable
   * gate. Probing costs one spawn at member creation so a one-shot-only agent
   * is rejected before the durable child exists.
   * @param signal - caller cancellation for the probe's lifetime.
   */
  async probe(signal: AbortSignal): Promise<void> {
    const connection = await this.connect(signal)
    try {
      if (!connection.loadSession) {
        throw new Error(
          'subagent-acp member: the configured ACP agent does not advertise '
          + '`loadSession`; it cannot host persistent members',
        )
      }
    } finally {
      await connection.session.dispose()
    }
  }

  async open(externalId: string | undefined, signal: AbortSignal): Promise<AcpMemberSession> {
    const opened = await this.connect(signal)
    try {
      if (externalId !== undefined) {
        if (!opened.loadSession) {
          throw new Error(
            'subagent-acp member: the configured ACP agent does not advertise '
            + '`loadSession`; the bound session cannot be resumed',
          )
        }
        opened.session.beginLoad()
        try {
          await requestWithAbort(signal, () => opened.connection.agent.request(methods.agent.session.load, {
            sessionId: externalId,
            cwd: this.config.cwd,
            mcpServers: [],
          }, { cancellationSignal: signal }))
        } finally {
          opened.session.endLoad()
        }
        opened.session.bindSession(externalId)
        return opened.session
      }
      const created = await requestWithAbort(signal, () => opened.connection.agent.request(methods.agent.session.new, {
        cwd: this.config.cwd,
        mcpServers: [],
      }, { cancellationSignal: signal }))
      opened.session.bindSession(created.sessionId)
      return opened.session
    } catch (error: unknown) {
      try {
        await opened.session.dispose()
      } catch (cleanupError: unknown) {
        throw new AggregateError([error, cleanupError], 'subagent-acp member: session opening and cleanup failed')
      }
      throw error
    }
  }

  /**
   * Spawn the child, finish `initialize`, and return the live connection —
   * or dispose the child and rethrow on any handshake failure.
   */
  private async connect(signal: AbortSignal): Promise<MemberConnection> {
    if (signal.aborted) {
      throw new Error('subagent-acp member: open aborted before the child spawned')
    }
    const child = await this.spawn({
      argv: [this.config.command, ...this.config.args],
      cwd: this.config.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
      graceMs: this.config.disposeGraceMs,
      env: this.config.env,
      signal,
    })
    let session: AcpMemberSession | undefined
    try {
      signal.throwIfAborted()
      if (child.stdin === undefined || child.stdout === undefined) {
        throw new Error('subagent-acp member: subprocess dropped a piped protocol stream')
      }
      const client = createClient({ name: 'dsh-subagent-acp-member' })
        .onNotification(methods.client.session.update, ({ params }) => {
          /* v8 ignore next -- session is assigned synchronously right
             below, before the handshake completes; an agent cannot send
             session/update first. */
          if (session === undefined) {
            throw new Error('subagent-acp member: session update arrived before session creation')
          }
          session.pushUpdate(params.sessionId, params.update)
        })
        .onRequest(methods.client.session.requestPermission, ({ params }) => {
          if (this.config.permission === 'allow') {
            const allow = params.options.find(o => o.kind === 'allow_once' || o.kind === 'allow_always')
            if (allow !== undefined) {
              return { outcome: { outcome: 'selected' as const, optionId: allow.optionId } }
            }
          }
          return { outcome: { outcome: 'cancelled' as const } }
        })
      const connection = client.connect(ndJsonStream(
        NodeWritable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        NodeReadable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ))
      session = new AcpMemberSession(child, connection, this.config)
      const initialized = await requestWithAbort(signal, () => connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      }, { cancellationSignal: signal }))
      return {
        connection,
        session,
        loadSession: initialized.agentCapabilities?.loadSession === true,
      }
    } catch (error: unknown) {
      try {
        if (session === undefined) await disposeAcpChild(child, this.config.disposeEofGraceMs)
        else await session.dispose()
      } catch (cleanupError: unknown) {
        throw new AggregateError([error, cleanupError], 'subagent-acp member: initialization and cleanup failed')
      }
      throw error
    }
  }
}

/**
 * Orchestration adapter for persistent ACP members. The shared external-member
 * turn driver owns durable binding, pending recovery, the prompt window and
 * the consumed cursor.
 */
export class AcpMemberAdapter extends LlmAdapter {
  override readonly callKind = 'orchestration' as const
  private readonly transport: ExternalMemberTransportSource
  private readonly store: ExternalBindingStore

  constructor(transport: ExternalMemberTransportSource, store: ExternalBindingStore) {
    super()
    this.transport = transport
    this.store = store
  }

  override providerInfo(provider: string): { readonly id: string; readonly name: string } {
    return { id: provider, name: 'ACP member' }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: ACP_MEMBER_MODEL, name: 'ACP member' }])
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.purpose !== undefined) {
      throw new Error(
        'subagent-acp member: auxiliary model calls (compaction, titles, reviews) '
        + 'have no external turn; this member route serves conversation only',
      )
    }
    return externalMemberTurn(options, this.store, this.transport)
  }
}
