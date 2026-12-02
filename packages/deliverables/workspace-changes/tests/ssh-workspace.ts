/** Keyless workspace history proof using the shipped Loader and SSH plugins. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { SshFileSystem } from '@deepseek-ai/dsh-fs-ssh'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { SshConnection, type Config as SshConfig } from '@deepseek-ai/dsh-ssh'
import { SshSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-ssh'
import * as WorkspaceChanges from '../src/index.ts'
import { changes, endTurn, mutate, settle, startTurn, toolCall } from './support.ts'

/**
 * Record a turn over a real SSH connection and verify history, index bytes, and scratch cleanup.
 * @param config - deployment coordinates for an isolated POSIX workspace.
 * @returns after the remote process owners and Host files have been disposed.
 */
export async function verifySshWorkspace(config: SshConfig): Promise<void> {
  const storage = await mkdtemp(join(tmpdir(), 'ssh-review-history-'))
  const ctx = new Context()
  let retireRecorder: (() => Promise<unknown>) | undefined
  let removeWorkspace: (() => Promise<unknown>) | undefined
  try {
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-session', SessionStore],
      ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
      ['@deepseek-ai/dsh-sandbox-policy', SandboxPolicyService],
      ['@deepseek-ai/dsh-ssh', SshConnection],
      ['@deepseek-ai/dsh-fs-ssh', SshFileSystem],
      ['@deepseek-ai/dsh-subprocess-ssh', SshSubprocessRuntime],
      ['@deepseek-ai/dsh-workspace-changes', WorkspaceChanges],
    ])
    const recorderName = '@deepseek-ai/dsh-workspace-changes'
    const configPath = join(storage, 'cordis.yml')
    const plugins = [
      { name: '@deepseek-ai/dsh-session' },
      { name: '@deepseek-ai/dsh-session-projection' },
      { name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: config.workspace } },
      { name: '@deepseek-ai/dsh-ssh', config },
      { name: '@deepseek-ai/dsh-fs-ssh' },
      { name: '@deepseek-ai/dsh-subprocess-ssh' },
      { name: recorderName, config: {
        storageRoot: join(storage, 'reviews'), maxReviewBytes: 64 * 1024 * 1024,
        timeoutMs: 30_000, outputMaxBytes: 65536, maxFiles: 10, maxFileBytes: 65536, diffTimeoutMs: 100,
      } },
    ]
    await writeFile(configPath, JSON.stringify(plugins))
    ctx.baseUrl = pathToFileURL(storage).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    ctx.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        assert(modules.has(specifier), `Unexpected Loader import ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof ctx.loader.internal>
    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.loader.await()
    const entries = [...ctx.loader.entries()]
    assert.deepEqual(entries.filter(entry => entry.fiber === undefined && !entry.disabled).map(entry => entry.options.name), [])
    const recorder = entries.find(entry => entry.options.name === recorderName)?.fiber
    assert(recorder)
    retireRecorder = () => Promise.resolve(recorder.dispose())

    const hello = await ctx.ssh.ready
    const root = `${hello.workspace}/review-${randomUUID()}`
    const write = async (path: string, text: string) => ctx.fs.writeText(await ctx.fs.resolve(`${root}/${path}`), text)
    const git = await ctx.subprocess.resolveExecutable('git')
    const run = async (argv: string[], cwd = root) => {
      const handle = await ctx.subprocess.spawn({
        argv, cwd, stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } }, graceMs: 2000,
      })
      const result = await handle.done
      assert.equal(result.exitCode, 0, handle.collected.stderr?.readFrom(0).text)
      assert.equal(await handle.waitForExit(), true)
      return handle.collected.stdout!.readFrom(0).text
    }
    removeWorkspace = () => run([hello.executable, '-e', 'require("node:fs").rmSync(process.argv[1],{recursive:true,force:true})', root], hello.workspace)
    await write('tracked.txt', 'before\n')
    await write('.gitignore', '.ignored\n')
    await run([git, 'init', '-q'])
    await run([git, 'add', '-A'])
    await run([git, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline'])
    await run([git, 'update-index', '--split-index'])
    const indexTarget = await ctx.fs.resolve(`${root}/.git/index`)
    const index = await ctx.fs.readBytes(indexTarget, undefined, 65536)
    const shared = (await run([git, 'rev-parse', '--shared-index-path'])).trim()
    assert.match(shared, /(?:^|\/)sharedindex\.[a-f0-9]{40,64}$/u)
    const sharedTarget = await ctx.fs.resolve(shared, { cwd: root })
    const sharedBytes = await ctx.fs.readBytes(sharedTarget, undefined, 65536)
    const objects = await run([git, 'count-objects'])
    await write('user-prior.txt', 'user change\n')

    const remoteStorage = new Set<string>()
    const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    ctx.subprocess.spawn = async (spec) => {
      if (spec.env?.GIT_OBJECT_DIRECTORY !== undefined) remoteStorage.add(spec.env.GIT_OBJECT_DIRECTORY)
      return spawn(spec)
    }
    const session = ctx.sessions.create(SessionId(`remote-review-${randomUUID()}`), { meta: { cwd: root } })
    startTurn(session, 1)
    await settle(ctx, session)
    await write('tracked.txt', 'after\n')
    await write('shell.txt', 'shell output\n')
    toolCall(session, 1, 'bash', { command: 'write files' })
    await mutate(ctx, session, 1, 'write', { file_path: '.ignored', content: 'private draft\n' }, async () => { await write('.ignored', 'private draft\n') })
    endTurn(session, 1)
    await settle(ctx, session)
    const [summary] = await changes(ctx, session)
    assert.deepEqual(summary?.files.map(file => file.path), ['.ignored', 'shell.txt', 'tracked.txt'])
    const event = session.snapshotEvents().find(value => value.type === 'workspace/changes')
    assert(event)
    await write('tracked.txt', 'later mutation\n')
    await write('.ignored', 'later draft\n')
    const signal = new AbortController().signal
    const trackedDiff = await ctx.workspaceChanges.diff(session.id, event.seq, 2, signal)
    assert(trackedDiff?.kind === 'text')
    assert.deepEqual(trackedDiff.hunks.map(hunk => hunk.lines), [['-before', '+after']])
    const ignoredDiff = await ctx.workspaceChanges.diff(session.id, event.seq, 0, signal)
    assert(ignoredDiff?.kind === 'text')
    assert.deepEqual(ignoredDiff.hunks.map(hunk => hunk.lines), [['+private draft']])
    assert.deepEqual(await ctx.fs.readBytes(indexTarget, undefined, 65536), index)
    assert.equal((await run([git, 'rev-parse', '--shared-index-path'])).trim(), shared)
    assert.deepEqual(await ctx.fs.readBytes(sharedTarget, undefined, 65536), sharedBytes)
    assert.equal(await run([git, 'count-objects']), objects)
    assert.equal(remoteStorage.size, 1)
    await retireRecorder()
    retireRecorder = undefined
    for (const path of remoteStorage) assert.equal(await ctx.fs.stat(await ctx.fs.resolve(path)), undefined)
  } finally {
    try { await retireRecorder?.() } finally {
      try { await removeWorkspace?.() } finally {
        try { await ctx.fiber.dispose() } finally { await rm(storage, { recursive: true, force: true }) }
      }
    }
  }
}
