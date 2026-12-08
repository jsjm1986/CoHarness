/** macOS launchd + XNU coalition ownership parsing, isolation, and setsid() escape recovery. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config.ts'
import { LocalLauncher, type InstanceProc } from '../src/launcher.ts'
import {
  killLocalDarwinCoalitionMembers,
  listLocalDarwinCoalitionPids,
  localDarwinLaunchdLabel,
  observeLocalDarwinService,
  parseLaunchctlServicePrint,
  readDarwinCoalitionId,
  renderDarwinLaunchdPlist,
} from '../src/local-runtime-darwin.ts'
import { LocalRuntimeOwnerStore, type LocalRuntimeOwnerNonce } from '../src/local-runtime-owner.ts'

describe('macOS darwin-coalition helpers', () => {
  it('derives a non-reusable launchd label from the generation nonce', () => {
    const a = localDarwinLaunchdLabel({ nonce: '12345678-1234-4123-8123-123456789abc' as LocalRuntimeOwnerNonce })
    const b = localDarwinLaunchdLabel({ nonce: 'abcdef12-1234-4123-8123-123456789abc' as LocalRuntimeOwnerNonce })
    expect(a).toBe('com.deepseek.dsh.runtime.12345678123441238123123456789abc')
    expect(a).not.toBe(b)
  })

  it('renders an XML-escaped Background launchd plist with AbandonProcessGroup disabled', () => {
    const xml = renderDarwinLaunchdPlist({
      label: 'com.deepseek.dsh.runtime.abc',
      command: ['/usr/bin/node', '--flag="a&b"', '<arg>'],
      cwd: "/tmp/o'brien",
      env: { Z_VAR: 'last', A_VAR: '1&2<3>' },
    })
    expect(xml).toContain('<key>LimitLoadToSessionType</key><string>Background</string>')
    expect(xml).toContain('<key>RunAtLoad</key><true/>')
    expect(xml).toContain('<key>AbandonProcessGroup</key><false/>')
    expect(xml).toContain('<string>--flag=&quot;a&amp;b&quot;</string>')
    expect(xml).toContain('<string>&lt;arg&gt;</string>')
    expect(xml).toContain('<string>/tmp/o&apos;brien</string>')
    expect(xml.indexOf('<key>A_VAR</key>')).toBeLessThan(xml.indexOf('<key>Z_VAR</key>'))
    expect(() => renderDarwinLaunchdPlist({
      label: 'bad\0label', command: ['/usr/bin/true'], cwd: '/tmp', env: {},
    })).toThrow('NUL')
  })

  it('parses top-level launchctl service state without being misled by nested coalition state lines', () => {
    const runningPrint = [
      'gui/501/com.deepseek.dsh.runtime.abc = {',
      '\tactive count = 1',
      '\tstate = running',
      '\tresource coalition = {',
      '\t\tID = 31519',
      '\t\tstate = active',
      '\t}',
      '\tjetsam coalition = {',
      '\t\tID = 31520',
      '\t\tstate = active',
      '\t}',
      '}',
    ].join('\n')
    expect(parseLaunchctlServicePrint(runningPrint)).toEqual({ running: true, coalitionId: '31519' })

    const stoppedPrint = [
      'user/501/com.deepseek.dsh.runtime.abc = {',
      '\tactive count = 0',
      '\tstate = not running',
      '\tresource coalition = {',
      '\t\tID = 31519',
      '\t\tstate = active',
      '\t}',
      '}',
    ].join('\n')
    expect(parseLaunchctlServicePrint(stoppedPrint)).toEqual({ running: false, coalitionId: '31519' })
    expect(() => parseLaunchctlServicePrint('user/501/empty = {\n}\n')).toThrow('Invalid local Runtime launchd service observation')
  })
})

describe.runIf(process.platform === 'darwin')('real macOS darwin-coalition ownership', () => {
  const roots: string[] = []
  const handles: InstanceProc[] = []

  afterEach(async () => {
    try {
      for (const handle of handles.splice(0)) await handle.terminate(0)
    } finally {
      for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  async function absent(pid: number): Promise<void> {
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 15_000 })
  }

  it('automatically recovers a setsid() double-forked escaped grandchild after supervisor SIGKILL without reboot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-darwin-escape-'))
    roots.push(root)
    const readyFile = join(root, 'escaped.json')
    const cfg = loadConfig({ HGW_STATE_ROOT: join(root, 'state') })
    cfg.dshRepoRoot = fileURLToPath(new URL('../../', import.meta.url))
    // Direct Runtime reads credential fd 3, spawns a detached setsid() grandchild
    // whose parent exits immediately (double-fork reparented to PID 1), then waits.
    const runtimeScript = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      fs.readFileSync(3);
      const mid = spawn(process.execPath, ['-e', \`
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
        grand.unref();
        fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ runtimePid: \${process.pid}, escapedPid: grand.pid }));
        process.exit(0);
      \`], { detached: true, stdio: 'ignore' });
      mid.unref();
      setInterval(() => {}, 60000);
    `
    cfg.dshCommand = [process.execPath, '-e', runtimeScript]
    const runtime = {
      kind: 'project' as const,
      ownerId: 11,
      username: 'darwin-escape',
      runtimeKey: 'project-11',
      systemUser: 'darwin-escape',
      port: 0,
      generation: 1,
      credentialHash: 'd'.repeat(64),
      homePath: root,
      dshHome: root,
    }
    const launcher = new LocalLauncher(cfg)
    const store = new LocalRuntimeOwnerStore(join(cfg.stateRoot, 'local-runtime-supervisors'), {
      node: cfg.computeNodeName,
      kind: runtime.kind,
      ownerId: runtime.ownerId,
      runtimeKey: runtime.runtimeKey,
      generation: runtime.generation,
      credentialHash: runtime.credentialHash,
    })

    const handle = await launcher.start({ ...runtime, gatewayCredential: '{"darwin":true}' })
    handles.push(handle)

    let info: { runtimePid: number; escapedPid: number } | undefined
    await vi.waitFor(async () => {
      info = JSON.parse(await readFile(readyFile, 'utf8')) as typeof info
      expect(info?.escapedPid).toBeGreaterThan(0)
    }, { timeout: 15_000 })
    const { escapedPid } = info!

    const record = (await store.read())!
    const gatewayCoalitionId = readDarwinCoalitionId(process.pid)!
    expect(record.nativeRange).toBe('darwin-coalition')
    expect(record.darwinCoalitionId).toBeDefined()
    expect(record.darwinCoalitionId).not.toBe(gatewayCoalitionId)
    expect(readDarwinCoalitionId(escapedPid)).toBe(record.darwinCoalitionId)
    expect(listLocalDarwinCoalitionPids(record.darwinCoalitionId!)).toContain(escapedPid)

    // SIGKILL the supervisor directly (simulating worst-case non-graceful death).
    const supervisorPid = record.groupPid!
    process.kill(supervisorPid, 'SIGKILL')
    await absent(supervisorPid)

    // The setsid() double-forked grandchild escapes POSIX process groups and
    // survives supervisor death, still belonging to the exact XNU coalition.
    expect(() => process.kill(escapedPid, 0)).not.toThrow()
    expect(listLocalDarwinCoalitionPids(record.darwinCoalitionId!)).toContain(escapedPid)

    // A replacement Gateway must retain capacity while the escaped grandchild lives
    // (never falsely confirming stopped, and never demanding a host reboot).
    const replacement = new LocalLauncher(cfg).attach(runtime)
    await expect(replacement.isAlive?.()).rejects.toThrow()
    await expect(new LocalLauncher(cfg).assertQuiescent(runtime)).rejects.toThrow()

    // Automatic termination boots out the launchd service, kills the escaped
    // grandchild by exact 64-bit coalition ID, and commits stopped cleanly.
    await replacement.terminate(0)
    await absent(escapedPid)
    expect(listLocalDarwinCoalitionPids(record.darwinCoalitionId!)).toEqual([])
    expect(await observeLocalDarwinService(localDarwinLaunchdLabel(record), 5_000)).toEqual({
      loaded: false,
      running: false,
      coalitionId: undefined,
    })
    expect((await store.read())?.phase).toBe('stopped')
    expect(replacement.hasExited()).toBe(true)
    expect(await replacement.isAlive?.()).toBe(false)
    await expect(new LocalLauncher(cfg).assertQuiescent(runtime)).resolves.toBeUndefined()
  }, 30_000)

  it('assigns distinct XNU coalitions to concurrent generations so stopping one leaves the other untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hgw-darwin-isolation-'))
    roots.push(root)
    const cfg = loadConfig({ HGW_STATE_ROOT: join(root, 'state') })
    cfg.dshRepoRoot = fileURLToPath(new URL('../../', import.meta.url))
    cfg.dshCommand = [process.execPath, '-e', 'require("node:fs").readFileSync(3); setInterval(() => {}, 60000)']
    const launcher = new LocalLauncher(cfg)

    const runtimeA = {
      kind: 'user' as const, ownerId: 21, username: 'a', runtimeKey: 'user-21', systemUser: 'a',
      port: 0, generation: 1, credentialHash: '1'.repeat(64), homePath: root, dshHome: join(root, 'a'),
    }
    const runtimeB = {
      kind: 'user' as const, ownerId: 22, username: 'b', runtimeKey: 'user-22', systemUser: 'b',
      port: 0, generation: 1, credentialHash: '2'.repeat(64), homePath: root, dshHome: join(root, 'b'),
    }
    const handleA = await launcher.start({ ...runtimeA, gatewayCredential: '{}' })
    handles.push(handleA)
    const handleB = await launcher.start({ ...runtimeB, gatewayCredential: '{}' })
    handles.push(handleB)

    const storeA = new LocalRuntimeOwnerStore(join(cfg.stateRoot, 'local-runtime-supervisors'), {
      node: cfg.computeNodeName, kind: runtimeA.kind, ownerId: runtimeA.ownerId,
      runtimeKey: runtimeA.runtimeKey, generation: runtimeA.generation, credentialHash: runtimeA.credentialHash,
    })
    const storeB = new LocalRuntimeOwnerStore(join(cfg.stateRoot, 'local-runtime-supervisors'), {
      node: cfg.computeNodeName, kind: runtimeB.kind, ownerId: runtimeB.ownerId,
      runtimeKey: runtimeB.runtimeKey, generation: runtimeB.generation, credentialHash: runtimeB.credentialHash,
    })
    const recA = (await storeA.read())!
    const recB = (await storeB.read())!
    const selfCoalition = readDarwinCoalitionId(process.pid)!
    expect(recA.nativeRange).toBe('darwin-coalition')
    expect(recB.nativeRange).toBe('darwin-coalition')
    expect(recA.darwinCoalitionId).not.toBe(selfCoalition)
    expect(recB.darwinCoalitionId).not.toBe(selfCoalition)
    expect(recA.darwinCoalitionId).not.toBe(recB.darwinCoalitionId)

    process.kill(recA.groupPid!, 'SIGKILL')
    await handleA.terminate(0)
    expect((await storeA.read())?.phase).toBe('stopped')
    expect(await handleB.isAlive?.()).toBe(true)
    expect((await storeB.read())?.phase).toBe('running')
  }, 30_000)

  it('refuses to signal the caller process own coalition', () => {
    const selfCoalition = readDarwinCoalitionId(process.pid)!
    expect(() => killLocalDarwinCoalitionMembers(selfCoalition)).toThrow('Refusing to signal the caller process coalition')
  })
})
