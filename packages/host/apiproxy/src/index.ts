/**
 * @deepseek-ai/dsh-host-apiproxy — the API gateway every client shape shares:
 * the ApiProxy contract (api/: types + zod schemas, browser-safe), the fetch
 * carrier pair (fetch/: toFetchHandler on the host side, AbstractApiClient +
 * platform subclasses on the client side), and the host-side implementation
 * (api-proxy.ts: createApiProxy + the ApiProxyService gateway plugin providing
 * `ctx.apiProxy`). Transport-agnostic by design: this package registers no
 * routes — physical carriers wrap `ctx.apiProxy` themselves.
 *
 * The gateway consumes `ctx.agentDefaultModel`, the transport-independent default
 * shared with direct entry points. Switching models persists through that
 * service; sessions that have already logged a selection remain unchanged.
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { ApiProxy } from './api/index.ts'
import {
  DEFAULT_PROMPT_RECEIPT_LOOKUP_TIMEOUT_MS,
  authorizeTypertRemote,
  invokeTypertRemote,
  createApiProxy,
  DEFAULT_COLD_BLANK_PROBE_MAX_BYTES,
} from './api-proxy.ts'
import { DEFAULT_DESKTOP_COPY_MAX_BYTES, DEFAULT_DESKTOP_COPY_MAX_FILES, DEFAULT_DESKTOP_COPY_MIN_RETENTION_MS } from './desktop-document-copies.ts'
import { DEFAULT_WORKSPACE_FILE_STAT_CONCURRENCY, DEFAULT_WORKSPACE_FILE_MAX_BYTES, DEFAULT_WORKSPACE_FILE_MAX_ENTRIES, DEFAULT_WORKSPACE_FILE_MAX_LINES, DEFAULT_WORKSPACE_FILE_MAX_RESOURCES, DEFAULT_WORKSPACE_FILE_UPLOAD_MAX_BYTES } from './workspace-files.ts'
import { DEFAULT_COLD_SUMMARY_CACHE_MAX_BYTES, DEFAULT_COLD_SUMMARY_CACHE_MAX_ENTRIES } from './cold-summary-cache.ts'
import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
  type SessionLogCompressionLevel,
} from './session-export.ts'

export type * from './api/index.ts'
export { RpcId } from './api/rpc.ts'
export { toFetchHandler } from './fetch/handler.ts'
export { DEFAULT_HISTORY_PAGE_TARGET_BYTES } from './fetch/history-wire.ts'
export {
  AbstractApiClient,
  ApiResponseTooLargeError,
  DEFAULT_UNARY_RESPONSE_MAX_BYTES,
  InProcessApiClient,
  MAX_UNARY_RESPONSE_BYTES,
  readApiResponseBytes,
  readApiResponseJson,
  readApiResponseText,
} from './fetch/client.ts'
export type { IApiClient } from './fetch/client.ts'
export {
  createApiProxy,
} from './api-proxy.ts'
export { DEFAULT_WORKSPACE_FILE_MAX_BYTES, DEFAULT_WORKSPACE_FILE_MAX_ENTRIES, DEFAULT_WORKSPACE_FILE_MAX_LINES, DEFAULT_WORKSPACE_FILE_MAX_RESOURCES, DEFAULT_WORKSPACE_FILE_UPLOAD_MAX_BYTES } from './workspace-files.ts'
export type { ApiProxyDefaults } from './api-proxy.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The host-side ApiProxy implementation (the transport-agnostic gateway face). */
    apiProxy: ApiProxy
  }
}

/** Gateway plugin configuration. */
export interface Config {
  /**
   * Whether this deployment can hand paths to a native desktop opener —
   * the `hasDocument` capability the agent-preset roster reports. Absent,
   * the platform is asked (macOS/Windows/WSL yes; Linux only with a display
   * server); set it explicitly where detection misleads, e.g. `false` in a
   * container whose DISPLAY points nowhere a user can see.
   */
  nativeOpen?: boolean
  /**
   * DEFLATE level for every session-log ZIP entry: `0` stores without
   * compression, `1` favors CPU/latency, and `9` favors archive size.
   * @default 6
   */
  sessionExportCompressionLevel?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
  /**
   * Byte limit for ordinary cold Session probes. Drafts without content metadata
   * may require a larger provider read. Zero disables all probes.
   * @default 1024
   */
  coldBlankProbeMaxBytes?: number
  /** Maximum verified cold summaries retained; zero disables reuse. */
  coldSummaryCacheMaxEntries?: number
  /** Maximum encoded source-identity and summary bytes retained; zero disables reuse. */
  coldSummaryCacheMaxBytes?: number
  /** Maximum bytes retained by one remote Workspace file operation. */
  workspaceFileMaxBytes?: number
  /** Total disk reservation for local desktop document copies, in bytes. */
  desktopCopyMaxBytes?: number
  /** Maximum number of active and retained local desktop document copies. */
  desktopCopyMaxFiles?: number
  /** Minimum lifetime of an accepted desktop document copy before quota eviction, in milliseconds. */
  desktopCopyMinRetentionMs?: number
  /** Maximum lines returned by one remote Workspace text page. */
  workspaceFileMaxLines?: number
  /** Maximum Host time to scan archived input receipts, in milliseconds. */
  promptReceiptLookupTimeoutMs?: number
  /** Persist ordinary prompt submissions that carry a stable client request ID. */
  durablePromptIds?: boolean
  /** Maximum direct children returned by one remote Workspace listing. */
  workspaceFileMaxEntries?: number
  /** Maximum concurrent metadata reads for one directory listing. */
  workspaceFileStatConcurrency?: number
  /** Maximum Client metadata records retained for this runtime. */
  workspaceFileMaxResources?: number
  /** Maximum bytes accepted by one Workspace file upload. */
  workspaceFileUploadMaxBytes?: number
}

/**
 * The API gateway service: implements the ApiProxy contract over the composed
 * host context and provides it as `ctx.apiProxy`. The Host cwd is the default
 * project directory.
 */
export class ApiProxyService extends Service implements ApiProxy {
  static inject = [
    'agentDefaultModel', 'agents', 'attachments', 'directoryPicker', 'llm', 'sessions', 'subagents', 'sessionQuery',
    'tools', 'userQuestions', 'workspaceRegistry',
  ]

  static Config: z<Config> = z.object({
    nativeOpen: z.boolean(),
    durablePromptIds: z.boolean().default(false),
    promptReceiptLookupTimeoutMs: z.natural().min(1).max(2_147_483_647).default(DEFAULT_PROMPT_RECEIPT_LOOKUP_TIMEOUT_MS),
    sessionExportCompressionLevel: z.number().step(1).min(0).max(9)
      .default(DEFAULT_SESSION_LOG_COMPRESSION_LEVEL) as z<SessionLogCompressionLevel>,
    coldBlankProbeMaxBytes: z.natural().default(DEFAULT_COLD_BLANK_PROBE_MAX_BYTES),
    coldSummaryCacheMaxEntries: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_COLD_SUMMARY_CACHE_MAX_ENTRIES),
    coldSummaryCacheMaxBytes: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_COLD_SUMMARY_CACHE_MAX_BYTES),
    desktopCopyMaxBytes: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_DESKTOP_COPY_MAX_BYTES),
    desktopCopyMaxFiles: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_DESKTOP_COPY_MAX_FILES),
    desktopCopyMinRetentionMs: z.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_DESKTOP_COPY_MIN_RETENTION_MS),
    workspaceFileMaxBytes: z.number().step(1).min(1).default(DEFAULT_WORKSPACE_FILE_MAX_BYTES),
    workspaceFileMaxLines: z.number().step(1).min(1).default(DEFAULT_WORKSPACE_FILE_MAX_LINES),
    workspaceFileStatConcurrency: z.number().step(1).min(1).default(DEFAULT_WORKSPACE_FILE_STAT_CONCURRENCY),
    workspaceFileMaxEntries: z.number().step(1).min(1).default(DEFAULT_WORKSPACE_FILE_MAX_ENTRIES),
    workspaceFileMaxResources: z.number().step(1).min(1).default(DEFAULT_WORKSPACE_FILE_MAX_RESOURCES),
    workspaceFileUploadMaxBytes: z.number().step(1).min(1).default(DEFAULT_WORKSPACE_FILE_UPLOAD_MAX_BYTES),
  })

  readonly openPersonalSessionCatalog: NonNullable<ApiProxy['openPersonalSessionCatalog']>
  readonly desktop: ApiProxy['desktop']
  readonly sessions: ApiProxy['sessions']
  readonly subagents: ApiProxy['subagents']
  readonly jobs: ApiProxy['jobs']
  readonly workspace: ApiProxy['workspace']
  readonly workspaceChanges: ApiProxy['workspaceChanges']
  readonly workspaceFiles: ApiProxy['workspaceFiles']
  readonly host: ApiProxy['host']
  readonly skills: ApiProxy['skills']
  readonly agentPresets: ApiProxy['agentPresets']
  readonly settings: ApiProxy['settings']
  readonly credentials: ApiProxy['credentials']
  readonly llm: ApiProxy['llm']
  readonly events: ApiProxy['events']
  readonly downloads: ApiProxy['downloads']
  readonly respond: ApiProxy['respond']
  readonly hasLiveClient: ApiProxy['hasLiveClient']

  constructor(ctx: Context, config: Config) {
    super(ctx, 'apiProxy')
    ctx.effect(() => ctx.provide('typertHostRequestPolicy', {
      authorize: payload => authorizeTypertRemote(ctx, payload),
      invoke: (payload, next) => invokeTypertRemote(ctx, payload, next),
    }), 'apiproxy: Typert request policy')
    const api = createApiProxy(ctx, {
      defaultModelSelection: () => ctx.agentDefaultModel.currentSelection(),
      saveDefaultModelSelection: selection => ctx.agentDefaultModel.saveSelection(selection),
      cwd: process.cwd(),
      durablePromptIds: config.durablePromptIds === true,
      ...(config.promptReceiptLookupTimeoutMs === undefined ? {} : { promptReceiptLookupTimeoutMs: config.promptReceiptLookupTimeoutMs }),
      ...config.nativeOpen === undefined ? {} : { canOpenPath: () => config.nativeOpen as boolean },
      ...(config.sessionExportCompressionLevel === undefined
        ? {}
        : { sessionExportCompressionLevel: config.sessionExportCompressionLevel }),
      ...(config.coldBlankProbeMaxBytes === undefined
        ? {}
        : { coldBlankProbeMaxBytes: config.coldBlankProbeMaxBytes }),
      ...(config.coldSummaryCacheMaxEntries === undefined ? {} : { coldSummaryCacheMaxEntries: config.coldSummaryCacheMaxEntries }),
      ...(config.coldSummaryCacheMaxBytes === undefined ? {} : { coldSummaryCacheMaxBytes: config.coldSummaryCacheMaxBytes }),
      ...(config.desktopCopyMaxBytes === undefined ? {} : { desktopCopyMaxBytes: config.desktopCopyMaxBytes }),
      ...(config.desktopCopyMaxFiles === undefined ? {} : { desktopCopyMaxFiles: config.desktopCopyMaxFiles }),
      ...(config.desktopCopyMinRetentionMs === undefined ? {} : { desktopCopyMinRetentionMs: config.desktopCopyMinRetentionMs }),
      ...(config.workspaceFileMaxBytes === undefined ? {} : { workspaceFileMaxBytes: config.workspaceFileMaxBytes }),
      ...(config.workspaceFileMaxLines === undefined ? {} : { workspaceFileMaxLines: config.workspaceFileMaxLines }),
      ...(config.workspaceFileStatConcurrency === undefined ? {} : { workspaceFileStatConcurrency: config.workspaceFileStatConcurrency }),
      ...(config.workspaceFileMaxEntries === undefined ? {} : { workspaceFileMaxEntries: config.workspaceFileMaxEntries }),
      ...(config.workspaceFileMaxResources === undefined ? {} : { workspaceFileMaxResources: config.workspaceFileMaxResources }),
      ...(config.workspaceFileUploadMaxBytes === undefined ? {} : { workspaceFileUploadMaxBytes: config.workspaceFileUploadMaxBytes }),
    })
    this.openPersonalSessionCatalog = api.openPersonalSessionCatalog.bind(api)
    this.desktop = api.desktop
    this.sessions = api.sessions
    this.subagents = api.subagents
    this.jobs = api.jobs
    this.workspace = api.workspace
    this.workspaceChanges = api.workspaceChanges
    this.workspaceFiles = api.workspaceFiles
    this.host = api.host
    this.skills = api.skills
    this.agentPresets = api.agentPresets
    this.settings = api.settings
    this.credentials = api.credentials
    this.llm = api.llm
    this.events = api.events
    this.downloads = api.downloads
    // createApiProxy returns closures (no `this` capture), so the bind is
    // behavior-neutral.
    this.respond = api.respond.bind(api)
    this.hasLiveClient = api.hasLiveClient.bind(api)
  }
}

export default ApiProxyService

export type { HostSessionLifecycle } from './session-lifecycle.ts'
