/** Release data shared by source and Git checks. SQL identities always use the original bytes. */
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const migrationHistory = 'gateway/deploy/migration-history.json'
export const requiredReleaseFiles = 'gateway/deploy/required-release-files.txt'
export const migrationDomains = ['node-content', 'postgres'] as const
export const rebuild = 'gateway/src/peer-governance-rebuild-manifest.ts'
export const declarations = [requiredReleaseFiles, migrationHistory, rebuild]
export const directories = migrationDomains.map(migrationDirectory)
type Domain = typeof migrationDomains[number]
type Identity = [domain: Domain, version: number, name: string, sha256: string]

// Independent checkpoints from the accepted node distribution and the applied governance ledger.
// Append a checkpoint after review. Replacing a checkpoint would allow rewriting a released prefix.
const approved = {
  'node-content': [[20, '239fcf4279f07b3698a2e98794af6168d5a320284b36b8f628d1f1651d1d1ea3']],
  postgres: [
    [176, '845e21d6e1b275005891594db3cd041e235126c9ea3d792cd55c875aaac16e61'],
    [177, '23e668f62a4f34b9e40ceaaff55d4b7b277762c4b3b0d0c8de15984b77133e64'],
  ],
} as const

/**
 * @param path - normalized member name relative to the release root.
 * @returns whether this member belongs to a protected declaration or migration directory.
 */
export function migrationInput(path: string): boolean {
  return declarations.includes(path) || directories.some(dir => path === dir || path.startsWith(dir + '/'))
}

/** Enumerate only ordinary inputs. Every directory entry is significant, even when ignored by Git.
 * @param root - trusted root of the checkout or extracted archive.
 * @returns original bytes including the release declarations and rebuild ceiling.
 */
export function readReleaseInputs(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  const parents = new Set<string>()
  function read(path: string) {
    const full = join(root, path)
    const stat = lstatSync(full)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw new Error(`Expected a regular file at ${path}`)
    const fd = openSync(full, 'r')
    try {
      const current = fstatSync(fd)
      if (current.dev !== stat.dev || current.ino !== stat.ino || !current.isFile()) throw new Error(`Replaced input ${path}`)
      const bytes = readFileSync(fd)
      const after = lstatSync(full)
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeMs !== stat.ctimeMs || bytes.length !== stat.size) {
        throw new Error(`Input changed while reading ${path}`)
      }
      files.set(path, bytes)
    } finally { closeSync(fd) }
  }
  for (const path of [...declarations, ...directories]) {
    const isDir = directories.includes(path)
    let parent = root
    for (const segment of (isDir ? path : path.slice(0, path.lastIndexOf('/'))).split('/')) {
      parent = join(parent, segment)
      if (parents.has(parent)) continue
      if (!lstatSync(parent).isDirectory()) throw new Error(`Expected a regular directory at ${parent}`)
      parents.add(parent)
    }
    if (isDir) {
      for (const name of readdirSync(parent)) read(`${path}/${name}`)
    } else read(path)
  }
  return files
}

/** @param domain - SQL stream.
 * @returns repository-relative directory, with no trailing slash.
 */
export function migrationDirectory(domain: Domain): string {
  return `gateway/deploy/${domain}/migrations`
}

function decode(files: ReadonlyMap<string, Uint8Array>, path: string): string {
  const bytes = files.get(path)
  if (!bytes) throw new Error(`Missing ${path}`)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (cause) {
    throw new Error(`Invalid UTF-8 in ${path}`, { cause })
  }
  if (!text.trim() || text.includes('\0')) throw new Error(`Empty or binary file ${path}`)
  return text
}

function checkReleaseList(text: string, expected: string[]): void {
  const paths = text.replace(/\r?\n$/u, '').split(/\r?\n/u)
  const seen = new Set<string>()
  for (const path of paths) {
    if (path.split('/').some(part => !/^[\w@+-][\w.@+-]*$/u.test(part) || part.endsWith('.')) || seen.has(path.toLowerCase())) {
      throw new Error(`Invalid or duplicate release path ${JSON.stringify(path)}`)
    }
    seen.add(path.toLowerCase())
  }
  const sql = paths.filter(path => /\.sql$/iu.test(path) || /\/migrations(?:\/|$)/iu.test(path))
  const start = paths.indexOf(sql[0] ?? '')
  for (const [index, path] of expected.entries()) {
    if (paths[start + index] !== path) throw new Error(`Missing or misplaced release entry ${path}`)
  }
  if (sql.length > expected.length) throw new Error(`Unexpected release entry ${sql[expected.length]}`)
}

/**
 * Require both complete SQL streams, reviewed identities and one ordered section in the release list.
 * @param files - all regular files from both migration directories and the two declarations, keyed by repository path.
 * @returns both verified versions, the existing build-stamp digests and an identity including declarations.
 */
export function verifyReleaseMigrations(files: ReadonlyMap<string, Uint8Array>) {
  const counts = { 'node-content': 0, postgres: 0 }
  function inputDigest(path: string) {
    const bytes = files.get(path)
    if (!bytes) throw new Error(`Missing ${path}`)
    return createHash('sha256').update(bytes).digest('hex')
  }
  const paths: string[] = []
  const identities: Identity[] = []
  for (const domain of migrationDomains) {
    const prefix = migrationDirectory(domain) + '/'
    const sql = [...files.keys()].filter(path => path.startsWith(prefix)).sort()
    if (!sql.length) throw new Error(`${domain} migration directory is empty`)
    const checkpoints = approved[domain]
    for (const [index, path] of sql.entries()) {
      const version = index + 1
      const name = path.slice(prefix.length)
      if (!/^\d{3}_[a-z0-9_]+\.sql$/u.test(name) || Number(name.slice(0, 3)) !== version) {
        throw new Error(`Invalid migration sequence at ${path}, expected ${version}`)
      }
      decode(files, path)
      const sha = inputDigest(path)
      identities.push([domain, version, name, sha])
      paths.push(path)
    }
    counts[domain] = sql.length
    if (sql.length !== checkpoints.at(-1)![0]) throw new Error(`Unapproved ${domain} migration count ${sql.length}`)
  }

  checkReleaseList(decode(files, requiredReleaseFiles), paths)
  let history: unknown
  try {
    history = JSON.parse(decode(files, migrationHistory))
  } catch (cause) {
    throw new Error(`Invalid ${migrationHistory}`, { cause })
  }
  if (!Array.isArray(history) || history.length !== identities.length) throw new Error(`Wrong length in ${migrationHistory}`)
  for (const [index, identity] of identities.entries()) {
    if (!isDeepStrictEqual(history[index], identity)) throw new Error(`${migrationHistory} disagrees with ${paths[index]}`)
  }
  for (const domain of migrationDomains) {
    for (const [through, digest] of approved[domain]) {
      const hash = createHash('sha256')
      for (const [owner, version, name, sha] of identities) {
        if (owner === domain && version <= through) hash.update(`${version}\t${name}\t${sha}\n`)
      }
      if (hash.digest('hex') !== digest) throw new Error(`Changed approved ${domain} history through ${through}`)
    }
  }
  function stamp(domain: Domain) {
    const hash = createHash('sha256')
    for (const [owner, , name, sha] of identities) {
      if (owner === domain) hash.update(JSON.stringify([name, sha]) + '\n')
    }
    return { latest: counts[domain], sha256: hash.digest('hex') }
  }
  const input = createHash('sha256')
  for (const path of [...files.keys()].sort()) {
    input.update(JSON.stringify([path, inputDigest(path)]) + '\n')
  }
  return {
    versions: counts,
    migrations: { governance: stamp('postgres'), nodeContent: stamp('node-content') },
    inputsSha256: input.digest('hex'),
  }
}
