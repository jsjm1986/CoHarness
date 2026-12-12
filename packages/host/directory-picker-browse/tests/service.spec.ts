/** Behavior of the browse backend over a real temporary directory tree. */

import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join, parse } from 'node:path'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DirectoryPickerError } from '@deepseek-ai/dsh-host-directory-picker'
import type { DirectoryPickerBrowseCapability } from '@deepseek-ai/dsh-host-directory-picker'
import BrowseDirectoryPicker, { boundedInsert, fullyQualified, raceAbort } from '../src/index.ts'
import type { Config, ListingCandidate } from '../src/index.ts'

async function loadBrowse(ctx: Context, config?: Config): Promise<DirectoryPickerBrowseCapability> {
  const fiber = ctx.plugin(BrowseDirectoryPicker, config)
  await fiber.await()
  const picked = ctx.get('directoryPicker')!.capability()
  if (picked.kind !== 'browse') throw new Error('browse backend must advertise the browse capability')
  return picked
}

/** Grant paths are read at activation. Restore them before handing the browser to the test. */
async function browseTree<T>(prefix: string, prepare: (dir: string, ctx: Context) => Promise<T>) {
  const previousGrants = process.env.DSH_DIRECTORY_GRANTS
  const previousHome = process.env.DSH_HOME
  const dir = await mkdtemp(join(tmpdir(), prefix))
  let ctx: Context | undefined
  async function dispose() {
    try {
      await ctx?.fiber.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  try {
    ctx = new Context()
    const data = await prepare(dir, ctx)
    const capability = await loadBrowse(ctx)
    return { data, capability, dispose }
  } catch (error) {
    await dispose()
    throw error
  } finally {
    if (previousGrants === undefined) delete process.env.DSH_DIRECTORY_GRANTS
    else process.env.DSH_DIRECTORY_GRANTS = previousGrants
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
}

describe('browse fixture cleanup', () => {
  it.each(['setup', 'release'])('restores grant paths and removes the tree after %s fails', async (stage) => {
    vi.stubEnv('DSH_DIRECTORY_GRANTS', undefined)
    vi.stubEnv('DSH_HOME', 'original-home')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const failure = new Error(stage)
    const released = vi.fn()
    let directory!: string
    const pending = browseTree('dsh-browse-cleanup-', async (dir, ctx) => {
      directory = dir
      onTestFinished(() => rm(dir, { recursive: true, force: true }))
      ctx.effect(() => released)
      await mkdir(join(dir, 'child'))
      process.env.DSH_DIRECTORY_GRANTS = join(dir, 'directory-grants.json')
      delete process.env.DSH_HOME
      if (stage === 'setup') throw failure
      const release = ctx.fiber.dispose.bind(ctx.fiber)
      const spy = vi.spyOn(ctx.fiber, 'dispose').mockImplementationOnce(async () => {
        await release()
        throw failure
      })
      onTestFinished(() => { spy.mockRestore() })
    })
    if (stage === 'setup') {
      await expect(pending).rejects.toBe(failure)
    } else {
      const tree = await pending
      await expect(tree.dispose()).rejects.toBe(failure)
    }
    expect(released).toHaveBeenCalledOnce()
    expect(process.env.DSH_DIRECTORY_GRANTS).toBeUndefined()
    expect(process.env.DSH_HOME).toBe('original-home')
    await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('BrowseDirectoryPicker', () => {
  let root: string
  let capability: DirectoryPickerBrowseCapability

  beforeAll(async () => {
    const tree = await browseTree('dsh-browse-', async (dir) => {
      root = dir
      await mkdir(join(root, 'projects'))
      await mkdir(join(root, 'projects', 'harness'))
      await mkdir(join(root, '.hidden-dir'))
      await writeFile(join(root, 'notes.txt'), 'not a directory')
      await symlink(join(root, 'projects'), join(root, 'linked'), 'junction')
      await symlink(join(root, 'gone'), join(root, 'broken'), 'junction')
      try {
        await symlink(join(root, 'notes.txt'), join(root, 'file-link'))
      } catch {
        // Windows denies unprivileged file symlinks; the file-link row only
        // feeds the POSIX lanes' coverage of the symlink-to-file arm, and every
        // assertion below expects it to be filtered out anyway.
      }
    })
    capability = tree.capability
    return tree.dispose
  })

  it('lists directories only, flags hidden rows, follows symlinks, skips broken links, sorts by name', async () => {
    const listing = await capability.list(root)
    expect(listing.path).toBe(root)
    expect(listing.home).toBe(homedir())
    expect(listing.entries.map(entry => entry.name)).toEqual(['.hidden-dir', 'linked', 'projects'])
    expect(listing.entries.map(entry => entry.hidden)).toEqual([true, false, false])
    // Every entry path is absolute and host-joined — clients never join segments.
    expect(listing.entries.every(entry => entry.path === join(root, entry.name))).toBe(true)
    // Well under the default bound: the complete level, not a cut one.
    expect(listing.truncated).toBe(false)
  })

  it('cuts a level at maxEntries keeping the name-sorted head, and flags the cut', async () => {
    const ctx = new Context()
    try {
      const bounded = await loadBrowse(ctx, { maxEntries: 1, readBatchEntries: 1 })
      const cut = await bounded.list(root)
      expect(cut.entries.map(entry => entry.name)).toEqual(['.hidden-dir'])
      expect(cut.truncated).toBe(true)
      // Exactly at the bound is complete, not truncated.
      const exact = await bounded.list(join(root, 'projects'))
      expect(exact.entries.map(entry => entry.name)).toEqual(['harness'])
      expect(exact.truncated).toBe(false)
      // A level that fits the window but exceeds the bound (two rows, bound
      // one): the in-window extra row proves the cut without any eviction.
      await mkdir(join(root, 'projects', 'harness', 'a'))
      await mkdir(join(root, 'projects', 'harness', 'b'))
      const inWindow = await bounded.list(join(root, 'projects', 'harness'))
      expect(inWindow.entries.map(entry => entry.name)).toEqual(['a'])
      expect(inWindow.truncated).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('stops the scan with the caller: an aborted signal rejects with its own reason', async () => {
    const gone = new AbortController()
    gone.abort(new Error('caller left'))
    // The abort surfaces as-is, not dressed as an unreadable directory —
    // and rejects even before any level row is read.
    await expect(capability.list(root, gone.signal)).rejects.toThrow('caller left')
    // The abandoned open that still succeeds is closed, not leaked.
    await new Promise(resolve => setTimeout(resolve, 10))
    // Aborted against a missing target: the abandoned open rejects on its
    // own and there is nothing to close.
    await expect(capability.list(join(root, 'no-such-dir'), gone.signal)).rejects.toThrow('caller left')
    await new Promise(resolve => setTimeout(resolve, 10))
    // A live signal leaves a normal listing untouched — the reads and the
    // symlink probes race it without ever losing.
    const live = new AbortController()
    const complete = await capability.list(root, live.signal)
    expect(complete.truncated).toBe(false)
    expect(complete.entries.map(entry => entry.name)).toContain('linked')
    // A live signal changes nothing about ordinary failures.
    const missing = join(root, 'no-such-dir')
    const failure = await capability.list(missing, live.signal).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DirectoryPickerError)
    expect((failure as DirectoryPickerError).code).toBe('directory-unreadable')
  })

  it('raceAbort follows the operation until the signal wins, and swallows the abandoned settlement', async () => {
    // No signal / settled operations: plain passthrough, listener removed.
    await expect(raceAbort(Promise.resolve('ok'), undefined)).resolves.toBe('ok')
    const live = new AbortController()
    await expect(raceAbort(Promise.resolve('ok'), live.signal)).resolves.toBe('ok')
    // Failure passthrough keeps the operation's own error.
    await expect(raceAbort(Promise.reject(new Error('raw failure')), live.signal)).rejects.toThrow('raw failure')
    // The abort wins over a pending operation and carries its own reason;
    // the operation's late rejection is swallowed, never unhandled.
    const rejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => { rejections.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      let rejectLate!: (reason: unknown) => void
      const pending = new Promise<never>((_resolve, reject) => { rejectLate = reject })
      const controller = new AbortController()
      const raced = raceAbort(pending, controller.signal)
      // A bare-string abort reason exercises the Error wrap.
      controller.abort('caller left')
      await expect(raced).rejects.toThrow('caller left')
      rejectLate(new Error('late read failure'))
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('boundedInsert keeps the window name-sorted and bounded, reporting evictions', () => {
    const candidate = (name: string): ListingCandidate => ({ name, isDirectory: true, isSymbolicLink: false })
    const window: ListingCandidate[] = []
    expect(boundedInsert(window, candidate('m'), 2)).toBe(false)
    expect(boundedInsert(window, candidate('z'), 2)).toBe(false)
    // A smaller name lands in place and pushes the current largest out.
    expect(boundedInsert(window, candidate('a'), 2)).toBe(true)
    expect(window.map(entry => entry.name)).toEqual(['a', 'm'])
    // A name at or beyond the full window's tail rejects on one comparison.
    expect(boundedInsert(window, candidate('t'), 2)).toBe(true)
    expect(window.map(entry => entry.name)).toEqual(['a', 'm'])
    expect(boundedInsert(window, candidate('m'), 2)).toBe(true)
    expect(window.map(entry => entry.name)).toEqual(['a', 'm'])
  })

  it('reports the ancestry as jump-target crumbs ending at the listed directory', async () => {
    const listing = await capability.list(join(root, 'projects'))
    const tail = listing.crumbs.at(-1)!
    expect(tail).toMatchObject({ name: 'projects', path: join(root, 'projects'), hidden: false })
    expect(listing.crumbs.at(-2)!.path).toBe(root)
    expect(listing.crumbs.at(-2)!.name).toBe(basename(root))
    // The chain starts at the filesystem root, whose crumb is labeled by its full path.
    expect(listing.crumbs[0]!.name).toBe(listing.crumbs[0]!.path)
  })

  it('lists the home directory when no path is given', async () => {
    const listing = await capability.list()
    expect(listing.path).toBe(homedir())
  })

  it('throws directory-unreadable for a missing target', async () => {
    const missing = join(root, 'no-such-dir')
    const failure = await capability.list(missing).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DirectoryPickerError)
    expect((failure as DirectoryPickerError).code).toBe('directory-unreadable')
    expect((failure as DirectoryPickerError).path).toBe(missing)
  })

  it('classifies fully qualified paths per platform (drive-less rooted Windows forms rejected)', () => {
    expect(fullyQualified('/home/x', 'linux')).toBe(true)
    expect(fullyQualified('x/y', 'darwin')).toBe(false)
    expect(fullyQualified('C:\\projects', 'win32')).toBe(true)
    expect(fullyQualified('C:/projects', 'win32')).toBe(true)
    expect(fullyQualified('\\\\server\\share', 'win32')).toBe(true)
    expect(fullyQualified('//server/share/deep', 'win32')).toBe(true)
    // Rooted but drive-less: isAbsolute accepts these, yet resolve() would
    // inject the process's current drive.
    expect(fullyQualified('\\foo', 'win32')).toBe(false)
    expect(fullyQualified('/foo', 'win32')).toBe(false)
    expect(fullyQualified('C:relative', 'win32')).toBe(false)
    // Incomplete UNC prefixes collapse to drive-relative roots under resolve().
    expect(fullyQualified('\\\\', 'win32')).toBe(false)
    expect(fullyQualified('\\\\server', 'win32')).toBe(false)
    expect(fullyQualified('\\\\server\\', 'win32')).toBe(false)
  })

  it('rejects non-absolute paths instead of rebasing them under the process cwd', async () => {
    for (const relative of ['', 'projects', './projects', '..']) {
      const listFailure = await capability.list(relative).catch((error: unknown) => error)
      expect(listFailure).toBeInstanceOf(DirectoryPickerError)
      expect((listFailure as DirectoryPickerError).code).toBe('directory-unreadable')
      expect((listFailure as DirectoryPickerError).path).toBe(relative)
      const createFailure = await capability.createDirectory(relative, 'child').catch((error: unknown) => error)
      expect(createFailure).toBeInstanceOf(DirectoryPickerError)
      expect((createFailure as DirectoryPickerError).code).toBe('directory-create-failed')
      expect((createFailure as DirectoryPickerError).path).toBe(relative)
    }
  })

  it('creates one child directory and surfaces it in the next listing', async () => {
    const created = await capability.createDirectory(root, 'fresh')
    expect(created).toBe(join(root, 'fresh'))
    const listing = await capability.list(root)
    expect(listing.entries.map(entry => entry.name)).toContain('fresh')
  })

  it('refuses an existing child with directory-exists', async () => {
    const failure = await capability.createDirectory(root, 'projects').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DirectoryPickerError)
    expect((failure as DirectoryPickerError).code).toBe('directory-exists')
  })

  it('refuses non-segment names and other filesystem failures with directory-create-failed', async () => {
    for (const name of ['', '  ', '.', '..', 'a/b', 'a\\b']) {
      const failure = await capability.createDirectory(root, name).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(DirectoryPickerError)
      expect((failure as DirectoryPickerError).code).toBe('directory-create-failed')
    }
    // Missing parent is a real failure, not a level to invent.
    const missingParent = await capability.createDirectory(join(root, 'no-such-dir'), 'child').catch((error: unknown) => error)
    expect((missingParent as DirectoryPickerError).code).toBe('directory-create-failed')
  })
})

describe('BrowseDirectoryPicker grant roots', () => {
  let grantsRoot: string
  let alpha: string
  let beta: string
  let grantCapability: DirectoryPickerBrowseCapability

  beforeAll(async () => {
    const tree = await browseTree('dsh-browse-grants-', async (dir) => {
      grantsRoot = realpathSync.native(dir)
      alpha = await mkdir(join(grantsRoot, 'alpha')).then(() => realpathSync.native(join(grantsRoot, 'alpha')))
      beta = await mkdir(join(grantsRoot, 'beta')).then(() => realpathSync.native(join(grantsRoot, 'beta')))
      const grantsFile = join(grantsRoot, 'directory-grants.json')
      await writeFile(grantsFile, JSON.stringify([
        { path: alpha, mode: 'rw', label: 'Alpha Project' },
        { path: beta, mode: 'ro', label: '' },
        null,
        'skip',
        { path: join(grantsRoot, 'ghost'), mode: 'rw' },
        { path: alpha, mode: 'xx' },
      ]))
      process.env.DSH_DIRECTORY_GRANTS = grantsFile
      delete process.env.DSH_HOME
    })
    grantCapability = tree.capability
    return tree.dispose
  })

  it('lists only the grant roots for an absent path, using label or basename', async () => {
    const listing = await grantCapability.list()
    expect(listing.crumbs).toEqual([])
    expect(listing.truncated).toBe(false)
    expect(listing.path).toBe(alpha)
    expect(listing.home).toBe(alpha)
    expect(listing.entries).toEqual([
      { name: 'Alpha Project', path: alpha, hidden: false },
      { name: 'beta', path: beta, hidden: false },
    ])
  })

  it('rejects listing and createDirectory outside the grant roots', async () => {
    const listed = await grantCapability.list(grantsRoot).catch((error: unknown) => error)
    expect(listed).toBeInstanceOf(DirectoryPickerError)
    expect((listed as DirectoryPickerError).code).toBe('directory-unreadable')
    const created = await grantCapability.createDirectory(grantsRoot, 'nope').catch((error: unknown) => error)
    expect(created).toBeInstanceOf(DirectoryPickerError)
    expect((created as DirectoryPickerError).code).toBe('directory-create-failed')
  })

  it('keeps crumbs at the containing grant root when listing inside a grant', async () => {
    const listing = await grantCapability.list(alpha)
    expect(listing.path).toBe(alpha)
    expect(listing.crumbs[0]).toMatchObject({ name: 'alpha', path: alpha, hidden: false })
    expect(listing.crumbs.some(crumb => crumb.path === '/')).toBe(false)
    const logical = join(grantsRoot, 'alpha')
    const viaLogical = await grantCapability.list(logical)
    expect(viaLogical.crumbs[0]!.name).toBe('alpha')
    expect(viaLogical.crumbs.some(crumb => crumb.path === '/')).toBe(false)
    const readonlyRoot = await grantCapability.list(beta)
    expect(readonlyRoot.path).toBe(beta)
    expect(readonlyRoot.crumbs[0]).toMatchObject({ name: 'beta', path: beta, hidden: false })
  })

  it('rejects a missing child inside a grant as directory-unreadable', async () => {
    const missing = join(alpha, 'no-such-child')
    const failure = await grantCapability.list(missing).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DirectoryPickerError)
    expect((failure as DirectoryPickerError).code).toBe('directory-unreadable')
  })
})

describe('BrowseDirectoryPicker grant file fallbacks', () => {
  it('lists OS home when the grants file is not a JSON array', async () => {
    const tree = await browseTree('dsh-browse-bad-grants-', async (dir) => {
      const file = join(dir, 'directory-grants.json')
      await writeFile(file, JSON.stringify({ path: dir, mode: 'rw' }))
      process.env.DSH_DIRECTORY_GRANTS = file
    })
    onTestFinished(tree.dispose)
    expect((await tree.capability.list()).path).toBe(homedir())
  })

  it('reads $DSH_HOME/directory-grants.json when DSH_DIRECTORY_GRANTS is unset', async () => {
    const tree = await browseTree('dsh-browse-home-grants-', async (dir) => {
      await mkdir(join(dir, 'proj'))
      const project = realpathSync.native(join(dir, 'proj'))
      await writeFile(join(dir, 'directory-grants.json'), JSON.stringify([
        { path: project, mode: 'rw', label: 'Home Project' },
      ]))
      delete process.env.DSH_DIRECTORY_GRANTS
      process.env.DSH_HOME = dir
      return project
    })
    onTestFinished(tree.dispose)
    expect((await tree.capability.list()).entries).toEqual([
      { name: 'Home Project', path: tree.data, hidden: false },
    ])
  })

  it('treats a filesystem-root grant as containing every descendant', async () => {
    const tree = await browseTree('dsh-browse-slash-grant-', async (dir) => {
      const file = join(dir, 'directory-grants.json')
      const target = realpathSync.native(dir)
      await writeFile(file, JSON.stringify([{ path: parse(target).root, mode: 'rw', label: 'System' }]))
      process.env.DSH_DIRECTORY_GRANTS = file
      return target
    })
    onTestFinished(tree.dispose)
    const listing = await tree.capability.list(tree.data)
    expect(listing.path).toBe(tree.data)
    expect(listing.crumbs[0]).toMatchObject({ path: parse(tree.data).root })
  })
})
