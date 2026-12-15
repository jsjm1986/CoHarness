/** Exercise pre-commit failures with in-memory operations only. */
import { expect, it, vi } from 'vitest'
import { writeAtomic } from '../src/atomic.ts'

const io = vi.hoisted(() => ({
  writeFile: vi.fn(),
  sync: vi.fn(),
  close: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(),
}))
vi.mock('node:fs/promises', () => ({
  open: async () => io,
  rename: io.rename,
  rm: io.rm,
}))

it.each(['writeFile', 'sync', 'close', 'rename'] as const)(
  'preserves the %s error when temporary file cleanup also fails',
  async (step) => {
    vi.clearAllMocks()
    const original = new Error(step)
    io[step].mockRejectedValueOnce(original)
    if (step === 'sync') {
      io.close.mockRejectedValueOnce(new Error('close'))
    } else {
      io.rm.mockRejectedValueOnce(new Error('remove'))
    }

    await expect(writeAtomic('record.json', '{}')).rejects.toBe(original)
    expect(io.close).toHaveBeenCalledOnce()
    expect(io.rename).toHaveBeenCalledTimes(step === 'rename' ? 1 : 0)
    expect(io.rm).toHaveBeenCalledOnce()
  },
)
