import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { renderStewardRescueDeployment } from '../src/steward-rescue-deployment.ts'

const config = {
  nodeKey: 'maintenance-node', platform: 'linux', installationRoot: '/rescue/releases/pinned-version',
  managedRoots: ['/normal/releases', '/normal/state', '/normal/home'], stateRoot: '/rescue/state',
  nodeBinary: '/usr/bin/node', operatorHome: '/home/operator', serviceUser: 'operator',
  toolPath: '/usr/bin:/bin', publicUrl: 'https://rescue.example.test/', port: 19099,
}

it('uses only a pinned standalone Web installation, independent state and an explicit clean environment', () => {
  const plan = renderStewardRescueDeployment(config)
  expect(plan.command).toEqual({ executable: '/usr/bin/node', cwd: '/rescue/state/work',
    args: ['/rescue/releases/pinned-version/apps/cli/lib/bin.js', '--profile', 'web', '--patch',
      '/rescue/releases/pinned-version/apps/cli/config/examples/steward-rescue/cordis.patch.yml',
      '--host', '127.0.0.1', '--port', '19099', '--public-url', 'https://rescue.example.test/',
      '--trusted-host', 'rescue.example.test', '--no-open'],
    env: { HOME: '/home/operator', PATH: '/usr/bin:/bin', DSH_HOME: '/rescue/state/home', DSH_AGENTS_HOME: '/rescue/state/agents',
      DSH_TELEMETRY_DISABLED: '1', TMPDIR: '/rescue/state/tmp', TMP: '/rescue/state/tmp', TEMP: '/rescue/state/tmp' },
  })
  const service = plan.files.find(file => file.name.endsWith('.service'))!.content
  expect(service).toContain('ExecStart=:"/usr/bin/env" "-i"')
  expect(service).toContain('Restart=always')
  expect(service).toContain('KillMode=control-group')
  expect(service).not.toMatch(/harness-gateway|postgres|DSH_GATEWAY|HGW_/u)
})

it('keeps online management optional and outside the process supervision and authentication settings', () => {
  const plan = renderStewardRescueDeployment({ ...config, managementUrl: 'https://gateway.example.test' })
  expect(plan.command.args).toContain('/rescue/state/service/management.patch.yml')
  expect(JSON.parse(plan.files.find(file => file.name === 'management.patch.yml')!.content)).toEqual([
    { id: 'ui-collaboration', config: { independentSteward: true, managementUrl: 'https://gateway.example.test/' } },
  ])
  expect(JSON.stringify(plan.command)).not.toContain('gateway.example.test')
})

it.each([
  { managementUrl: 'https://rescue.example.test:8443' },
  { managementUrl: 'https://operator:password@gateway.example.test/' },
  { managementUrl: 'https://gateway.example.test/?token=untrusted' },
  { managementUrl: 'http://gateway.example.test/' },
  { installationRoot: '/normal/releases/pinned-version' },
  { installationRoot: '/rescue/releases/current' },
  { stateRoot: '/normal/state/rescue' },
  { stateRoot: '/normal' },
  { stateRoot: '/rescue/releases/pinned-version/data' },
  { nodeBinary: '/normal/releases/pinned-version/bin/node' },
  { installationRoot: './relative' },
  { serviceUser: 'root' },
  { publicUrl: 'http://rescue.example.test/' },
  { publicUrl: 'https://rescue.example.test/nested/' },
  { publicUrl: 'https://operator:password@rescue.example.test/' },
  { publicUrl: 'https://rescue.example.test/?token=untrusted' },
  { publicUrl: 'https://rescue.example.test/#fragment' },
  { port: 0 },
  { nodeKey: '../gateway' },
  { stateRoot: '/rescue/state\nExecStart=unexpected' },
  { env: { DSH_GATEWAY_CREDENTIAL_FILE: '/normal/credential' } },
])('refuses a deployment that cannot preserve rescue isolation: %j', change => {
  expect(() => renderStewardRescueDeployment({ ...config, ...change })).toThrow()
})

it('renders IP HTTPS and a separately trusted tunnel with native TLS on one explicit interface', () => {
  const plan = renderStewardRescueDeployment({ ...config, publicUrl: 'https://192.0.2.10:19099/',
    fallbackUrl: 'https://rescue.example.test/', listenHost: '192.0.2.10',
    tls: { certFile: '/rescue/private/chain.pem', keyFile: '/rescue/private/key.pem' } })
  expect(plan.command.args).toContain('192.0.2.10')
  expect(plan.command.args).toContain('192.0.2.10:19099')
  expect(plan.command.args).toContain('rescue.example.test')
  expect(plan.command.args.slice(-4)).toEqual(['--tls-cert', '/rescue/private/chain.pem', '--tls-key', '/rescue/private/key.pem'])
})

it.each([
  { listenHost: '0.0.0.0' }, { listenHost: '::' }, { listenHost: 'operator.example.test' },
  { listenHost: '192.0.2.10' }, { fallbackUrl: 'https://rescue.example.test/' },
  { fallbackUrl: 'http://192.0.2.10:19099/' },
  { tls: { certFile: '/normal/private/chain.pem', keyFile: '/normal/private/key.pem' }, managedRoots: ['/normal'] },
])('rejects ambiguous, unencrypted or coupled ingress: %j', change => {
  expect(() => renderStewardRescueDeployment({ ...config, ...change })).toThrow()
})

it('renders a separately named resident macOS daemon without normal Gateway dependencies', () => {
  const plan = renderStewardRescueDeployment({ ...config, platform: 'darwin', stateRoot: '/rescue/state with spaces & symbols' })
  const plist = plan.files.find(file => file.name.endsWith('.plist'))!.content
  expect(plist).toContain('<key>Label</key><string>coharness-rescue-maintenance-node</string>')
  expect(plist).toContain('<key>UserName</key><string>operator</string>')
  expect(plist).toContain('<key>KeepAlive</key><true/>')
  expect(plist).toContain('<string>/usr/bin/env</string><string>-i</string>')
  expect(plist).toContain('state with spaces &amp; symbols')
  expect(plist).not.toContain('StandardOutPath')
  expect(plist).not.toContain('launchctl')
})

it('passes literal paths to the service account log redirection', () => {
  const plan = renderStewardRescueDeployment({ ...config, stateRoot: '/rescue/state%-$HOME-"quoted"' })
  const service = plan.files.find(file => file.name.endsWith('.service'))!.content
  expect(service).toContain('ExecStart=:')
  expect(service).toContain('"/rescue/state%%-$HOME-\\"quoted\\"/logs/runtime.log"')
  expect(service).toContain('exec \\"$@\\" >>\\"$stdout\\" 2>>\\"$stderr\\"')
  expect(service).toContain('WorkingDirectory=/rescue/state%%-$HOME-"quoted"/work')
  expect(service).not.toMatch(/Standard(?:Output|Error)=/u)
})

const windowsConfig = { ...config, platform: 'win32', installationRoot: 'C:\\rescue\\releases\\v1',
  stateRoot: "C:\\rescue\\operator's state", managedRoots: ['C:\\normal'], nodeBinary: 'C:\\node\\node.exe',
  operatorHome: 'C:\\Users\\operator', windowsSystemRoot: 'C:\\Windows', toolPath: 'C:\\node;C:\\Windows\\System32' }

it('renders an independently authenticated Windows task with no inherited Gateway or model environment', () => {
  const plan = renderStewardRescueDeployment(windowsConfig)
  expect(plan.command.cwd).toBe("C:\\rescue\\operator's state\\work")
  const launcher = plan.files.find(file => file.name === 'launch.mjs')!.content
  expect(launcher).toContain('env: command.env')
  expect(launcher).not.toContain('process.env')
  expect(launcher).not.toContain('DSH_GATEWAY')
  const task = plan.files.find(file => file.name.endsWith('.xml'))!.content
  expect(task).toMatch(/^<\?xml version="1\.0"\?>/u)
  expect(task).toContain('<Command>C:\\node\\node.exe</Command>')
  expect(task).toContain('<Arguments>&quot;C:\\rescue\\operator&apos;s state\\service\\launch.mjs&quot;</Arguments>')
  expect(task).not.toMatch(/powershell|\.ps1/iu)
  expect(task).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
  expect(task).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>')
  expect(task).toContain('operator&apos;s state')
  expect(task).toContain('<LogonType>Password</LogonType>')
})

it('lets native Windows stderr reach private logs without terminating the wrapper and preserves native failure codes', () => {
  const plan = renderStewardRescueDeployment(windowsConfig)
  const launcher = plan.files.find(file => file.name === 'launch.mjs')!.content
  expect(launcher).toContain("runtime.log\", 'a')")
  expect(launcher).toContain("runtime.error.log\", 'a')")
  expect(launcher).toContain('process.exitCode = code ?? 1')
  expect(launcher).not.toContain('2>>')
  expect(launcher).toContain("['ignore', output, errors, 'ipc']")
  expect(launcher).toContain('spawn(command.executable, [entry, ...command.args]')
})

it('runs the supervised Web entry with working Node workers and shuts it down on launcher disconnect', async () => {
  const deployment = renderStewardRescueDeployment(windowsConfig)
  const bootstrap = deployment.files.find(file => file.name === 'supervised-child.mjs')!
  const directory = await mkdtemp(join(tmpdir(), 'rescue service '))
  const entry = join(directory, bootstrap.name)
  const cli = join(directory, 'cli.mjs')
  try {
    await writeFile(entry, bootstrap.content)
    await writeFile(cli, `import { once } from 'node:events'
import { Worker } from 'node:worker_threads'

export async function runCli() {
  const keepAlive = setInterval(() => {}, 1000)
  process.once('SIGTERM', () => { clearInterval(keepAlive); process.exitCode = 23 })
  const worker = new Worker('require("node:worker_threads").parentPort.postMessage("worker ready")', { eval: true })
  const [message] = await once(worker, 'message')
  process.send([process.argv.slice(1), message])
}
`)
    const argv = [cli, '--profile', 'web']
    const child = fork(entry, argv, { execArgv: [], silent: true })
    try {
      const [message] = await once(child, 'message', { signal: AbortSignal.timeout(5_000) })
      expect(message).toEqual([argv, 'worker ready'])
      const exit = once(child, 'exit', { signal: AbortSignal.timeout(5_000) })
      child.disconnect()
      expect(await exit).toEqual([23, null])
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit', { signal: AbortSignal.timeout(2_000) })
        child.kill('SIGKILL')
        await exit
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  }
}, 15_000)

it('keeps the Windows launcher environment replacement exact and independent of the wrapper process', () => {
  const plan = renderStewardRescueDeployment(windowsConfig)
  const launcher = plan.files.find(file => file.name === 'launch.mjs')!.content
  expect(launcher).toContain('env: command.env')
  expect(launcher).toContain('command.executable')
  expect(launcher).not.toContain('GetEnvironmentVariables')
})

it('renders valid failure retries and a periodic watchdog for the exact backend task', () => {
  const plan = renderStewardRescueDeployment(windowsConfig)
  const task = plan.files.find(file => file.name === `${plan.serviceName}.xml`)!.content
  const count = Number(/<Count>([0-9]+)<\/Count>/u.exec(task)?.[1])
  expect(count).toBeGreaterThanOrEqual(1)
  expect(count).toBeLessThanOrEqual(255)
  const watchdog = plan.files.find(file => file.name === `${plan.serviceName}-watchdog.xml`)!.content
  expect(watchdog).toContain('<Interval>PT1M</Interval>')
  expect(watchdog).toContain('<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>')
  expect(watchdog).toContain(`<Arguments>/Run /TN &quot;\\${plan.serviceName}&quot;</Arguments>`)
})

it('renders an explicit passwordless Windows maintenance identity without SYSTEM or elevated task privileges', () => {
  const plan = renderStewardRescueDeployment({ ...windowsConfig, windowsLogonType: 'S4U' })
  const task = plan.files.find(file => file.name.endsWith('.xml'))!.content
  expect(task).toContain('<UserId>operator</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel>')
  expect(task).not.toContain('<Password>')
})

it.each(['SYSTEM', 'NT AUTHORITY\\SYSTEM', '.\\SYSTEM', 'LocalSystem', 'S-1-5-18', ' nt authority\\system '])(
  'rejects a Windows SYSTEM maintenance identity: %s', serviceUser => {
    expect(() => renderStewardRescueDeployment({ ...windowsConfig, serviceUser })).toThrow(/maintenance account/u)
  },
)
