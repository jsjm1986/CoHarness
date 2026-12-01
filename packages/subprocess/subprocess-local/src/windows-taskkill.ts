/** Tree signalling through the Windows installation that launched the Host. */
import { spawnSync } from 'node:child_process'
import { win32 } from 'node:path'

/**
 * Signal a Windows process tree using the system copy of taskkill. An absent
 * root PID, unavailable system directory, or failed signal leaves exit
 * verification to the caller.
 * @param pid - root process ID, if the spawn published one.
 * @param force - whether to use forced termination.
 * @param timeoutMs - owning operation's signal deadline in milliseconds.
 */
export function signalWindowsTree(pid: number | undefined, force: boolean, timeoutMs: number): void {
  const systemRoot = process.env.SystemRoot
  if (pid === undefined || pid <= 0 || systemRoot === undefined || !/^[A-Za-z]:[\\/]/u.test(systemRoot)) return
  spawnSync(win32.join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', ...force ? ['/F'] : []], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: Math.ceil(timeoutMs),
    killSignal: 'SIGKILL',
  })
}
