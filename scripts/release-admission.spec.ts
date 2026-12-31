import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import {
  approvedPair, installedRelease, releaseApproval, registerInstallation,
  requireMigrationDirectory, requireMigrationWorkspace, requireStagingAccount, requireSwitchPermit,
} from '../gateway/src/release-admission.ts'
import { coharnessPackageSchema } from '../gateway/src/coharness-release.ts'
import { readMigrationSources, verifiedSourceProof } from './verify-release-migrations.ts'

const inputs = readMigrationSources(resolve(import.meta.dirname, '..'))
const proof = verifiedSourceProof(inputs)
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'admission-'))
  const authority = join(dir, 'authority')
  const host = { organizationId: 'aa', nodeId: 'bb', database: 'control', content: null }
  function release(version: string, fallback?: ReturnType<typeof coharnessPackageSchema.parse>) {
    const tag = 'coharness-v' + version
    const releaseId = `${tag}-${process.platform}-${process.arch}-aaaaaaaaaaaa`
    const root = join(dir, 'releases', releaseId)
    const home = join(authority, releaseId)
    mkdirSync(home, { recursive: true })
    for (const [name, data] of inputs) {
      mkdirSync(dirname(join(root, name)), { recursive: true })
      writeFileSync(join(root, name), data)
    }
    mkdirSync(join(root, 'gateway/lib'))
    writeFileSync(join(root, 'gateway/lib/index.js'), 'export {}\n')
    const pkg = coharnessPackageSchema.parse({
      build: { version, tag, releaseId, commit: 'a'.repeat(40), repository: 'test/release', workflowRun: '1',
        platform: process.platform, arch: process.arch, runtimeSha256: hash(version), migrations: proof.migrations },
      archive: { file: releaseId + '.tar.gz', bytes: 42, sha256: hash(releaseId) },
    })
    const verifiedAt = new Date().toISOString()
    const rollback = fallback ? {
      releaseId: fallback.build.releaseId, version: fallback.build.version,
      source: { kind: 'commit', commit: fallback.build.commit }, archive: fallback.archive, verifiedAt, verificationSha256: hash('proof') } : null
    const accounts = { stage: 'separate-stage-user', register: userInfo().username }
    const approval = { version: 1, accounts, package: pkg, manifestSha256: hash('manifest'), inputsSha256: proof.inputsSha256, rollback, host }
    writeFileSync(join(home, 'approval.json'), JSON.stringify(approval))
    writeFileSync(join(root, 'coharness-release.json'), JSON.stringify(pkg.build))
    writeFileSync(join(root, 'coharness-compiler.json'), '{}')
    writeFileSync(join(root, 'coharness-installation.json'), JSON.stringify({ package: pkg, verifiedAt, rollback }))
    return { root, home, pkg, approval }
  }
  return { dir, authority, release }
}

it('keeps an unregistered copy ineligible, including after loss of the local receipt', ({ onTestFinished }) => {
  const { dir, authority, release } = fixture()
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const b = release('0.2.0')
  expect(() => installedRelease(b.root, authority)).toThrow()
  const approved = releaseApproval(b.root, authority)
  registerInstallation(b.root, approved)
  expect(installedRelease(b.root, authority).policy.package).toEqual(b.pkg)
  expect(() => { registerInstallation(b.root, approved) }).toThrow()
  expect(() => releaseApproval(b.root, join(dir, 'releases'))).toThrow(/outside/u)
  unlinkSync(join(b.root, 'coharness-installation.json'))
  expect(() => installedRelease(b.root, authority)).toThrow()
})

it('binds rollback to the rehearsed directory and detects changed SQL or a swapped installation', ({ onTestFinished }) => {
  const { dir, authority, release } = fixture()
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const b = release('0.2.0')
  const a = release('0.3.0', b.pkg)
  for (const item of [a, b]) registerInstallation(item.root, releaseApproval(item.root, authority))
  expect(approvedPair(a.root, authority)).toBe(b.root)
  expect(() => approvedPair(b.root, authority)).toThrow(/rollback/u)
  const sql = join(b.root, 'gateway/deploy/postgres/migrations/175_download_controls.sql')
  const original = readFileSync(sql)
  writeFileSync(sql, original.subarray(0, -1))
  expect(() => approvedPair(a.root, authority)).toThrow(/175_download_controls/u)
  writeFileSync(sql, original)
  renameSync(b.root, b.root + '.original')
  const clone = release('0.2.0')
  expect(() => installedRelease(clone.root, authority)).toThrow(/registration/u)
})

it('refuses standalone migration writers even after removal of all in-tree receipts and stamps', ({ onTestFinished }) => {
  const { dir, release } = fixture()
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const b = release('0.2.0')
  for (const name of ['release', 'installation', 'compiler']) unlinkSync(join(b.root, `coharness-${name}.json`))
  expect(() => { requireMigrationWorkspace(b.root) }).toThrow(/cannot apply/u)
  expect(() => { requireMigrationWorkspace(dir) }).not.toThrow()
})

it('refuses another migration tree and a missing, expired or stale maintenance permit', ({ onTestFinished }) => {
  const { dir, authority, release } = fixture()
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const b = release('0.2.0')
  const a = release('0.3.0', b.pkg)
  const approved = releaseApproval(a.root, authority)
  const migrations = 'gateway/deploy/postgres/migrations'
  expect(() => { requireMigrationDirectory(a.root, join(a.root, migrations)) }).not.toThrow()
  expect(() => { requireMigrationDirectory(a.root, join(b.root, migrations)) }).toThrow(/directory/u)
  const permit = (expiresAt: string) => {
    writeFileSync(join(a.home, 'switch.json'), JSON.stringify({
      approvalSha256: approved.approvalSha256, maintenanceEpoch: '204', expiresAt,
    }))
  }
  expect(() => { requireSwitchPermit(approved, '204') }).toThrow()
  permit('2000-01-01T00:00:00Z')
  expect(() => { requireSwitchPermit(approved, '204') }).toThrow(/authorization/u)
  permit('9999-12-31T23:59:59Z')
  expect(() => { requireSwitchPermit(approved, '205') }).toThrow(/authorization/u)
  expect(() => { requireSwitchPermit(approved, '204') }).not.toThrow()
})

it('separates package scripts from approval and registration privileges', ({ onTestFinished }) => {
  const { dir, authority, release } = fixture()
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const b = release('0.2.0')
  const policy = join(b.home, 'approval.json')
  const current = userInfo().username
  expect(() => { requireStagingAccount(releaseApproval(b.root, authority)) }).toThrow(/account/u)
  writeFileSync(policy, JSON.stringify({ ...b.approval, accounts: { stage: current, register: current } }))
  expect(() => releaseApproval(b.root, authority)).toThrow(/separate/u)
  writeFileSync(policy, JSON.stringify({ ...b.approval, accounts: { stage: current, register: 'trusted-approver' } }))
  const staging = releaseApproval(b.root, authority)
  expect(() => { registerInstallation(b.root, staging) }).toThrow(/account/u)
  if (process.platform !== 'win32') expect(() => { requireStagingAccount(staging) }).toThrow(/writable/u)
  expect(() => installedRelease(b.root, authority)).toThrow()
})
