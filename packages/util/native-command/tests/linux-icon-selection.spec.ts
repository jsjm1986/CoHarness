/** Linux handler selection with in-memory desktop entries and command responses. */
import { expect, it, vi } from 'vitest'
import { linuxFileApplications } from '../src/file-applications-linux.ts'
import { desktopApplicationIcon } from '../src/desktop-entry.ts'
import type { NativeCommandRunner } from '../src/runner.ts'

vi.mock('node:fs/promises', () => ({
  readdir: async () => [{ name: 'viewer.desktop', isDirectory: () => false }],
  readFile: async () => '[Desktop Entry]\nName=Viewer\nIcon=viewer\n',
}))
vi.mock('../src/desktop-entry.ts', { spy: true })

it('reads Linux icons for display only and keeps the same handler for launch validation', async () => {
  const icon = vi.mocked(desktopApplicationIcon).mockResolvedValue(null)
  const run: NativeCommandRunner = async command => ({
    stdout: command === 'gio' ? 'standard::content-type: text/plain' : 'Default application: viewer.desktop',
    stderr: '',
  })
  const query = (display: boolean) => linuxFileApplications(
    'sample', new AbortController().signal, run, { HOME: '/sample', XDG_DATA_DIRS: '' }, display,
  )
  const handlers = await query(false)
  expect(handlers).toMatchObject([{ name: 'Viewer', default: true, icon: null }])
  expect(icon).not.toHaveBeenCalled()
  expect(await query(true)).toEqual(handlers)
  expect(icon).toHaveBeenCalledOnce()
})
