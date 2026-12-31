/** Offline deployment plans for node-owned Web rescue services; never manages Gateway-owned processes. */
import { posix, win32 } from 'node:path'
import { isIP } from 'node:net'
import { z } from 'zod'
import { stewardRescueUrl } from './steward-rescue-url.ts'

const text = z.string().min(1).regex(/^[^\u0000-\u001f\u007f]+$/u)
const schema = z.object({
  nodeKey: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u),
  platform: z.enum(['darwin', 'linux', 'win32']),
  installationRoot: text,
  managedRoots: z.array(text).min(1),
  stateRoot: text,
  nodeBinary: text,
  operatorHome: text,
  serviceUser: text,
  toolPath: text,
  publicUrl: text,
  fallbackUrl: text.optional(),
  managementUrl: text.optional(),
  listenHost: text.default('127.0.0.1'),
  tls: z.object({ certFile: text, keyFile: text }).strict().optional(),
  port: z.number().int().min(1024).max(65535),
  restartDelaySeconds: z.number().int().min(1).max(600).default(5),
  stopTimeoutSeconds: z.number().int().min(5).max(3600).default(60),
  windowsSystemRoot: text.optional(),
  windowsLogonType: z.enum(['Password', 'S4U']).default('Password'),
}).strict()

/** Operator-selected paths and networking; no model keys, launch tokens or Gateway credentials. */
export type StewardRescueConfig = z.infer<typeof schema>

/** Exact process and service files to review before a separate operator-controlled installation. */
export interface StewardRescueDeployment {
  config: StewardRescueConfig
  serviceName: string
  command: { executable: string; args: string[]; cwd: string; env: Record<string, string> }
  directories: string[]
  files: Array<{ name: string; content: string }>
}

const xml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
const unit = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
const unitPath = (value: string): string => value.replaceAll('%', '%%')
// The service account opens the private logs. The supervisor retains the Web process PID across exec.
const redirectRescueLogs = 'umask 077; stdout=$1; stderr=$2; shift 2; exec "$@" >>"$stdout" 2>>"$stderr"'

/**
 * Validate an untrusted deployment document and render an isolated standalone Web launch.
 * @param input - explicit target-node paths, ordinary managed roots, listener and service identity.
 * @returns deterministic service files without reading credentials, writing files or starting processes.
 * @throws when paths overlap managed deployments, use mutable aliases, or networking is not an HTTPS root.
 */
export function renderStewardRescueDeployment(input: unknown): StewardRescueDeployment {
  const config = schema.parse(input), path = config.platform === 'win32' ? win32 : posix
  const absolute = (value: string): string => {
    if (!path.isAbsolute(value) || value.split(/[\\/]/u).some(part => part.toLowerCase() === 'current')) throw new Error('Rescue paths must be absolute and cannot contain the mutable current alias')
    return path.normalize(value)
  }
  const contains = (parent: string, child: string): boolean => {
    const relative = path.relative(parent, child)
    return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
  }
  for (const key of ['installationRoot', 'stateRoot', 'nodeBinary', 'operatorHome'] as const) config[key] = absolute(config[key])
  config.managedRoots = config.managedRoots.map(absolute)
  const tlsPaths: string[] = []
  if (config.tls !== undefined) {
    config.tls.certFile = absolute(config.tls.certFile)
    config.tls.keyFile = absolute(config.tls.keyFile)
    tlsPaths.push(config.tls.certFile, config.tls.keyFile)
  }
  for (const selected of [config.installationRoot, config.stateRoot, config.nodeBinary, ...tlsPaths]) {
    if (config.managedRoots.some(root => contains(root, selected) || contains(selected, root))) throw new Error('Rescue installation, state, Node and TLS files must be separate from every ordinary managed root')
  }
  if (contains(config.installationRoot, config.stateRoot) || contains(config.stateRoot, config.installationRoot)) throw new Error('Rescue state must be separate from its immutable installation')
  if (config.serviceUser === 'root' || config.serviceUser === '0' || config.platform === 'win32'
    && /(?:^|\\)(?:system|localsystem)$|^s-1-5-18$/iu.test(config.serviceUser.trim())) throw new Error('Rescue service requires an explicit non-root, non-SYSTEM maintenance account')
  if (config.platform !== 'win32' && !/^[a-z_][a-z0-9_-]*[$]?$/iu.test(config.serviceUser)) throw new Error('Invalid maintenance service account')
  config.publicUrl = stewardRescueUrl(config.publicUrl)
  if (config.fallbackUrl !== undefined) {
    config.fallbackUrl = stewardRescueUrl(config.fallbackUrl)
    if (config.fallbackUrl === config.publicUrl) throw new Error('Rescue fallback must use a distinct HTTPS origin')
  }
  const family = isIP(config.listenHost)
  const bindHost = family === 6 ? new URL(`http://[${config.listenHost}]/`).hostname : config.listenHost
  if (family === 0 || bindHost === '[::]' || bindHost === '0.0.0.0') throw new Error('Rescue listener requires one concrete IP address, never a wildcard or hostname')
  const loopback = bindHost === '[::1]' || family === 4 && bindHost.startsWith('127.')
  if (!loopback && config.tls === undefined) throw new Error('Non-loopback rescue listeners require native TLS; otherwise use an independent HTTPS proxy or tunnel')
  const urls = [config.publicUrl, ...config.fallbackUrl === undefined ? [] : [config.fallbackUrl]]
  if (config.managementUrl !== undefined) {
    config.managementUrl = stewardRescueUrl(config.managementUrl)
    if (urls.some(url => new URL(url).hostname === new URL(config.managementUrl!).hostname)) {
      throw new Error('Online management and independent maintenance require separate cookie hosts')
    }
  }
  const serviceName = `coharness-rescue-${config.nodeKey}`
  const home = path.join(config.stateRoot, 'home'), cwd = path.join(config.stateRoot, 'work'), logs = path.join(config.stateRoot, 'logs')
  const service = path.join(config.stateRoot, 'service'), temporary = path.join(config.stateRoot, 'tmp')
  const env: Record<string, string> = { HOME: config.operatorHome, PATH: config.toolPath, DSH_HOME: home,
    DSH_AGENTS_HOME: path.join(config.stateRoot, 'agents'), DSH_TELEMETRY_DISABLED: '1', TMPDIR: temporary, TMP: temporary, TEMP: temporary }
  if (config.platform === 'win32') {
    if (config.windowsSystemRoot === undefined) throw new Error('Windows rescue requires windowsSystemRoot')
    env.SystemRoot = absolute(config.windowsSystemRoot)
    env.WINDIR = env.SystemRoot
    env.USERPROFILE = config.operatorHome
    env.APPDATA = path.join(config.operatorHome, 'AppData', 'Roaming')
    env.LOCALAPPDATA = path.join(config.operatorHome, 'AppData', 'Local')
    env.COMSPEC = path.join(env.SystemRoot, 'System32', 'cmd.exe')
    env.PATHEXT = '.COM;.EXE;.BAT;.CMD'
  }
  const args = [path.join(config.installationRoot, 'apps', 'cli', 'lib', 'bin.js'), '--profile', 'web', '--patch',
    path.join(config.installationRoot, 'apps', 'cli', 'config', 'examples', 'steward-rescue', 'cordis.patch.yml'),
    ...config.managementUrl ? ['--patch', path.join(service, 'management.patch.yml')] : [],
    '--host', config.listenHost, '--port', String(config.port), '--public-url', config.publicUrl,
    ...urls.flatMap(value => ['--trusted-host', new URL(value).host]), '--no-open',
    ...config.tls === undefined ? [] : ['--tls-cert', config.tls.certFile, '--tls-key', config.tls.keyFile]]
  const command = { executable: config.nodeBinary, args, cwd, env }
  const output = path.join(logs, 'runtime.log'), errors = path.join(logs, 'runtime.error.log')
  const cleanLaunch = ['/usr/bin/env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
    '/bin/sh', '-c', redirectRescueLogs, serviceName, output, errors, config.nodeBinary, ...args]
  const files: StewardRescueDeployment['files'] = [{ name: 'launch.json', content: `${JSON.stringify(command, null, 2)}\n` }]
  if (config.managementUrl) files.push({ name: 'management.patch.yml', content: JSON.stringify([
    { id: 'ui-collaboration', config: { independentSteward: true, managementUrl: config.managementUrl } },
  ]) + '\n' })
  if (config.platform === 'darwin') {
    files.push({ name: `${serviceName}.plist`, content: `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${xml(serviceName)}</string>
<key>UserName</key><string>${xml(config.serviceUser)}</string>
<key>ProgramArguments</key><array>${cleanLaunch.map(value => `<string>${xml(value)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(cwd)}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>${config.restartDelaySeconds}</integer>
<key>ExitTimeOut</key><integer>${config.stopTimeoutSeconds}</integer>
<key>Umask</key><integer>63</integer>
</dict></plist>\n` })
  } else if (config.platform === 'linux') {
    files.push({ name: `${serviceName}.service`, content: `[Unit]
Description=Independent CoHarness rescue (${config.nodeKey})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${config.serviceUser}
WorkingDirectory=${unitPath(cwd)}
ExecStart=:${cleanLaunch.map(unit).join(' ')}
Restart=always
RestartSec=${config.restartDelaySeconds}
TimeoutStopSec=${config.stopTimeoutSeconds}
KillMode=control-group
UMask=0077

[Install]
WantedBy=multi-user.target\n` })
  } else {
    files.push({ name: 'launch.mjs', content: `import { spawn } from 'node:child_process'
import { openSync, writeSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const command = JSON.parse(await readFile(new URL('./launch.json', import.meta.url), 'utf8'))
const output = openSync(${JSON.stringify(output)}, 'a')
const errors = openSync(${JSON.stringify(errors)}, 'a')
const entry = fileURLToPath(new URL('./supervised-child.mjs', import.meta.url))
const child = spawn(command.executable, [entry, ...command.args], {
  cwd: command.cwd,
  env: command.env,
  stdio: ['ignore', output, errors, 'ipc'],
  windowsHide: true,
})
child.once('error', error => {
  try { writeSync(errors, \`\${error.stack ?? error}\\n\`) } catch { /* stderr log is the only sink left */ }
  process.exitCode = 1
})
child.once('exit', code => {
  process.exitCode = code ?? 1
})
` })
    files.push({ name: 'supervised-child.mjs', content: `import { pathToFileURL } from 'node:url'

const retire = () => {
  if (!process.emit('SIGTERM', 'SIGTERM')) process.exit(1)
}
if (process.connected) process.once('disconnect', retire)
else retire()

process.argv.splice(1, 1)
const { runCli } = await import(pathToFileURL(process.argv[1]).href)
await runCli()
` })
    const task = (description: string, trigger: string, settings: string, executable: string, argumentsText: string): string => `<?xml version="1.0"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>${xml(description)}</Description></RegistrationInfo>
<Triggers>${trigger}</Triggers>
<Principals><Principal id="Operator"><UserId>${xml(config.serviceUser)}</UserId><LogonType>${config.windowsLogonType}</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable>${settings}</Settings>
<Actions Context="Operator"><Exec><Command>${xml(executable)}</Command><Arguments>${xml(argumentsText)}</Arguments><WorkingDirectory>${xml(service)}</WorkingDirectory></Exec></Actions>
</Task>\n`
    files.push({ name: `${serviceName}.xml`, content: task(`Independent CoHarness rescue (${config.nodeKey})`,
      '<BootTrigger><Enabled>true</Enabled></BootTrigger>',
      '<ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>',
      config.nodeBinary, `"${path.join(service, 'launch.mjs')}"`) })
    files.push({ name: `${serviceName}-watchdog.xml`, content: task(`CoHarness rescue watchdog (${config.nodeKey})`,
      '<CalendarTrigger><Repetition><Interval>PT1M</Interval><Duration>P1D</Duration></Repetition><StartBoundary>2000-01-01T00:00:00</StartBoundary><Enabled>true</Enabled><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>',
      '<ExecutionTimeLimit>PT45S</ExecutionTimeLimit>', path.join(env.SystemRoot!, 'System32', 'schtasks.exe'), `/Run /TN "\\${serviceName}"`) })
  }
  return { config, serviceName, command, directories: [home, cwd, logs, service, temporary, env.DSH_AGENTS_HOME!], files }
}
