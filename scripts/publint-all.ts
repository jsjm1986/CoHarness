/** Check the files selected by pnpm pack for the dsh release family. */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { publint, type Message, type PackFile } from 'publint'
import { formatMessage } from 'publint/utils'
import ts from 'typescript'
import { defaultParallelism } from './parallelism.ts'

const execFileAsync = promisify(execFile)
import { isBrowserBundleFormatFalsePositive } from './publint-browser-format.ts'
import { releaseFamily, type ReleaseMember } from './release/families.ts'
import { pnpmCommand } from './release/process.ts'

const CONCURRENCY_ENV = 'DSH_PUBLINT_CONCURRENCY'
const repositoryRoot = resolve(import.meta.dirname, '..')
const { values: options } = parseArgs({
  args: process.argv.slice(2),
  options: { 'packages-root': { type: 'string' } },
})
const packagesRoot = resolve(options['packages-root'] ?? repositoryRoot)

type PublintResult =
  | {
    path: string
    status: 'passed'
    messages: Message[]
    closureViolations: string[]
    manifest: Record<string, unknown>
  }
  | {
    path: string
    status: 'failed'
    messages: Message[]
    closureViolations: string[]
    manifest: Record<string, unknown>
    failure?: string
  }

function publintConcurrency(total: number): number {
  const raw = process.env[CONCURRENCY_ENV]
  if (raw !== undefined && raw !== '') {
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== raw) {
      throw new Error(`publint-all: ${CONCURRENCY_ENV} must be a positive integer, got ${JSON.stringify(raw)}.`)
    }
    return Math.min(total, parsed)
  }

  return Math.min(total, defaultParallelism())
}

function parsePackReport(output: string): ReadonlyMap<string, readonly string[]> {
  const report: unknown = JSON.parse(output)
  const records: unknown[] = Array.isArray(report) ? report : [report]
  const packed = new Map<string, readonly string[]>()
  for (const record of records) {
    if (record === null || typeof record !== 'object' || !('name' in record) || typeof record.name !== 'string'
      || !('files' in record) || !Array.isArray(record.files) || packed.has(record.name)) {
      throw new Error('pnpm pack returned an invalid or duplicate package')
    }
    const name = record.name
    const fileRecords: unknown[] = record.files
    const files = fileRecords.map((file) => {
      const path = file !== null && typeof file === 'object' && 'path' in file ? file.path : undefined
      if (typeof path !== 'string' || path === '.' || path === '..' || posix.isAbsolute(path)
        || /^[A-Za-z]:/u.test(path) || path.startsWith('../')
        || path.includes('\\') || posix.normalize(path) !== path) {
        throw new Error(`pnpm pack returned an invalid path for ${name}`)
      }
      return path
    })
    packed.set(name, files)
  }
  return packed
}

function publicationFiles(target: ReleaseMember, paths: readonly string[]): PackFile[] {
  const directory = resolve(packagesRoot, target.directory)
  return paths.map(path => ({
    name: `package/${path}`,
    // Licenses inherited from the workspace and generated ancillary entries
    // have no package-local bytes. Publint needs their presence only.
    data: /\.(?:[cm]?[jt]s|jsx|tsx|json)$/u.test(path) ? readFileSync(resolve(directory, path)) : '',
  }))
}

interface RelativeImport {
  commonJs: boolean
  specifier: string
  line: number
}

/** Return relative imports whose targets are absent from the publication view. */
function publicationClosureViolations(target: ReleaseMember, files: readonly PackFile[]): string[] {
  const published = new Set(files.map(file => file.name))
  const violations: string[] = []
  for (const file of files) {
    if (!/\.(?:js|mjs|cjs)$/.test(file.name)) continue
    const bytes = file.data instanceof ArrayBuffer ? new Uint8Array(file.data) : file.data
    const source = typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8')
    for (const imported of relativeImports(file.name, source)) {
      const resolved = imported.commonJs
        ? posix.join(posix.dirname(file.name), imported.specifier)
        : decodeURIComponent(new URL(imported.specifier, 'file:///' + file.name).pathname.slice(1))
      if (resolutionCandidates(resolved, imported.commonJs).some(candidate => published.has(candidate))) continue
      violations.push(
        `${target.directory}/${file.name.slice('package/'.length)}:${String(imported.line)}`
        + ` imports ${JSON.stringify(imported.specifier)}, but ${target.name}`
        + ` does not publish ${JSON.stringify(resolved.slice('package/'.length))}`,
      )
    }
  }
  return violations
}

/** Paths a relative JavaScript module request can resolve to in a published package. */
function resolutionCandidates(target: string, commonJs: boolean): string[] {
  if (!commonJs) return [target]
  const base = target.replace(/\/+$/, '')
  return [
    target,
    ...['.js', '.json', '.node', '/index.js', '/index.json', '/index.node'].map(suffix => base + suffix),
  ]
}

/** Extract relative static imports, re-exports, dynamic imports, and requires. */
function relativeImports(file: string, sourceText: string): RelativeImport[] {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const imports: RelativeImport[] = []
  const record = (node: ts.Node, literal: ts.Expression | undefined): void => {
    if (literal === undefined || !ts.isStringLiteralLike(literal) || !literal.text.startsWith('.')) return
    imports.push({
      commonJs: ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require',
      specifier: literal.text,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record(node, node.moduleSpecifier)
    } else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      record(node, node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return imports
}

function isWorkspaceSourceExport(message: Message, target: ReleaseMember): boolean {
  const exports = target.manifest.exports
  if (exports === null || typeof exports !== 'object' || Array.isArray(exports)) return false
  return message.code === 'EXPORTS_GLOB_NO_MATCHED_FILES'
    && message.path.length === 2 && message.path[0] === 'exports' && message.path[1] === './src/*'
    && (exports as Record<string, unknown>)['./src/*'] === './src/*'
}

async function runPublint(target: ReleaseMember, paths: readonly string[]): Promise<PublintResult> {
  try {
    const files = publicationFiles(target, paths)
    const closureViolations = publicationClosureViolations(target, files)
    const result = await publint({
      pkgDir: 'package',
      pack: { files },
    })
    const manifest = result.pkg as Record<string, unknown>
    const messages = result.messages.filter(message =>
      !isBrowserBundleFormatFalsePositive(message) && !isWorkspaceSourceExport(message, target))
    return messages.some(message => message.type === 'error') || closureViolations.length > 0
      ? { path: target.directory, status: 'failed', messages, closureViolations, manifest }
      : { path: target.directory, status: 'passed', messages, closureViolations, manifest }
  } catch (error: unknown) {
    return {
      path: target.directory,
      status: 'failed',
      messages: [],
      closureViolations: [],
      manifest: target.manifest,
      failure: error instanceof Error ? error.message : String(error),
    }
  }
}

async function runAll(
  targets: ReleaseMember[], concurrency: number, packed: ReadonlyMap<string, readonly string[]>,
): Promise<PublintResult[]> {
  let next = 0
  const results: Array<PublintResult | undefined> = []
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (;;) {
      const index = next
      next += 1
      const target = targets[index]
      if (target === undefined) return
      const paths = packed.get(target.name)
      if (paths === undefined) throw new Error(`publint-all: pnpm pack omitted ${target.directory}`)
      results[index] = await runPublint(target, paths)
    }
  }))

  return targets.map((target, index) => {
    const result = results[index]
    if (result === undefined) throw new Error(`publint-all: missing result for ${target.directory}.`)
    return result
  })
}

function printResult(result: PublintResult): void {
  console.log(`Running publint for ${result.path}...`)
  if ('failure' in result) console.error(result.failure)
  for (const message of result.messages) {
    console.log(formatMessage(message, result.manifest, { color: false }) ?? message.code)
  }
  for (const violation of result.closureViolations) console.error(violation)
  if (result.status === 'passed' && result.messages.length === 0 && result.closureViolations.length === 0) {
    console.log('All good!')
  }
}

const family = releaseFamily('dsh')
const packages = family.members(packagesRoot)
if (packages.length === 0) throw new Error('publint-all: no publishable packages')
const concurrency = publintConcurrency(packages.length)
console.log(`publint-all: linting ${packages.length} package(s) with ${concurrency} worker(s).`)

const [pnpm, ...prefix] = pnpmCommand()
// Recursive `--filter` pack selection depends on pnpm's glob semantics, which
// drop every selection on Windows and produce silently empty output; explicit
// per-member packing is platform-invariant. Each report arrives as one object
// rather than the recursive array; parsePackReport accepts both.
const packed = new Map<string, readonly string[]>()
{
  let nextPack = 0
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (;;) {
      const index = nextPack
      nextPack += 1
      const target = packages[index]
      if (target === undefined) return
      const { stdout: output } = await execFileAsync(pnpm, [
        ...prefix, 'pack', '--dry-run', '--json', '--config.ignore-scripts=true',
      ], { cwd: resolve(packagesRoot, target.directory), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      if (output.trim() === '') throw new Error(`publint-all: pnpm pack --dry-run --json produced no output for ${target.directory}`)
      for (const [name, files] of parsePackReport(output)) packed.set(name, files)
    }
  }))
}
const results = await runAll(packages, concurrency, packed)
for (const result of results) printResult(result)

if (results.some(result => result.status === 'failed')) process.exit(1)
