/** Build and verify every repository-owned production payload. */

import { execFileSync, spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { pnpmInvocation } from './pnpm-invocation.ts'
import { ensureGatewayRuntimePackages, gatewayRuntimePackageLinksValid } from './gateway-runtime-packages.ts'
import { verifyReleaseRuntimeDigest, writeReleaseRuntimeDigest } from '../gateway/src/runtime-dependency-fingerprint.ts'
import { assertCompleteCompilerOutputs, checkoutTrackedFiles } from './build-artifacts.ts'
import { declarations, directories, requiredReleaseFiles } from '../gateway/src/release-migrations.ts'
import { readMigrationSources, verifiedSourceProof } from './verify-release-migrations.ts'

/** Compare a release checkout, including ignored entries, with the exact source to be packaged.
 * @param root - canonical checkout or installed payload root.
 * @param ref - committed input for a tagged build. Omit for local work or verified extractions.
 * @returns validated SQL and declaration digests.
 */
export function productionMigrations(root: string, ref?: string) {
  const proof = verifiedSourceProof(readMigrationSources(root))
  if (ref !== undefined) {
    checkoutTrackedFiles(root)
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    if (process.env.COHARNESS_COMMIT && process.env.COHARNESS_COMMIT !== head) throw new Error('Unexpected release commit')
    if (process.env.COHARNESS_INPUTS && process.env.COHARNESS_INPUTS !== proof.inputsSha256) throw new Error('Unexpected release inputs')
    const diff = execFileSync('git', ['diff', '--cached', '--name-only', '-z', ref, '--', ...directories, ...declarations], {
      cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    })
    if (diff.length) throw new Error('Migration index differs from the release commit')
    if (proof.inputsSha256 !== verifiedSourceProof(readMigrationSources(root, ref)).inputsSha256) {
      throw new Error('Migration files differ from the release commit')
    }
  }
  return proof
}

interface BuildStep {
  label: string
  cwd: string
  args: string[]
}

const linuxExecutables = ['gateway/libexec/hgw-btrfs-witness', 'gateway/libexec/hgw-runtime-supervisor']
function run(step: BuildStep): void {
  console.log(`build-production: ${step.label}`)
  const invocation = pnpmInvocation(step.args)
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: step.cwd,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`build-production: ${step.label} failed with exit code ${String(result.status)}`)
  }
}

function requireFile(path: string, failures: string[]): void {
  if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size === 0) failures.push(path)
}

function requireAsset(directory: string, suffix: string, failures: string[]): void {
  if (!existsSync(directory) || !readdirSync(directory).some(file => file.endsWith(suffix))) {
    failures.push(`${directory}/*${suffix}`)
  }
}

/** Verify migration inputs, platform payloads and local Gateway links without running a build.
 * @param root - absolute directory of the built checkout or installed release.
 * @param stage - a fresh build must supply every input before it can record the fingerprint.
 */
function verifyArtifacts(root: string, stage: 'before-stamp' | 'complete'): void {
  const failures: string[] = []
  const inputs = readMigrationSources(root)
  verifiedSourceProof(inputs)
  const list = inputs.get(requiredReleaseFiles)
  if (!list) throw new Error('Missing production release list')
  const paths = list.toString('utf8').replace(/\r?\n$/u, '').split(/\r?\n/u)
  if (!paths.includes('gateway/lib/local-runtime-supervisor.js') || paths.some(path =>
    !/^[A-Za-z0-9_-][A-Za-z0-9_./-]*$/u.test(path) || path.split('/').some(segment => segment === '..' || segment === '.' || segment === ''))) {
    throw new Error('build-production: invalid Gateway release manifest')
  }
  for (const path of paths) {
    if (stage === 'before-stamp' && path === 'gateway/lib/runtime-dependencies.json') continue
    requireFile(resolve(root, path), failures)
  }
  if (process.platform === 'linux') {
    for (const executable of linuxExecutables) {
      const path = resolve(root, executable)
      requireFile(path, failures)
      if (!failures.includes(path)) accessSync(path, constants.X_OK)
    }
  }
  if (!gatewayRuntimePackageLinksValid(root)) {
    failures.push(resolve(root, 'gateway/node_modules/@deepseek-ai'))
  }
  requireAsset(resolve(root, 'apps/web/dist/assets'), '.js', failures)
  requireAsset(resolve(root, 'apps/web/dist/assets'), '.css', failures)
  requireAsset(resolve(root, 'gateway/public/admin/assets'), '.js', failures)
  requireAsset(resolve(root, 'gateway/public/admin/assets'), '.css', failures)
  if (failures.length > 0) {
    throw new Error(`build-production: missing or empty production payloads:\n${failures.join('\n')}`)
  }
}

/** @param root - installed platform payload. Compiler evidence must be verified by the archive reader. */
export function verifyProductionPayload(root: string): void {
  verifyArtifacts(root, 'complete')
  verifyReleaseRuntimeDigest(root)
}

/** Record the Runtime built for this platform before checking the complete release manifest.
 * @param root - checkout with verified compiler outputs and unchanged migration inputs.
 */
export function finalizeProductionBuild(root: string): void {
  verifyArtifacts(root, 'before-stamp')
  writeReleaseRuntimeDigest(root)
  verifyProductionPayload(root)
}

function build(root: string): void {
  const steps: BuildStep[] = [
    { label: 'Harness libraries and Web', cwd: root, args: ['run', 'build', '--force-emit'] },
    {
      label: 'directory guard plugin',
      cwd: resolve(root, 'plugins/dsh-directory-guard'),
      args: ['run', 'build'],
    },
    {
      label: 'model governance plugin',
      cwd: resolve(root, 'plugins/dsh-model-governance'),
      args: ['run', 'build'],
    },
    {
      label: 'steward tools plugin',
      cwd: resolve(root, 'plugins/dsh-steward-tools'),
      args: ['run', 'build'],
    },
    { label: 'Gateway artifact', cwd: resolve(root, 'gateway'), args: ['run', 'build'] },
    ...(process.platform === 'linux' ? [{
      label: 'Linux Btrfs witness',
      cwd: resolve(root, 'gateway'),
      args: ['run', 'build:btrfs-witness'],
    }, {
      label: 'Linux project Runtime supervisor',
      cwd: resolve(root, 'gateway'),
      args: ['run', 'build:runtime-supervisor'],
    }] : []),
    { label: 'Gateway typecheck', cwd: resolve(root, 'gateway'), args: ['run', 'typecheck'] },
    { label: 'Gateway built document authority', cwd: resolve(root, 'gateway'), args: ['run', 'test:built-document-authority'] },
    { label: 'Gateway built document maintenance', cwd: resolve(root, 'gateway'), args: ['run', 'test:built-document-maintenance'] },
    { label: 'Admin UI', cwd: resolve(root, 'gateway/admin-ui'), args: ['run', 'build'] },
  ]
  for (const step of steps) {
    if (step.label === 'Gateway artifact') ensureGatewayRuntimePackages(root)
    run(step)
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  const verifyOnly = process.argv.includes('--verify-only')
  const ref = process.env.COHARNESS_TAG === undefined ? undefined : 'HEAD'
  const original = productionMigrations(root, ref)
  if (!verifyOnly) build(root)
  assertCompleteCompilerOutputs(root, checkoutTrackedFiles(root))
  if (productionMigrations(root, ref).inputsSha256 !== original.inputsSha256) {
    throw new Error('Migration inputs changed during production verification')
  }
  if (verifyOnly) verifyProductionPayload(root)
  else finalizeProductionBuild(root)
  console.log('build-production: verified Harness, Web, Gateway, Admin UI, and plugin payloads')
}
