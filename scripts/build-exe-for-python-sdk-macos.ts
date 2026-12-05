/** Rebuild the Python carrier's Node loader addon from its matched upstream macOS sources. */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, glob, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { x as extractTar } from 'tar'
import platforms from '../python/sdk-runtime/platforms.json' with { type: 'json' }
import { downloadPrimaryRuntimeAsset } from './primary-runtime/prepare.ts'

const version = '0.1.6'
const commit = 'ed3747ea17f5f2b332d218c6c54e2effa3e9babb'
const source = {
  url: `https://codeload.github.com/deepseek-ai/dsh-node-addon-require-builtin/tar.gz/${commit}`,
  sha256: '7d19c4965e73142685f976fb40390f8d3bb8bd943ff7588e63efe4c440638bf3',
}
const headers = {
  url: 'https://registry.npmjs.org/node-addon-api/-/node-addon-api-8.9.0.tgz',
  sha256: '19b87e2ce3a77fec0121ac97d7db088aae28aacfff481adab50d5f61b70e68f4',
}

/**
 * Replace every platform copy with the same N-API product compiled for the wheel's macOS minimum.
 * @param staging - Symlink-free, frozen production dependency tree.
 * @param arch - Node architecture of the macOS wheel.
 */
export async function prepareMacosBuiltinAddon(staging: string, arch: 'x64' | 'arm64'): Promise<void> {
  const platform = `darwin-${arch}`
  const locations: string[] = []
  for await (const path of glob(`**/node_modules/node-addon-require-builtin-${platform}/package.json`, { cwd: staging })) {
    const manifest = JSON.parse(await readFile(join(staging, path), 'utf8')) as { version: string }
    if (manifest.version !== version) throw new Error(`${path} is ${manifest.version}, macOS addon sources are pinned to ${version}`)
    locations.push(path)
  }
  if (locations.length === 0) throw new Error(`missing installed node-addon-require-builtin-${platform}`)
  if (process.platform !== 'darwin') throw new Error('Building the macOS runtime addon requires the macOS compiler and SDK.')
  const work = await mkdtemp(join(tmpdir(), 'dsh-macos-addon-'))
  try {
    const sourceArchive = await downloadPrimaryRuntimeAsset(source.url, source.sha256, work)
    const headerArchive = await downloadPrimaryRuntimeAsset(headers.url, headers.sha256, work)
    await extractTar({ file: sourceArchive, cwd: work, strip: 1 })
    const include = join(work, 'node_modules/node-addon-api')
    await mkdir(include, { recursive: true })
    await extractTar({ file: headerArchive, cwd: include, strip: 1 })
    const compiler = join(work, 'target-clang')
    const cpu = arch === 'arm64' ? 'arm64' : 'x86_64'
    const [, major, minor] = platforms[`macos-${arch}`].tag.split('_')
    await writeFile(compiler, `#!/bin/sh\nexec xcrun clang++ -arch ${cpu} "$@"\n`, { mode: 0o700 })
    execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(work, 'scripts/build.ts')], {
      cwd: work, stdio: 'inherit', env: {
        ...process.env, CXX: compiler, MACOSX_DEPLOYMENT_TARGET: `${major}.${minor}`,
        NARB_BACKEND: 'napi', NARB_PRODUCT: 'require-builtin', NARB_BUILD_OUTPUT: 'prebuild', NAPI_VERSION: '9',
      },
    })
    const compilerPlatform = `darwin-${process.arch}`
    const binary = join(work, 'packages/require-builtin', compilerPlatform, 'prebuilt', `${compilerPlatform}-napi-v9.node`)
    execFileSync('lipo', [binary, '-verify_arch', cpu])
    execFileSync('python3', [join(import.meta.dirname, 'check-macos-deployment-target.py'), '--platform', `macos-${arch}`, binary], { stdio: 'inherit' })
    for (const path of locations) {
      const directory = join(staging, dirname(path))
      const payload = join(directory, 'prebuilt', `${platform}-napi-v9.node`)
      await copyFile(join(work, 'LICENSE'), join(directory, 'LICENSE.require-builtin.md'))
      await copyFile(join(include, 'LICENSE.md'), join(directory, 'LICENSE.node-addon-api.md'))
      // Replacing the directory entry preserves pnpm store files shared by hard link.
      const temporary = `${payload}.${randomUUID()}`
      try {
        await copyFile(binary, temporary)
        await rename(temporary, payload)
      } finally {
        await rm(temporary, { force: true })
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
