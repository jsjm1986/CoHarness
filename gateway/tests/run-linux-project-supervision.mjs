/** Native acceptance for shared-account project units. Run as root on an isolated Linux systemd host. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, chown, copyFile, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { SystemdLauncher } from '../lib/launcher.js'

assert.equal(process.platform, 'linux')
assert.equal(process.getuid(), 0)
const account = 'nobody'
const uid = Number(execFileSync('id', ['-u', account], { encoding: 'utf8' }).trim())
const gid = Number(execFileSync('id', ['-g', account], { encoding: 'utf8' }).trim())
const root = await mkdtemp('/srv/hgw-systemd-project-test-')
const scopes = []
const unitDir = '/run/systemd/system'
const systemctl = (...args) => execFileSync('systemctl', ['--no-pager', '--no-ask-password', ...args], { encoding: 'utf8', timeout: 15_000 })
const digest = data => createHash('sha256').update(data).digest('hex')

try {
  await chmod(root, 0o755)
  const supervisor = join(root, 'supervisor')
  await copyFile(new URL('../libexec/hgw-runtime-supervisor', import.meta.url), supervisor)
  await chmod(supervisor, 0o755)
  const runtimeScript = join(root, 'runtime.mjs')
  await copyFile(new URL('./fixtures/systemd-project-runtime.mjs', import.meta.url), runtimeScript)
  const node = join(root, 'node')
  await copyFile(process.execPath, node)
  await chmod(node, 0o755)
  const usersRoot = join(root, 'users'), projectRuntimesRoot = join(root, 'profiles'), workspace = join(root, 'workspaces')
  const gatewayDir = join(root, 'gateway')
  for (const dir of [usersRoot, projectRuntimesRoot, workspace, gatewayDir]) await mkdir(dir)
  const options = {
    systemd: { usersRoot, projectRuntimesRoot, projectPathRoots: [workspace], gatewayDir, projectSupervisor: supervisor,
      execStart: [node, runtimeScript, workspace], memoryMax: '512M', cpuQuota: '100%' },
    unitDir, credentialDir: join(gatewayDir, 'credentials'), grantsProvider: () => [], commandTimeoutMs: 15_000,
  }
  const launcher = new SystemdLauncher(options)
  const start = async (ownerId, privileged = false) => {
    const runtimeKey = `dsh-test-${randomUUID().slice(0, 12)}`
    const homePath = join(workspace, runtimeKey), dshHome = join(projectRuntimesRoot, runtimeKey)
    for (const dir of [homePath, dshHome]) { await mkdir(dir, { mode: 0o700 }); await chown(dir, uid, gid) }
    const gatewayCredential = JSON.stringify({ token: randomUUID() })
    const credentialHash = digest(gatewayCredential)
    const policyFile = join(gatewayDir, `${runtimeKey}.json`)
    const recovery = JSON.stringify({ ownerId })
    await writeFile(policyFile, recovery, { mode: 0o600 })
    const runtime = { kind: 'project', ownerId, runtimeKey, username: account, systemUser: account, homePath, dshHome, privileged,
      resident: true, port: 42000 + ownerId, generation: 2, gatewayCredential, credentialHash,
      recoveryPolicy: { policyFile, policySha256: digest(recovery) } }
    const name = `harness-${runtimeKey}`
    const unit = `${name}@2-${credentialHash}.service`
    scopes.push({ unit, legacy: `${name}.service` })
    const path = join(dshHome, 'ready.json')
    const ready = async (previous) => {
      const until = performance.now() + 12_000
      for (;;) {
        try {
          const state = JSON.parse(await readFile(path, 'utf8'))
          if (state.boot !== previous) return state
        } catch (error) { if (error.code !== 'ENOENT') throw error }
        if (performance.now() >= until) throw new Error(`Runtime startup fixture timed out: ${unit}`)
        await setTimeout(20)
      }
    }
    const handle = await launcher.start(runtime)
    const state = await ready()
    assert.equal(state.uid, uid)
    assert.equal(state.cwd, homePath)
    assert.equal(state.credentialHash, digest(gatewayCredential))
    assert.equal(state.recoveryHash, digest(recovery))
    assert.deepEqual(state.roots.includes(runtimeKey), true)
    if (!privileged) assert.deepEqual(state.roots, [runtimeKey])
    assert.match(state.status, /^NoNewPrivs:\s+1$/m)
    for (const name of ['Inh', 'Prm', 'Eff', 'Bnd', 'Amb']) assert.match(state.status, new RegExp(`^Cap${name}:\\s+0+$`, 'm'))
    assert.deepEqual(state.processes.sort(), ['1', String(state.pid), String(state.background)].sort())
    return { runtime, handle, state, ready, unit }
  }
  const first = await start(1), second = await start(2, true)
  assert.ok(second.state.roots.includes(first.runtime.runtimeKey))
  assert.notEqual(first.state.namespace, second.state.namespace)
  assert.notEqual(first.state.namespace, await readlink('/proc/self/ns/pid'))
  assert.notEqual(first.state.ipcNamespace, second.state.ipcNamespace)
  assert.notEqual(first.state.ipcNamespace, await readlink('/proc/self/ns/ipc'))
  assert.notEqual(first.state.sharedMemoryDevice, second.state.sharedMemoryDevice)
  assert.notEqual(first.state.sharedMemoryDevice, (await stat('/dev/shm')).dev)
  const adopted = new SystemdLauncher(options).attach(first.runtime)
  assert.equal(await adopted.isAlive(), true)
  await writeFile(join(first.runtime.dshHome, 'crash-once'), '', { mode: 0o644 })
  const restarted = await first.ready(first.state.boot)
  assert.notEqual(restarted.namespace, second.state.namespace)
  assert.notEqual(restarted.ipcNamespace, second.state.ipcNamespace)
  assert.notEqual(restarted.sharedMemoryDevice, second.state.sharedMemoryDevice)
  assert.equal(restarted.credentialHash, first.state.credentialHash)
  assert.equal(await adopted.isAlive(), true)
  assert.equal(await adopted.terminate(5_000), 'confirmed')
  assert.equal(await adopted.isAlive(), false)
  await new SystemdLauncher(options).assertQuiescent(first.runtime)
  assert.equal(await second.handle.isAlive(), true)

  await writeFile(join(second.runtime.dshHome, 'finish-with-checkpoint-code'), '', { mode: 0o644 })
  const end = performance.now() + 8_000
  while (await second.handle.isAlive()) {
    if (performance.now() >= end) throw new Error('Resident fixture kept running after its reserved exit code')
    await setTimeout(20)
  }
  assert.equal(systemctl('show', second.unit, '--property=ExecMainStatus', '--value').trim(), '80')
  assert.notEqual(systemctl('show', second.unit, '--property=SubState', '--value').trim(), 'auto-restart')
  assert.equal(systemctl('show', second.unit, '--property=NRestarts', '--value').trim(), '0')
  process.stdout.write('Project units retained their shared UID, credentials, restart policy and signed stop receipt with separate PID, IPC and shared-memory state.\n')
} finally {
  for (const { unit, legacy } of scopes) {
    try { systemctl('stop', unit) }
    catch (error) { if (!String(error.stderr).includes('not loaded')) throw error }
    await rm(join(unitDir, unit), { force: true })
    await rm(join(unitDir, legacy), { force: true })
  }
  if (scopes.length > 0) systemctl('daemon-reload')
  await rm(root, { recursive: true, force: true })
}
