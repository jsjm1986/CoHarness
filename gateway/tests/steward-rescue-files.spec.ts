import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { validateStewardRescueDeployment, writeStewardRescueDeployment } from '../src/steward-rescue-files.ts'

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'coharness-rescue-')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const installationRoot = join(root, 'independent-installation'), stateRoot = join(root, 'independent-state'), managed = join(root, 'ordinary')
  const files = ['apps/cli/lib/bin.js', 'apps/cli/config/examples/steward-rescue/cordis.patch.yml', 'apps/web/dist/index.html']
  for (const file of files) {
    const path = join(installationRoot, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'fixture artifact\n')
  }
  await mkdir(managed)
  return { root, managed, config: { nodeKey: 'isolated-node', platform: process.platform, installationRoot,
    managedRoots: [managed], stateRoot, nodeBinary: process.execPath, operatorHome: homedir(), serviceUser: userInfo().username,
    toolPath: dirname(process.execPath), publicUrl: 'https://rescue.example.test/', port: 19099,
    ...(process.platform === 'win32' ? { windowsSystemRoot: process.env.SystemRoot } : {}) } }
}

it('runs the public preflight CLI without creating service state', async test => {
  const { root, config } = await fixture()
  const file = join(root, 'rescue.json')
  await writeFile(file, JSON.stringify(config))
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', import.meta.resolve('tsx/esm'), join(import.meta.dirname, '../scripts/steward-rescue.ts'), file],
    { signal: test.signal, env: { ...process.env, TSX_TSCONFIG_PATH: join(import.meta.dirname, '../tsconfig.run.json') } })
  expect(JSON.parse(stdout)).toMatchObject({ serviceName: 'coharness-rescue-isolated-node', written: false,
    command: { env: { DSH_HOME: join(config.stateRoot, 'home') } } })
  await expect(stat(config.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('checks real artifacts without creating state, starting processes or contacting a Gateway', async () => {
  const { config } = await fixture()
  const plan = await validateStewardRescueDeployment(config)
  expect(plan.command.env.DSH_HOME).toBe(join(config.stateRoot, 'home'))
  await expect(stat(config.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(process.platform === 'win32')('publishes owner-private POSIX service files exclusively and preserves existing contents', async () => {
  const { config } = await fixture()
  const plan = await writeStewardRescueDeployment(config)
  const launch = join(config.stateRoot, 'service', 'launch.json')
  expect((await stat(launch)).mode & 0o777).toBe(0o600)
  expect((await stat(config.stateRoot)).mode & 0o777).toBe(0o700)
  const recorded = await readFile(launch, 'utf8')
  expect(JSON.parse(recorded)).toEqual(plan.command)
  await expect(writeStewardRescueDeployment(config)).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(launch, 'utf8')).toBe(recorded)
})

it.skipIf(process.platform === 'win32')('rejects POSIX symlinked state and code that depend on an ordinary installation', async () => {
  const { root, managed, config } = await fixture()
  const link = join(root, 'state-alias')
  await symlink(managed, link, 'dir')
  await expect(validateStewardRescueDeployment({ ...config, stateRoot: link })).rejects.toThrow('separate from every ordinary managed root')
  await symlink(managed, join(config.installationRoot, 'shared-dependencies'), 'dir')
  await expect(validateStewardRescueDeployment(config)).rejects.toThrow('external symlink')
  await expect(stat(config.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(process.platform === 'win32')('preflights native TLS file permissions without reading private key content into deployment output', async () => {
  const { root, managed, config } = await fixture()
  const certFile = join(root, 'certificate.pem'), keyFile = join(root, 'private.pem')
  await writeFile(certFile, 'fixture certificate metadata')
  await writeFile(keyFile, 'fixture key metadata', { mode: 0o600 })
  const input = { ...config, listenHost: '192.0.2.10', tls: { certFile, keyFile } }
  const plan = await validateStewardRescueDeployment(input)
  expect(plan.config.tls).toEqual({ certFile, keyFile })
  expect(JSON.stringify(plan)).not.toContain('fixture key metadata')
  await chmod(keyFile, 0o644)
  await expect(validateStewardRescueDeployment(input)).rejects.toThrow('private')
  await chmod(keyFile, 0o600)
  await writeFile(keyFile, 'x'.repeat(64 * 1024 + 1))
  await expect(validateStewardRescueDeployment(input)).rejects.toThrow()
  await writeFile(join(managed, 'private.pem'), 'fixture managed key', { mode: 0o600 })
  await expect(validateStewardRescueDeployment({ ...input, tls: { certFile, keyFile: join(managed, 'private.pem') } }))
    .rejects.toThrow('separate from every ordinary managed root')
  await expect(stat(config.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(process.platform === 'win32')('does not loosen a public POSIX state directory to publish service files', async () => {
  const { config } = await fixture()
  await mkdir(config.stateRoot, { mode: 0o755 })
  await chmod(config.stateRoot, 0o755)
  await expect(writeStewardRescueDeployment(config)).rejects.toThrow('must be private')
  await expect(stat(join(config.stateRoot, 'service'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('builds a self-contained console with pinned Mac commands and a separate, verifiable manifest', async () => {
  const { root } = await fixture()
  const spec = join(root, 'inventory.json'), output = join(root, 'console')
  const route = { id: 'tunnel', title: 'SSH', address: 'host.example', standard: ['test@host.example'],
    mac: ['-o', 'HostKeyAlias=fixture', 'test@host.example'], macKnownHosts: '~/.ssh/example.known_hosts',
    fingerprint: 'SHA256:' + 'a'.repeat(43) }
  const machine = { name: 'First <node>', directory: 'release-a', url: 'https://rescue.example/', routes: [route] }
  async function render(entry: typeof machine) {
    await writeFile(spec, JSON.stringify({ machines: [entry] }))
    return promisify(execFile)(process.execPath, [join(import.meta.dirname, '../scripts/render-rescue-console.mjs'), spec, output])
  }
  await expect(render({ ...machine, url: 'https://user:secret@rescue.example/' })).rejects.toThrow('HTTPS root')
  await expect(render({ ...machine, routes: [route, route] })).rejects.toThrow('Duplicate SSH route ID')
  await expect(render({ ...machine, routes: [{ ...route, id: 'x" onclick="x' }] })).rejects.toThrow()
  await render(machine)
  const html = await readFile(join(output, 'index.html'), 'utf8')
  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8')) as { htmlSha256: string; policy: string }
  expect(html).toContain('First &lt;node&gt;')
  expect(html).toContain('data-standard-command="ssh test@host.example"')
  expect(html).toContain('data-mac-command="ssh -o &quot;UserKnownHostsFile=~/.ssh/example.known_hosts ~/.ssh/known_hosts&quot; -o HostKeyAlias=fixture test@host.example"')
  expect(html).toContain(route.fingerprint)
  expect(manifest.htmlSha256).toBe(createHash('sha256').update(html).digest('hex'))
  const script = /<script>([\s\S]+)<\/script>/u.exec(html)![1]!
  expect(manifest.policy).toContain("script-src 'sha256-" + createHash('sha256').update(script).digest('base64') + "'")
  await expect(render(machine)).rejects.toThrow('EEXIST')
})
