/** Source files reachable from a package's authored Node entrypoints. */
import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

interface PublishedHostPackage {
  readonly dir: string
  readonly manifestPath: string
  readonly manifest: { exports?: unknown }
}

function resolveLocal(importer: string, specifier: string): string | undefined {
  const raw = resolve(dirname(importer), specifier)
  const candidates = extname(raw) === ''
    ? [`${raw}.ts`, `${raw}.tsx`, `${raw}.mts`, `${raw}.cts`, join(raw, 'index.ts'), join(raw, 'index.tsx')]
    : [raw, raw.replace(/\.js$/, '.ts'), raw.replace(/\.jsx?$/, '.tsx'), raw.replace(/\.mjs$/, '.mts'), raw.replace(/\.cjs$/, '.cts')]
  return candidates.find(candidate => existsSync(candidate))
}

/** @param value - Node export target or conditional map. @returns its JavaScript implementation paths. */
export function nodeExportTargets(value: unknown): string[] {
  if (typeof value === 'string') return /\.[cm]?js$/.test(value) ? [value] : []
  if (Array.isArray(value)) return value.flatMap(nodeExportTargets)
  if (value === null || typeof value !== 'object') return []
  return Object.entries(value)
    .filter(([condition]) => ['node', 'import', 'require', 'default'].includes(condition))
    .flatMap(([, target]) => nodeExportTargets(target))
}

function mappedLibTarget(target: string): boolean {
  return target.startsWith('./lib/') && !target.includes('\\')
    && target.slice('./lib/'.length).split('/').every(part => part !== '' && part !== '.' && part !== '..' && part !== 'node_modules')
}

/** Source-backed Node exports; generated Typert artifacts have no standalone source entry. */
function hostSourceEntries(root: string, pkg: PublishedHostPackage): string[] {
  const entry = resolve(root, pkg.dir, 'src/index.ts')
  if (!existsSync(entry)) {
    throw new Error(`${pkg.manifestPath}: Host runtime entry ${relative(root, entry).split(sep).join('/')} does not exist`)
  }
  const entries = new Set([entry])
  const exports = pkg.manifest.exports
  if (exports === null || typeof exports !== 'object') return [...entries]
  for (const [subpath, declaration] of Object.entries(exports as Record<string, unknown>)) {
    if (subpath === './package.json' || /^\.\/(?:client|src)(?:\/|$)/.test(subpath)) continue
    const types = declaration !== null && typeof declaration === 'object' && 'types' in declaration
      ? declaration.types
      : undefined
    for (const runtime of nodeExportTargets(declaration)) {
      const generatedFace = subpath === './typert' ? 'host' : subpath === './remote' ? 'remote-client' : undefined
      if (generatedFace !== undefined
        && runtime === `./lib/typert.${generatedFace}.js`
        && types === `./lib/typert.${generatedFace}.d.ts`) continue
      const usesDeclaration = (subpath !== '.' || runtime === './lib/index.js') && typeof types === 'string' && types.startsWith('./lib/types/')
      const target = usesDeclaration ? types : runtime
      for (const published of [runtime, target]) {
        if (!mappedLibTarget(published)) {
          throw new Error(`${pkg.manifestPath}: Host export ${subpath} cannot map ${published} to a source entry`)
        }
      }
      const source = target.replace(/^\.\/lib\/(?:types\/)?/, './src/').replace(/\.d\.([cm]?)ts$/, '.$1js')
      const matched = source.includes('*')
        ? globSync(source.replace(/\.[cm]?js$/, '.{ts,tsx,mts,cts}'), { cwd: resolve(root, pkg.dir) })
          .map(path => resolve(root, pkg.dir, path))
        : [resolveLocal(resolve(root, pkg.manifestPath), source)].filter(path => path !== undefined)
      if (matched.length === 0) {
        throw new Error(`${pkg.manifestPath}: Host export ${subpath} has no source entry for ${target}`)
      }
      for (const path of matched) entries.add(path)
    }
  }
  return [...entries].sort()
}

/**
 * Traverse authored Node value imports from published entrypoints.
 * @param root - Absolute workspace root.
 * @param pkg - Workspace package location and exports.
 * @param localSpecifiers - Reader for runtime-relative imports and re-exports.
 * @returns package source text paired with repository-relative paths.
 */
export function* authoredHostSources(root: string, pkg: PublishedHostPackage,
  localSpecifiers: (path: string, source: string) => Iterable<string>,
): Generator<{ path: string; source: string }> {
  const pending = new Set(hostSourceEntries(root, pkg))
  const sourceRoot = join(realpathSync(root), pkg.dir, 'src')
  const seen = new Set<string>()
  for (const path of pending) {
    const absolute = realpathSync(path)
    const child = relative(sourceRoot, absolute)
    if (child === '' || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) {
      throw new Error(`${pkg.manifestPath}: Host source ${path} resolves outside its source directory`)
    }
    if (seen.has(absolute)) continue
    seen.add(absolute)
    const source = readFileSync(absolute, 'utf8')
    yield { path: join(pkg.dir, 'src', child).split(sep).join('/'), source }
    for (const specifier of localSpecifiers(absolute, source)) {
      const target = resolveLocal(absolute, specifier)
      if (target !== undefined) pending.add(target)
    }
  }
}
