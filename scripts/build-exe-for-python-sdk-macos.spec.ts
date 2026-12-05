import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { prepareMacosBuiltinAddon } from './build-exe-for-python-sdk-macos.ts'

it('rejects a missing loader and a platform package that differs from the pinned source before building', async () => {
  const staging = await mkdtemp(join(tmpdir(), 'dsh-macos-loader-test-'))
  onTestFinished(() => rm(staging, { recursive: true, force: true }))
  await expect(prepareMacosBuiltinAddon(staging, 'arm64')).rejects.toThrow('missing installed node-addon-require-builtin-darwin-arm64')
  const installed = join(staging, 'node_modules/node-addon-require-builtin-darwin-arm64')
  await mkdir(installed, { recursive: true })
  await writeFile(join(installed, 'package.json'), JSON.stringify({ version: '0.1.10' }))
  await expect(prepareMacosBuiltinAddon(staging, 'arm64')).rejects.toThrow('0.1.10, macOS addon sources are pinned to 0.1.6')
})
