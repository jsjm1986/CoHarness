/** Build, index and stage immutable CoHarness platform releases. */
import { spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { create as createTar, extract as extractTar } from 'tar'
import { z } from 'zod'
import {
  COHARNESS_BUILD_FILE, COHARNESS_INSTALLATION_FILE, coharnessArchiveSchema, coharnessBuildSchema, coharnessInstallationSchema,
  coharnessPackageSchema, coharnessRollbackSchema, readCoHarnessRelease, type CoHarnessBuild, type CoHarnessPackage,
} from '../gateway/src/coharness-release.ts'
import { readReleaseRuntimeDigest, runtimeTreeDigest } from '../gateway/src/runtime-dependency-fingerprint.ts'
import { coharnessClientBuildEnvironment, readClientBuildRecord } from './client-build-environment.ts'
import { ensureGatewayRuntimePackages } from './gateway-runtime-packages.ts'
import { pnpmInvocation } from './pnpm-invocation.ts'

const sourceRoot = resolve(import.meta.dirname, '..')
const releaseIndex = z.object({ packages: z.array(coharnessPackageSchema).min(1) })
const targets = ['darwin-arm64', 'linux-x64', 'win32-x64'] as const
const sha256 = coharnessArchiveSchema.shape.sha256
const rehearsalSchema = z.object({
  candidateSha256: sha256,
  fallbackSha256: sha256,
  fallbackGatewaySha256: sha256,
  fallbackRuntimeSha256: sha256,
  governanceLedger: z.literal('passed'),
  nodeContentLedger: z.literal('passed'),
  historicSession: z.literal('passed'),
  documentTask: z.literal('passed'),
})

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' })
}

function git(cwd: string, ...args: string[]): string {
  // The release tree has tens of thousands of tracked paths.
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
}

function run(cwd: string, command: string, args: string[]): void {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args[0]} exited with status ${String(result.status)}`)
}

function pnpm(cwd: string, ...args: string[]): void {
  const command = pnpmInvocation(args)
  run(cwd, command.command, command.args)
}

/** Distribute tracked source and platform build output from the verified checkout. */
function payloadFiles(root: string): string[] {
  const tracked = git(root, 'ls-files', '-z', '--cached').split('\0').filter(Boolean)
  const manifests = tracked.filter(name => basename(name) === 'package.json')
  const generated = [
    COHARNESS_BUILD_FILE,
    'gateway/public/admin',
    'gateway/libexec',
    ...manifests.flatMap(name => ['lib', 'dist'].map(output => join(dirname(name), output))),
    'native/system/packages/entry/lib',
    join('native', 'system', 'packages', `${process.platform}-${process.arch}`, 'bin'),
  ]
  return [...new Set([
    ...tracked.filter(name => existsSync(join(root, name)) || lstatSync(join(root, name), { throwIfNoEntry: false })?.isSymbolicLink()),
    ...generated.map(name => name.replaceAll('\\', '/')).filter(name => existsSync(join(root, name))),
  ])].sort()
}

/**
 * Archive the tracked source and built product files, including Unicode paths.
 * @param root - checkout containing the release build and its stamp.
 * @param path - destination gzip archive outside the checkout payload.
 * @returns when the complete archive has been written.
 */
export async function archiveReleasePayload(root: string, path: string): Promise<void> {
  await createTar({ cwd: root, file: path, gzip: true, portable: true, strict: true }, payloadFiles(root))
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256')
  const input = createReadStream(path)
  input.on('data', (chunk: string | Buffer) => { hash.update(chunk) })
  await finished(input)
  return hash.digest('hex')
}

function migrationSet(directory: string): { latest: number; sha256: string } {
  const versions = readdirSync(directory).flatMap((file) => {
    const match = /^(\d+)_.+\.sql$/u.exec(file)
    return match === null ? [] : [Number(match[1])]
  })
  if (versions.length === 0) throw new Error('CoHarness migration directory has no migrations')
  return { latest: Math.max(...versions), sha256: runtimeTreeDigest(directory) }
}

function stamp(root: string, tag: string, repository: string, workflowRun: string): CoHarnessBuild {
  const commit = git(root, 'rev-parse', 'HEAD').trim()
  if (git(root, 'rev-parse', `refs/tags/${tag}^{commit}`).trim() !== commit
    || git(root, 'status', '--porcelain', '--untracked-files=no').trim() !== '') {
    throw new Error('CoHarness packages require a clean checkout of the release tag')
  }
  const clientEnvironment = coharnessClientBuildEnvironment(root, { DSH_CLIENT_COMMIT_HASH: commit })
  readClientBuildRecord(root, clientEnvironment)
  const runtimeSha256 = readReleaseRuntimeDigest(root)
  return coharnessBuildSchema.parse({
    version: clientEnvironment.DSH_CLIENT_VERSION, tag, commit, repository, workflowRun, runtimeSha256,
    migrations: {
      governance: migrationSet(join(root, 'gateway', 'deploy', 'postgres', 'migrations')),
      nodeContent: migrationSet(join(root, 'gateway', 'deploy', 'node-content', 'migrations')),
    },
    platform: process.platform, arch: process.arch,
    releaseId: `${tag}-${process.platform}-${process.arch}-${commit.slice(0, 12)}`,
  })
}

async function pack(tag: string, repository: string, workflowRun: string, output: string): Promise<void> {
  const root = sourceRoot
  const build = stamp(root, tag, repository, workflowRun)
  const outputDir = resolve(output)
  const archiveFile = `${build.releaseId}.tar.gz`
  const archivePath = join(outputDir, archiveFile)
  mkdirSync(outputDir, { recursive: true })
  if (existsSync(archivePath)) throw new Error('CoHarness archive already exists')
  const stampFile = join(root, COHARNESS_BUILD_FILE)
  writeJson(stampFile, build)
  try {
    await archiveReleasePayload(root, archivePath)
    const record = coharnessPackageSchema.parse({
      build, archive: { file: archiveFile, sha256: await fileDigest(archivePath), bytes: lstatSync(archivePath).size },
    })
    writeJson(join(outputDir, `${build.releaseId}.json`), record)
  } finally {
    rmSync(stampFile)
  }
}

async function assemble(directory: string, output: string): Promise<void> {
  const root = resolve(directory)
  const packages = readdirSync(root).filter(name => name.endsWith('.json')).sort()
    .map(name => coharnessPackageSchema.parse(readJson(join(root, name))))
  const first = packages[0]?.build
  const targetNames = packages.map(item => `${item.build.platform}-${item.build.arch}`).sort()
  if (first === undefined || targetNames.join(',') !== [...targets].sort().join(',')
    || packages.some(({ build }) => build.tag !== first.tag || build.commit !== first.commit
      || build.repository !== first.repository || build.workflowRun !== first.workflowRun)) {
    throw new Error('CoHarness release requires all three platform packages from one tagged build')
  }
  for (const { archive } of packages) await verifyArchive(join(root, archive.file), archive)
  writeJson(resolve(output), { packages })
}

async function verifyArchive(path: string, archive: CoHarnessPackage['archive']): Promise<void> {
  const stat = lstatSync(path)
  if (basename(path) !== archive.file || !stat.isFile() || stat.size !== archive.bytes || await fileDigest(path) !== archive.sha256) {
    throw new Error(`CoHarness archive does not match the published manifest: ${archive.file}`)
  }
}

async function stage(manifest: string, archiveFile: string, releases: string, rollback: string[]): Promise<void> {
  const archive = resolve(archiveFile)
  const index = releaseIndex.parse(readJson(resolve(manifest)))
  const pkg = index.packages.find(item => item.archive.file === basename(archive))
  if (pkg === undefined || pkg.build.platform !== process.platform || pkg.build.arch !== process.arch) {
    throw new Error('CoHarness archive does not match this host and release manifest')
  }
  await verifyArchive(archive, pkg.archive)
  const directory = realpathSync(resolve(releases))
  const root = join(directory, pkg.build.releaseId)
  if (relative(directory, root) !== pkg.build.releaseId) throw new Error('Invalid release directory')
  const prior = rollback.length === 0 ? null : await verifyRollback(pkg, directory, rollback)
  const receipt = coharnessInstallationSchema.parse({ package: pkg, verifiedAt: new Date().toISOString(), rollback: prior })

  mkdirSync(root)
  try {
    await extractTar({ cwd: root, file: archive, strict: true })
    const installed = readCoHarnessRelease(root, pkg.build.releaseId)
    if (JSON.stringify(installed?.build) !== JSON.stringify(pkg.build) || installed?.installation != null) {
      throw new Error('CoHarness archive contains the wrong build stamp or an installation receipt')
    }
    pnpm(root, 'install', '--frozen-lockfile')
    pnpm(join(root, 'gateway'), 'install', '--frozen-lockfile')
    ensureGatewayRuntimePackages(root)
    pnpm(root, 'run', 'build:production', '--verify-only')
    writeJson(join(root, COHARNESS_INSTALLATION_FILE), receipt)
    console.log(JSON.stringify({ directory: root, release: pkg.build.releaseId, sha256: pkg.archive.sha256 }))
  } catch (error) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Staging failed and the candidate could not be removed') }
    throw error
  }
}

async function verifyRollback(candidate: CoHarnessPackage, directory: string, args: string[]) {
  const [recordFile, archiveFile, evidenceFile] = args
  if (args.length !== 3 || recordFile === undefined || archiveFile === undefined || evidenceFile === undefined) {
    throw new Error('Rollback requires a verification record, its complete archive, and the rehearsal evidence')
  }
  const record = coharnessRollbackSchema.parse(readJson(resolve(recordFile)))
  await verifyArchive(resolve(archiveFile), record.archive)
  const evidencePath = resolve(evidenceFile)
  const evidence = rehearsalSchema.parse(readJson(evidencePath))
  if (await fileDigest(evidencePath) !== record.verificationSha256
    || candidate.archive.sha256 !== evidence.candidateSha256 || record.archive.sha256 !== evidence.fallbackSha256) {
    throw new Error('Rollback rehearsal evidence does not match the candidate and fallback packages')
  }
  const fallback = join(directory, record.releaseId)
  if (realpathSync(fallback) !== fallback || !lstatSync(fallback).isDirectory()) {
    throw new Error('Rollback release must be an installed sibling directory')
  }
  if (runtimeTreeDigest(join(fallback, 'gateway', 'lib')) !== evidence.fallbackGatewaySha256
    || readReleaseRuntimeDigest(fallback) !== evidence.fallbackRuntimeSha256) {
    throw new Error('Installed fallback differs from the rehearsed payload')
  }
  const installed = readCoHarnessRelease(fallback, record.releaseId)?.installation
  if (installed != null && (installed.package.archive.sha256 !== record.archive.sha256
    || record.source.kind !== 'commit' || installed.package.build.commit !== record.source.commit)) {
    throw new Error('Rollback record does not match the staged release')
  }
  pnpm(fallback, 'run', 'build:production', '--verify-only')
  return record
}

async function main([command, ...args]: string[]): Promise<void> {
  const [first, second, third, fourth] = args
  if (command === 'pack' && args.length === 4 && first && second && third && fourth) {
    await pack(first, second, third, fourth)
  } else if (command === 'assemble' && args.length === 2 && first && second) {
    await assemble(first, second)
  } else if (command === 'stage' && (args.length === 3 || args.length === 6) && first && second && third) {
    await stage(first, second, third, args.slice(3))
  } else if (command === 'status' && args.length === 1 && first) {
    const root = realpathSync(resolve(first))
    console.log(JSON.stringify(readCoHarnessRelease(root, basename(root)), null, 2))
  } else {
    throw new Error('Usage: coharness-release pack <tag> <repository> <run-id> <output> | assemble <package-directory> <manifest> | stage <manifest> <archive> <releases> [<rollback-record> <rollback-archive> <evidence>] | status <release-directory>')
  }
}

if (import.meta.main) await main(process.argv.slice(2))
