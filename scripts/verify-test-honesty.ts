/** Reject unexplained coverage suppression and unconditional test disabling. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { matchesGlob, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import { projectConfigs } from './ts-project.ts'
import { adminTestRoot, replaySuites, websiteSpecs } from './test-suite-inputs.ts'

/** One source-owned verification defect. */
export interface TestHonestyIssue {
  readonly path: string
  readonly line: number
  readonly rule: 'coverage-ignore' | 'test-skip' | 'test-owner'
  readonly message: string
}

interface Comment {
  pos: number
  end: number
  body: string
}

function commentsIn(file: ts.SourceFile): Comment[] {
  const ranges = new Map<number, ts.CommentRange>()
  const visit = (node: ts.Node): void => {
    for (const range of [
      ...ts.getLeadingCommentRanges(file.text, node.getFullStart()) ?? [],
      ...ts.getTrailingCommentRanges(file.text, node.end) ?? [],
    ]) ranges.set(range.pos, range)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return [...ranges.values()].sort((a, b) => a.pos - b.pos).map(range => ({
    pos: range.pos, end: range.end,
    body: file.text.slice(range.pos + 2, range.end - (range.kind === ts.SyntaxKind.MultiLineCommentTrivia ? 2 : 0))
      .replace(/^\s*\* ?/gm, '').trim(),
  }))
}

function hasReason(value: string): boolean {
  return /[\p{L}\p{N}]/u.test(value.replace(/@preserve/g, ''))
}

function precedingComments(comments: readonly Comment[], text: string, position: number): string {
  const result: string[] = []
  for (let index = comments.length - 1; index >= 0; index--) {
    const comment = comments[index]
    if (comment === undefined || comment.end > position) continue
    if (text.slice(comment.end, position).trim() !== '') break
    result.unshift(comment.body)
    position = comment.pos
  }
  return result.join('\n')
}

const requiredSuites = {
  ...replaySuites,
  website: websiteSpecs,
  desktop: 'apps/desktop-shell/tests/**/*.spec.{ts,tsx}',
}
type Family = keyof typeof requiredSuites | 'ordinary'

function isAdminSuite(path: string): boolean {
  return path.startsWith(adminTestRoot) && /\.(?:spec|test)\.[cm]?tsx?$/.test(path)
}

function familyOf(path: string): Family | undefined {
  if (path === replaySuites.corpus) return 'corpus'
  if (isAdminSuite(path)) return 'ordinary'
  if (!/\.(?:spec|e2e|snapshot)\.[cm]?[jt]sx?$/.test(path)) return undefined
  if (/^(?:snapshots|website|apps\/desktop-shell)\//.test(path)) {
    for (const [family, pattern] of Object.entries(requiredSuites)) {
      if (matchesGlob(path, pattern)) return family as Family
    }
    if (!path.startsWith('apps/')) return undefined
  }
  return 'ordinary'
}

function isWrapper(node: ts.Node) {
  return ts.isParenthesizedExpression(node) || ts.isAssertionExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (isWrapper(expression)) expression = expression.expression
  return expression
}

function memberName(node: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  const key = unwrap(node.argumentExpression)
  return ts.isStringLiteralLike(key) ? key.text : undefined
}

/** Bind only the file containing a potential skip. Imports need local identities, never their target modules. */
function localChecker(file: ts.SourceFile): ts.TypeChecker {
  const options = { noLib: true, noResolve: true, types: [], allowJs: true }
  return ts.createProgram([file.fileName], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: name => name === file.fileName ? file : undefined,
    resolveModuleNameLiterals: names => names.map(() => ({ resolvedModule: undefined })),
  }).getTypeChecker()
}

/**
 * Inspect comments and static skip syntax without evaluating computed keys or conditions.
 * @param path - repository-relative source path.
 * @param source - current source text.
 * @returns violations with stable source locations.
 */
export function inspectTestHonesty(path: string, source: string): TestHonestyIssue[] {
  path = path.replaceAll('\\', '/')
  // Computed imports can load .test files that are not independent Vitest entry points.
  const suite = familyOf(path) !== undefined || /\.test\.[cm]?[jt]sx?$/.test(path)
  // Escapes can spell a skip property without a literal "skip" in the source.
  if (!source.includes('v8') && !(suite && (source.includes('skip') || source.includes('\\')))) return []
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const comments = commentsIn(file)
  const issues: TestHonestyIssue[] = []
  const report = (position: number, rule: TestHonestyIssue['rule'], message: string): void => {
    issues.push({ path, line: file.getLineAndCharacterOfPosition(position).line + 1, rule, message })
  }
  for (const comment of comments) {
    const directive = /^(?:@preserve\s+)?v8\s+ignore\s+(next(?:\s+\d+)?|start|stop|if|else|file)\b([\s\S]*)$/.exec(comment.body)
    if (directive === null || directive[1] === 'stop') continue
    const previous = precedingComments(comments.filter(item => item.pos !== comment.pos), source, comment.pos)
    if (!hasReason(directive[2] ?? '') && (!hasReason(previous) || /^v8\s+ignore\b/.test(previous))) {
      report(comment.pos, 'coverage-ignore', 'coverage ignore needs an inline or immediately preceding reason')
    }
  }
  if (!suite) return issues
  const testNames = new Set(['describe', 'it', 'test'])
  const vitestExports = new Set([...testNames, 'suite'])
  const namespaces = new Set<string>()
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || statement.moduleSpecifier.text !== 'vitest') continue
    const bindings = statement.importClause?.namedBindings
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if (vitestExports.has(binding.propertyName?.text ?? binding.name.text)) testNames.add(binding.name.text)
      }
    }
  }
  let checker: ts.TypeChecker | undefined
  // File-level test factories count too. A nested parameter or local may shadow one.
  const shadowingDeclaration = (name: ts.Identifier) => {
    checker ??= localChecker(file)
    const local = checker.getSymbolAtLocation(name)
    const outer = checker.resolveName(name.text, file, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false)
    return local === outer ? undefined : local?.valueDeclaration
  }
  const testRoot = (expression: ts.Expression): boolean => {
    const node = unwrap(expression)
    if (ts.isIdentifier(node)) {
      if (!testNames.has(node.text)) return false
      const local = shadowingDeclaration(node)
      if (!local) return true
      // Only follow earlier const initializers, so a local test extension cannot introduce a cycle.
      return ts.isVariableDeclaration(local) && ts.isVariableDeclarationList(local.parent)
        && (local.parent.flags & ts.NodeFlags.Const) !== 0 && local.initializer !== undefined
        && local.initializer.end <= node.pos && testRoot(local.initializer)
    }
    if (ts.isCallExpression(node)) return testRoot(node.expression)
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false
    const receiver = unwrap(node.expression)
    if (ts.isIdentifier(receiver) && namespaces.has(receiver.text) && !shadowingDeclaration(receiver)) {
      const name = memberName(node)
      return name !== undefined && vitestExports.has(name)
    }
    return testRoot(receiver)
  }
  const isSkip = (node: ts.Node): boolean => {
    const call = ts.isCallExpression(node)
    const member = call ? unwrap(node.expression) : node
    if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) return false
    if (memberName(member) !== (call ? 'skipIf' : 'skip')) return false
    if (call && (!node.arguments[0] || unwrap(node.arguments[0]).kind !== ts.SyntaxKind.TrueKeyword)) return false
    return testRoot(member.expression)
  }
  const alwaysSkips = (node: ts.Node, discarded = false): boolean => {
    if (ts.isConditionalExpression(node)) return alwaysSkips(node.whenTrue, discarded) && alwaysSkips(node.whenFalse, discarded)
    // A discarded reference has no effect, but invoking it still registers a skipped test.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return alwaysSkips(node.left, true) || alwaysSkips(node.right, discarded)
    }
    if (discarded && ts.isCallExpression(node)) {
      return alwaysSkips(node.expression) || node.arguments.some(argument => alwaysSkips(argument, true))
    }
    if (!discarded && isSkip(node)) return true
    return ts.forEachChild(node, child => alwaysSkips(child, discarded)) === true
  }
  const visit = (node: ts.Node): void => {
    if (isSkip(node)) {
      let descendant: ts.Node = node
      let ancestor = node.parent
      let conditional = false
      while (!ts.isSourceFile(ancestor)) {
        if (ts.isConditionalExpression(ancestor)
          && (descendant === ancestor.condition || !alwaysSkips(ancestor))) conditional = true
        if (ts.isIfStatement(ancestor)) conditional = true
        descendant = ancestor
        ancestor = ancestor.parent
      }
      let anchor = node
      let reason = precedingComments(comments, source, anchor.getStart(file))
      while (!reason && isWrapper(anchor.parent)) {
        anchor = anchor.parent
        reason = precedingComments(comments, source, anchor.getStart(file))
      }
      if (!conditional && !/test-skip:\s*\S[\s\S]*(?:https?:\/\/|\.md(?:#|\b))/.test(reason)) {
        report(node.getStart(file), 'test-skip', 'unconditional skip needs test-skip: reason and a decision/issue reference')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return issues
}

function candidateConfigs(path: string): string[] {
  if (path.startsWith('apps/desktop-shell/')) return ['apps/desktop-shell/tsconfig.tests.json']
  if (path.startsWith(adminTestRoot)) return [adminTestRoot + 'tsconfig.json', adminTestRoot + 'tsconfig.http-tests.json']
  if (path.startsWith('gateway/')) return ['gateway/tsconfig.json']
  const plugin = /^plugins\/[^/]+\//.exec(path)
  if (plugin) return [plugin[0] + 'tsconfig.json']
  if (path === replaySuites.corpus || path.startsWith('snapshots/') || path.startsWith('website/')) return ['tsconfig.host.json']
  const configs = ['tsconfig.host.json', 'tsconfig.client.json']
  if (path.startsWith('apps/web/')) configs.push('gateway/tsconfig.browser.json')
  return configs
}

function inspectOwners(root: string, suites: string[], issues: TestHonestyIssue[]): Map<string, number> {
  const projects = new Map<string, Set<string>>()
  const counts = new Map<string, number>()
  for (const path of suites) {
    const candidates = candidateConfigs(path)
    const owner = candidates.find((config) => {
      let files = projects.get(config)
      if (!files) {
        files = new Set<string>()
        for (const project of projectConfigs(resolve(root, config)).byPath.values()) {
          for (const file of project.fileNames) files.add(relative(root, file).replaceAll('\\', '/'))
        }
        projects.set(config, files)
      }
      return files.has(path)
    })
    if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1)
    else issues.push({
      path, line: 1, rule: 'test-owner',
      message: `suite is missing from compiler roots in ${candidates.join(' or ')}`,
    })
  }
  return counts
}

/**
 * Inspect tracked and newly added source without traversing installed artifacts.
 * @param root - repository root.
 * @returns source violations and counts of files actually inspected.
 */
export function inspectRepositoryTestHonesty(root: string) {
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.ts', '*.tsx', '*.mts', '*.cts'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0')
  const issues: TestHonestyIssue[] = []
  const counts: Record<Family, number> = { ordinary: 0, corpus: 0, sdk: 0, acp: 0, session: 0, website: 0, desktop: 0 }
  const suites: string[] = []
  let inspected = 0
  for (const path of new Set(paths)) {
    if (/(?:^|\/)node_modules\//.test(path) || path.endsWith('.d.ts')) continue
    // Admin's runner also discovers suites in source directories named lib or dist.
    if (/(?:^|\/)(?:lib|dist)\//.test(path) && !isAdminSuite(path)) continue
    const family = familyOf(path)
    if (!/^(?:packages|apps|examples|scripts|gateway|plugins)\//.test(path)
      && !(family && /^(?:snapshots|website)\//.test(path))) continue
    const file = resolve(root, path)
    if (!existsSync(file)) continue
    issues.push(...inspectTestHonesty(path, readFileSync(file, 'utf8')))
    inspected++
    if (family) {
      counts[family]++
      suites.push(path)
    }
  }
  if (inspected === 0) throw new Error('verify-test-honesty: source corpus is empty')
  for (const [family, count] of Object.entries(counts)) {
    if (count === 0) throw new Error(`verify-test-honesty: ${family} test inventory is empty`)
  }
  const owners = inspectOwners(root, suites, issues)
  return { issues, counts, inspected, owners }
}

function main(): void {
  const { values } = parseArgs({ options: { root: { type: 'string' } }, allowPositionals: false })
  const { issues, counts, inspected, owners } = inspectRepositoryTestHonesty(resolve(values.root ?? resolve(import.meta.dirname, '..')))
  const summary = Object.entries(counts).map(([name, count]) => `${name}=${count}`).join(', ')
  console.log(`verify-test-honesty: inspected ${inspected} files (${summary}).`)
  console.log('verify-test-honesty: compiler roots', Object.fromEntries(owners))
  if (issues.length > 0) {
    for (const issue of issues) console.error(`${issue.path}:${issue.line}: ${issue.rule}: ${issue.message}`)
    process.exitCode = 1
  } else {
    console.log('verify-test-honesty: coverage suppressions and unconditional skips are explained.')
  }
}

if (import.meta.main) main()
