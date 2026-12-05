/** Gateway Windows control commands resolve to the installed operating-system programs. */
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { windowsSystemExecutable } from '../src/windows-system-executable.ts'

it('resolves control executables under a drive-rooted Windows directory', () => {
  const root = 'D:\\Windows Test'
  expect(windowsSystemExecutable('powershell.exe', root)).toBe('D:\\Windows Test\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  expect(windowsSystemExecutable('taskkill.exe', root)).toBe('D:\\Windows Test\\System32\\taskkill.exe')
  for (const relative of ['', 'Windows', 'C:Windows', '\\Windows']) {
    expect(() => windowsSystemExecutable('powershell.exe', relative)).toThrow('absolute drive path')
  }
})

it.runIf(process.platform === 'win32')('starts the installed PowerShell on Windows without a PATH search', async () => {
  const executable = windowsSystemExecutable('powershell.exe')
  const { stdout } = await promisify(execFile)(executable, ['-NoProfile', '-NonInteractive', '-Command', '$PSHOME'], {
    env: { ...process.env, PATH: '' }, timeout: 15_000,
  })
  expect(win32.normalize(stdout.trim()).toLowerCase()).toBe(win32.dirname(executable).toLowerCase())
}, 17_000)
