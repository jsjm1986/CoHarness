/** The published archive authenticates the compiler inventory used by the staging tool. */
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join, posix } from 'node:path'
import { createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import { list, type Parser } from 'tar'
import { z } from 'zod'
import { COHARNESS_BUILD_FILE, COHARNESS_INSTALLATION_FILE, coharnessArchiveSchema, coharnessBuildSchema, type CoHarnessBuild } from '../gateway/src/coharness-release.ts'
import { directories, declarations, migrationInput, readReleaseInputs, requiredReleaseFiles } from '../gateway/src/release-migrations.ts'
import { verifiedSourceProof } from './verify-release-migrations.ts'
import { assertCompleteCompilerOutputs } from './build-artifacts.ts'

/** Reserved root member written only while creating a platform archive. */
export const COMPILER_EVIDENCE_FILE = 'coharness-compiler.json'

function repositoryPath(path: string): boolean {
  return path.length <= 4096 && !/[\\:*?"<>|\0\uFFFD]/u.test(path)
    && !path.split('/').some(part => !part || /[. ]$/u.test(part)
      || /^(?:\.git|node_modules|\.env)$/iu.test(part) || /^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))
}

const relativePath = z.string().refine(repositoryPath)
const member = z.strictObject({
  path: relativePath, bytes: z.number().int().nonnegative(), executable: z.boolean(), sha256: coharnessArchiveSchema.shape.sha256,
})
const evidence = z.strictObject({
  version: z.literal(2),
  build: coharnessBuildSchema,
  tracked: z.array(relativePath).min(1),
  roots: z.array(relativePath).min(1),
  expected: z.array(z.strictObject({ directory: relativePath, files: z.array(relativePath) })).min(1),
  inputs: z.array(member).min(1),
  files: z.array(member).min(1),
})

function ordinaryFile(root: string, name: string) {
  const path = join(root, name)
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7000) !== 0 || realpathSync(path) !== path) {
    throw new Error(`CoHarness compiler evidence requires a regular release file: ${name}`)
  }
  return { path: name, bytes: stat.size, executable: process.platform !== 'win32' && (stat.mode & 0o111) !== 0,
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }
}

const emptyDigest = createHash('sha256').digest('hex')

function inputPath(name: string): boolean {
  return /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|tsconfig(?:\..+)?\.json)$/u.test(basename(name))
    || migrationInput(name)
}

function inputs(root: string, tracked: ReadonlySet<string>) {
  if (!tracked.has('tsconfig.json') || !tracked.has('gateway/deploy/required-release-files.txt')) {
    throw new Error('CoHarness compiler evidence lacks tracked configuration inputs')
  }
  return [...tracked].filter(inputPath).sort().map(name => ordinaryFile(root, name))
}

/** Capture checked compiler output and adjacent bundles before the archive is sealed.
 * @param root - canonical directory of the tagged build or the unpacked package.
 * @param build - identity of this platform build.
 * @param tracked - exact checkout index membership, preserved in the archive for installed checks.
 * @returns a deterministic inventory independent of absolute paths and local Git state.
 */
export function compilerEvidence(root: string, build: CoHarnessBuild, tracked: ReadonlySet<string>): z.infer<typeof evidence> {
  const { roots, emitted, inventory } = assertCompleteCompilerOutputs(root, tracked)
  const expected = [...emitted].map(([directory, paths]) => ({ directory, files: [...paths].sort() }))
  expected.sort((a, b) => a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0)
  return { version: 2, build, tracked: [...tracked].sort(), inputs: inputs(root, tracked), roots, expected,
    files: [...inventory].sort().map(name => ordinaryFile(root, name)) }
}

/** Bind each use of an already checked archive to the same compressed bytes.
 * @param archive - platform archive checked against the trusted record.
 * @param sha256 - published digest of the archive.
 * @param parser - strict listing or extraction stream.
 * @returns decompressed byte count after successful verification.
 */
export async function readVerifiedTar(archive: string, sha256: string, parser: Parser): Promise<number> {
  const hash = createHash('sha256')
  const input = createReadStream(archive)
  const unzip = createGunzip()
  let inflated = 0
  input.on('data', (data) => { hash.update(data) })
  unzip.on('data', (data: Buffer) => {
    inflated += data.length
    if (inflated > 4 * 1024 ** 3) unzip.destroy(new Error('CoHarness archive exceeds the expanded size limit'))
  })
  await pipeline(input, unzip, parser)
  if (hash.digest('hex') !== sha256) throw new Error('CoHarness archive changed during verification')
  return inflated
}

function key(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

function checkedPath(path: string, paths: Map<string, string>, parents: Set<string>, leaves: Set<string>): boolean {
  const name = key(path)
  if (!repositoryPath(path) || leaves.has(name) || parents.has(name)) return false
  const parts = path.split('/')
  let part = ''
  for (const component of parts) {
    part = part ? part + '/' + component : component
    const id = key(part)
    if (leaves.has(id) || (paths.has(id) && paths.get(id) !== part)) return false
    paths.set(id, part)
    if (id !== name) parents.add(id)
  }
  leaves.add(name)
  return true
}

function linkTarget(name: string, link: string): string {
  if (!link || link.includes('\\') || posix.isAbsolute(link)) return ''
  const target = posix.join(posix.dirname(name), link)
  if (!repositoryPath(target) || migrationInput(target)
    || [...directories, ...declarations].some(path => path.startsWith(target + '/'))) return ''
  return target
}

/** Parse the actual compressed members before extraction or execution of any package code.
 * @param archive - platform archive.
 * @param sha256 - digest from the approved index.
 * @param build - identity expected by the caller, independent of the embedded stamp.
 * @returns archive identities and repeatable checks for extracted and installed files.
 */
export async function archiveCompilerEvidence(archive: string, sha256: string, build: CoHarnessBuild) {
  const members = new Map<string, string>()
  const protectedBytes = new Map<string, Buffer>()
  const paths = new Map<string, string>()
  const leaves = new Set<string>()
  const parents = new Set<string>()
  const dirs = new Set<string>()
  const links = new Map<string, string>()
  const reserved = [COHARNESS_BUILD_FILE, COMPILER_EVIDENCE_FILE, COHARNESS_INSTALLATION_FILE]
  let problem: string | undefined
  const framing = { bytes: 1024, eof: false }
  let captured = 0
  const parser = list({
    strict: true,
    onReadEntry(entry) {
      if (problem) return
      const directory = entry.type === 'Directory'
      const name = directory ? entry.path.replace(/\/$/u, '') : entry.path
      const id = key(name)
      const canonical = [...directories, ...declarations, ...reserved].find(value => id === key(value) || id.startsWith(key(value) + '/'))
      framing.bytes += 512 + Math.ceil(entry.size / 512) * 512
      if (paths.size >= 250_000 || entry.size > 1024 ** 3 || ((entry.mode ?? 0) & 0o7000) !== 0
        || (canonical && name !== canonical && !name.startsWith(canonical + '/'))
        || reserved.some(item => id.startsWith(key(item) + '/')) || name === COHARNESS_INSTALLATION_FILE
        || dirs.has(id) || !checkedPath(name, paths, parents, leaves)) {
        problem = `Invalid or duplicate CoHarness archive member: ${name}`
        return
      }
      if (directory) {
        if (entry.size || (migrationInput(name) && !directories.includes(name)) || reserved.includes(name)) {
          problem = `Invalid archive directory: ${name}`
        }
        leaves.delete(id)
        parents.add(id)
        dirs.add(id)
        return
      }
      const capture = migrationInput(name) || reserved.includes(name)
      if (entry.type === 'SymbolicLink' && !capture && !entry.size) {
        links.set(name, linkTarget(name, entry.linkpath ?? ''))
        return
      }
      if (entry.type !== 'File') {
        problem = `Expected a regular file at ${name}`
        return
      }
      if (capture) {
        captured += entry.size
        if (captured > 64 * 1024 ** 2 || (name !== COMPILER_EVIDENCE_FILE && entry.size > 4 * 1024 ** 2)) {
          problem = `Oversized release evidence at ${name}`
          return
        }
      }
      const hash = createHash('sha256')
      const chunks: Buffer[] = []
      entry.on('data', (data: Buffer) => {
        hash.update(data)
        if (capture) chunks.push(data)
      })
      entry.on('end', () => {
        members.set(name, hash.digest('hex'))
        if (capture) protectedBytes.set(name, Buffer.concat(chunks))
      })
    },
  })
  parser.on('meta', (text: string) => { framing.bytes += 512 + Math.ceil(Buffer.byteLength(text) / 512) * 512 })
  parser.on('ignoredEntry', () => { problem = 'Unsupported CoHarness archive member' })
  parser.on('eof', () => { framing.eof = true })
  const inflated = await readVerifiedTar(archive, sha256, parser)
  if (problem) throw new Error(problem)
  if (!framing.eof || inflated !== framing.bytes) throw new Error('Truncated or trailing CoHarness archive data')
  function metadata(name: string): unknown {
    const file = protectedBytes.get(name)
    if (!file) throw new Error(`Missing archive evidence ${name}`)
    protectedBytes.delete(name)
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file))
  }
  const raw = metadata(COMPILER_EVIDENCE_FILE)
  const source = evidence.parse(raw)
  if (!isDeepStrictEqual(raw, source) || !isDeepStrictEqual(metadata(COHARNESS_BUILD_FILE), build)
    || !isDeepStrictEqual(source.build, build)) throw new Error('CoHarness archive has a different build identity')
  const proof = verifiedSourceProof(protectedBytes)
  if (!isDeepStrictEqual(proof.migrations, build.migrations)) throw new Error('CoHarness archive migrations differ from build')
  const tracked = new Set(source.tracked)
  if (tracked.size !== source.tracked.length || reserved.some(name => tracked.has(name))) {
    throw new Error('CoHarness compiler evidence has duplicate or reserved source paths')
  }
  for (const [name, target] of links) {
    if (!tracked.has(name) || !(members.has(target) || parents.has(key(target)))) {
      throw new Error(`Unresolved CoHarness link ${name}`)
    }
  }
  for (const path of tracked) {
    if (!members.has(path) && !links.has(path)) throw new Error(`Missing tracked CoHarness archive member: ${path}`)
  }
  const expected = [...tracked].filter(name => inputPath(name)).sort()
  if (!isDeepStrictEqual(source.inputs.map(item => item.path), expected)
    || [...protectedBytes.keys()].some(path => !tracked.has(path))) throw new Error('Incomplete CoHarness input evidence')
  const manifest = protectedBytes.get(requiredReleaseFiles)
  if (!manifest) throw new Error('Missing release list')
  for (const name of manifest.toString('utf8').trimEnd().split(/\r?\n/u)) {
    if (!members.has(name) || members.get(name) === emptyDigest) throw new Error(`Missing or empty archive member: ${name}`)
  }
  for (const file of [...source.inputs, ...source.files]) {
    if (members.get(file.path) !== file.sha256) throw new Error(`CoHarness archive member differs from compiler evidence: ${file.path}`)
  }
  const stampDigest = members.get(COHARNESS_BUILD_FILE)
  const proofDigest = members.get(COMPILER_EVIDENCE_FILE)
  function verifyInputs(root: string, expectedBuild: CoHarnessBuild): void {
    if (!isDeepStrictEqual(source.build, expectedBuild) || ordinaryFile(root, COMPILER_EVIDENCE_FILE).sha256 !== proofDigest
      || ordinaryFile(root, COHARNESS_BUILD_FILE).sha256 !== stampDigest
      || verifiedSourceProof(readReleaseInputs(root)).inputsSha256 !== proof.inputsSha256
      || !isDeepStrictEqual(source.inputs, inputs(root, tracked))) {
      throw new Error('CoHarness compiler evidence does not match the installed build or configuration')
    }
  }
  return {
    inputsSha256: proof.inputsSha256,
    verifyInputs,
    verifyOutputs(root: string, expectedBuild: CoHarnessBuild): void {
      verifyInputs(root, expectedBuild)
      const actual = compilerEvidence(root, expectedBuild, tracked)
      if (!isDeepStrictEqual(raw, actual)) {
        throw new Error('CoHarness compiler evidence differs from the installed outputs or archive members')
      }
    },
  }
}
