/** Real Session and source filesystem, with a recording transport in place of a verification host. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context, symbols } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { SshConnection } from '@deepseek-ai/dsh-ssh'
import { SSH_PROTOCOL_VERSION } from '@deepseek-ai/dsh-ssh/protocol'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { WorkspaceChanges, WorkspaceReviewId } from '@deepseek-ai/dsh-workspace-changes/types'
import { afterEach, expect, it, vi } from 'vitest'
import { installVerificationSources, prepareWorkspace } from '../src/workspace.ts'

const pending: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of pending.splice(0).reverse()) await dispose() })
const signal = new AbortController().signal
const limits = { maxFiles: 3, maxFileBytes: 16, maxTotalBytes: 20 }
const root = '/prepared/project'
const directory = '/tmp/private/verification'
const commit = 'a'.repeat(40)
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

async function fixture() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'verification-source-')))
  pending.push(() => rm(cwd, { force: true, recursive: true }))
  const ctx = new Context()
  pending.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalFileSystem)
  const session = ctx.sessions.create(SessionId('source'), { meta: { cwd } })
  const agent = { session, ctx } as Agent
  installVerificationSources(ctx)
  const select = (...paths: string[]) => prepareWorkspace(ctx, agent, paths, root, signal, limits)
  async function observe(path: string, value: string | Buffer | null, tool = 'write', owner = agent) {
    if (value !== null) await writeFile(join(cwd, path), value)
    const target = await ctx.fs.resolve(path, { cwd, signal })
    const info = await ctx.fs.stat(target, signal)
    const exec = { name: tool, agent: owner } as ToolExecution
    await ctx.waterfall('tools/pre-execute', exec, () => Promise.resolve({ kind: 'allow' } as const))
    ctx.emit('fs/observed', target, info === undefined ? { kind: 'absent' } : { kind: 'present', version: info.version }, exec)
  }
  return { ctx, cwd, agent, session, select, observe }
}

function destination(folder = directory, repository = root) {
  const request = vi.fn(async (method: string, _args: unknown, _schema: unknown, _stop?: AbortSignal) =>
    method === 'verification.describe' ? { directory: folder, commit } : null)
  const remote = new Context()
  pending.push(async () => { await remote.fiber.dispose() })
  const facts: Awaited<SshConnection['ready']> = {
    protocol: SSH_PROTOCOL_VERSION, workspace: repository, root: '/tmp/private', verificationId: randomUUID(),
    kind: 'executable', hash: 'b'.repeat(64), platform: 'linux', nodeVersion: process.version, executable: '/opt/helper',
  }
  const transport: Pick<SshConnection, 'ready' | 'request'> = {
    ready: Promise.resolve(facts),
    request: async (method, args, schema, stop) => schema.parse(await request(method, args, schema, stop)),
  }
  Object.assign(transport, { [symbols.tracker]: { property: 'ctx' } })
  remote.provide('ssh', transport as SshConnection)
  return { remote, request }
}

it('sends only explicitly selected and still-matching writes and deletions once, after description', async () => {
  const { select, observe } = await fixture()
  await observe('chosen', 'chosen text')
  await observe('other', 'unrelated')
  await observe('removed', null, 'apply_patch')
  const { remote, request } = destination()
  const plan = await select('chosen', 'removed')
  expect(request).not.toHaveBeenCalled()
  await expect(plan.open(remote, signal)).rejects.toThrow('not available')
  const description = await plan.describe(remote, signal)
  await expect(plan.describe(remote, signal)).rejects.toThrow('already described')
  expect(description.directory).toBe(directory)
  expect(description.manifest).toBe([
    'HEAD ' + commit, 'WRITE "chosen" (11 bytes, SHA-256 ' + hash('chosen text') + ')', 'DELETE "removed"',
  ].join('\n'))
  expect(request.mock.calls).toEqual([['verification.describe', {}, expect.anything(), signal]])
  await expect(plan.open(destination().remote, signal)).rejects.toThrow('not available')
  await plan.open(remote, signal)
  await expect(plan.open(remote, signal)).rejects.toThrow('not available')
  expect(request.mock.calls[1]).toEqual(['verification.open', { commit, changes: [
    { path: 'chosen', sha256: hash('chosen text'), content: Buffer.from('chosen text').toString('base64') },
    { path: 'removed', sha256: null },
  ] }, expect.anything(), signal])
  await plan.close(remote)
  await plan.close(remote)
  expect(request.mock.calls.map(([method]) => method)).toEqual(['verification.describe', 'verification.open', 'verification.close'])
})

it('rejects reads, inherited observations, stale metadata and changes from another Session', async () => {
  const { ctx, cwd, observe, select } = await fixture()
  const other = { session: ctx.sessions.create(SessionId('other'), { meta: { cwd } }), ctx } as Agent
  await observe('read', 'before', 'read')
  await observe('theirs', 'other', 'edit', other)
  await observe('stale', 'before', 'edit')
  await writeFile(join(cwd, 'stale'), 'later and longer')
  for (const file of ['read', 'theirs', 'stale', 'unknown']) await expect(select(file)).rejects.toThrow('current Session')
})

it('refuses traversal, ambiguous names, credentials, duplicate paths, binary content and unbounded transfers', async () => {
  const { observe, select } = await fixture()
  for (const path of ['../file', 'dir/../x', '/file', './dot', 'dir\\x', '.git/config', '.env.local', 'folder/id_ed25519', 'sign.pem', 'a\nb']) {
    await expect(select(path)).rejects.toThrow('project-relative')
  }
  await expect(select()).rejects.toThrow('nonempty')
  await expect(select('a', 'a')).rejects.toThrow('distinct')
  await expect(select('a', 'b', 'c', 'd')).rejects.toThrow('bounded')
  await observe('binary', Buffer.from([255]))
  await expect(select('binary')).rejects.toThrow('UTF-8')
  await observe('long', 'a'.repeat(17))
  await expect(select('long')).rejects.toThrow('byte limit')
  await observe('first', 'a'.repeat(16))
  await observe('second', 'b'.repeat(5))
  await expect(select('first', 'second')).rejects.toThrow('byte limit')
})

it('does not follow a directory link out of the Session project', async () => {
  const { cwd, select } = await fixture()
  // Windows creates a junction without the privilege that other links need; a junction takes an absolute target.
  await symlink(dirname(cwd), join(cwd, 'outside'), 'junction')
  await expect(select('outside/x')).rejects.toThrow('outside')
})

it('refuses a directory that took the place of a changed file', async () => {
  const { cwd, observe, select } = await fixture()
  await observe('replaced', 'text')
  await rm(join(cwd, 'replaced'))
  await mkdir(join(cwd, 'replaced'))
  await expect(select('replaced')).rejects.toThrow('current Session')
})

it.skipIf(process.platform === 'win32')('does not follow a symlink to an in-scope observed file', async () => {
  const { cwd, observe, select } = await fixture()
  await observe('good', 'text')
  await symlink('good', join(cwd, 'alias'))
  await expect(select('alias')).rejects.toThrow('current Session')
})

it('rechecks source authorization, bytes and destination before releasing any content', async () => {
  const { ctx, select, observe } = await fixture()
  await observe('source', 'first')
  const change = await select('source')
  await expect(change.describe(destination(directory, '/another/repo').remote, signal)).rejects.toThrow('Unconfirmed')
  await expect(change.describe(destination('/tmp/unrelated').remote, signal)).rejects.toThrow('directory')
  const { remote, request } = destination()
  await change.describe(remote, signal)
  await observe('source', 'next', 'edit')
  await expect(change.open(remote, signal)).rejects.toThrow('changed')
  expect(request).toHaveBeenCalledTimes(1)
  const fresh = await select('source')
  await fresh.describe(remote, signal)
  ctx.on('fs/authorize-target', () => { throw new Error('source denied') })
  await expect(fresh.open(remote, signal)).rejects.toThrow('source denied')
  expect(request.mock.calls.every(([method]) => method === 'verification.describe')).toBe(true)
})

it('requires the current review event and exact fingerprint for recovered, pre-existing files', async () => {
  const { ctx, cwd, session, select } = await fixture()
  const id = '1'.repeat(64) as WorkspaceReviewId
  await writeFile(join(cwd, 'file.txt'), 'original')
  const verification = vi.fn(async () => ({ cwd, files: [
    { path: 'file.txt', sha256: hash('original') }, { path: 'legacy.txt' }, { path: 'gone.txt', sha256: null },
  ] }))
  const service: Pick<WorkspaceChanges, 'verification'> = { verification }
  Object.assign(service, { [symbols.tracker]: { property: 'ctx' } })
  ctx.provide('workspaceChanges', service as WorkspaceChanges)
  await expect(select('file.txt')).rejects.toThrow('current Session')
  session.append('workspace/changes', { turn: 0, reviewId: id })
  const event = session.append('workspace/changes', { turn: 1, reviewId: id })
  session.append('turn/start', { turn: 2 })
  await select('file.txt', 'gone.txt')
  expect(verification).toHaveBeenCalledTimes(1)
  const position = { createdAt: session.header.createdAt, time: event.time, seq: event.seq }
  expect(verification).toHaveBeenCalledWith(session.id, id, position, signal)
  await expect(select('legacy.txt')).rejects.toThrow('current Session')
  await writeFile(join(cwd, 'file.txt'), 'modified')
  await expect(select('file.txt')).rejects.toThrow('current Session')
  session.append('workspace/changes', { turn: 2, incomplete: true })
  await expect(select('gone.txt')).rejects.toThrow('current Session')
})

it('rejects a different connection in the same context even when replaced during source authorization', async () => {
  const { ctx, observe, select } = await fixture()
  await observe('file', 'source')
  const plan = await select('file')
  const { remote, request } = destination()
  const other = destination()
  await plan.describe(remote, signal)
  let replaced = false
  ctx.on('fs/authorize-target', () => {
    if (replaced) return
    replaced = true
    remote.set('ssh', other.remote.ssh)
  })
  await expect(plan.open(remote, signal)).rejects.toThrow('connection changed')
  expect(request).toHaveBeenCalledTimes(1)
  expect(other.request).not.toHaveBeenCalled()
  await plan.close(remote)
  expect(request.mock.calls.at(-1)?.[0]).toBe('verification.close')
})

it('requires a mounted source environment and the original project root', async () => {
  const { ctx, cwd, select } = await fixture()
  const missing = ctx.sessions.create(SessionId('missing'))
  const remote = ctx.sessions.create(SessionId('remote'), { meta: { cwd, sshTarget: 42 } })
  const from = (session: typeof remote) => prepareWorkspace(ctx, { session, ctx } as Agent, ['file'], root, signal, limits)
  await expect(from(missing)).rejects.toThrow('Session project directory')
  await expect(from(remote)).rejects.toThrow('filesystem is unavailable')
  const directory: Pick<Context['workingDirectory'], 'get'> = { get: () => join(cwd, 'sub') }
  ctx.provide('workingDirectory', directory as Context['workingDirectory'])
  await expect(select('file')).rejects.toThrow('Session project root')
})

it('drops previous live observations when the verification source registration is replaced', async () => {
  const { ctx, observe, select } = await fixture()
  await observe('file', 'source')
  await select('file')
  installVerificationSources(ctx)
  await expect(select('file')).rejects.toThrow('current Session')
  await observe('file', 'updated')
  await select('file')
})

it('rejects unattributed effects, files removed after an observed write and changes during the read', async () => {
  const { ctx, cwd, observe, select } = await fixture()
  const target = await ctx.fs.resolve('file', { cwd, signal })
  ctx.emit('fs/observed', target, { kind: 'absent' }, undefined)
  await expect(select('file')).rejects.toThrow('current Session')
  await observe('file', 'selected')
  await rm(join(cwd, 'file'))
  await expect(select('file')).rejects.toThrow('current Session')
  await observe('file', 'first')
  const fs = ctx.fs
  const read = fs.readBytes.bind(fs)
  const spy = vi.spyOn(fs, 'readBytes').mockImplementationOnce(async (...args) => {
    const bytes = await read(...args)
    await writeFile(join(cwd, 'file'), 'replacement')
    return bytes
  })
  try { await expect(select('file')).rejects.toThrow('current Session') } finally { spy.mockRestore() }
})

it('pins the review service while consulting past turns and releases fingerprint collection on unload', async () => {
  const { ctx, cwd, session, select } = await fixture()
  const stop = vi.fn()
  const enableVerification = vi.fn(() => stop)
  const verification = vi.fn(async () => ({ cwd: '/old', files: [{ path: 'gone', sha256: null }] }))
  const service: Pick<WorkspaceChanges, 'verification' | 'enableVerification'> = { verification, enableVerification }
  const remove = ctx.provide('workspaceChanges', service as WorkspaceChanges)
  session.append('workspace/changes', { turn: 1, reviewId: '2'.repeat(64) as WorkspaceReviewId })
  await expect(select('gone')).rejects.toThrow('current Session')
  expect(enableVerification).toHaveBeenCalledOnce()
  verification.mockImplementationOnce(async () => {
    remove()
    return { cwd, files: [{ path: 'gone', sha256: null }] }
  })
  await expect(select('gone')).rejects.toThrow('service changed')
  expect(stop).toHaveBeenCalledOnce()
})
