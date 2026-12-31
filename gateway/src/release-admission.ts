/**
 * Managed release admission. Approval and completion records live on the host outside the
 * mutable release tree. Only a trusted staging account may register an installation.
 */
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  COHARNESS_BUILD_FILE, COHARNESS_INSTALLATION_FILE, coharnessArchiveSchema, coharnessPackageSchema,
  coharnessRollbackSchema, readCoHarnessRelease,
} from './coharness-release.ts'
import { readReleaseInputs, verifyReleaseMigrations } from './release-migrations.ts'
import { runtimeTreeDigest } from './runtime-dependency-fingerprint.ts'

const digest = coharnessArchiveSchema.shape.sha256
const name = z.string().min(1)
const approvalSchema = z.strictObject({
  version: z.literal(1),
  accounts: z.strictObject({ stage: name, register: name }).refine(
    ({ stage, register }) => stage.toLowerCase() !== register.toLowerCase(), { message: 'Use separate host accounts' },
  ),
  package: coharnessPackageSchema,
  manifestSha256: digest,
  inputsSha256: digest,
  rollback: coharnessRollbackSchema.nullable(),
  host: z.strictObject({
    organizationId: name, nodeId: name, database: name,
    content: z.strictObject({ volumeId: name, clusterId: name, database: name, dataDirectory: name }).nullable(),
  }),
})

function ordinary(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path || stat.size > 64 * 1024 ** 2) {
    throw new Error(`Expected a regular release record: ${basename(path)}`)
  }
  return readFileSync(path)
}

function sha(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function within(root: string, child: string) {
  const path = relative(root, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

/** A missing stamp or receipt cannot turn an installed product into a source launch.
 * @param root - absolute release directory.
 * @returns whether this root has a managed name, metadata or an explicit host policy.
 */
export function managedRelease(root: string): boolean {
  return process.env.HGW_RELEASE_AUTHORITY !== undefined || /^coharness-v/iu.test(basename(root))
    || [COHARNESS_BUILD_FILE, COHARNESS_INSTALLATION_FILE, 'coharness-compiler.json'].some(file =>
      lstatSync(join(root, file), { throwIfNoEntry: false }) !== undefined)
}

/** @param root - canonical final directory, possibly still absent during preflight.
 * @param authority - host-owned policy directory outside the release parent.
 * @returns an independently supplied package, host and fallback binding.
 */
export function releaseApproval(root: string, authority: string | undefined) {
  if (!authority || !isAbsolute(authority) || !isAbsolute(root) || realpathSync(dirname(root)) !== dirname(root)
    || realpathSync(authority) !== authority || within(dirname(root), authority) || within(authority, dirname(root))) {
    throw new Error('Release authority must be an independent canonical directory outside the release tree')
  }
  const home = join(authority, basename(root))
  const bytes = ordinary(join(home, 'approval.json'))
  const raw: unknown = JSON.parse(bytes.toString('utf8'))
  const policy = approvalSchema.parse(raw)
  const { build } = policy.package
  if (!isDeepStrictEqual(raw, policy) || build.releaseId !== basename(root) || build.platform !== process.platform
    || build.arch !== process.arch || policy.rollback?.releaseId === build.releaseId || policy.rollback?.source.kind === 'overlay') {
    throw new Error('Release approval does not identify this package, host or rollback')
  }
  return { home, policy, approvalSha256: sha(bytes) }
}

type Approval = ReturnType<typeof releaseApproval>

/**
 * Reject a staging identity with local write access to the approval store.
 * Host ACLs remain authoritative, especially on Windows where access() does not check the ACL.
 * @param approved - separately provisioned identities and policy directory.
 */
export function requireStagingAccount(approved: Approval): void {
  if (userInfo().username !== approved.policy.accounts.stage) throw new Error('Invalid staging account')
  if (process.platform === 'win32') return
  for (const path of [dirname(approved.home), approved.home, join(approved.home, 'approval.json')]) {
    try { accessSync(path, constants.W_OK) }
    catch (error) {
      if (['EACCES', 'EROFS', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
      throw error
    }
    throw new Error('Staging requires a non-writable host approval store')
  }
}

function registration(root: string, approved: Approval) {
  const dir = lstatSync(root, { bigint: true })
  if (!dir.isDirectory() || realpathSync(root) !== root) throw new Error('Expected a direct installation directory')
  const proof = verifyReleaseMigrations(readReleaseInputs(root))
  const record = readCoHarnessRelease(root, basename(root))
  const { policy } = approved
  if (!record?.installation || !isDeepStrictEqual(record.installation.package, policy.package)
    || !isDeepStrictEqual(record.installation.rollback, policy.rollback) || proof.inputsSha256 !== policy.inputsSha256
    || !isDeepStrictEqual(proof.migrations, policy.package.build.migrations)) {
    throw new Error('Installed release has no matching approval, receipt or migration evidence')
  }
  return {
    version: 1, root, device: String(dir.dev), inode: String(dir.ino), approvalSha256: approved.approvalSha256,
    receipt: sha(ordinary(join(root, COHARNESS_INSTALLATION_FILE))),
    stamp: sha(ordinary(join(root, COHARNESS_BUILD_FILE))),
    compiler: sha(ordinary(join(root, 'coharness-compiler.json'))),
    gateway: runtimeTreeDigest(join(root, 'gateway/lib')),
  }
}

/** Publish completion only after all installations and checks. A partial write cannot pass the exact readback.
 * @param root - verified final installation.
 * @param approved - previously checked host policy.
 */
export function registerInstallation(root: string, approved: Approval): void {
  if (userInfo().username !== approved.policy.accounts.register) throw new Error('Invalid registration account')
  const result = registration(root, approved)
  writeFileSync(join(approved.home, 'installed.json'), JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o640 })
}

/** @param root - direct installed directory.
 * @param authority - independently provisioned release policy directory.
 * @returns an approved installation with unchanged identity and SQL.
 */
export function installedRelease(root: string, authority: string | undefined) {
  const approved = releaseApproval(root, authority)
  const actual = registration(root, approved)
  const completed: unknown = JSON.parse(ordinary(join(approved.home, 'installed.json')).toString('utf8'))
  if (!isDeepStrictEqual(completed, actual)) throw new Error('Installed release differs from its external registration')
  return approved
}

/** @param root - registered candidate.
 * @param authority - host policy root for both installations.
 * @returns the only registered rollback directory permitted for this candidate.
 */
export function approvedPair(root: string, authority: string | undefined): string {
  const { policy } = installedRelease(root, authority)
  const rollback = policy.rollback
  if (!rollback) throw new Error('Candidate has no approved rollback')
  const fallback = join(dirname(root), rollback.releaseId)
  const prior = installedRelease(fallback, authority).policy
  const { build } = prior.package
  if (rollback.source.kind !== 'commit' || build.commit !== rollback.source.commit || build.version !== rollback.version
    || !isDeepStrictEqual(prior.package.archive, rollback.archive) || !isDeepStrictEqual(prior.host, policy.host)
    || !isDeepStrictEqual(policy.package.build.migrations, build.migrations)) {
    throw new Error('Rollback release differs from the rehearsed package or host')
  }
  return fallback
}

/** Block direct migration writers in a product fixed at its approved schema.
 * @param root - release root containing the actual program.
 */
export function requireMigrationWorkspace(root: string): void {
  if (managedRelease(root)) throw new Error('An approved fixed-schema installation cannot apply migrations')
}

/** Constrain a manual cutover to one externally authorized maintenance epoch.
 * @param approved - candidate whose archive and rehearsal were approved.
 * @param epoch - observed maintenance epoch of the selected organization.
 */
export function requireSwitchPermit(approved: Approval, epoch: string): void {
  const grant = z.strictObject({
    approvalSha256: digest, maintenanceEpoch: name, expiresAt: z.iso.datetime({ offset: true }),
  }).parse(JSON.parse(ordinary(join(approved.home, 'switch.json')).toString('utf8')))
  if (grant.approvalSha256 !== approved.approvalSha256 || grant.maintenanceEpoch !== epoch || Date.parse(grant.expiresAt) <= Date.now()) {
    throw new Error('Missing current release maintenance authorization')
  }
}

/** @param root - approved installation root.
 * @param directory - migration path actually selected by the deployment tools.
 */
export function requireMigrationDirectory(root: string, directory: string): void {
  const expected = join(root, 'gateway/deploy/postgres/migrations')
  if (directory !== expected || realpathSync(directory) !== expected) throw new Error('Managed migration directory differs from the verified release')
}
