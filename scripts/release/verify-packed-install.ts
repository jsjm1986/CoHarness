/**
 * Install packed tarballs into a throwaway consumer outside the repository and
 * exercise the installed executable or library imports with plain Node.
 *
 * `--from` supplies the release tarballs and their internal prerequisites.
 * The harness packages declare the vendored framework as a peer,
 * those packages live in another release sequence, and this job must not depend
 * on the registry already carrying versions that match — one pull request may
 * bump both families before either publishes — so a dsh verification passes the
 * vendored family's pack output too, while publishing only its own
 * ([rationale](../../.agents/notes/implemented/process/2026-08-10-npm-release-sequences.md)).
 *
 * What this proves is that `files` selected a complete payload and that the
 * published dependency ranges resolve. A workspace link or a stale `lib/` in the
 * checkout cannot stand in for a missing file here.
 */

import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { releaseFamily, type ReleaseMember } from './families.ts'
import { verifyInstalledProductIsolation } from './installed-product-isolation.ts'
import { capture, isEntry } from './process.ts'
import { packedIdentity } from './tarball.ts'

interface PackedDependency {
  url: string
  version: string
}

const IMPORT_INSTALLED_LIBRARY = `
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const [name, version] = process.argv.slice(2)
const directory = join(realpathSync('.'), 'node_modules', name)
const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
if (manifest.name !== name || manifest.version !== version) {
  throw new Error('installed package identity does not match ' + name + '@' + version)
}
const entry = realpathSync(fileURLToPath(import.meta.resolve(name)))
if (!entry.startsWith(join(directory, 'lib') + sep)) {
  throw new Error('import did not resolve inside installed lib for ' + name + ': ' + entry)
}
await import(name)
`

/**
 * Environment for the installed artifact: no host Node hooks, no host DeepSeek
 * Harness home, and no ambient npm user agent that would confuse npm.
 * @param consumerRoot - the throwaway consumer directory.
 * @returns The child environment.
 */
function consumerEnvironment(consumerRoot: string): NodeJS.ProcessEnv {
  const environment = { ...process.env }
  delete environment.npm_config_user_agent
  delete environment.NPM_CONFIG_USER_AGENT
  delete environment.NODE_PATH
  // A deterministic bound, not an inherited dev flag: installs of the full
  // workspace pack exceed Node's default ~4 GiB heap on CI runners.
  environment.NODE_OPTIONS = '--max-old-space-size=12288'

  environment.DSH_HOME = resolve(consumerRoot, '.dsh')
  environment.DSH_AGENTS_HOME = resolve(consumerRoot, '.agents')
  environment.DSH_TELEMETRY_DISABLED = '1'
  return environment
}

/**
 * Every packed tarball in the given directories, as `file:` dependency entries.
 *
 * The directories are read by their contents rather than a pack order file: a
 * directory here can hold tarballs packed only to satisfy a cross-sequence
 * dependency, which no release order describes.
 * @param directories - absolute directories holding packed tarballs.
 * @returns Package name to tarball file URL, and the version each carries.
 */
function packedDependencies(directories: readonly string[]): Map<string, PackedDependency> {
  const dependencies = new Map<string, PackedDependency>()
  for (const directory of directories) {
    const tarballs = readdirSync(directory).filter(name => name.endsWith('.tgz')).sort()
    if (tarballs.length === 0) throw new Error(`${directory} holds no packed tarball`)
    for (const filename of tarballs) {
      const tarball = join(directory, filename)
      const { name, version } = packedIdentity(tarball)
      if (dependencies.has(name)) throw new Error(`multiple tarballs provide ${name}: ${tarball}`)
      dependencies.set(name, { url: pathToFileURL(tarball).href, version })
    }
  }
  return dependencies
}

function requireArchive(packed: ReadonlyMap<string, PackedDependency>, name: string): PackedDependency {
  const archive = packed.get(name)
  if (archive === undefined) throw new Error(`${name} is not among the packed tarballs`)
  return archive
}

function requireLibraryArchives(
  members: readonly ReleaseMember[], packed: ReadonlyMap<string, PackedDependency>,
): readonly ReleaseMember[] {
  if (members.length === 0) throw new Error('vendor has no publishable library to verify')
  for (const { name, version } of members) {
    const archive = requireArchive(packed, name)
    if (archive.version !== version) {
      throw new Error(`${name} archive has version ${archive.version}, expected ${version}`)
    }
  }
  if (members.length !== packed.size) throw new Error('vendor archive set contains packages outside the release family')
  return members
}

function verifyVendorDependencyCopies(consumerRoot: string, libraries: readonly ReleaseMember[], environment: NodeJS.ProcessEnv): void {
  const modules = join(realpathSync(consumerRoot), 'node_modules')
  const expected = new Map(libraries.map(({ name }) => [name, join(modules, name)]))
  const installed = capture('npm', ['ls', '--all', '--parseable'], { cwd: consumerRoot, env: environment })
  for (const path of installed.split(/\r?\n/u)) {
    const directory = realpathSync(path)
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name: string }
    const candidate = expected.get(manifest.name)
    if (candidate !== undefined && directory !== candidate) {
      throw new Error(`installed vendor library ${manifest.name} has a second copy at ${directory}`)
    }
  }
}

/** Install every tarball under `--from` and exercise the selected family. */
function main(): void {
  const { values } = parseArgs({
    options: { family: { type: 'string' }, from: { type: 'string', multiple: true } },
    allowPositionals: false,
  })
  if (values.family === undefined || values.from === undefined || values.from.length === 0) {
    throw new Error('usage: verify-packed-install.ts --family <dsh|vendor> --from <packed directory> [--from ...]')
  }
  if (values.family !== 'dsh' && values.family !== 'vendor') {
    throw new Error(`unsupported packed-install family ${values.family}; expected dsh or vendor`)
  }

  const family = releaseFamily(values.family)
  const entry = family.installedEntry
  const root = process.cwd()
  const packed = packedDependencies(values.from.map(directory => resolve(root, directory)))
  const proof = entry === undefined
    ? { libraries: requireLibraryArchives(family.members(root), packed) }
    : { executable: { ...entry, version: requireArchive(packed, entry.packageName).version } }

  const consumerRoot = mkdtempSync(join(tmpdir(), `dsh-packed-${family.id}-`))
  try {
    writeFileSync(join(consumerRoot, 'package.json'), `${JSON.stringify({
      name: `dsh-packed-install-${family.id}`,
      version: '0.0.0',
      private: true,
      dependencies: Object.fromEntries([...packed].map(([name, entryPacked]) => [name, entryPacked.url])),
    }, null, 2)}\n`)

    const environment = consumerEnvironment(consumerRoot)
    console.log(`release verify-packed-install: installing ${String(packed.size)} tarball(s) into ${consumerRoot}`)
    const install = ['install', '--no-audit', '--no-fund', '--package-lock=false', '--loglevel=http']
    if (proof.libraries !== undefined) install.push('--ignore-scripts')
    capture('npm', install, { cwd: consumerRoot, env: environment })

    if (proof.libraries !== undefined) {
      verifyVendorDependencyCopies(consumerRoot, proof.libraries, environment)
      const probe = join(consumerRoot, 'verify-installed-library.mjs')
      writeFileSync(probe, IMPORT_INSTALLED_LIBRARY)
      for (const { name, version } of proof.libraries) {
        capture(process.execPath, [probe, name, version], { cwd: consumerRoot, env: environment })
        console.log(`release verify-packed-install: imported installed ${name}@${version}`)
      }
      return
    }

    // A consumer that cannot provide the optional platform binaries must still
    // start — which is what optional means here. npm cannot omit only the
    // repository's own optional packages, so the absence is staged by deleting
    // them after a real install: their node-addon-system entry is a plain
    // dependency of dsh-sandbox-local, so its tarball is supplied through
    // --from and the runtime must probe the missing binaries away.
    const scopedModules = join(consumerRoot, 'node_modules', '@deepseek-ai')
    for (const name of readdirSync(scopedModules)) {
      if (name.startsWith('node-addon-system-')) rmSync(join(scopedModules, name), { recursive: true, force: true })
    }

    const { packageName, binPath, version: expectedVersion } = proof.executable
    const installedEntry = join(consumerRoot, 'node_modules', packageName)
    const packageCount = verifyInstalledProductIsolation(installedEntry)
    console.log(`release verify-packed-install: ${String(packageCount)} default-product packages exclude experimental packages`)
    const bin = join(installedEntry, binPath)
    const version = capture(process.execPath, [bin, '--version'], { cwd: consumerRoot, env: environment })
    if (version !== expectedVersion) {
      throw new Error(`installed ${packageName} --version reported ${JSON.stringify(version)}, expected ${expectedVersion}`)
    }
    console.log(`release verify-packed-install: installed ${packageName} reports ${version}`)
  } finally {
    rmSync(consumerRoot, { recursive: true, force: true })
  }
}

if (isEntry(import.meta.url)) main()
