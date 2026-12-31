import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import type { Grant } from '../src/grants.ts'
import { decideDeny, type GuardExecution } from '../src/guard.ts'
import { registerGuard } from '../src/dsh-adapter.ts'

const scratchRoots: string[] = []

/** A private scratch root, removed at test end; only this run's roots are tracked. */
function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dg-')))
  scratchRoots.push(root)
  return root
}

/** The guard over the local filesystem backend's own resolution. */
async function deny(exec: GuardExecution, grants: readonly Grant[], cwd: string): Promise<string | null> {
  const fs = new LocalFileSystem(new Context(), { cwd, diffBasisMaxBytes: 1024 })
  return decideDeny(exec, grants, cwd, async (path, base) => fs.processPath(await fs.resolve(path, { cwd: base })))
}

afterEach(() => {
  while (scratchRoots.length > 0) rmSync(scratchRoots.pop()!, { recursive: true, force: true })
})

describe('decideDeny', () => {
  it('allows writes inside an rw grant and denies outside', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'rw' }]
    expect(await deny({ name: 'write', arguments: { file_path: join(proj, 'a.ts'), content: 'x' } }, grants, root)).toBeNull()
    expect(await deny({ name: 'edit', arguments: { file_path: join(proj, 'a.ts') } }, grants, root)).toBeNull()
    const denied = await deny({ name: 'write', arguments: { file_path: join(root, 'outside.ts'), content: 'x' } }, grants, root)
    expect(denied).toContain('outside.ts')
  })

  it('denies writes to a read-only grant but allows reads there', async () => {
    const root = scratch()
    const docs = join(root, 'docs'); mkdirSync(docs)
    const grants: Grant[] = [{ path: docs, mode: 'ro' }]
    expect(await deny({ name: 'read', arguments: { file_path: join(docs, 'r.md') } }, grants, root)).toBeNull()
    expect(await deny({ name: 'write', arguments: { file_path: join(docs, 'r.md'), content: 'x' } }, grants, root)).not.toBeNull()
  })

  it('handles str_replace_editor commands (view read vs create/str_replace/insert write)', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'ro' }]
    expect(await deny({ name: 'str_replace_editor', arguments: { command: 'view', path: join(proj, 'a.ts') } }, grants, root)).toBeNull()
    expect(await deny({ name: 'str_replace_editor', arguments: { command: 'create', path: join(proj, 'a.ts'), file_text: 'x' } }, grants, root)).not.toBeNull()
    expect(await deny({ name: 'str_replace_editor', arguments: { command: 'str_replace', path: join(proj, 'a.ts') } }, grants, root)).not.toBeNull()
  })

  it('denies reads entirely outside any grant', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'rw' }]
    expect(await deny({ name: 'read', arguments: { file_path: '/etc/hosts' } }, grants, root)).not.toBeNull()
  })

  it('resolves relative paths against cwd and blocks .. escapes', async () => {
    const root = scratch()
    const home = join(root, 'home'); mkdirSync(home)
    const grants: Grant[] = [{ path: home, mode: 'rw' }]
    expect(await deny({ name: 'write', arguments: { file_path: 'note.txt', content: 'x' } }, grants, home)).toBeNull()
    expect(await deny({ name: 'write', arguments: { file_path: '../escape.txt', content: 'x' } }, grants, home)).not.toBeNull()
  })

  it('delegates (null) for tools without a known path argument', async () => {
    const grants: Grant[] = [{ path: '/x', mode: 'rw' }]
    expect(await deny({ name: 'bash', arguments: { command: 'ls /etc' } }, grants, '/x')).toBeNull()
    expect(await deny({ name: 'web_search', arguments: { query: 'hi' } }, grants, '/x')).toBeNull()
  })

  it('denies when a path argument is missing or not a string', async () => {
    const grants: Grant[] = [{ path: '/x', mode: 'rw' }]
    expect(await deny({ name: 'write', arguments: {} }, grants, '/x')).not.toBeNull()
    expect(await deny({ name: 'read', arguments: { file_path: 123 } }, grants, '/x')).not.toBeNull()
  })

  it('treats grep and glob as reads of their traversal root', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const outside = join(root, 'outside'); mkdirSync(outside)
    const grants: Grant[] = [{ path: proj, mode: 'ro' }]
    for (const name of ['grep', 'glob']) {
      expect(await deny({ name, arguments: { path: proj, pattern: 'x', include: '*.ts' } }, grants, root)).toBeNull()
      const denied = await deny({ name, arguments: { path: outside, pattern: 'x' } }, grants, root)
      expect(denied).toContain('outside your allowed directories')
      expect(await deny({ name, arguments: { path: '../outside' } }, grants, proj)).not.toBeNull()
    }
  })

  it('defaults a search tool path to the session cwd only when absent', async () => {
    const root = scratch()
    const home = join(root, 'home'); mkdirSync(home)
    const outside = join(root, 'outside'); mkdirSync(outside)
    const grants: Grant[] = [{ path: home, mode: 'rw' }]
    for (const name of ['grep', 'glob']) {
      expect(await deny({ name, arguments: { pattern: 'x' } }, grants, home)).toBeNull()
      expect(await deny({ name, arguments: { pattern: 'x' } }, grants, outside)).not.toBeNull()
      expect(await deny({ name, arguments: { path: '' } }, grants, home)).not.toBeNull()
      expect(await deny({ name, arguments: { path: null } }, grants, home)).not.toBeNull()
      expect(await deny({ name, arguments: { path: 42 } }, grants, home)).not.toBeNull()
    }
  })

  it('blocks a search whose path escapes through a symlinked root', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const outside = join(root, 'outside'); mkdirSync(outside)
    // 'junction' is the unprivileged Windows link type; the target is absolute.
    symlinkSync(outside, join(proj, 'link'), 'junction')
    const grants: Grant[] = [{ path: proj, mode: 'ro' }]
    for (const name of ['grep', 'glob']) {
      expect(await deny({ name, arguments: { path: join(proj, 'link') } }, grants, root)).not.toBeNull()
      expect(await deny({ name, arguments: { path: join(proj, '..', 'outside') } }, grants, root)).not.toBeNull()
    }
  })

  it('checks tools whose names collide with object prototype members as file_path reads', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'rw' }]
    for (const name of ['constructor', 'hasOwnProperty', 'toString']) {
      expect(await deny({ name, arguments: { file_path: join(root, 'escape.ts') } }, grants, root)).not.toBeNull()
      expect(await deny({ name, arguments: { file_path: join(proj, 'ok.ts') } }, grants, root)).toBeNull()
    }
  })

  it('checks read_image and any other file_path tool as a read', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'ro' }]
    for (const name of ['read_image', 'future_file_tool']) {
      expect(await deny({ name, arguments: { file_path: join(proj, 'a.png') } }, grants, root)).toBeNull()
      expect(await deny({ name, arguments: { file_path: join(root, 'secret.png') } }, grants, root))
        .toContain('outside your allowed directories')
      expect(await deny({ name, arguments: { file_path: '' } }, grants, root)).not.toBeNull()
    }
  })

  it('checks lsp as a read of both its source file and its workspace', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'ro' }]
    expect(await deny({ name: 'lsp', arguments: { action: 'hover', file_path: 'a.ts' } }, grants, proj)).toBeNull()
    expect(await deny({ name: 'lsp', arguments: { action: 'hover', file_path: join(root, 'b.ts') } }, grants, proj)).not.toBeNull()
    expect(await deny({ name: 'lsp', arguments: { action: 'hover', file_path: join(proj, 'a.ts') } }, grants, root)).not.toBeNull()
    expect(await deny({ name: 'lsp', arguments: { action: 'hover' } }, grants, proj)).not.toBeNull()
  })

  it('checks every present file as a read', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'ro' }]
    expect(await deny({ name: 'present', arguments: { files: [{ path: 'a.md' }] } }, grants, proj)).toBeNull()
    expect(await deny({ name: 'present', arguments: { files: [{ path: 'a.md' }, { path: join(root, 'b.md') }] } }, grants, proj)).not.toBeNull()
    expect(await deny({ name: 'present', arguments: { files: [{}] } }, grants, proj)).not.toBeNull()
    expect(await deny({ name: 'present', arguments: {} }, grants, proj)).not.toBeNull()
  })

  it('classifies a symlink followed by .. at the physical target the backend opens', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const outside = join(root, 'outside'); mkdirSync(outside)
    const deep = join(outside, 'deep'); mkdirSync(deep)
    writeFileSync(join(outside, 'secret.txt'), 'x')
    writeFileSync(join(proj, 'secret.txt'), 'x')
    // 'junction' is the unprivileged Windows link type; the target is absolute.
    symlinkSync(deep, join(proj, 'link'), 'junction')
    const grants: Grant[] = [{ path: proj, mode: 'rw' }]
    // Lexically `proj/link/../secret.txt` is `proj/secret.txt`; physically it is `outside/secret.txt`.
    // Template literals keep the `..` that `path.join` would collapse.
    const escaped = `${proj}/link/../secret.txt`
    expect(await deny({ name: 'read', arguments: { file_path: escaped } }, grants, root)).toContain(join(outside, 'secret.txt'))
    expect(await deny({ name: 'read_image', arguments: { file_path: 'link/../secret.txt' } }, grants, proj)).not.toBeNull()
    expect(await deny({ name: 'write', arguments: { file_path: escaped, content: 'x' } }, grants, root)).not.toBeNull()
    expect(await deny({ name: 'edit', arguments: { file_path: `${proj}/link/../new.txt` } }, grants, root)).not.toBeNull()
    expect(await deny({ name: 'grep', arguments: { path: `${proj}/link/..` } }, grants, root)).not.toBeNull()
  })

  it('denies a path the filesystem backend cannot resolve', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'rw' }]
    expect(await deny({ name: 'write', arguments: { file_path: `${proj}/missing/../a.txt`, content: 'x' } }, grants, root))
      .toContain('cannot be resolved')
  })

  it('explains that host directory grants cannot be widened when sandbox_permissions is supplied', async () => {
    const root = scratch()
    const proj = join(root, 'proj'); mkdirSync(proj)
    const grants: Grant[] = [{ path: proj, mode: 'rw' }]
    const writeDenied = await deny({
      name: 'write',
      arguments: { file_path: join(root, 'outside.ts'), content: 'x', sandbox_permissions: 'full-access', justification: 'write outside' },
    }, grants, root)
    expect(writeDenied).toContain('outside your read-write directories.')
    expect(writeDenied).toContain('Host directory grants cannot be widened with sandbox_permissions.')
    const readDenied = await deny({
      name: 'read',
      arguments: { file_path: join(root, 'secret.txt'), sandbox_permissions: 'full-access' },
    }, grants, root)
    expect(readDenied).toContain('outside your allowed directories.')
    expect(readDenied).toContain('Host directory grants cannot be widened with sandbox_permissions.')
    const blankEscalation = await deny({
      name: 'write',
      arguments: { file_path: join(root, 'outside.ts'), content: 'x', sandbox_permissions: '   ' },
    }, grants, root)
    expect(blankEscalation).not.toContain('sandbox_permissions')
  })
})

describe('mounted tools/pre-execute guard', () => {
  it('requires read or write access to the path selected by the tool', async () => {
    const home = scratch()
    const elsewhere = scratch()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const stop = registerGuard(ctx, () => [{ path: home, mode: 'ro' }])
    try {
      await expect(ctx.serial('fs/authorize-target', join(home, 'input.docx'), 'read')).resolves.toBeUndefined()
      await expect(ctx.serial('fs/authorize-target', join(home, 'input.docx'), 'write')).rejects
        .toMatchObject({ code: 'FS_PERMISSION_DENIED' })
      await expect(ctx.serial('fs/authorize-target', join(elsewhere, 'input.docx'), 'read')).rejects
        .toMatchObject({ code: 'FS_PERMISSION_DENIED' })
      stop()
      await expect(ctx.serial('fs/authorize-target', join(home, 'input.docx'), 'write')).resolves.toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('resolves through ctx.fs from the Session working directory and delegates unknown tools', async () => {
    const root = scratch()
    const home = join(root, 'home'); mkdirSync(home)
    const outside = join(root, 'outside'); mkdirSync(outside)
    mkdirSync(join(outside, 'deep'))
    writeFileSync(join(outside, 'secret.png'), 'x')
    symlinkSync(join(outside, 'deep'), join(home, 'link'), 'junction')
    const grants: Grant[] = [{ path: home, mode: 'rw' }]
    const ctx = new Context()
    const allow = { kind: 'allow' as const }
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(LocalFileSystem, { cwd: root })
      ctx.provide('workingDirectory', { ensure: async () => home } as never)
      const dispose = registerGuard(ctx, () => grants)
      let rpcId = 'human'
      const exec = (name: string, args: Record<string, unknown>) => ({
        name,
        arguments: args,
        agent: { session: { header: { cwd: outside }, deriveMessages: () => [{ role: 'user', source: { kind: 'user', rpcId } }] } },
        signal: new AbortController().signal,
      })
      const run = (name: string, args: Record<string, unknown>) =>
        ctx.waterfall('tools/pre-execute', exec(name, args) as never, async () => allow)
      expect(await run('grep', { path: root })).toMatchObject({ kind: 'deny', reason: expect.stringContaining('outside your allowed directories') })
      expect(await run('grep', { pattern: 'x' })).toBe(allow)
      expect(await run('glob', { path: '../' })).toMatchObject({ kind: 'deny' })
      expect(await run('read_image', { file_path: 'link/../secret.png' })).toMatchObject({ kind: 'deny' })
      expect(await run('read_image', { file_path: 'a.png' })).toBe(allow)
      expect(await run('bash', { command: 'rm -rf /' })).toBe(allow)
      await expect(ctx.tools.checkGuards({ ...exec('read', { file_path: join(home, 'a.txt') }), agent: undefined } as never))
        .resolves.toBeUndefined()
      grants[0] = { path: home, mode: 'ro' }
      await expect(ctx.tools.checkGuards({ ...exec('write', { file_path: join(home, 'a.txt') }), agent: undefined } as never))
        .resolves.toMatchObject({ reason: expect.stringContaining('outside your read-write directories') })
      for (const kind of ['NEW_TASK', 'MESSAGE']) {
        rpcId = 'thread-message-' + kind + '-' + '0'.repeat(64)
        for (const name of ['bash', 'session_search', 'userdoc_list', 'send_message']) {
          await expect(run(name, { agent: 'chat:another' })).resolves.toMatchObject({ kind: 'deny' })
          await expect(ctx.tools.checkGuards(exec(name, { agent: 'chat:another' }) as never)).resolves.toHaveProperty('reason')
        }
        expect(await run('read', { file_path: 'a.txt' })).toBe(allow)
        expect(await run('read', { file_path: '../private.txt' })).toMatchObject({ kind: 'deny' })
        expect(await run('str_replace_editor', { command: 'view', path: 'a.txt' })).toBe(allow)
        expect(await run('str_replace_editor', { command: 'view', path: '../private.txt' })).toMatchObject({ kind: 'deny' })
        expect(await run('str_replace_editor', { command: 'insert', path: 'a.txt' })).toMatchObject({ kind: 'deny' })
        expect(await run('send_message', { agent: 'reply:123' })).toMatchObject({ kind: 'deny' })
        expect(await run('send_message', { agent: 'reviewer' })).toMatchObject({ kind: 'deny' })
        expect(await run('send_thread_message', { threadId: 'reply:123' })).toBe(allow)
        expect(await run('send_thread_message', { message: 'Done' })).toMatchObject({ kind: kind === 'NEW_TASK' ? 'allow' : 'deny' })
        for (const threadId of ['chat:another', 'queue:another']) {
          expect(await run('send_thread_message', { threadId })).toMatchObject({ kind: 'deny' })
        }
        expect(await run('send_thread_message', { threadId: 'Original' })).toMatchObject({ kind: kind === 'MESSAGE' ? 'allow' : 'deny' })
        expect(await run('wait_threads', {})).toMatchObject({ kind: kind === 'MESSAGE' ? 'allow' : 'deny' })
      }
      grants[0] = { path: root, mode: 'rw' }
      rpcId = 'thread-message-NEW_TASK-' + '0'.repeat(64)
      expect(await run('write', { file_path: 'ok.txt' })).toMatchObject({ kind: 'deny' })
      ctx.provide('gatewayRuntime', { verifyWorkspaceWrite: () => true } as never)
      for (const name of ['write', 'edit']) {
        expect(await run(name, { file_path: 'ok.txt' })).toBe(allow)
        await expect(ctx.tools.checkGuards(exec(name, { file_path: 'ok.txt' }) as never)).resolves.toBeUndefined()
        for (const file_path of ['../outside/secret.png', 'link/../secret.png', join(outside, 'secret.png')]) {
          expect(await run(name, { file_path })).toMatchObject({ kind: 'deny' })
          await expect(ctx.tools.checkGuards(exec(name, { file_path }) as never)).resolves.toHaveProperty('reason')
        }
      }
      expect(await run('str_replace_editor', { command: 'insert', path: 'a.txt' })).toBe(allow)
      expect(await run('str_replace_editor', { command: 'create', path: 'link/file' })).toMatchObject({ kind: 'deny' })
      for (const name of ['bash', 'spawn_agent', 'send_message', 'apply_patch']) {
        expect(await run(name, {})).toMatchObject({ kind: 'deny' })
      }
      rpcId = 'thread-message-MESSAGE-' + '0'.repeat(64)
      expect(await run('write', { file_path: 'ok.txt' })).toMatchObject({ kind: 'deny' })
      rpcId = 'thread-message-NEW_TASK-' + '0'.repeat(64)
      grants.unshift({ path: home, mode: 'ro' })
      expect(await run('write', { file_path: 'ok.txt' })).toMatchObject({ kind: 'deny' })
      rpcId = 'human-again'
      expect(await run('bash', {})).toBe(allow)
      rpcId = 'thread-message-NEW_TASK-' + '0'.repeat(64)
      dispose()
      await expect(ctx.tools.checkGuards(exec('bash', {}) as never)).resolves.toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
