/** Build, index and stage immutable CoHarness platform releases. */
import { spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, copyFileSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path'
import { finished, pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import { create as createTar, extract as extractTar } from 'tar'
import { z } from 'zod'
import {
  COHARNESS_BUILD_FILE, COHARNESS_INSTALLATION_FILE, coharnessArchiveSchema, coharnessBuildSchema, coharnessInstallationSchema,
  coharnessPackageSchema, readCoHarnessRelease, type CoHarnessBuild, type CoHarnessPackage,
} from '../gateway/src/coharness-release.ts'
import { approvedPair, installedRelease, registerInstallation, releaseApproval, requireStagingAccount } from '../gateway/src/release-admission.ts'
import { readReleaseRuntimeDigest, runtimeTreeDigest } from '../gateway/src/runtime-dependency-fingerprint.ts'
import { coharnessClientBuildEnvironment, readClientBuildRecord } from './client-build-environment.ts'
import { ensureGatewayRuntimePackages } from './gateway-runtime-packages.ts'
import { pnpmInvocation } from './pnpm-invocation.ts'
import { checkoutTrackedFiles } from './build-artifacts.ts'
import { productionMigrations, verifyProductionPayload } from './build-production.ts'
import { archiveCompilerEvidence, compilerEvidence, COMPILER_EVIDENCE_FILE, readVerifiedTar } from './release-compiler.ts'

const sourceRoot = resolve(import.meta.dirname, '..')
const releaseIndex = z.object({ packages: z.array(coharnessPackageSchema).min(1) })
const targets = ['darwin-arm64', 'linux-x64', 'win32-x64'] as const
const sha256 = coharnessArchiveSchema.shape.sha256
const rehearsalSchema = z.strictObject({
  candidateInputsSha256: sha256,
  fallbackInputsSha256: sha256,
  candidateId: z.string().min(1),
  fallbackId: z.string().min(1),
  organizationId: z.string().min(1),
  nodeId: z.string().min(1),
  reportSha256: sha256,
  rehearsedAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
  candidateSha256: sha256,
  fallbackSha256: sha256,
  fallbackGatewaySha256: sha256,
  fallbackRuntimeSha256: sha256,
  governanceLedger: z.literal('passed'),
  nodeContentLedger: z.enum(['passed', 'unconfigured']),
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

function installDependencies(cwd: string): void {
  // The source postinstall hook must never find or configure a checkout above the release.
  const ceiling = dirname(cwd)
  if (ceiling.includes(delimiter)) throw new Error('CoHarness installation path cannot delimit a Git search path')
  const allowed = new Set([
    'path', 'home', 'userprofile', 'appdata', 'localappdata', 'systemroot', 'windir', 'comspec', 'pathext',
    'temp', 'tmp', 'tmpdir', 'lang', 'lc_all', 'pnpm_home', 'xdg_cache_home', 'xdg_data_home', 'ci',
  ])
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toLowerCase())))
  env.GIT_CEILING_DIRECTORIES = ceiling
  const { command, args } = pnpmInvocation(['install', '--frozen-lockfile'])
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args[0]} exited with status ${String(result.status)}`)
}

/** Distribute tracked source and platform build output from the verified checkout. */
function payloadFiles(root: string, tracked: string[]): string[] {
  const manifests = tracked.filter(name => basename(name) === 'package.json')
  const generated = [
    COHARNESS_BUILD_FILE,
    COMPILER_EVIDENCE_FILE,
    'gateway/public/admin',
    'gateway/libexec',
    ...manifests.flatMap(name => ['lib', 'dist'].map(output => join(dirname(name), output))),
    'native/system/packages/entry/lib',
    join('native', 'system', 'packages', `${process.platform}-${process.arch}`, 'bin'),
  ]
  const files = new Set(tracked)
  function include(name: string) {
    const path = join(root, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) include(name + '/' + child)
    } else {
      if (!stat.isFile() && !files.has(name)) throw new Error(`Unexpected generated link: ${name}`)
      files.add(name)
    }
  }
  for (const path of generated) {
    if (existsSync(join(root, path))) include(path.replaceAll('\\', '/'))
  }
  return [...files].sort()
}

/**
 * Archive the tracked source and built product files, including Unicode paths.
 * @param root - checkout containing the completed release build.
 * @param path - destination gzip archive outside the checkout payload.
 * @param build - platform identity from the tagged checkout.
 * @returns when the complete archive has been written.
 */
export async function archiveReleasePayload(root: string, path: string, build: CoHarnessBuild): Promise<void> {
  root = realpathSync(root)
  const tracked = checkoutTrackedFiles(root)
  const proof = productionMigrations(root)
  if (!isDeepStrictEqual(build.migrations, proof.migrations)) throw new Error('Build migrations differ from source')
  if (tracked.has(COHARNESS_INSTALLATION_FILE)) throw new Error('Reserved CoHarness installation receipt')
  const metadata = [
    [COHARNESS_BUILD_FILE, build],
    [COMPILER_EVIDENCE_FILE, compilerEvidence(root, build, tracked)],
  ] as const
  const created: string[] = []
  const errors: unknown[] = []
  try {
    for (const [name, data] of metadata) {
      if (tracked.has(name)) throw new Error(`Reserved CoHarness release path: ${name}`)
      const file = join(root, name)
      const fd = openSync(file, 'wx')
      created.push(file)
      try { writeFileSync(fd, JSON.stringify(data) + '\n') }
      finally { closeSync(fd) }
    }
    const payload = payloadFiles(root, [...tracked])
    const stream = createWriteStream(path, { flags: 'wx', mode: 0o600 })
    await pipeline(createTar({ cwd: root, gzip: true, portable: true, strict: true, noDirRecurse: true }, payload), stream)
  } catch (error) {
    errors.push(error)
  } finally {
    for (const file of created) {
      try { rmSync(file) }
      catch (error) { errors.push(error) }
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'CoHarness packaging or metadata cleanup failed')
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256')
  const input = createReadStream(path)
  input.on('data', (chunk: string | Buffer) => { hash.update(chunk) })
  await finished(input)
  return hash.digest('hex')
}

function stamp(root: string, tag: string, repository: string, workflowRun: string): CoHarnessBuild {
  const commit = git(root, 'rev-parse', 'HEAD').trim()
  if (git(root, 'cat-file', '-t', `refs/tags/${tag}`).trim() !== 'tag'
    || git(root, 'rev-parse', `refs/tags/${tag}^{commit}`).trim() !== commit
    || git(root, 'status', '--porcelain', '--untracked-files=no').trim() !== '') {
    throw new Error('CoHarness packages require a clean checkout of the release tag')
  }
  const clientEnvironment = coharnessClientBuildEnvironment(root, { DSH_CLIENT_COMMIT_HASH: commit })
  readClientBuildRecord(root, clientEnvironment)
  const runtimeSha256 = readReleaseRuntimeDigest(root)
  return coharnessBuildSchema.parse({
    version: clientEnvironment.DSH_CLIENT_VERSION, tag, commit, repository, workflowRun, runtimeSha256,
    migrations: productionMigrations(root, 'HEAD').migrations,
    platform: process.platform, arch: process.arch,
    releaseId: `${tag}-${process.platform}-${process.arch}-${commit.slice(0, 12)}`,
  })
}

async function pack(tag: string, repository: string, workflowRun: string, output: string): Promise<void> {
  const root = sourceRoot
  const build = stamp(root, tag, repository, workflowRun)
  verifyProductionPayload(root)
  const outputDir = resolve(output)
  const archiveFile = `${build.releaseId}.tar.gz`
  const archivePath = join(outputDir, archiveFile)
  mkdirSync(outputDir, { recursive: true })
  if (lstatSync(archivePath, { throwIfNoEntry: false })) throw new Error('CoHarness archive already exists')
  await archiveReleasePayload(root, archivePath, build)
  const record = coharnessPackageSchema.parse({
    build, archive: { file: archiveFile, sha256: await fileDigest(archivePath), bytes: lstatSync(archivePath).size },
  })
  const evidence = await archiveCompilerEvidence(archivePath, record.archive.sha256, build)
  if (evidence.inputsSha256 !== productionMigrations(root, 'HEAD').inputsSha256) throw new Error('Archive differs from release commit')
  writeJson(join(outputDir, `${build.releaseId}.json`), record)
}

function verifySet(packages: CoHarnessPackage[], expected: Pick<CoHarnessBuild, 'tag' | 'commit' | 'repository' | 'workflowRun'>) {
  const names = packages.map(item => `${item.build.platform}-${item.build.arch}`).sort()
  if (!isDeepStrictEqual(names, [...targets].sort()) || packages.some(({ build }) =>
    build.tag !== expected.tag || build.commit !== expected.commit || build.repository !== expected.repository
    || build.workflowRun !== expected.workflowRun || !isDeepStrictEqual(build.migrations, packages[0]?.build.migrations))) {
    throw new Error('CoHarness release requires three platform packages with one build and migration history')
  }
}

async function assemble(directory: string, output: string, tag: string, commit: string, repository: string, workflowRun: string) {
  const root = resolve(directory)
  const expected = productionMigrations(sourceRoot)
  if (process.env.COHARNESS_INPUTS && process.env.COHARNESS_INPUTS !== expected.inputsSha256) throw new Error('Unexpected tagged inputs')
  const packages: CoHarnessPackage[] = []
  if (!isDeepStrictEqual(readdirSync(root).sort(), targets.map(target => 'coharness-' + target).sort())) {
    throw new Error('Expected exactly three separate platform artifact directories')
  }
  for (const target of targets) {
    const dir = join(root, 'coharness-' + target)
    if (!lstatSync(dir).isDirectory()) throw new Error('Expected direct platform artifact directory')
    const names = readdirSync(dir).sort()
    const record = names.find(name => name.endsWith('.json'))
    if (!record || !lstatSync(join(dir, record)).isFile()) throw new Error('Missing platform package record')
    const pkg = coharnessPackageSchema.parse(readJson(join(dir, record)))
    if (target !== `${pkg.build.platform}-${pkg.build.arch}`
      || !isDeepStrictEqual(names, [pkg.build.releaseId + '.json', pkg.archive.file].sort())
      || !isDeepStrictEqual(pkg.build.migrations, expected.migrations)) {
      throw new Error('Platform artifact members or migration history differ from the tagged build')
    }
    const archive = join(dir, pkg.archive.file)
    await verifyArchive(archive, pkg.archive)
    const evidence = await archiveCompilerEvidence(archive, pkg.archive.sha256, pkg.build)
    if (evidence.inputsSha256 !== expected.inputsSha256) throw new Error('Packaged inputs differ from the tagged build')
    packages.push(pkg)
  }
  verifySet(packages, { tag, commit, repository, workflowRun })
  writeJson(resolve(output), { packages })
}

async function verifyArchive(path: string, archive: CoHarnessPackage['archive']): Promise<void> {
  const stat = lstatSync(path)
  if (basename(path) !== archive.file || !stat.isFile() || stat.nlink !== 1 || archive.bytes > 2 * 1024 ** 3
    || stat.size !== archive.bytes || await fileDigest(path) !== archive.sha256) {
    throw new Error(`CoHarness archive does not match the published manifest: ${archive.file}`)
  }
}

const authority = process.env.HGW_RELEASE_AUTHORITY
type Approval = ReturnType<typeof releaseApproval>

function platformPackage(manifest: string, archive: string, ci: boolean) {
  const bytes = readFileSync(manifest)
  const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const index = releaseIndex.parse(raw)
  if (!isDeepStrictEqual(raw, index)) throw new Error('Unexpected release manifest fields')
  const [pkg, duplicate] = index.packages.filter(item => item.archive.file === basename(archive))
  if (!pkg || duplicate || pkg.build.platform !== process.platform || pkg.build.arch !== process.arch) {
    throw new Error('Expected exactly one package for this platform and archive')
  }
  if (ci) {
    if (index.packages.length !== 1 || pkg.build.commit !== process.env.COHARNESS_COMMIT
      || pkg.build.tag !== process.env.COHARNESS_TAG || pkg.build.repository !== process.env.GITHUB_REPOSITORY
      || pkg.build.workflowRun !== process.env.GITHUB_RUN_ID) throw new Error('Invalid CI package origin')
  } else verifySet(index.packages, pkg.build)
  return { pkg, manifestSha256: createHash('sha256').update(bytes).digest('hex') }
}

async function verifiedPackage(archive: string, pkg: CoHarnessPackage, inputsSha256: string | undefined) {
  await verifyArchive(archive, pkg.archive)
  const evidence = await archiveCompilerEvidence(archive, pkg.archive.sha256, pkg.build)
  if (evidence.inputsSha256 !== inputsSha256) throw new Error('Unapproved release migration inputs')
  return evidence
}

function approvedFiles(approval: Approval, manifest: string, archive: string) {
  const { home, policy } = approval
  if (resolve(manifest) !== join(home, 'release-manifest.json') || resolve(archive) !== join(home, policy.package.archive.file)
    || realpathSync(manifest) !== resolve(manifest) || realpathSync(archive) !== resolve(archive)) {
    throw new Error('Use the approved external manifest and immutable archive')
  }
  const { pkg, manifestSha256 } = platformPackage(manifest, archive, false)
  if (manifestSha256 !== policy.manifestSha256 || !isDeepStrictEqual(pkg, policy.package)) throw new Error('Unapproved release manifest')
}

function verifyPayload(root: string, pkg: CoHarnessPackage, evidence: Awaited<ReturnType<typeof archiveCompilerEvidence>>) {
  evidence.verifyOutputs(root, pkg.build)
  verifyProductionPayload(root)
  if (readReleaseRuntimeDigest(root) !== pkg.build.runtimeSha256) throw new Error('CoHarness Runtime does not match the published build')
}

async function verifyInstalled(root: string) {
  const approval = installedRelease(root, authority)
  const { home, policy } = approval
  const archive = join(home, policy.package.archive.file)
  approvedFiles(approval, join(home, 'release-manifest.json'), archive)
  verifyPayload(root, policy.package, await verifiedPackage(archive, policy.package, policy.inputsSha256))
  return approval
}

async function verifyRollback(root: string, approval: Approval) {
  const { policy, home } = approval
  const record = policy.rollback
  if (!record || record.source.kind !== 'commit') throw new Error('Missing approved rollback package')
  const fallback = join(dirname(root), record.releaseId)
  const prior = await verifyInstalled(fallback)
  const pkg = prior.policy.package
  if (record.version !== pkg.build.version || record.source.commit !== pkg.build.commit
    || !isDeepStrictEqual(record.archive, pkg.archive) || !isDeepStrictEqual(policy.host, prior.policy.host)
    || !isDeepStrictEqual(policy.package.build.migrations, pkg.build.migrations)) {
    throw new Error('Unapproved rollback build or host')
  }
  const bytes = readFileSync(join(home, 'rehearsal.json'))
  const evidence = rehearsalSchema.parse(JSON.parse(bytes.toString('utf8')))
  if (createHash('sha256').update(bytes).digest('hex') !== record.verificationSha256
    || await fileDigest(join(home, 'rehearsal.log')) !== evidence.reportSha256
    || evidence.candidateId !== basename(root) || evidence.fallbackId !== record.releaseId
    || evidence.organizationId !== policy.host.organizationId || evidence.nodeId !== policy.host.nodeId
    || evidence.nodeContentLedger !== (policy.host.content ? 'passed' : 'unconfigured')
    || Date.parse(evidence.rehearsedAt) > Date.parse(record.verifiedAt) || Date.parse(record.verifiedAt) > Date.now()
    || Date.parse(evidence.expiresAt) <= Date.now() || policy.package.archive.sha256 !== evidence.candidateSha256
    || record.archive.sha256 !== evidence.fallbackSha256 || policy.inputsSha256 !== evidence.candidateInputsSha256
    || prior.policy.inputsSha256 !== evidence.fallbackInputsSha256
    || runtimeTreeDigest(join(fallback, 'gateway/lib')) !== evidence.fallbackGatewaySha256
    || readReleaseRuntimeDigest(fallback) !== evidence.fallbackRuntimeSha256) {
    throw new Error('Rollback rehearsal does not match the candidate, standby or target')
  }
  return fallback
}

async function stage(manifest: string, archiveFile: string, releases: string, ci: boolean) {
  const archive = resolve(archiveFile)
  const directory = realpathSync(resolve(releases))
  if (ci && (authority !== undefined || process.env.GITHUB_ACTIONS !== 'true' || !process.env.RUNNER_TEMP
    || directory !== realpathSync(join(process.env.RUNNER_TEMP, 'coharness-stage')))) throw new Error('Expected an isolated CI stage')
  const { pkg } = platformPackage(manifest, archive, ci)
  const root = join(directory, pkg.build.releaseId)
  if (relative(directory, root) !== pkg.build.releaseId) throw new Error('Invalid release directory')
  const approval = ci ? undefined : releaseApproval(root, authority)
  if (approval) {
    requireStagingAccount(approval)
    approvedFiles(approval, manifest, archive)
    if (!isDeepStrictEqual(pkg, approval.policy.package) || existsSync(join(approval.home, 'installed.json'))) {
      throw new Error('Unexpected or already registered package')
    }
    if (approval.policy.rollback) await verifyRollback(root, approval)
  }
  await verifyArchive(archive, pkg.archive)
  const temp = mkdtempSync(join(directory, '.coharness-'))
  const temporary = lstatSync(temp, { bigint: true })
  const snapshot = join(temp, pkg.archive.file)
  function removeSnapshot() {
    const current = lstatSync(temp, { bigint: true })
    if (!current.isDirectory() || current.dev !== temporary.dev || current.ino !== temporary.ino) {
      throw new Error('Temporary staging directory changed')
    }
    rmSync(temp, { recursive: true, force: true })
  }
  try {
    copyFileSync(archive, snapshot, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    const evidence = await verifiedPackage(snapshot, pkg, approval?.policy.inputsSha256 ?? process.env.COHARNESS_INPUTS)
    mkdirSync(root, { mode: 0o700 })
    const initial = lstatSync(root, { bigint: true })
    function unchanged() {
      const now = lstatSync(root, { bigint: true })
      if (!now.isDirectory() || initial.dev !== now.dev || initial.ino !== now.ino || realpathSync(root) !== root) {
        throw new Error('Staging directory was replaced')
      }
    }
    function verifyPending() {
      unchanged()
      const installed = readCoHarnessRelease(root, pkg.build.releaseId)
      if (!isDeepStrictEqual(installed?.build, pkg.build) || installed?.installation != null) {
        throw new Error('Unexpected build or premature receipt')
      }
      evidence.verifyInputs(root, pkg.build)
    }
    try {
      await readVerifiedTar(snapshot, pkg.archive.sha256, extractTar({ cwd: root, strict: true }))
      verifyPending()
      installDependencies(root)
      verifyPending()
      installDependencies(join(root, 'gateway'))
      verifyPending()
      ensureGatewayRuntimePackages(root)
      verifyPayload(root, pkg, evidence)
      if (approval) {
        if (approval.policy.rollback) await verifyRollback(root, approval)
        verifyPending()
        if (!isDeepStrictEqual(approval, releaseApproval(root, authority))) throw new Error('Release approval changed')
        const receipt = coharnessInstallationSchema.parse({
          package: pkg, verifiedAt: new Date().toISOString(), rollback: approval.policy.rollback,
        })
        writeJson(join(root, COHARNESS_INSTALLATION_FILE), receipt)
      }
    } catch (error) {
      try {
        unchanged()
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Staging failed and the candidate could not be removed')
      }
      throw error
    }
  } catch (error) {
    try {
      removeSnapshot()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Staging and snapshot cleanup failed')
    }
    throw error
  }
  removeSnapshot()
  console.log(JSON.stringify({ directory: root, release: pkg.build.releaseId, sha256: pkg.archive.sha256, ci }))
}

async function register(root: string) {
  const approval = releaseApproval(root, authority)
  const { home, policy } = approval
  const archive = join(home, policy.package.archive.file)
  approvedFiles(approval, join(home, 'release-manifest.json'), archive)
  const initial = lstatSync(root, { bigint: true })
  if (!initial.isDirectory() || realpathSync(root) !== root) throw new Error('Expected a direct installation directory')
  const evidence = await verifiedPackage(archive, policy.package, policy.inputsSha256)
  if (policy.rollback) await verifyRollback(root, approval)
  verifyPayload(root, policy.package, evidence)
  const current = lstatSync(root, { bigint: true })
  if (current.dev !== initial.dev || current.ino !== initial.ino || !isDeepStrictEqual(approval, releaseApproval(root, authority))) {
    throw new Error('Installation or registration policy changed')
  }
  registerInstallation(root, approval)
  installedRelease(root, authority)
}

async function main([command, ...args]: string[]): Promise<void> {
  const [first, second, third, fourth, fifth, sixth] = args
  if (command === 'pack' && args.length === 4 && first && second && third && fourth) {
    await pack(first, second, third, fourth)
  } else if (command === 'assemble' && args.length === 6 && first && second && third && fourth && fifth && sixth) {
    await assemble(first, second, third, fourth, fifth, sixth)
  } else if ((command === 'stage' || command === 'stage-ci') && args.length === 3 && first && second && third) {
    await stage(first, second, third, command === 'stage-ci')
  } else if (command === 'register' && args.length === 1 && first) {
    await register(resolve(first))
  } else if (command === 'verify' && args.length === 1 && first) {
    await verifyInstalled(resolve(first))
  } else if (command === 'pair' && args.length === 1 && first) {
    const root = resolve(first)
    const approval = await verifyInstalled(root)
    const fallback = await verifyRollback(root, approval)
    if (approvedPair(root, authority) !== fallback) throw new Error('Approved rollback directory changed')
    console.log(fallback)
  } else if (command === 'guard' && args.length === 1 && first) {
    const root = resolve(first)
    const approved = installedRelease(root, authority)
    verifyProductionPayload(root)
    if (readReleaseRuntimeDigest(root) !== approved.policy.package.build.runtimeSha256) throw new Error('Unapproved runtime')
  } else if (command === 'status' && args.length === 1 && first) {
    const root = realpathSync(resolve(first))
    console.log(JSON.stringify(readCoHarnessRelease(root, basename(root)), null, 2))
  } else {
    throw new Error('Usage: coharness-release pack <tag> <repository> <run-id> <output> | assemble <package-directory> <manifest> <tag> <commit> <repository> <run-id> | stage|stage-ci <manifest> <archive> <releases> | register|verify|guard|pair <release-directory> | status <release-directory>')
  }
}

if (import.meta.main) await main(process.argv.slice(2))
