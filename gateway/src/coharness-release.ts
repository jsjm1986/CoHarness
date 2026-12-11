/** Build identities and host verification records for CoHarness deployments. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

/** CoHarness product versions use a stable number or a numbered release candidate. */
export const productVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.[1-9]\d*)?$/u
const commitSha = z.string().regex(/^[0-9a-f]{40}$/u)
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u)
const releaseId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/u)
const timestamp = z.iso.datetime({ offset: true })
const packageFilename = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,239}$/u)
const repository = z.string().regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u)
const migrationSet = z.object({ latest: z.number().int().nonnegative(), sha256 })

/** Identity embedded in a platform archive by its tagged build. */
export const coharnessBuildSchema = z.object({
  version: z.string().regex(productVersionPattern),
  tag: z.string(),
  commit: commitSha,
  releaseId,
  platform: z.enum(['darwin', 'linux', 'win32']),
  arch: z.enum(['arm64', 'x64']),
  repository,
  workflowRun: z.string().regex(/^[1-9]\d*$/u),
  runtimeSha256: sha256,
  migrations: z.object({ governance: migrationSet, nodeContent: migrationSet }),
}).refine(build => build.tag === `coharness-v${build.version}`
  && build.releaseId === `${build.tag}-${build.platform}-${build.arch}-${build.commit.slice(0, 12)}`,
{ message: 'CoHarness build identifier does not match its version, target or commit' })

/** Archive information published alongside the package. */
export const coharnessArchiveSchema = z.object({
  file: packageFilename,
  sha256,
  bytes: z.number().int().positive(),
})

/** A release package and its archive digest as published by the build workflow. */
export const coharnessPackageSchema = z.object({
  build: coharnessBuildSchema,
  archive: coharnessArchiveSchema,
}).refine(value => value.archive.file === `${value.build.releaseId}.tar.gz`,
{ message: 'CoHarness archive name does not match its build' })

/** Verified fallback. A composed historical package names its exact base and overlay. */
export const coharnessRollbackSchema = z.object({
  releaseId,
  version: z.string().min(1).max(80),
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('commit'), commit: commitSha }),
    z.object({ kind: z.literal('overlay'), baseCommit: commitSha, overlaySha256: sha256 }),
  ]),
  archive: coharnessArchiveSchema,
  verifiedAt: timestamp,
  verificationSha256: sha256,
})

/** Installed archive verification and the approved fallback for this node. */
export const coharnessInstallationSchema = z.object({
  package: coharnessPackageSchema,
  verifiedAt: timestamp,
  rollback: coharnessRollbackSchema.nullable(),
}).refine(record => record.rollback === null || record.rollback.releaseId !== record.package.build.releaseId,
{ message: 'CoHarness installation and rollback must identify distinct releases' })

/** Release identity captured from the source directory of the running Gateway. */
export const coharnessReleaseSchema = z.object({
  releaseId: z.string().min(1).max(255),
  build: coharnessBuildSchema.nullable(),
  installation: coharnessInstallationSchema.nullable(),
})

/** Build stamp embedded in one platform package. */
export type CoHarnessBuild = z.infer<typeof coharnessBuildSchema>
/** Published platform archive. */
export type CoHarnessPackage = z.infer<typeof coharnessPackageSchema>
/** Verified local installation and optional fallback. */
export type CoHarnessInstallation = z.infer<typeof coharnessInstallationSchema>
/** Release information reported by the actual Gateway process. */
export type CoHarnessRelease = z.infer<typeof coharnessReleaseSchema>

/** Name of the build stamp inside the release archive. */
export const COHARNESS_BUILD_FILE = 'coharness-release.json'
/** Name of the archive verification record created on the target node. */
export const COHARNESS_INSTALLATION_FILE = 'coharness-installation.json'

function readJson(file: string): unknown {
  let text: string
  try { text = readFileSync(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return JSON.parse(text)
}

/**
 * Resolve the running release from the boot-time directory. Older releases may
 * report their directory ID alone. A supplied verification record must match
 * the embedded build and the actual target.
 * @param root - canonical release directory resolved at Gateway startup.
 * @param id - release ID derived from the resolved directory by the Gateway.
 * @returns the identity reported by the running process, or undefined in a source launch.
 */
export function readCoHarnessRelease(root: string | undefined, id: string | undefined): CoHarnessRelease | undefined {
  if (root === undefined || id === undefined) return undefined
  const rawBuild = readJson(join(root, COHARNESS_BUILD_FILE))
  const rawInstallation = readJson(join(root, COHARNESS_INSTALLATION_FILE))
  const build = rawBuild === undefined ? null : coharnessBuildSchema.parse(rawBuild)
  const installation = rawInstallation === undefined ? null : coharnessInstallationSchema.parse(rawInstallation)
  if (build !== null && (build.releaseId !== id || build.platform !== process.platform || build.arch !== process.arch)) {
    throw new Error('CoHarness build does not match the running release directory or platform')
  }
  if (installation !== null && (build === null || JSON.stringify(installation.package.build) !== JSON.stringify(build))) {
    throw new Error('CoHarness installation receipt does not match the running build')
  }
  return coharnessReleaseSchema.parse({ releaseId: id, build, installation })
}
