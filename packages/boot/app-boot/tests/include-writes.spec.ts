/** Publication of overlapping writes from two file-backed entry trees. */

import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Include } from '@deepseek-ai/cordis-plugin-include'
import { boot } from '../src/index.ts'

vi.mock('node:fs/promises', { spy: true })

it('keeps each Include write intact when two instances publish to the same file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-include-writes-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const file = join(dir, 'shared.json')
  const config = join(dir, 'cordis.yml')
  writeFileSync(file, '[]')
  writeFileSync(config, ['first', 'second'].map(id =>
    `- id: ${id}\n  name: cordis:include\n  config: { path: ./shared.json }\n`,
  ).join(''))
  const ctx = await boot('dsh-test-bin', config)
  const first = ctx.loader.resolve('include:first').subtree as Include
  const second = ctx.loader.resolve('include:second').subtree as Include
  const paused = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  vi.mocked(rename).mockImplementationOnce(async (source, target) => {
    paused.resolve(undefined)
    await release.promise
    renameSync(source, target)
  })
  try {
    await first.create({ name: 'first', disabled: true })
    const firstDone = first.stop()
    await paused.promise
    await second.create({ name: 'second', disabled: true })
    await second.stop()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject([{ name: 'second' }])
    release.resolve(undefined)
    await firstDone
    const written = JSON.parse(readFileSync(file, 'utf8')) as { name: string }[]
    expect(written.map(entry => entry.name).sort()).toEqual(['first', 'second'])
    expect(readdirSync(dir).sort()).toEqual(['cordis.yml', 'shared.json'])
  } finally {
    release.resolve(undefined)
    await ctx.fiber.dispose()
  }
})
