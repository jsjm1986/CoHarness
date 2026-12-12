import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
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

// Load the installed pnpm patch so a missing patch fails the packaging tests.
const { prepareIntelSea } = createRequire(import.meta.url)('@yao-pkg/pkg/lib-es5/mach-o.js') as {
  prepareIntelSea: (file: string, run: (tool: string, args: string[]) => string) => void
}

function prepareWithSpace(...reports: string[]) {
  const file = '/private/tmp/SDK stage/dsh'
  const calls: string[][] = []
  const prepare = () => {
    prepareIntelSea(file, (tool, args) => {
      calls.push([tool, ...args])
      return args.includes('-show-space') ? reports.shift() ?? '' : ''
    })
  }
  return { calls, file, prepare }
}

it('leaves an Intel Node executable with enough Mach-O space intact until injection', () => {
  const { calls, file, prepare } = prepareWithSpace('  Available space:    2096\n')
  prepare()
  expect(calls).toEqual([['xcrun', 'vtool', '-show-space', file]])
})

it('recovers the exact space needed by the SEA segment and signature on Intel Node 24.24', () => {
  const { calls, file, prepare } = prepareWithSpace('Available space: 112', 'Available space: 168')
  prepare()
  expect(calls).toEqual([
    ['xcrun', 'vtool', '-show-space', file],
    ['codesign', '--remove-signature', file],
    ['xcrun', 'strip', '-S', '-no_uuid', file],
    ['xcrun', 'vtool', '-remove-source-version', '-output', file, file],
    ['xcrun', 'vtool', '-show-space', file],
  ])
})

it('refuses injection when the header is unreadable or still too small after preparation', () => {
  expect(prepareWithSpace('  Total: 2560').prepare).toThrow('did not report')
  expect(prepareWithSpace('Available space: 112', 'Available space: 167').prepare).toThrow('found 167')
})
