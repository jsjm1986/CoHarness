import { access, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { preserveDesktopDocumentOrigin } from '../src/desktop-document-origin.ts'

const xattr = vi.hoisted(() => vi.fn<(
  command: string, args: string[], options: { signal: AbortSignal; maxBuffer: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>>())
vi.mock('node:child_process', async (load) => {
  const child = await load<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...child, execFile: Object.assign(vi.fn(), { [promisify.custom]: xattr }) }
})
vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open) }
})

const darwin = { platform: 'darwin' } as const
const win32 = { platform: 'win32' } as const
const linux = { platform: 'linux', osRelease: '6.8.0', env: {} } as const
const wsl = { ...linux, env: { WSL_DISTRO_NAME: 'Ubuntu' } }
const signal = new AbortController().signal
const attribute = 'com.apple.quarantine'
let root: string
let source: string
let copy: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'desktop-document-origin-'))
  source = join(root, 'document.txt')
  copy = join(root, 'private.txt')
  await Promise.all([writeFile(source, 'document'), writeFile(copy, 'document')])
})
afterEach(async () => {
  xattr.mockReset()
  await rm(root, { recursive: true, force: true })
})

describe('desktop origin metadata', () => {
  it('transfers macOS quarantine bytes verbatim using the bounded system command', async () => {
    xattr.mockResolvedValueOnce({ stdout: '30  30\n 38 31\n' }).mockResolvedValueOnce({ stdout: '' })
    await preserveDesktopDocumentOrigin(source, copy, signal, darwin)
    const options = { signal, maxBuffer: 4 * 64 * 1024, env: { LC_ALL: 'C' } }
    expect(xattr.mock.calls).toEqual([
      ['/usr/bin/xattr', ['-px', attribute, source], options],
      ['/usr/bin/xattr', ['-wx', attribute, '30303831', copy], options],
    ])
  })

  it('accepts a confirmed missing quarantine attribute and propagates other command failures', async () => {
    const missing = Object.assign(new Error('missing'), { code: 1, stderr: `xattr: source: No such xattr: ${attribute}\n` })
    xattr.mockRejectedValueOnce(missing)
    await preserveDesktopDocumentOrigin(source, copy, signal, darwin)
    expect(xattr).toHaveBeenCalledOnce()
    const failures = [
      new Error('command unavailable'),
      Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }),
      Object.assign(new Error('command failed'), { code: 1 }),
      Object.assign(new Error('permission denied'), { code: 1, stderr: 'Operation not permitted' }),
    ]
    for (const failure of failures) {
      xattr.mockRejectedValueOnce(failure)
      await expect(preserveDesktopDocumentOrigin(source, copy, signal, darwin)).rejects.toBe(failure)
    }
    const writeFailure = new Error('quarantine write failed')
    xattr.mockResolvedValueOnce({ stdout: '01' }).mockRejectedValueOnce(writeFailure)
    await expect(preserveDesktopDocumentOrigin(source, copy, signal, darwin)).rejects.toBe(writeFailure)
  })

  it('preserves empty and full-size Windows zone markers without transcoding their bytes', async () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from([0, 255, 13, 10]), Buffer.alloc(64 * 1024, 233)]) {
      await writeFile(source + ':Zone.Identifier', bytes)
      await preserveDesktopDocumentOrigin(source, copy, signal, win32)
      expect(await readFile(copy + ':Zone.Identifier')).toEqual(bytes)
    }
  })

  it('refuses an oversized zone marker, interrupted transfer, or inaccessible destination', async () => {
    await writeFile(source + ':Zone.Identifier', Buffer.alloc(64 * 1024 + 1))
    await expect(preserveDesktopDocumentOrigin(source, copy, signal, win32)).rejects.toThrow('exceeds')
    await writeFile(source + ':Zone.Identifier', 'ZoneId=3')
    const controller = new AbortController()
    controller.abort(new Error('stop transfer'))
    await expect(preserveDesktopDocumentOrigin(source, copy, controller.signal, win32)).rejects.toBe(controller.signal.reason)
    await expect(preserveDesktopDocumentOrigin(source, join(root, 'missing', 'document'), signal, win32)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(copy + ':Zone.Identifier')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('accepts missing Windows marks, propagates read errors and refuses to strip a mark on WSL', async () => {
    for (const desktop of [win32, wsl]) await preserveDesktopDocumentOrigin(source, copy, signal, desktop)
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    vi.mocked(open).mockRejectedValueOnce(denied)
    await expect(preserveDesktopDocumentOrigin(source, copy, signal, win32)).rejects.toBe(denied)
    await writeFile(source + ':Zone.Identifier', 'ZoneId=3')
    await expect(preserveDesktopDocumentOrigin(source, copy, signal, wsl)).rejects.toThrow('file manager')
    await preserveDesktopDocumentOrigin(source, copy, signal, linux)
    await expect(access(copy + ':Zone.Identifier')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
