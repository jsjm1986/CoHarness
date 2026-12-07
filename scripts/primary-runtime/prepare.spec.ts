import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { expect, it, vi } from 'vitest'
import { downloadPrimaryRuntimeAsset, prepareOfficeSkillAssets, primaryRuntimePayloadDigest, smokePrimaryRuntime, unpackPrimaryRuntimeWheel } from './prepare.ts'
import { declareRuntimeLockContract } from './lock-contract.ts'
import lock from './lock.json' with { type: 'json' }

it('covers every SDK wheel target with the shared interpreter lock', () => {
  const platforms = JSON.parse(readFileSync(new URL('../../python/sdk-runtime/platforms.json', import.meta.url), 'utf8')) as Record<string, unknown>
  expect(Object.keys(lock.targets).sort()).toEqual(Object.keys(platforms).map(target => target.replace('macos-', 'mac-')).sort())
})

const libraryWheel = Buffer.from('UEsDBAoAAAAAAASeLl0sYMPjDAAAAAwAAAAJAAAAc2FtcGxlLnB5c2FtcGxlID0gNDIKUEsBAh4DCgAAAAAABJ4uXSxgw+MMAAAADAAAAAkAAAAAAAAAAQAAAKSBAAAAAHNhbXBsZS5weVBLBQYAAAAAAQABADcAAAAzAAAAAAA=', 'base64')
const relocatedWheel = Buffer.from('UEsDBAoAAAAAAASeLl3x0Nj9FAAAABQAAAAeAAAAc2FtcGxlLTEuMC5kYXRhL3NjcmlwdHMvc2FtcGxlcmVxdWlyZXMgcmVsb2NhdGlvbgpQSwECHgMKAAAAAAAEni5d8dDY/RQAAAAUAAAAHgAAAAAAAAABAAAApIEAAAAAc2FtcGxlLTEuMC5kYXRhL3NjcmlwdHMvc2FtcGxlUEsFBgAAAAABAAEATAAAAFAAAAAAAA==', 'base64')
const externalLibraryWheel = Buffer.from('UEsDBBQAAAAAAAAAIVyBOE8OHAAAABwAAAAhAAAAc2FtcGxlLTEuMC5kYXRhL3B1cmVsaWIvc2FtcGxlLnB5cmVxdWlyZXMgbGlicmFyeSByZWxvY2F0aW9uClBLAQIUAxQAAAAAAAAAIVyBOE8OHAAAABwAAAAhAAAAAAAAAAAAAACAAQAAAABzYW1wbGUtMS4wLmRhdGEvcHVyZWxpYi9zYW1wbGUucHlQSwUGAAAAAAEAAQBPAAAAWwAAAAAA', 'base64')

function zipWithEntryMode(path: string, contents: string, mode: number): Buffer {
  const archive = Buffer.from(zipSync({ [path]: Buffer.from(contents) }))
  const centralDirectory = archive.indexOf(Buffer.from('504b0102', 'hex'))
  if (centralDirectory < 0) throw new Error('fixture ZIP is missing its central directory')
  archive.writeUInt32LE((mode << 16) >>> 0, centralDirectory + 38)
  return archive
}

declareRuntimeLockContract(lock, primaryRuntimePayloadDigest)

it('reports missing distribution metadata before trying to execute a stale native payload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-stale-runtime-'))
  try {
    await writeFile(join(root, 'runtime.json'), JSON.stringify({ desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
      components: { python: '3.12.14', numpy: '2.3.5', pandas: '3.0.1' } }))
    expect(() => { smokePrimaryRuntime(root) }).toThrow('missing Python distribution versions; prepare the payload')
  } finally { await rm(root, { recursive: true, force: true }) }
})

// Native Windows payloads require python.exe rather than POSIX interpreter aliases.
it.skipIf(process.platform === 'win32')('rejects expanded interpreter aliases in the native payload smoke', async () => {
  const root = await mkdtemp(join(tmpdir(), 'primary-expanded-aliases-'))
  try {
    await writeFile(join(root, 'runtime.json'), JSON.stringify({ desktopVersion: '1', platform: process.platform, arch: process.arch,
      python: '3.12.14', pythonPackages: { numpy: '2.3.5' } }))
    await mkdir(join(root, 'dependencies/python/bin'), { recursive: true })
    for (const name of ['python', 'python3', 'python3.12']) await writeFile(join(root, 'dependencies/python/bin', name), 'interpreter')
    expect(() => { smokePrimaryRuntime(root) }).toThrow('Python commands must be relative aliases')
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('extracts a hash-verified cached library without a Python installer or network request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-wheel-'))
  try {
    const hash = createHash('sha256').update(libraryWheel).digest('hex')
    const archive = join(root, hash)
    await writeFile(archive, libraryWheel)
    const original = await stat(archive)
    expect(await downloadPrimaryRuntimeAsset('https://unused.invalid/library.whl', hash, root)).toBe(archive)
    const reused = await stat(archive)
    expect(reused.ino).toBe(original.ino)
    expect(reused.mtimeMs).toBe(original.mtimeMs)
    await unpackPrimaryRuntimeWheel(archive, join(root, 'site-packages'))
    expect(await readFile(join(root, 'site-packages/sample.py'), 'utf8')).toBe('sample = 42\n')
    await writeFile(archive, 'corrupt archive')
    await expect(downloadPrimaryRuntimeAsset('https://unused.invalid/library.whl', hash, root)).rejects.toThrow('checksum mismatch')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('validates the digest before using its cache name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-digest-'))
  const untouched = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected download'))
  try {
    for (const digest of ['short', 'b'.repeat(127)]) {
      await expect(downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root, 'sha512')).rejects.toThrow(/SHA-512.*hexadecimal/i)
    }
    expect(untouched).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])
  } finally {
    untouched.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('streams a SHA-512 download once for overlapping cache requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-stream-'))
  const bytes = Buffer.from('pinned archive from the release fixture')
  const digest = createHash('sha512').update(bytes).digest('hex')
  const requested = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    requested.resolve(undefined)
    await resume.promise
    const response = new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.subarray(0, 9))
      controller.enqueue(bytes.subarray(9))
      controller.close()
    } }))
    vi.spyOn(response, 'arrayBuffer').mockRejectedValue(new Error('expected streaming response'))
    return response
  })
  const first = downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root, 'sha512')
  const settled = Promise.allSettled([first])
  try {
    await requested.promise
    const second = downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root, 'sha512')
    const both = Promise.all([first, second])
    resume.resolve(undefined)
    expect(await both).toEqual([join(root, digest), join(root, digest)])
    expect(fetched).toHaveBeenCalledTimes(1)
    expect(await readFile(join(root, digest))).toEqual(bytes)
    expect(await readdir(root)).toEqual([digest])
  } finally {
    resume.resolve(undefined)
    await settled
    fetched.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('enforces the archive byte limit on chunked responses and cached files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-limit-'))
  const bytes = Buffer.from('ordinary but larger than the fixture limit')
  const digest = createHash('sha256').update(bytes).digest('hex')
  vi.stubEnv('DSH_RESOURCE_DOWNLOAD_MAX_BYTES', '8')
  const download = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes))
  try {
    await expect(downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root)).rejects.toThrow(/byte limit/i)
    expect(await readdir(root)).toEqual([])
    await writeFile(join(root, digest), bytes)
    await expect(downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root)).rejects.toThrow(/byte limit/i)
    expect(download).toHaveBeenCalledTimes(1)
    expect(await readFile(join(root, digest))).toEqual(bytes)
  } finally {
    download.mockRestore()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})

it('cancels a response whose declared length exceeds the archive limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-length-'))
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({ cancel })
  const download = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { headers: { 'Content-Length': '10' } }))
  vi.stubEnv('DSH_RESOURCE_DOWNLOAD_MAX_BYTES', '8')
  try {
    await expect(downloadPrimaryRuntimeAsset('https://example.invalid/asset', '0'.repeat(64), root)).rejects.toThrow(/byte limit/i)
    expect(cancel).toHaveBeenCalledOnce()
    expect(await readdir(root)).toEqual([])
  } finally {
    download.mockRestore()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})

it('discards interrupted downloads and stale partial files before a retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-retry-'))
  const bytes = Buffer.from('complete archive')
  const digest = createHash('sha256').update(bytes).digest('hex')
  const request = vi.spyOn(globalThis, 'fetch')
  try {
    await writeFile(join(root, digest + '.partial'), 'previous interrupted download')
    request.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes.subarray(0, 3)) },
      pull(controller) { controller.error(new Error('connection interrupted')) },
    })))
    await expect(downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root)).rejects.toThrow('connection interrupted')
    expect(await readdir(root)).toEqual([])
    request.mockResolvedValueOnce(new Response('different content'))
    await expect(downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root)).rejects.toThrow('checksum mismatch')
    expect(await readdir(root)).toEqual([])
    request.mockResolvedValueOnce(new Response(bytes))
    await downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root)
    expect(await readFile(join(root, digest))).toEqual(bytes)
    expect(await readdir(root)).toEqual([digest])
  } finally {
    request.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('retries transient connect timeouts and 5xx responses while rejecting 4xx immediately', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-transient-retry-'))
  const bytes = Buffer.from('recovered archive bytes')
  const digest = createHash('sha256').update(bytes).digest('hex')
  vi.stubEnv('DSH_RESOURCE_DOWNLOAD_RETRY_DELAY_MS', '1')
  const request = vi.spyOn(globalThis, 'fetch')
  try {
    const connectTimeout = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    })
    request.mockRejectedValueOnce(connectTimeout)
    request.mockResolvedValueOnce(new Response('gateway error', { status: 503 }))
    request.mockResolvedValueOnce(new Response(bytes, { status: 200 }))
    expect(await downloadPrimaryRuntimeAsset('https://example.invalid/asset', digest, root)).toBe(join(root, digest))
    expect(request).toHaveBeenCalledTimes(3)
    expect(await readFile(join(root, digest))).toEqual(bytes)

    const missingDigest = createHash('sha256').update('missing').digest('hex')
    request.mockClear()
    request.mockResolvedValueOnce(new Response('not found', { status: 404 }))
    await expect(downloadPrimaryRuntimeAsset('https://example.invalid/missing', missingDigest, root)).rejects.toThrow('404')
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    request.mockRestore()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})

it('fully extracts a large deflate-compressed wheel entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-large-wheel-'))
  try {
    const expected = Buffer.alloc(1024 * 1024)
    // Seeded xorshift bytes keep the compressed entry larger than the stream buffers.
    let state = 26
    for (let index = 0; index < expected.length; index++) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      expected[index] = state & 255
    }
    const archive = join(root, 'large.whl')
    await writeFile(archive, zipSync({ 'large.bin': expected }, { level: 6 }))
    await unpackPrimaryRuntimeWheel(archive, root)
    // Native byte equality avoids a per-byte matcher traversal for this 1 MiB expected output.
    expect((await readFile(join(root, 'large.bin'))).equals(expected)).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('retains auxiliary wheel scripts without generating command wrappers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-wheel-'))
  try {
    const archive = join(root, 'relocated.whl')
    await writeFile(archive, relocatedWheel)
    await unpackPrimaryRuntimeWheel(archive, join(root, 'site-packages'))
    expect(await readFile(join(root, 'site-packages/sample-1.0.data/scripts/sample'), 'utf8')).toBe('requires relocation\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects library files requiring an unsupported installation scheme', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-wheel-'))
  try {
    const archive = join(root, 'relocated.whl')
    await writeFile(archive, externalLibraryWheel)
    await expect(unpackPrimaryRuntimeWheel(archive, join(root, 'site-packages'))).rejects.toThrow('unsupported installation paths')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects symlinks and traversal paths before writing outside the extraction root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-unsafe-zip-'))
  try {
    const destination = join(root, 'site-packages')
    const outside = join(root, 'outside.txt')
    const symlinkArchive = join(root, 'symlink.whl')
    await writeFile(symlinkArchive, zipWithEntryMode('link', '../../outside.txt', 0o120777))
    await expect(unpackPrimaryRuntimeWheel(symlinkArchive, destination)).rejects.toThrow('unsupported ZIP entry type')
    await expect(readFile(outside)).rejects.toMatchObject({ code: 'ENOENT' })

    const traversalArchive = join(root, 'traversal.whl')
    await writeFile(traversalArchive, zipSync({ '../outside.txt': Buffer.from('escaped') }))
    await expect(unpackPrimaryRuntimeWheel(traversalArchive, destination)).rejects.toThrow(/unsafe ZIP path|invalid relative path/u)
    await expect(readFile(outside)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects duplicate ZIP paths instead of replacing an earlier entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-duplicate-zip-'))
  try {
    const archive = join(root, 'duplicate.whl')
    const file = Buffer.from(zipSync({ 'sample.py': Buffer.from('first = 1\n') }))
    const duplicate = Buffer.from(file)
    const centralDirectory = duplicate.indexOf(Buffer.from('504b0102', 'hex'))
    if (centralDirectory < 0) throw new Error('fixture ZIP is missing its central directory')
    const nameLength = duplicate.readUInt16LE(centralDirectory + 28)
    const extraLength = duplicate.readUInt16LE(centralDirectory + 30)
    const commentLength = duplicate.readUInt16LE(centralDirectory + 32)
    const entryLength = 46 + nameLength + extraLength + commentLength
    const endRecord = duplicate.indexOf(Buffer.from('504b0506', 'hex'))
    const firstEntry = duplicate.subarray(centralDirectory, centralDirectory + entryLength)
    const repeatedEntry = Buffer.from(firstEntry)
    const originalLocalOffset = repeatedEntry.readUInt32LE(42)
    repeatedEntry.writeUInt32LE(originalLocalOffset, 42)
    const central = Buffer.concat([duplicate.subarray(centralDirectory, centralDirectory + entryLength), repeatedEntry])
    const prefix = duplicate.subarray(0, centralDirectory)
    const suffix = duplicate.subarray(endRecord)
    const result = Buffer.concat([prefix, central, suffix])
    result.writeUInt16LE(2, result.length - 14)
    result.writeUInt16LE(2, result.length - 12)
    result.writeUInt32LE(central.length, result.length - 10)
    result.writeUInt32LE(prefix.length, result.length - 6)
    await writeFile(archive, result)
    await expect(unpackPrimaryRuntimeWheel(archive, join(root, 'site-packages'))).rejects.toThrow('duplicate ZIP path')
    await expect(readFile(join(root, 'site-packages/sample.py'), 'utf8')).resolves.toBe('first = 1\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('copies complete Office resources outside the application archive and removes obsolete assets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-office-assets-'))
  try {
    const source = join(root, 'package', 'assets')
    const destination = join(root, 'Contents', 'Resources', 'runtime', 'office-skills')
    await mkdir(source, { recursive: true })
    for (const name of ['office-docx', 'office-pptx', 'office-xlsx']) {
      await mkdir(join(source, name))
      await writeFile(join(source, name, 'SKILL.md'), `# ${name}\n`)
    }
    await prepareOfficeSkillAssets(source, destination)
    await writeFile(join(destination, 'obsolete.py'), 'old helper')
    await prepareOfficeSkillAssets(source, destination)
    for (const name of ['office-docx', 'office-pptx', 'office-xlsx']) {
      expect(await readFile(join(destination, name, 'SKILL.md'), 'utf8')).toBe(`# ${name}\n`)
    }
    await expect(readFile(join(destination, 'obsolete.py'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('gives Python-only payloads a distinct identity', () => {
  expect(primaryRuntimePayloadDigest('linux-x64', lock, undefined)).not.toBe(primaryRuntimePayloadDigest('linux-x64', lock, '11.7.0'))
})

it('keeps carrier pnpm versions aligned with the shared payload build', () => {
  const root = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    packageManager: string
    devDependencies: { pnpm: string }
  }
  const pluginManager = JSON.parse(readFileSync(new URL('../../packages/boot/plugin-manager/package.json', import.meta.url), 'utf8')) as {
    devDependencies: { pnpm: string }
  }
  expect(pluginManager.devDependencies.pnpm).toBe(root.devDependencies.pnpm)
  expect(root.packageManager).toBe(`pnpm@${root.devDependencies.pnpm}`)
})
