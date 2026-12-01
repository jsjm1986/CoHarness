/** Absolute operating-system executables used by the Windows Gateway. */
import { win32 } from 'node:path'

const executables = {
  'powershell.exe': ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
  'taskkill.exe': ['taskkill.exe'],
} as const

/**
 * Resolve a Gateway-owned Windows command under the launching system directory.
 * @param name - built-in control executable.
 * @param systemRoot - Windows directory from the operating system's launch environment.
 * @returns the executable path without consulting the working directory or PATH.
 */
export function windowsSystemExecutable(name: keyof typeof executables, systemRoot = process.env.SystemRoot): string {
  if (systemRoot === undefined || !/^[A-Za-z]:[\\/]/u.test(systemRoot)) throw new Error('Windows SystemRoot must be an absolute drive path')
  return win32.join(systemRoot, 'System32', ...executables[name])
}
