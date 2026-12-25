/** A local repository and private helper transport exercise dedicated verification without any SSH account. */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { access, chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { SSH_PROTOCOL_VERSION } from '../src/protocol.ts'
import { doneSchema, helloSchema, preparedSchema } from '../src/schemas.ts'
import * as identities from '../src/verification-identity.ts'
import { createHelperHarness } from './fixtures/helper.ts'

const id = randomUUID()
const descriptor = z.object({ directory: z.string(), commit: z.string() }).strict()
const contents = Buffer.from('new text\n')
const write = { path: 'changed.txt', sha256: createHash('sha256').update(contents).digest('hex'), content: contents.toString('base64') }
const changes = [write, { path: 'new/nested.txt', sha256: write.sha256, content: write.content }, { path: 'deleted.txt', sha256: null }]

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.org', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()
}

async function fixture(link = 'ordinary.txt') {
  const marker = vi.spyOn(identities, 'readVerificationIdentity').mockResolvedValue(id)
  const helper = await createHelperHarness(false)
  const { client, root } = helper
  try {
    git(root, 'init', '-q')
    await writeFile(join(root, 'ordinary.txt'), 'committed')
    await writeFile(join(root, 'changed.txt'), 'original')
    await writeFile(join(root, 'deleted.txt'), 'keep in B repository')
    await writeFile(join(root, 'binary'), Buffer.from([0, 130, 255]))
    await symlink(link, join(root, 'link'))
    git(root, 'add', '.')
    git(root, 'update-index', '--chmod=+x', 'changed.txt')
    const commit = git(root, 'commit-tree', git(root, 'write-tree'), '-m', 'base')
    git(root, 'update-ref', 'HEAD', commit)
    await writeFile(join(root, 'ordinary.txt'), 'dirty')
    await writeFile(join(root, 'untouched'), 'untracked')
    const facts = await client.request('hello', { protocol: SSH_PROTOCOL_VERSION, workspace: root, leaseMs: 30_000, verificationId: id }, helloSchema)
    expect(facts.verificationId).toBe(id)
    const probe = vi.spyOn(LocalSandboxProvider.prototype, 'confine').mockResolvedValueOnce({
      argv: ['fixture-probe'], enforcement: 'full', denialSignatures: [], runnerFailureRules: [],
    })
    const details = await client.request('verification.describe', {}, descriptor)
    probe.mockRestore()
    expect(details).toEqual({ directory: join(facts.root, 'verification'), commit })
    return {
      ...helper, marker, commit, directory: details.directory,
      open: (selection: unknown = changes) => client.request('verification.open', { commit, changes: selection }, z.null()),
    }
  } catch (error) { await helper.close(); throw error }
}

afterEach(() => { vi.restoreAllMocks() })

describe.skipIf(process.platform === 'win32')('dedicated verification helper', () => {
  it('distinguishes an absent machine marker from an invalid or writable one', async () => {
    const directory = await mkdtemp('/tmp/dsh-test-id-')
    const owner = process.getuid!()
    const file = join(directory, 'verification-id')
    try {
      expect(await identities.readVerificationIdentity(directory, owner)).toBeUndefined()
      await writeFile(file, id + '\n', { mode: 0o600 })
      expect(await identities.readVerificationIdentity(directory, owner)).toBe(id)
      await expect(identities.readVerificationIdentity(file, owner)).rejects.toMatchObject({ code: 'ENOTDIR' })
      await expect(identities.readVerificationIdentity(directory, owner + 1)).rejects.toThrow('Untrusted')
      await chmod(file, 0o666)
      await expect(identities.readVerificationIdentity(directory, owner)).rejects.toThrow('Untrusted')
      await rm(file)
      await symlink('other', file)
      await expect(identities.readVerificationIdentity(directory, owner)).rejects.toThrow('Untrusted')
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it('refuses ordinary access to a marked host and dedicated access to the wrong host or an ordinary one', async () => {
    const marker = vi.spyOn(identities, 'readVerificationIdentity').mockResolvedValue(id)
    const helper = await createHelperHarness(false)
    const hello = () => helper.client.request('hello', {
      protocol: SSH_PROTOCOL_VERSION, workspace: helper.root, leaseMs: 30_000, verificationId: randomUUID(),
    }, helloSchema)
    try {
      await expect(helper.hello()).rejects.toThrow('identity')
      await expect(hello()).rejects.toThrow('identity')
      marker.mockResolvedValue(undefined)
      await expect(hello()).rejects.toThrow('identity')
      expect((await helper.hello()).verificationId).toBeUndefined()
      await expect(helper.client.request('verification.describe', {}, descriptor)).rejects.toThrow('Unknown')
    } finally { await helper.close() }
  })

  it('exports only the approved commit and changes, rejects broader SSH access, then removes only the private tree', async () => {
    const host = await fixture()
    const { client, directory, root } = host
    try {
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' })
      for (const method of ['fs.resolve', 'executable', 'terminal.environment', 'process.prepare', 'sandbox']) {
        await expect(client.request(method, {}, z.unknown())).rejects.toThrow('unavailable')
      }
      await host.open()
      await expect(host.open()).rejects.toThrow('Unexpected')
      for (const path of ['changed.txt', 'new/nested.txt']) expect(await readFile(join(directory, path))).toEqual(contents)
      expect((await stat(join(directory, 'changed.txt'))).mode & 0o777).toBe(0o700)
      expect((await stat(join(directory, 'new/nested.txt'))).mode & 0o777).toBe(0o600)
      for (const path of ['deleted.txt', '.git', 'untouched']) await expect(access(join(directory, path))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(directory, 'binary'))).toEqual(Buffer.from([0, 130, 255]))
      expect(await readFile(join(directory, 'link'), 'utf8')).toBe('committed')
      await expect(client.request('verification.close', { directory: root }, z.null())).rejects.toThrow()
      await client.request('verification.close', {}, z.null())
      await expect(host.open()).rejects.toThrow('workspace unavailable')
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(root, 'ordinary.txt'), 'utf8')).toBe('dirty')
      expect(await readFile(join(root, 'deleted.txt'), 'utf8')).toBe('keep in B repository')
      expect(await readFile(join(root, 'changed.txt'), 'utf8')).toBe('original')
      expect(git(root, 'rev-parse', 'HEAD')).toBe(host.commit)
    } finally { await host.close() }
  })

  it('rechecks the machine identity and HEAD before accepting the transfer', async () => {
    const host = await fixture()
    try {
      host.marker.mockResolvedValueOnce(randomUUID())
      await expect(host.open()).rejects.toThrow('identity')
      const next = git(host.root, 'commit-tree', git(host.root, 'write-tree'), '-m', 'changed')
      git(host.root, 'update-ref', 'HEAD', next)
      await expect(host.open()).rejects.toThrow('HEAD')
      await expect(access(host.directory)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await host.close() }
  })

  it.each([
    ['bad digest', [{ ...write, sha256: '0'.repeat(64) }]],
    ['path traversal', [{ ...write, path: '../escape' }]],
    ['metadata', [{ ...write, path: 'dir/.Git/config' }]],
    ['duplicate', [write, write]],
  ] as const)('rejects %s without leaving a directory', async (_label, selection) => {
    const host = await fixture()
    try {
      await expect(host.open(selection)).rejects.toThrow()
      await expect(access(host.directory)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await host.close() }
  })

  it('rolls back a partially materialized tree when a committed link resolves outside it', async () => {
    const host = await fixture('../outside')
    try {
      await expect(host.open()).rejects.toThrow('symlink')
      await expect(access(host.directory)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await host.close() }
  })

  it.runIf(process.platform === 'darwin')('refuses partial Seatbelt enforcement before accepting a file or creating a checkout', async () => {
    vi.spyOn(identities, 'readVerificationIdentity').mockResolvedValue(id)
    const host = await createHelperHarness(false)
    try {
      const args = { protocol: SSH_PROTOCOL_VERSION, workspace: host.root, leaseMs: 30_000, verificationId: id }
      const facts = await host.client.request('hello', args, helloSchema)
      await expect(host.client.request('verification.describe', {}, descriptor)).rejects.toThrow(/sandbox/iu)
      await expect(host.client.request('verification.open', { commit: 'a'.repeat(40), changes }, z.null())).rejects.toThrow('Unexpected')
      await expect(access(join(facts.root, 'verification'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await host.close() }
  })

  it('refuses to describe the repository when the sandbox probe is only partly enforced', async () => {
    vi.spyOn(identities, 'readVerificationIdentity').mockResolvedValue(id)
    const host = await createHelperHarness(false)
    try {
      await host.client.request('hello', { protocol: SSH_PROTOCOL_VERSION, workspace: host.root, leaseMs: 30_000, verificationId: id }, helloSchema)
      vi.spyOn(LocalSandboxProvider.prototype, 'confine').mockResolvedValueOnce({
        argv: ['fixture-probe'], enforcement: 'partial', denialSignatures: [], runnerFailureRules: [],
      })
      await expect(host.client.request('verification.describe', {}, descriptor)).rejects.toThrow('full sandbox enforcement')
      await expect(host.client.request('verification.open', { commit: 'a'.repeat(40), changes }, z.null())).rejects.toThrow('Unexpected')
    } finally { await host.close() }
  })

  it('refuses partial enforcement even if the earlier sandbox probe succeeded', async () => {
    const host = await fixture()
    try {
      await host.open()
      vi.spyOn(LocalSandboxProvider.prototype, 'confine').mockResolvedValueOnce({
        argv: ['denied'], enforcement: 'partial', denialSignatures: [], runnerFailureRules: [],
      })
      const policy = { mode: 'workspace-write', workspaceRoot: host.directory }
      await expect(host.client.request('sandbox', { argv: ['test'], policy }, z.unknown())).rejects.toThrow('full sandbox')
      await expect(host.client.request('process.prepare', {}, z.unknown())).rejects.toThrow('unavailable')
    } finally { await host.close() }
  })

  it('admits only a single sandboxed invocation in the isolated directory and cleans on transport loss', async () => {
    const host = await fixture()
    const { directory, client } = host
    try {
      await host.open()
      const args = { argv: ['approved'], policy: { mode: 'workspace-write', workspaceRoot: directory } }
      const wrapped = [process.execPath, '-e', 'process.stdout.write(String(process.env.HOME === process.env.TMPDIR))']
      const sandbox = vi.spyOn(LocalSandboxProvider.prototype, 'confine').mockResolvedValue({
        argv: wrapped, enforcement: 'full', denialSignatures: [], runnerFailureRules: [],
      })
      await expect(client.request('sandbox', { ...args, policy: { ...args.policy, workspaceRoot: host.root } }, z.unknown())).rejects.toThrow('policy')
      expect(sandbox).not.toHaveBeenCalled()
      await client.request('sandbox', args, z.unknown())
      const command = {
        cwd: directory, argv: wrapped, graceMs: 100,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 16 }, stderr: { maxBytes: 16 } },
      }
      for (const patch of [{ argv: ['other'] }, { cwd: host.root }, { env: { NAME: 'value' } }]) {
        await expect(client.request('process.prepare', { ...command, ...patch }, preparedSchema)).rejects.toThrow('command')
      }
      const prepared = await client.request('process.prepare', command, preparedSchema)
      await expect(client.request('process.prepare', command, preparedSchema)).rejects.toThrow('unavailable')
      for (const endpoint of [prepared.streams.stdout!, prepared.streams.stderr!]) {
        const stream = await host.connectStream(endpoint)
        stream.end()
        stream.resume()
      }
      await client.request('process.start', { id: prepared.id }, z.object({}).strict())
      const completed = await client.request('process.done', { id: prepared.id }, doneSchema)
      expect(completed.outcome.exitCode).toBe(0)
      expect(Buffer.from(completed.collected.stdout!.tail, 'base64').toString()).toBe('true')
      expect(await client.request('process.wait', { id: prepared.id }, z.boolean())).toBe(true)
      host.controller.abort()
      await host.serving
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await host.close() }
  })
})
