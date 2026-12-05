/** Exercise the legacy baseline command without allowing registry writes or builds. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { create as createTar } from 'tar'
import { expect, it, onTestFinished } from 'vitest'

const script = fileURLToPath(new URL('./publish-npm-baseline.ts', import.meta.url))
const tsx = import.meta.resolve('tsx/esm')
const version = '1.2.3'
const registry = 'https://registry.example.invalid'
const output = 'local-baselines'

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-npm-baseline-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-q')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }))
  git('add', 'package.json')
  git('-c', 'user.name=Release fixture', '-c', 'user.email=release@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-qm', 'stable baseline')
  const commit = git('rev-parse', 'HEAD')

  mkdirSync(join(root, 'package'))
  const name = '@deepseek-ai/dsh'
  const distTag = `dev-${version}`
  writeFileSync(join(root, 'package/package.json'), JSON.stringify({ name, version }))
  const tarball = 'package.tgz'
  await createTar({ cwd: root, file: join(root, tarball), gzip: true }, ['package/package.json'])
  const bytes = readFileSync(join(root, tarball))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({
    schemaVersion: 1, commit, version, distTag, registry, packages: [{ name, tarball, sha256, integrity, origin: 'harness' }],
  }))

  const calls = join(root, 'child-calls.jsonl')
  const preload = join(root, 'read-only-registry.cjs')
  writeFileSync(preload, `
const child = require('node:child_process')
const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const spawn = child.spawnSync
child.spawnSync = (command, args, options) => {
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([command, ...args]) + '\\n')
  if (command === 'git' || command === 'tar') return spawn(command, args, options)
  if (command !== 'npm' || !args.includes(${JSON.stringify(`--registry=${registry}`)})) {
    throw new Error('Unexpected child command: ' + command)
  }
  let stdout
  if (args[0] === 'ping') stdout = 'PONG'
  else if (args[0] === 'view' && args[1] === ${JSON.stringify(`${name}@${version}`)}) stdout = ${JSON.stringify(JSON.stringify(integrity))}
  else if (args[0] === 'dist-tag' && args[1] === 'ls' && args[2] === ${JSON.stringify(name)}) {
    stdout = ${JSON.stringify(`${distTag}: ${version}\nlatest: ${version}\n`)}
  } else throw new Error('Unexpected npm operation: ' + args.slice(0, 2).join(' '))
  return { status: 0, stdout, stderr: '' }
}
syncBuiltinESMExports()
`)

  const run = async (signal: AbortSignal, ...args: string[]) => {
    const result = await execa(process.execPath, ['--require', preload, '--import', tsx, script, ...args], {
      cwd: root, cancelSignal: signal, reject: false,
    })
    expect(result.signal, result.stderr).toBeUndefined()
    return result
  }
  return { root, commit, manifest, calls, run }
}

it('refuses stable source and prepared bundle publication before launching a child process', async ({ signal }) => {
  const { root, manifest, calls, run } = await fixture()
  for (const args of [
    ['release', '--ref', 'HEAD', '--output-dir', output, '--registry', registry, '--yes'],
    ['publish', '--manifest', manifest, '--yes'],
  ]) {
    const result = await run(signal, ...args)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(`${args[0]} is retired`)
    expect(result.stderr).toContain('Release (dsh) or Release (vendor) workflow with candidate CI evidence')
  }
  expect(existsSync(calls)).toBe(false)
  expect(existsSync(join(root, output))).toBe(false)
})

it('plans local packing from stable source before asking for confirmation', async ({ signal }) => {
  const { root, commit, calls, run } = await fixture()
  const result = await run(signal, 'pack', '--output-dir', output, '--registry', registry)
  expect(result.stdout).toContain('planned pack')
  expect(result.stdout).toContain(commit)
  expect(result.stdout).toContain(`dev-${version}`)
  expect(result.exitCode).toBe(1)
  expect(result.stderr).toContain('pack requires an interactive terminal or --yes')
  expect(readFileSync(calls, 'utf8')).not.toContain('"npm"')
  expect(existsSync(join(root, output))).toBe(false)
})

it('verifies archived stable artifacts and registry tags through read-only operations', async ({ signal }) => {
  const { manifest, calls, run } = await fixture()
  const result = await run(signal, 'verify', '--manifest', manifest)
  expect(result.exitCode, result.stderr).toBe(0)
  expect(result.stdout).toContain(`verified @deepseek-ai/dsh@latest at ${version}`)
  const npmCalls = readFileSync(calls, 'utf8').split('\n').filter(line => line.startsWith('["npm",'))
  expect(npmCalls).toEqual([
    JSON.stringify(['npm', 'ping', `--registry=${registry}`]),
    JSON.stringify(['npm', 'view', `@deepseek-ai/dsh@${version}`, 'dist.integrity', '--json', `--registry=${registry}`]),
    ...[0, 1].map(() => JSON.stringify(['npm', 'dist-tag', 'ls', '@deepseek-ai/dsh', `--registry=${registry}`])),
  ])
})
