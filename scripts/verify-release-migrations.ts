/** Check local SQL inputs or the exact Git objects selected by CI and pre-push, without loading candidate code. */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import {
  declarations, directories, migrationInput, readReleaseInputs, rebuild, verifyReleaseMigrations,
} from '../gateway/src/release-migrations.ts'

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u

/** @param path - repository-relative change, including deleted paths.
 * @returns whether the PR needs the release migration check.
 */
export function affectsReleaseMigrations(path: string): boolean {
  return migrationInput(path) || [
    'scripts/build-production.ts', 'scripts/build-production.spec.ts', 'scripts/build-artifacts.ts',
    'scripts/coharness-release.ts', 'scripts/coharness-release.spec.ts', 'scripts/release-compiler.ts',
    'scripts/release-admission.ts', 'scripts/release-admission.spec.ts', '.github/workflows/coharness-release.yml',
    'gateway/src/release-schema-check.ts', 'gateway/deploy/macos/release-control.sh', 'gateway/src/release-admission.ts',
    'gateway/src/postgres/database.ts', 'gateway/src/node-content-migrations.ts', 'gateway/deploy/verify-installed.sh',
    'gateway/deploy/harness-gateway.service', 'gateway/deploy/harness-gateway-config.service', 'gateway/deploy/windows/node-agent-task.ps1',
    '.gitattributes', '.github/workflows/ci.yml', 'gateway/src/release-migrations.ts', 'gateway/src/postgres/migration-160.ts',
    'gateway/deploy/harness-node-agent.service', 'gateway/deploy/macos/node-agent.plist', 'gateway/tests/macos-release-control.spec.ts',
    'gateway/tests/peer-governance-rebuild-validation.spec.ts', 'scripts/verify-release-migrations.ts',
    'scripts/release-migrations.spec.ts', 'scripts/run-gates.ts', 'scripts/gate-workflow-wiring.spec.ts',
    'scripts/pr-preflight.ts', 'scripts/pr-preflight.spec.ts', 'package.json', 'lefthook.yml', 'tsconfig.host.json',
  ].includes(path)
}

/** @param input - four fields per Git pre-push update, including deletions.
 * @returns distinct outgoing object ids. Deletions have no source tree.
 */
export function pushedCommits(input: string): string[] {
  const tips = new Set<string>()
  for (const line of input.replace(/\r?\n$/u, '').split(/\r?\n/u)) {
    const fields = line.split(' ')
    const [local, oid, remote, previous] = fields
    if (fields.length !== 4 || !local || !remote || !oid || !previous || !objectId.test(oid)
      || !objectId.test(previous) || previous.length !== oid.length || (local === '(delete)') !== /^0+$/u.test(oid)) {
      throw new Error('Expected Git pre-push updates on stdin')
    }
    if (local !== '(delete)') tips.add(oid)
  }
  return [...tips]
}

function committedFiles(root: string, ref: string): Map<string, Buffer> {
  if (ref !== 'HEAD' && !objectId.test(ref)) throw new Error('Expected HEAD or a full Git object id')
  const git = (args: string[], input?: string) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, input, maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000, windowsHide: true,
  })
  const tree = git(['ls-tree', '-rz', '--full-tree', `${ref}^{commit}`, '--', ...declarations, ...directories])
  const entries = tree.toString().split('\0').slice(0, -1).map((line) => {
    const match = /^100644 blob ([a-f0-9]+)\t(.+)$/u.exec(line)
    if (!match?.[1] || !match[2]) throw new Error(`Expected regular migration input at ${line}`)
    return { oid: match[1], path: match[2] }
  })
  if (!entries.length) throw new Error(`No migration inputs in ${ref}`)
  // The byte count, not a delimiter within SQL, separates adjacent batch results.
  const data = git(['cat-file', '--batch'], entries.map(entry => entry.oid + '\n').join(''))
  let cursor = 0
  const files = new Map<string, Buffer>()
  for (const { oid, path } of entries) {
    const end = data.indexOf(10, cursor)
    const [id, kind, size] = data.toString('ascii', cursor, end).split(' ')
    const next = end + 1 + Number(size)
    if (end < 0 || id !== oid || kind !== 'blob' || !Number.isSafeInteger(next) || next <= end || data[next] !== 10 || files.has(path)) {
      throw new Error(`Invalid Git blob for ${path}`)
    }
    files.set(path, data.subarray(end + 1, next))
    cursor = next + 1
  }
  if (cursor !== data.length) throw new Error('Unexpected Git batch data')
  return files
}

/** @param root - source checkout.
 * @param ref - committed tip to read instead of local files.
 * @returns raw regular files for the two streams and their declarations.
 */
export function readMigrationSources(root: string, ref?: string): Map<string, Buffer> {
  return ref === undefined ? readReleaseInputs(root) : committedFiles(root, ref)
}

/** @param files - raw inputs of a single worktree or commit.
 * @param base - trusted PR base, which may predate the history file.
 * @returns the complete migration identity after matching the governance rebuild ceiling.
 */
export function verifiedSourceProof(files: ReadonlyMap<string, Buffer>, base?: ReadonlyMap<string, Buffer>) {
  const proof = verifyReleaseMigrations(files)
  const { versions } = proof
  if (base) {
    for (const dir of directories) {
      const previous = [...base.keys()].filter(path => path.startsWith(dir + '/')).sort()
      if (!previous.length) throw new Error(`Missing base migrations in ${dir}`)
      const current = [...files.keys()].filter(path => path.startsWith(dir + '/')).sort()
      for (const [index, path] of previous.entries()) {
        const bytes = files.get(path)
        if (path !== current[index] || !bytes || !base.get(path)?.equals(bytes)) throw new Error(`Changed PR base migration ${path}`)
      }
    }
  }
  const source = ts.createSourceFile(rebuild, files.get(rebuild)?.toString() ?? '', ts.ScriptTarget.Latest)
  const name = 'GOVERNANCE_REBUILD_SCHEMA_VERSION'
  const definitions = source.statements.filter(ts.isVariableStatement)
    .filter(statement => statement.declarationList.flags & ts.NodeFlags.Const
      && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === name)
  const value = definitions[0]?.initializer
  if (definitions.length !== 1 || !value || !ts.isNumericLiteral(value) || Number(value.text) !== versions.postgres) {
    throw new Error(`${rebuild} must export const ${name} = ${versions.postgres}`)
  }
  return proof
}

/** @param files - checkout or Git tree inputs.
 * @param base - approved prefix when checking a change.
 * @returns the two verified version numbers.
 */
export function verifyMigrationSources(files: ReadonlyMap<string, Buffer>, base?: ReadonlyMap<string, Buffer>) {
  return verifiedSourceProof(files, base).versions
}

function main() {
  const { values } = parseArgs({ options: { 'pre-push': { type: 'boolean' } } })
  const root = resolve(import.meta.dirname, '..')
  const refs = values['pre-push'] ? pushedCommits(readFileSync(0, 'utf8'))
    : [process.env.DSH_VERIFY_RELEASE_HEAD === '1' ? 'HEAD' : undefined]
  if (!refs.length) console.log('Deletion-only push, no outgoing trees')
  for (const ref of refs) {
    console.log(`Checking release migrations in ${ref ?? 'worktree'}`)
    const baseId = ref === 'HEAD' ? process.env.DSH_MIGRATION_BASE_REF : undefined
    if (baseId !== undefined && !objectId.test(baseId)) throw new Error('Expected the full PR base object id')
    const base = baseId === undefined ? undefined : committedFiles(root, baseId)
    const versions = verifyMigrationSources(readMigrationSources(root, ref), base)
    console.log(`Verified postgres 1–${versions.postgres}, node-content 1–${versions['node-content']}`)
    if (base) console.log(`Verified SQL prefixes against PR base ${baseId}`)
  }
}

if (import.meta.main) main()
