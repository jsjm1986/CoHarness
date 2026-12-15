/** The file clock ModuleFiles compares module files with. */
import * as fs from 'node:fs'
import { expect, it, vi } from 'vitest'
import { ModuleFiles } from '../src/module-files.ts'

vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>() }))

it('reads the time from a new marker file and removes it', () => {
  const created = vi.spyOn(fs, 'mkdtempSync')
  try {
    const time = new ModuleFiles().now()
    expect(time).toBeGreaterThan(0)
    const directory = created.mock.results[0]?.value as string
    expect(fs.existsSync(directory)).toBe(false)
  } finally { created.mockRestore() }
})

it('falls back to the system clock when no marker can be created', () => {
  const created = vi.spyOn(fs, 'mkdtempSync').mockImplementationOnce(() => { throw new Error('read-only') })
  try {
    const before = Date.now()
    expect(new ModuleFiles().now()).toBeGreaterThanOrEqual(before)
  } finally { created.mockRestore() }
})

it.each(['writeFileSync', 'statSync'] as const)('falls back to the clock and removes the directory after %s fails', (method) => {
  const created = vi.spyOn(fs, 'mkdtempSync')
  const failed = vi.spyOn(fs, method).mockImplementationOnce(() => { throw new Error('marker unavailable') })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1234)
  try {
    expect(new ModuleFiles().now()).toBe(1234)
    expect(failed).toHaveBeenCalledOnce()
    expect(fs.existsSync(created.mock.results[0]?.value as string)).toBe(false)
  } finally {
    clock.mockRestore()
    failed.mockRestore()
    created.mockRestore()
  }
})
