/** File-manager and document handoffs for paths supplied by the local client. */
import type { BigIntStats } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { nativeFileManager } from './native-path-opener.ts'
import type { RpcError } from './api/rpc.ts'

const documentExtensions = new Set([
  '.txt', '.md', '.markdown', '.log', '.csv', '.tsv', '.json', '.yaml', '.yml', '.toml', '.xml',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf',
  '.html', '.htm', '.xhtml', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.heic',
  '.bmp', '.tif', '.tiff', '.mp3', '.wav', '.m4a', '.flac', '.mp4', '.webm', '.mov',
])

const packageExtensions = new Set(['.app', '.bundle', '.action', '.workflow', '.prefpane', '.plugin', '.framework', '.appex', '.pkg', '.kext'])

async function isDesktopPackage(path: string, finder: boolean): Promise<boolean> {
  if (packageExtensions.has(extname(path).toLowerCase())) return true
  if (!finder) return false
  try {
    return (await stat(join(path, 'Contents', 'Info.plist'))).isFile()
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false
    throw error
  }
}

function contains(root: string, target: string): boolean {
  const name = relative(root, target)
  return name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name)
}

function refused(message: string): { error: RpcError } {
  return { error: { code: 'bad-request', message, details: { issues: [] } } }
}

/**
 * Authorize a local Client's file handoff against Host-owned workspace roots and the composed filesystem.
 * @param ctx - Host context owning the optional workspace registry and filesystem.
 * @param cwd - deployment's default workspace and base for relative names.
 * @param path - path supplied by the client.
 * @param reveal - a file-manager selection never invokes the target's handler.
 * @param signal - caller lifetime.
 * @returns the canonical native path and its kind, or the RPC refusal.
 */
export async function verifyDesktopPath(ctx: Context, cwd: string, path: string, reveal: boolean, signal: AbortSignal):
Promise<{ verified: string; directory: boolean; document?: BigIntStats } | { error: RpcError }> {
  if (path.length === 0) return refused('a non-empty file path is required')
  const target = resolve(cwd, path)
  const inWorkspace = () => contains(resolve(cwd), target) || (ctx.get('workspaceRegistry')?.list() ?? []).some(workspace => contains(workspace.path, target))
  try {
    signal.throwIfAborted()
    if (!inWorkspace()) return refused('path is outside the local workspaces')
    const manager = nativeFileManager()
    if (manager === 'explorer' && target.slice(parse(target).root.length).includes(':')) {
      return refused('File streams cannot be handed to the desktop.')
    }
    const fs = ctx.get('fs')
    if (fs !== undefined) {
      const mapped = fs.processPathFromHostPath(target)
      if (mapped === undefined || fs.processPath(await fs.resolve(mapped, { signal })) !== target) {
        return refused('path has no verified Host mapping through the filesystem')
      }
    }
    const info = await lstat(target, { bigint: true })
    if (info.isSymbolicLink() || relative(target, await realpath(target)) !== '') return refused('path uses a filesystem alias')
    const packaged = !reveal && info.isDirectory() && await isDesktopPackage(target, manager === 'finder')
    signal.throwIfAborted()
    if (!inWorkspace()) return refused('Workspace access changed during path verification.')
    if (reveal) return { verified: target, directory: info.isDirectory() }
    if (packaged) return refused('Reveal this directory in the file manager.')
    if (info.isDirectory()) return { verified: target, directory: true }
    if (!info.isFile() || !documentExtensions.has(extname(target).toLowerCase())
      || (manager !== 'explorer' && (info.mode & 0o111n) !== 0n)) {
      return refused('Only regular documents can open in an application. Reveal this item in the file manager.')
    }
    return { verified: target, directory: false, document: info }
  } catch (error) {
    if (signal.aborted) return { error: { code: 'cancelled', message: 'path open was aborted', details: {} } }
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return refused('path does not exist')
    return { error: { code: 'internal', message: `path verification failed: ${error instanceof Error ? error.message : String(error)}`, details: {} } }
  }
}
