/**
 * host domain contract. No protocol version: client and host ship
 * together; introduce protocolVersion only when an independently released client appears.
 */

import type { RpcRequest, RpcResponse } from './rpc.ts'
import type { ComputerUseUnavailableReason } from '@deepseek-ai/dsh-computer-use/types'

const documentExtensions = new Set([
  '.txt', '.md', '.markdown', '.log', '.csv', '.tsv', '.json', '.yaml', '.yml', '.toml', '.xml',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf',
  '.html', '.htm', '.xhtml', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.heic',
  '.bmp', '.tif', '.tiff', '.mp3', '.wav', '.m4a', '.flac', '.mp4', '.webm', '.mov',
])

/**
 * Check the filename types offered for opening a private desktop copy.
 * @param path - Host document path or filename in either desktop path syntax.
 * @returns whether the final component has a supported suffix. The Host separately verifies the file and workspace.
 */
export function supportsDesktopDocument(path: string): boolean {
  const start = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1
  const dot = path.lastIndexOf('.')
  return dot > start && documentExtensions.has(path.slice(dot).toLowerCase())
}

/** One directory row of a listing: a child entry or a breadcrumb ancestor. */
export interface DirectoryEntry {
  /** Base name shown in a browser row (a root crumb carries its full path). */
  name: string
  /** Absolute host path — the client never joins path segments itself. */
  path: string
  /** Hidden by the host platform's convention (dot-prefixed on POSIX); the client owns whether to show it. */
  hidden: boolean
}

/** host.listDirectory response value: one directory level plus its ancestry. */
export interface DirectoryListing {
  /** True when the listed location is known to be read-only. Absence does not promise write access. */
  readOnly?: boolean
  /** Absolute path of the listed directory. */
  path: string
  /** Browser home anchor. With directory grants this is the first authorized root. */
  home: string
  /**
   * Ancestor chain from the filesystem root to the listed directory
   * inclusive; every crumb is a jump target (crumb `hidden` is always false).
   */
  crumbs: DirectoryEntry[]
  /** Direct child directories, name-sorted; symlinks to directories included. */
  entries: DirectoryEntry[]
  /** True when the backend cut `entries` at its complete-result bound (the name-sorted tail is absent). */
  truncated: boolean
}

/** Host-level unary methods. */
export interface HostApi {
  /**
   * One-shot host snapshot. Empty payload uses the literal `{}` (extend in place when fields arrive).
   * version = the running Host API package version; cwd = the host process working
   * directory (root for session persistence and tool execution); provider/model = the defaults
   * applied when a new agent doesn't specify them explicitly, absent when the host configures
   * no explicit default (the adapter falls back internally);
   * attachedSessions = count of currently attached sessions (those with a live agent);
   * home = the host account home directory (Web display abbreviation on POSIX);
   * canOpenPath = whether this deployment can hand a path to a user-visible native desktop;
   * fileManager = the serving desktop's file-manager action when the host knows
   * it (null on a platform without a manager); absence is unknown.
   */
  describe(request: RpcRequest<{}>): Promise<RpcResponse<{
    version: string
    cwd: string
    provider?: string
    model?: string
    attachedSessions: number
    home: string
    canOpenPath: boolean
    fileManager?: 'finder' | 'explorer' | 'directory' | null
    /** Explicit deployment identity; absence is unknown, never proof of independent local access. */
    executionAuthorityRequired?: boolean
    /** Known driver or environment limitation; absence grants no desktop authority. */
    computerUseUnavailableReason?: ComputerUseUnavailableReason
    /** Runtime and any registered computer pinned by its launch credential. */
    runtimeTarget?: import('./client-session.ts').ClientRuntimeTarget
    /** Present only when a filesystem provider serves read-only Workspace resources. */
    workspaceFiles?: { maxBytes: number; maxLines: number; maxEntries: number; maxResources: number }
  }>>

  /**
   * Open the operating system's single-directory picker; cancellation returns
   * null. Only served under the `native` capability.
   */
  pickDirectory(
    request: RpcRequest<{}>,
    signal: AbortSignal,
  ): Promise<RpcResponse<{ path: string | null }>>

  /**
   * List one directory level using the `browse` capability. With no path,
   * project requests list the configured project root. Other requests use the
   * browse backend's default, the account home or the list of authorized roots.
   * Unreadable or missing targets fail with `directory-unreadable`. The
   * carrier's request signal follows the caller, stopping the backend's scan
   * on disconnect or timeout.
   */
  listDirectory(
    request: RpcRequest<{ path?: string }>,
    signal: AbortSignal,
  ): Promise<RpcResponse<DirectoryListing>>

  /**
   * Create one child directory under an existing parent (the browser's
   * "New folder"). Only served under the `browse` capability; an existing
   * child fails with `directory-exists`, every other filesystem failure with
   * `directory-create-failed`.
   */
  createDirectory(
    request: RpcRequest<{ path: string; name: string }>,
  ): Promise<RpcResponse<{ path: string }>>

  /**
   * Open a filesystem path with the operating system's default application
   * (Finder / Explorer / xdg-open hand-off). `action: 'reveal'` selects the
   * file in its manager instead, and `application` picks one registered
   * handler from `fileApplications` — an id the file no longer offers fails
   * with `internal`. The browser carrier's prefix-wide trust fence covers
   * this privileged method like every other `/api` request. A successful
   * handoff may report `copyRecordWarning` if its retention update failed.
   */
  openPath(
    request: RpcRequest<{ path: string; action?: 'open' | 'reveal'; application?: string }>,
    signal: AbortSignal,
  ): Promise<RpcResponse<{ opened: true; copyRecordWarning?: true }>>

  /**
   * List the OS-registered applications able to open one file path.
   * @returns current file handlers in system order; empty when the serving
   * platform has no association query or native opening is unavailable.
   */
  fileApplications(
    request: RpcRequest<{ path: string }>,
    signal: AbortSignal,
  ): Promise<RpcResponse<{ applications: HostFileApplication[] }>>
}

/** One OS-registered application able to open a file, in wire form. */
export interface HostFileApplication {
  /** OS application identifier; revalidate against a fresh query before opening. */
  readonly id: string
  readonly name: string
  readonly default: boolean
  /** PNG or SVG data URL, or null when the desktop supplies no icon. */
  readonly icon: string | null
}
