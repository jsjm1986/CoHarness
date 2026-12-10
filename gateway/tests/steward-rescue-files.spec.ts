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
  await expect(writeStewardRescueDeployment(config)).rejects.toThrow('must be private')
  await expect(stat(join(config.stateRoot, 'service'))).rejects.toMatchObject({ code: 'ENOENT' })
})
