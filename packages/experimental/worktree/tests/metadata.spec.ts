import { writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { admittedRepository, checkoutRepository } from '../src/metadata.ts'
import { git, harness, repository, testAgent } from './harness.ts'

async function linked() {
  const root = await repository()
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
  const checkout = join(root, 'linked')
  await git(root, 'worktree', 'add', '-b', 'linked', checkout)
  const ctx = await harness(checkout, {}, 'workspace-write')
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const fs = ctx.fs
  const dotGit = join(checkout, '.git')
  const common = join(root, '.git')
  const admin = join(common, 'worktrees', 'linked')
  const target = await fs.resolve(checkout)
  const signal = new AbortController().signal
  return { root, ctx, checkout, fs, dotGit, common, admin, target, signal }
}

describe('linked worktree registration and existing write grants', () => {
  it('resolves reciprocal relative pointers without widening a linked workspace to its Git directory', async () => {
    const { checkout, fs, dotGit, common, admin, target, signal } = await linked()
    await writeFile(dotGit, `gitdir: ${relative(checkout, admin)}\n`)
    await writeFile(join(admin, 'gitdir'), `${relative(admin, dotGit)}\n`)
    const policy = { mode: 'workspace-write', workspaceRoot: checkout } as const
    await expect(admittedRepository(fs, policy, target, signal)).rejects.toThrow('require existing write grants')
    const explicit = { ...policy, additionalWritableRoots: [common] }
    const expected = (await fs.resolve(common)).targetKey
    expect(await checkoutRepository(fs, target, signal, await fs.resolve(checkout))).toBeUndefined()
    expect((await admittedRepository(fs, explicit, target, signal))?.targetKey).toBe(expected)
    expect((await admittedRepository(fs, { ...policy, mode: 'read-only' }, target, signal))?.targetKey).toBe(expected)
    expect(policy).not.toHaveProperty('additionalWritableRoots')
  })

  it('retains the separate Git directory layout without accepting it as a linked child', async () => {
    const { fs, dotGit, common, target, signal } = await linked()
    await writeFile(dotGit, `gitdir: ${common}\n`)
    const expected = await fs.resolve(common)
    expect(await checkoutRepository(fs, target, signal)).toEqual(expected)
    expect(await checkoutRepository(fs, target, signal, expected)).toBeUndefined()
    await writeFile(join(common, 'gitdir'), '')
    expect(await checkoutRepository(fs, target, signal)).toBeUndefined()
  })

  it.each(['missing', 'blank', 'extra line', 'empty back', 'wrong back', 'wrong common', 'not worktrees', 'moved worktrees', 'missing HEAD', 'missing objects', 'missing refs'])(
    'rejects a linked source with %s metadata', async (kind) => {
      const { fs, dotGit, common, admin, target, signal } = await linked()
      if (kind === 'missing') await rm(dotGit)
      if (kind === 'blank') await writeFile(dotGit, '')
      if (kind === 'extra line') await writeFile(dotGit, `gitdir: ${admin}\nmore\n`)
      if (kind === 'empty back') await writeFile(join(admin, 'gitdir'), '')
      if (kind === 'wrong back') await writeFile(join(admin, 'gitdir'), '../other/.git')
      if (kind === 'wrong common') await writeFile(join(admin, 'commondir'), '../../..')
      if (kind === 'not worktrees' || kind === 'moved worktrees') {
        await rename(join(common, 'worktrees'), join(common, 'elsewhere'))
        await writeFile(dotGit, `gitdir: ${join(common, 'elsewhere', 'linked')}\n`)
        if (kind === 'not worktrees') await mkdir(join(common, 'worktrees'))
      }
      if (kind.startsWith('missing ')) await rename(join(common, kind.slice(8)), join(common, 'hidden'))
      expect(await checkoutRepository(fs, target, signal)).toBeUndefined()
    },
  )

  it('rejects a symlinked commondir instead of treating its target as Git authority', async () => {
    const { fs, admin, target, signal } = await linked()
    const pointer = join(admin, 'commondir')
    await rename(pointer, `${pointer}.saved`)
    await symlink(`${pointer}.saved`, pointer)
    expect(await checkoutRepository(fs, target, signal)).toBeUndefined()
  })

  it('refuses to populate a checkout redirected between allocation and reset', async () => {
    const { root, common } = await linked()
    const ctx = await harness(root)
    onTestFinished(async () => { await ctx.fiber.dispose() })
    const agent = testAgent(ctx, root)
    const checkout = join(root, '.agents', 'worktrees', 'changed')
    await expect(ctx.worktrees.create(agent, { name: 'changed' }, undefined, (phase) => {
      if (phase === 'checkout') writeFileSync(join(checkout, '.git'), `gitdir: ${common}\n`)
    })).rejects.toThrow('registration changed')
    expect(ctx.workingDirectory.get(agent.session)).toBe(root)
    await expect(readFile(join(checkout, 'tracked.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a source whose registration no longer points back to it', async () => {
    const { checkout, admin } = await linked()
    await writeFile(join(admin, 'gitdir'), 'other/.git')
    const ctx = await harness(checkout)
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await expect(ctx.worktrees.create(testAgent(ctx, checkout), { name: 'rejected' })).rejects.toThrow('inconsistent Git metadata')
    expect(await git(checkout, 'branch', '--list', 'rejected')).toBe('')
  })

  it('refuses oversized pointer files before reading an unbounded path', async () => {
    const { fs, dotGit, target, signal } = await linked()
    await writeFile(dotGit, (await readFile(dotGit, 'utf8')).padEnd(8193, 'x'))
    await expect(checkoutRepository(fs, target, signal)).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })
})
