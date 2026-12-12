/** Win32 API inputs backed by real POSIX process identities for the Loader terminal regression. */
import assert from 'node:assert/strict'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import childProcess from 'node:child_process'

export function installWindowsObservationInput(inspectorEntry, posix, ownedPids) {
  const require = createRequire(inspectorEntry), koffi = require('koffi')
  const originalLoad = koffi.load, originalSpawnSync = childProcess.spawnSync
  const originalCommand = childProcess.execFileSync
  const originalSystemRoot = process.env.SystemRoot
  process.env.SystemRoot = 'R:\\Windows'
  let unavailable = false, error = 18, nextHandle = 2000n, row = 0, rows = []
  let processEntry, fileTime
  const handles = new Map()
  const writeRow = entry => {
    const value = rows[row]
    if (value === undefined) { error = 18; return 0 }
    koffi.encode(entry, processEntry, value)
    return 1
  }
  const operations = {
    GetLastError: () => error,
    CreateToolhelp32Snapshot: () => {
      rows = originalCommand('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map(line => {
        const [pid, parentPid] = line.trim().split(/\s+/u).map(Number)
        assert.ok(Number.isSafeInteger(pid) && Number.isSafeInteger(parentPid))
        return { th32ProcessID: pid, th32ParentProcessID: parentPid }
      })
      return 1000n
    },
    Process32FirstW: (_snapshot, entry) => { row = 0; return writeRow(entry) },
    Process32NextW: (_snapshot, entry) => { row++; return writeRow(entry) },
    OpenProcess: (_access, _inherit, pid) => {
      if (unavailable && ownedPids().includes(pid)) { error = 5; return 0n }
      const identity = posix.snapshot().tree(pid).find(member => member.pid === pid)
      if (identity === undefined || !posix.isAlive(identity)) { error = 87; return 0n }
      const handle = nextHandle++
      handles.set(handle, identity)
      return handle
    },
    GetProcessTimes: (handle, creation) => {
      const identity = handles.get(handle)
      assert.ok(identity !== undefined)
      // Preserve monotonic creation order so parent-before-child PID-reuse checks match real Win32 FILETIME semantics.
      const parsed = /^(\d+)(?::(\d{1,6}))?$/u.exec(identity.started)
      assert.ok(parsed, `Unexpected POSIX process start time: ${identity.started}`)
      const value = parsed[2] === undefined ? BigInt(parsed[1]) : BigInt(parsed[1]) * 1_000_000n + BigInt(parsed[2])
      koffi.encode(creation, fileTime, {
        dwHighDateTime: Number((value >> 32n) & 0xffff_ffffn),
        dwLowDateTime: Number(value & 0xffff_ffffn),
      })
      return 1
    },
    WaitForSingleObject: handle => {
      const identity = handles.get(handle)
      assert.ok(identity !== undefined)
      return posix.isAlive(identity) ? 0x102 : 0
    },
    CloseHandle: handle => { handles.delete(handle); return 1 },
  }
  koffi.load = function (library, ...args) {
    if (library !== 'kernel32.dll') return originalLoad.call(this, library, ...args)
    return { func: (_convention, name, _result, types) => {
      assert.ok(name in operations, `Unexpected Win32 operation: ${name}`)
      if (name === 'Process32FirstW') processEntry = types[1].ref
      if (name === 'GetProcessTimes') fileTime = types[1].ref
      return operations[name]
    } }
  }
  childProcess.spawnSync = (...args) => {
    if (args[0] !== 'R:\\Windows\\System32\\taskkill.exe') return originalSpawnSync(...args)
    const pid = Number(args[1][1])
    assert.ok(ownedPids().includes(pid), 'Only the fixture terminal and its captured descendant may receive taskkill')
    const identity = posix.snapshot().tree(pid).find(member => member.pid === pid)
    if (identity !== undefined) posix.signalProcess(identity, args[1].includes('/F') ? 'SIGKILL' : 'SIGTERM')
    return { status: 0, signal: null, stdout: null, stderr: null, pid: 0, output: [] }
  }
  syncBuiltinESMExports()
  return {
    setUnavailable(value) { unavailable = value },
    restore() {
      if (originalSystemRoot === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = originalSystemRoot
      koffi.load = originalLoad
      childProcess.spawnSync = originalSpawnSync
      syncBuiltinESMExports()
    },
  }
}
