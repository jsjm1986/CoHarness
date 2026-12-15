/** In-memory reuse checks for an existing workspace runtime. */
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { installPrimaryRuntime } from '../src/primary-runtime.ts'

const { stat, stage } = vi.hoisted(() => ({ stat: vi.fn(), stage: vi.fn() }))
vi.mock('@deepseek-ai/dsh-atomic-write', () => ({
  withFileLock: (_root: string, install: () => Promise<unknown>) => install(),
}))
vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(),
  realpath: (path: string) => path,
  lstat: () => ({ isSymbolicLink: () => false }),
  readFile: () => JSON.stringify({
    desktopVersion: 'test', platform: process.platform, arch: process.arch,
    components: { python: '3.12.1', node: '24.0.0', pnpm: '1.0.0', numpy: '1.0.0', pandas: '1.0.0' },
  }),
  stat,
  mkdtemp: stage,
}))

it('reports how to repair a matching but incomplete installation without replacing added packages', async () => {
  const source = resolve('virtual-payload')
  const root = resolve('virtual-root')
  stat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
  await expect(installPrimaryRuntime(source, root)).rejects.toThrow('move the installation aside')
  expect(stage).not.toHaveBeenCalled()
  const restored = await installPrimaryRuntime(source, root)
  expect(restored.nodePackages).toBe(join(root, 'dependencies', 'node', 'node_modules'))
  expect(stat).toHaveBeenCalledTimes(6)
  expect(stage).not.toHaveBeenCalled()
})
