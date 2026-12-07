/** Prepare pinned, relocatable script interpreters without installing into the build host. */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { cp, lstat, mkdir, open, realpath, rename, rm, type FileHandle } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import * as yauzl from 'yauzl'
import { x as extractTar } from 'tar'
import { copyPrimaryRuntime, parsePrimaryRuntime, workspaceDependencyPaths, type PrimaryRuntimeManifest } from '../../packages/skill/tool-workspace-dependencies/src/index.ts'
import { withFileLock } from '../../packages/util/atomic-write/src/index.ts'
import { prunePrimaryRuntimePythonTests } from './prune-python-tests.ts'
import lock from './lock.json' with { type: 'json' }

type DigestAlgorithm = 'sha256' | 'sha512'

function archiveByteLimit(): number {
  const value = Number(process.env.DSH_RESOURCE_DOWNLOAD_MAX_BYTES ?? 512 * 1024 * 1024)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('DSH_RESOURCE_DOWNLOAD_MAX_BYTES must be a positive safe integer')
  return value
}

class ArchiveTooLarge extends Error {
  constructor(limit: number) { super(`primary runtime download: archive exceeds the ${limit} byte limit`) }
}

async function digestArchive(
  source: AsyncIterable<Uint8Array>, algorithm: DigestAlgorithm, limit: number, copy?: FileHandle,
): Promise<string> {
  const hash = createHash(algorithm)
  let seen = 0
  for await (const chunk of source) {
    seen += chunk.byteLength
    if (seen > limit) throw new ArchiveTooLarge(limit)
    hash.update(chunk)
    if (copy !== undefined) await copy.writeFile(chunk)
  }
  return hash.digest('hex')
}

async function* responseChunks(body: NonNullable<Response['body']>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  let active = true
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) { active = false; return }
      yield value
    }
  } catch (error) {
    active = false
    throw error
  } finally {
    try { if (active) await reader.cancel() } finally { reader.releaseLock() }
  }
}

async function* archiveChunks(file: FileHandle, size: number): AsyncGenerator<Uint8Array> {
  const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(size, 1024 * 1024)))
  for (;;) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length)
    if (bytesRead === 0) return
    yield buffer.subarray(0, bytesRead)
  }
}

async function cachedArchive(
  path: string, digest: string, algorithm: DigestAlgorithm, limit: number,
): Promise<'valid' | 'missing' | 'invalid' | 'oversized'> {
  let entry: FileHandle
  try { entry = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
  try {
    const info = await entry.stat()
    if (!info.isFile()) throw new Error('primary runtime download: cache entry must be a regular file')
    if (info.size > limit) return 'oversized'
    const actual = await digestArchive(archiveChunks(entry, info.size), algorithm, limit)
    return actual === digest ? 'valid' : 'invalid'
  } catch (error) {
    if (error instanceof ArchiveTooLarge) return 'oversized'
    throw error
  } finally { await entry.close() }
}

/**
 * Download or reuse an archive only when its streamed bytes match the release lock.
 * @param url - Locked archive URL.
 * @param digest - Expected lowercase hexadecimal digest for the selected algorithm.
 * @param cache - Shared directory for verified archives.
 * @param algorithm - Digest algorithm; npm archives use SHA-512.
 * @returns Verified local archive path. Concurrent prepares share the published file.
 */
const RETRYABLE_FETCH_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ECONNREFUSED',
])

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504])
const PRIMARY_DOWNLOAD_MAX_ATTEMPTS = 3

function isTransientFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'TimeoutError') return true
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
  if (code !== undefined && RETRYABLE_FETCH_CODES.has(code)) return true
  const cause = 'cause' in error ? error.cause : undefined
  if (cause instanceof Error) {
    const causeCode = 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined
    if (causeCode !== undefined && RETRYABLE_FETCH_CODES.has(causeCode)) return true
  }
  return false
}

function downloadRetryDelayMs(): number {
  const raw = process.env.DSH_RESOURCE_DOWNLOAD_RETRY_DELAY_MS ?? '2000'
  const delay = Number(raw)
  if (!Number.isSafeInteger(delay) || delay < 0 || delay > 60_000) {
    throw new Error('DSH_RESOURCE_DOWNLOAD_RETRY_DELAY_MS must be an integer from 0 to 60000')
  }
  return delay
}

async function fetchWithTransientRetry(url: string, timeout: number): Promise<Response> {
  const baseDelay = downloadRetryDelayMs()
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) })
      if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < PRIMARY_DOWNLOAD_MAX_ATTEMPTS) {
        await response.body?.cancel().catch(() => undefined)
        const delay = baseDelay * attempt
        if (delay > 0) await new Promise<void>((resolve) => { setTimeout(resolve, delay) })
        continue
      }
      return response
    } catch (error) {
      if (attempt >= PRIMARY_DOWNLOAD_MAX_ATTEMPTS || !isTransientFetchError(error)) throw error
      const delay = baseDelay * attempt
      if (delay > 0) await new Promise<void>((resolve) => { setTimeout(resolve, delay) })
    }
  }
}

export async function downloadPrimaryRuntimeAsset(url: string, digest: string, cache: string, algorithm: DigestAlgorithm = 'sha256'): Promise<string> {
  const bits = algorithm === 'sha256' ? 256 : 512
  if (digest.length !== bits / 4 || /[^0-9a-f]/.test(digest)) {
    throw new Error(`primary runtime download: SHA-${bits} requires ${bits / 4} lowercase hexadecimal digits`)
  }
  const limit = archiveByteLimit()
  const destination = join(cache, digest)
  const existing = await cachedArchive(destination, digest, algorithm, limit)
  if (existing === 'valid') return destination
  if (existing === 'oversized') throw new ArchiveTooLarge(limit)
  const timeout = Number(process.env.DSH_RESOURCE_DOWNLOAD_TIMEOUT_MS ?? '300000')
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error('DSH_RESOURCE_DOWNLOAD_TIMEOUT_MS must be an integer from 1 to 2147483647')
  await mkdir(cache, { recursive: true })
  return withFileLock(destination, async () => {
    const state = await cachedArchive(destination, digest, algorithm, limit)
    if (state === 'valid') return destination
    if (state === 'oversized') throw new ArchiveTooLarge(limit)
    if (state === 'invalid') {
      await rm(destination)
      throw new Error(`primary runtime download: checksum mismatch for ${url}`)
    }
    // Only the digest lock holder owns this partial file, including a previous holder's interrupted download.
    const temporary = destination + '.partial'
    await rm(temporary, { force: true })
    const response = await fetchWithTransientRetry(url, timeout)
    try {
      if (!response.ok) throw new Error(`primary runtime download: ${String(response.status)} ${url}`)
      if (Number(response.headers.get('content-length')) > limit) throw new ArchiveTooLarge(limit)
      if (!response.body) throw new Error('primary runtime download: response has no archive body')
      {
        await using output = await open(temporary, 'wx', 0o600)
        const hash = await digestArchive(responseChunks(response.body), algorithm, limit, output)
        if (hash !== digest) throw new Error(`primary runtime download: checksum mismatch for ${url}`)
      }
      await rename(temporary, destination)
      return destination
    } finally {
      try {
        if (!response.bodyUsed && response.body !== null) await response.body.cancel()
      } finally { await rm(temporary, { force: true }) }
    }
  }, { waitMs: timeout })
}

/**
 * Fetch the verified standalone-CPython archive for one locked target.
 * @param params - Interpreter release fields and the target's locked artifact.
 * @returns Verified local archive path.
 */
export async function downloadPythonArchive(params: {
  readonly pythonVersion: string
  readonly pythonRelease: string
  readonly artifact: { readonly pythonTarget: string; readonly pythonSha256: string }
  readonly cache: string
}): Promise<string> {
  const filename = `cpython-${params.pythonVersion}+${params.pythonRelease}-${params.artifact.pythonTarget}-install_only_stripped.tar.gz`
  return downloadPrimaryRuntimeAsset(`https://github.com/astral-sh/python-build-standalone/releases/download/${params.pythonRelease}/${encodeURIComponent(filename)}`, params.artifact.pythonSha256, params.cache)
}

/**
 * Identify the inputs that assemble one target's payload, excluding unrelated target locks.
 * @param target - Runtime target whose archives are installed.
 * @param runtimeLock - Locked interpreter and wheel inputs.
 * @param pnpmVersion - Package-manager version copied into the payload.
 * @returns SHA-256 payload identity for installation reuse.
 */
export function primaryRuntimePayloadDigest(
  target: keyof typeof lock.targets, runtimeLock: typeof lock, pnpmVersion: string | undefined,
): string {
  const { pythonVersion, pythonRelease, nodeVersion, wheels, pythonPackages } = runtimeLock
  // Identity preserves key order within the selected target, wheel records and distribution map, plus wheel-entry order.
  // Bump format when extraction or assembly changes payload bytes without changing locked inputs.
  return createHash('sha256').update(JSON.stringify({
    format: 7, target, pythonVersion, pythonRelease, nodeVersion: pnpmVersion === undefined ? undefined : nodeVersion,
    artifact: runtimeLock.targets[target], wheels, pythonPackages, pnpm: pnpmVersion,
  })).digest('hex')
}

/**
 * Unpack a locked library wheel, retaining auxiliary scripts in its distribution data directory.
 * @param archive - Hash-verified wheel archive.
 * @param destination - Absolute site-packages directory.
 * @returns Resolves after extraction without command wrappers; rejects other wheel installation schemes.
 */
export async function unpackPrimaryRuntimeWheel(archive: string, destination: string): Promise<void> {
  await extractZipSafely(archive, destination, (entry) => {
    const [directory, scheme] = entry.fileName.split('/')
    if (directory?.endsWith('.data') && scheme !== '' && scheme !== 'scripts') {
      throw new Error(`primary runtime: wheel requires unsupported installation paths: ${entry.fileName}`)
    }
  })
}

/** Extract ordinary files and directories only; archive paths never choose links or filesystem roots. */
async function extractZipSafely(
  archive: string,
  destination: string,
  inspectEntry: (entry: yauzl.Entry) => void = () => {},
): Promise<void> {
  await mkdir(destination, { recursive: true })
  const root = await realpath(destination)
  const zip = await new Promise<yauzl.ZipFile>((resolveZip, reject) => {
    yauzl.open(archive, { autoClose: false, lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
      (error, opened) => {
        if (error !== null) {
          reject(error)
          return
        }
        resolveZip(opened)
      })
  })

  await new Promise<void>((resolveEntries, rejectEntries) => {
    const seen = new Set<string>()
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      zip.close()
      rejectEntries(error)
    }
    zip.on('error', fail)
    zip.on('end', () => {
      if (settled) return
      settled = true
      zip.close()
      resolveEntries()
    })
    zip.on('entry', (entry: yauzl.Entry) => {
      void (async () => {
        const nameError = yauzl.validateFileName(entry.fileName)
        if (nameError !== null || entry.fileName === '' || entry.fileName.includes('\0')) {
          throw new Error(`primary runtime: unsafe ZIP path ${entry.fileName}`)
        }
        const mode = entry.externalFileAttributes >>> 16 & 0xffff
        const fileType = mode & 0o170000
        const isDirectory = entry.fileName.endsWith('/') || fileType === 0o040000
        if (fileType === 0o120000 || fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
          throw new Error(`primary runtime: unsupported ZIP entry type ${entry.fileName}`)
        }
        if (isDirectory && entry.uncompressedSize !== 0) {
          throw new Error(`primary runtime: directory ZIP entry contains data ${entry.fileName}`)
        }
        inspectEntry(entry)
        const segments = entry.fileName.split('/')
        if (isDirectory) segments.pop()
        if (segments.length === 0 || segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
          throw new Error(`primary runtime: unsafe ZIP path ${entry.fileName}`)
        }
        if (process.platform === 'win32' && segments.some(segment => /[:<>"|?*]/u.test(segment))) {
          throw new Error(`primary runtime: unsafe Windows ZIP path ${entry.fileName}`)
        }
        const output = resolve(root, ...segments)
        const outputRelative = relative(root, output)
        if (outputRelative === '' || outputRelative === '..' || outputRelative.startsWith(`..${sep}`) || isAbsolute(outputRelative)) {
          throw new Error(`primary runtime: ZIP path escapes destination ${entry.fileName}`)
        }
        if (seen.has(outputRelative)) throw new Error(`primary runtime: duplicate ZIP path ${entry.fileName}`)
        seen.add(outputRelative)
        const parents = isDirectory ? segments : segments.slice(0, -1)
        let current = root
        for (const segment of parents) {
          current = join(current, segment)
          try {
            await mkdir(current, { mode: 0o755 })
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
          const info = await lstat(current)
          if (!info.isDirectory() || info.isSymbolicLink()) {
            throw new Error(`primary runtime: ZIP path crosses a non-directory ${entry.fileName}`)
          }
        }
        if (isDirectory) return
        const readStream = await new Promise<NodeJS.ReadableStream>((resolveStream, rejectStream) => {
          zip.openReadStream(entry, (error, stream) => {
            if (error !== null) {
              rejectStream(error)
              return
            }
            resolveStream(stream)
          })
        })
        const fileMode = (mode & 0o111) === 0 ? 0o644 : 0o755
        await pipeline(readStream, createWriteStream(output, { flags: 'wx', mode: fileMode }))
      })().then(() => {
        if (!settled) zip.readEntry()
      }, fail)
    })
    zip.readEntry()
  })
}

/**
 * Unpack the locked Node archive and pnpm package into the payload's dependencies.
 * @param params - Locked Node artifact, platform target and payload directories.
 * @returns The installed pnpm version recorded in the payload manifest.
 */
export async function installPrimaryNode(params: {
  readonly nodeVersion: string
  readonly nodeArchive: string
  readonly nodeSha256: string
  readonly target: string
  readonly downloads: string
  readonly staging: string
  readonly dependencies: string
}): Promise<string> {
  const nodeFilename = `node-v${params.nodeVersion}-${params.nodeArchive}`
  const nodeArchive = await downloadPrimaryRuntimeAsset(`https://nodejs.org/dist/v${params.nodeVersion}/${nodeFilename}`, params.nodeSha256, params.downloads)
  const unpackedNode = join(params.staging, 'node')
  mkdirSync(unpackedNode)
  if (params.target === 'win-x64') await extractZipSafely(nodeArchive, unpackedNode)
  else await extractTar({ file: nodeArchive, cwd: unpackedNode })
  const nodeSource = join(unpackedNode, nodeFilename.replace(/\.(?:zip|tar\.gz)$/u, ''))
  mkdirSync(join(params.dependencies, 'node', 'bin'), { recursive: true })
  mkdirSync(join(params.dependencies, 'node', 'node_modules'))
  writeFileSync(join(params.dependencies, 'node', 'node_modules', 'README.txt'), 'Reserved for bundled Node packages. pnpm uses its default installation directories.\n')
  cpSync(join(nodeSource, ...(params.target === 'win-x64' ? ['node.exe'] : ['bin', 'node'])),
    join(params.dependencies, 'node', 'bin', params.target === 'win-x64' ? 'node.exe' : 'node'))
  cpSync(join(nodeSource, 'LICENSE'), join(params.dependencies, 'node', 'LICENSE'))
  const require = createRequire(import.meta.url)
  const pnpmManifest = require.resolve('pnpm')
  const pnpmVersion = (JSON.parse(readFileSync(pnpmManifest, 'utf8')) as { version: string }).version
  await cp(dirname(pnpmManifest), join(params.dependencies, 'pnpm'), { recursive: true, dereference: true })
  return pnpmVersion
}

/**
 * Copy the skill package's complete asset tree to ordinary filesystem resources.
 * @param source - The package's assets directory.
 * @param destination - External Office skill resource directory.
 * @returns Resolves after replacing the external assets with the complete package tree.
 */
export async function prepareOfficeSkillAssets(source: string, destination: string): Promise<void> {
  rmSync(destination, { recursive: true, force: true })
  await cp(source, destination, { recursive: true, dereference: true })
}

/** A locked interpreter and wheel target. */
export type PrimaryRuntimeTarget = keyof typeof lock.targets

/** Build-only inputs shared by Desktop and SDK carriers. */
export interface PreparePrimaryRuntimeOptions {
  /** Target whose archives and wheels are downloaded. */
  readonly target: PrimaryRuntimeTarget
  /** Resource directory receiving primary-runtime/ and office-skills/. */
  readonly output: string
  /** SHA-256-addressed archive cache. */
  readonly cache: string
  /** Carrier release recorded in the legacy desktopVersion manifest field. */
  readonly version: string
  /** Omit Node.js and pnpm for carriers providing only Python. */
  readonly pythonOnly?: boolean
}

/**
 * Materialize locked interpreters, libraries and Office resources without executing target code.
 * @param options - Explicit target and carrier-owned output locations.
 * @returns Resolves after the complete payload and skills have been copied to the output directory.
 */
export async function preparePrimaryRuntime(options: PreparePrimaryRuntimeOptions): Promise<void> {
  const { target } = options
  const paths = { runtime: resolve(options.output), downloads: resolve(options.cache) }
  const artifact = lock.targets[target]
  mkdirSync(paths.runtime, { recursive: true })
  mkdirSync(paths.downloads, { recursive: true })
  const staging = mkdtempSync(join(tmpdir(), 'dsh-primary-'))
  try {
    const output = join(staging, 'payload')
    const dependencies = join(output, 'dependencies')
    mkdirSync(dependencies, { recursive: true })
    const pnpmVersion = options.pythonOnly ? undefined : await installPrimaryNode({
      nodeVersion: lock.nodeVersion, nodeArchive: artifact.nodeArchive, nodeSha256: artifact.nodeSha256,
      target, downloads: paths.downloads, staging, dependencies,
    })
    await extractTar({
      file: await downloadPythonArchive({
        pythonVersion: lock.pythonVersion, pythonRelease: lock.pythonRelease,
        artifact: lock.targets[target], cache: paths.downloads,
      }),
      cwd: dependencies,
    })
    const manifest: PrimaryRuntimeManifest = {
      desktopVersion: options.version,
      platform: target === 'win-x64' ? 'win32' : target.startsWith('linux-') ? 'linux' : 'darwin',
      arch: target.endsWith('-arm64') ? 'arm64' : 'x64',
      payloadDigest: primaryRuntimePayloadDigest(target, lock, pnpmVersion),
      python: lock.pythonVersion,
      ...(pnpmVersion === undefined ? {} : { node: lock.nodeVersion, pnpm: pnpmVersion }),
      pythonPackages: lock.pythonPackages,
    }
    const entries = workspaceDependencyPaths(output, manifest)
    for (const wheel of [...artifact.wheels, ...lock.wheels]) {
      await unpackPrimaryRuntimeWheel(await downloadPrimaryRuntimeAsset(wheel.url, wheel.sha256, paths.downloads), entries.pythonPackages)
    }
    prunePrimaryRuntimePythonTests(entries.pythonPackages)
    writeFileSync(join(output, 'runtime.json'), `${JSON.stringify(manifest, undefined, 2)}\n`)
    const destination = join(paths.runtime, 'primary-runtime')
    rmSync(destination, { recursive: true, force: true })
    await copyPrimaryRuntime(output, destination, manifest)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  const require = createRequire(import.meta.url)
  await prepareOfficeSkillAssets(join(dirname(require.resolve('@deepseek-ai/dsh-skill-office/package.json')), 'assets'),
    join(paths.runtime, 'office-skills'))
}

/**
 * Execute the native payload's interpreters, package manager and Python libraries.
 * @param root - Final payload directory, including any platform signatures.
 * @param environment - Scrubbed subprocess environment; defaults to excluding credential-shaped names.
 */
export function smokePrimaryRuntime(root: string, environment: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/(?:KEY|SECRET|TOKEN|PASSWORD)/iu.test(name)),
)): void {
  const manifest = parsePrimaryRuntime(JSON.parse(readFileSync(join(root, 'runtime.json'), 'utf8')))
  if (manifest.platform !== process.platform || manifest.arch !== process.arch) return
  if (Object.keys(manifest.pythonPackages).length === 0) throw new Error('primary runtime: missing Python distribution versions; prepare the payload before running its smoke checks.')
  const entries = workspaceDependencyPaths(root, manifest)
  if (manifest.platform !== 'win32') {
    const interpreter = `python${manifest.python.split('.').slice(0, 2).join('.')}`
    for (const name of ['python', 'python3']) {
      const path = join(dirname(entries.python), name)
      if (!lstatSync(path).isSymbolicLink() || readlinkSync(path) !== interpreter) {
        throw new Error(`primary runtime: Python commands must be relative aliases of ${interpreter}`)
      }
    }
    if (!lstatSync(join(dirname(entries.python), interpreter)).isFile()) throw new Error('primary runtime: versioned Python must be a regular file')
  }
  const options = { stdio: 'inherit', timeout: 120_000, env: environment } as const
  execFileSync(entries.python, ['-I', '-B', '-c', 'import decimal, xml.parsers.expat, lzma, uuid, numpy, pandas; assert numpy.arange(4).sum() == 6; assert pandas.DataFrame({"n": [1, 2]}).n.sum() == 3'], options)
  execFileSync(entries.python, ['-I', '-B', join(import.meta.dirname, 'smoke.py'), JSON.stringify(manifest.pythonPackages),
    manifest.python], options)
  execFileSync(entries.python, ['-I', '-B', '-m', 'pip', 'check'], options)
  if (entries.node !== undefined) execFileSync(entries.node, ['-e', `if (process.versions.node !== ${JSON.stringify(manifest.node)}) process.exit(1)`], options)
  if (entries.pnpm !== undefined && entries.node !== undefined) execFileSync(entries.node, [entries.pnpm, '--version'], options)
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    target: { type: 'string' }, output: { type: 'string' }, cache: { type: 'string' },
    'python-only': { type: 'boolean', default: false },
  } })
  if (!values.target || !Object.hasOwn(lock.targets, values.target) || !values.output) {
    throw new Error(`Usage: pnpm run prepare:primary-runtime --target <${Object.keys(lock.targets).join('|')}> --output <directory> [--cache <directory>] [--python-only]`)
  }
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
  const output = resolve(values.output)
  await preparePrimaryRuntime({
    target: values.target as PrimaryRuntimeTarget, output,
    cache: values.cache ?? join(tmpdir(), 'dsh-primary-runtime-downloads'), version,
    pythonOnly: values['python-only'],
  })
  smokePrimaryRuntime(join(output, 'primary-runtime'))
}
