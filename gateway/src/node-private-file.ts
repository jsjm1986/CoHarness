/** Owner-private state-file checks: POSIX mode/uid boundaries and the Windows ACL equivalent. @module */
import { lstat, open } from 'node:fs/promises'
import { z } from 'zod'
import { runWindowsShellProbe } from './child-command.ts'

/** Declared private-file verdicts; each caller maps them to its own error type. */
export type PrivateFileState = 'private' | 'unreadable' | 'not-private'

/**
 * Resolves a path's owner-private ACL verdict on Windows. The default
 * {@link probeWindowsAclPrivate} spawns one PowerShell child per call, so
 * hot-path callers may inject a bounded resolver — only 'private' verdicts
 * are safe to replay.
 */
export type WindowsAclProbe = (file: string, signal?: AbortSignal) => Promise<PrivateFileState>

/** SIDs equivalent to the owner boundary on Windows: LocalSystem and the Administrators group. */
const WINDOWS_BOUNDARY_SIDS = new Set(['S-1-5-18', 'S-1-5-32-544'])

const windowsAclSchema = z.object({
  owner: z.string().regex(/^S-1(?:-[0-9]+)+$/u), deny: z.number().int().nonnegative().max(1024),
  sids: z.array(z.string().regex(/^S-1(?:-[0-9]+)+$/u)).max(64),
}).strict()

// SID translation keeps the owner check independent of display language and
// allows a SYSTEM-hosted agent to read operator-owned files.
function windowsPrivateProbe(requireReference:boolean):string {return '& { ' + [
  '$acl = if ([IO.Directory]::Exists($args[0])) { [IO.Directory]::GetAccessControl($args[0]) } else { [IO.File]::GetAccessControl($args[0]) }',
  '$sids = @(); $deny = 0',
  'foreach ($r in $acl.Access) { $sids += try { $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { "S-1-0-0" }; if ($r.AccessControlType -ne "Allow") { $deny++ } }',
  ...(requireReference?["$subject=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value", "$refAcl = if ([IO.Directory]::Exists($args[1])) { [IO.Directory]::GetAccessControl($args[1]) } else { [IO.File]::GetAccessControl($args[1]) }", "$reference=$refAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value", "$service=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value", "if ($subject -ne $reference -and $subject -ne $service -and $subject -ne 'S-1-5-18' -and $subject -ne 'S-1-5-32-544') { $deny++ }", '$mapped=@(); foreach ($s in $sids) { $mapped += if ($s -eq $service) { $subject } else { $s } }; $sids=$mapped']:[]),
  "'{{\"owner\":\"{0}\",\"deny\":{1},\"sids\":[\"{2}\"]}}' -f $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value,$deny,($sids -join '\",\"')",
].join('; ') + ' }'}

function aclArguments(script: string, ...paths: string[]): string[] {
  const argumentsText = paths.map(path => {
    const encoded = Buffer.from(path, 'utf16le').toString('base64')
    return `([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}')))`
  }).join(' ')
  const command = Buffer.from(`$ErrorActionPreference = 'Stop'\n${script} ${argumentsText}`, 'utf16le').toString('base64')
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', command]
}

// icacls `:r` replaces only the named trustee's grant, so the ACL is rebuilt
// exactly: inheritance cut and dropped, every existing rule removed, then the
// owner SID plus OS-boundary principals re-added. FileSystemAccessRule parses
// string trustees as NTAccount names, so SIDs are passed as SecurityIdentifier
// objects; a partial rebuild must fail rather than leave an empty DACL.
// Directory rules must inherit (ContainerInherit,ObjectInherit): without any
// inheritable ACE a child object falls back to the creator's token default
// DACL, which on Windows SYSTEM service tokens grants dozens of unrelated
// service SIDs and fails the privacy probe. Files get object-scoped rules.
const WINDOWS_ACL_TIGHTEN = '& { ' + [
  '$ErrorActionPreference = "Stop"',
  '$isDir = [IO.Directory]::Exists($args[0])',
  '$inherit = if ($isDir) { "ContainerInherit,ObjectInherit" } else { "None" }',
  '$acl = if ($isDir) { [IO.Directory]::GetAccessControl($args[0]) } else { [IO.File]::GetAccessControl($args[0]) }',
  '$acl.SetAccessRuleProtection($true, $false)',
  'foreach ($r in @($acl.Access)) { [void]$acl.RemoveAccessRule($r) }',
  '$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value',
  'foreach ($sid in @($owner, "S-1-5-18", "S-1-5-32-544")) { [void]$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), "FullControl", $inherit, "None", "Allow")) }',
  'if ($isDir) { [IO.Directory]::SetAccessControl($args[0], $acl) } else { [IO.File]::SetAccessControl($args[0], $acl) }',
].join('; ') + ' }'

/**
 * Check whether a state file stays private to its owning account.
 * POSIX verdicts come from already-opened handle metadata (uid + mode 0600);
 * Windows has no handle ACL query, so the file's ACL is resolved through
 * PowerShell and every grant must be the owner SID or an OS-boundary
 * principal — the reader's own account is irrelevant, which lets an
 * operator-written file stay private to a SYSTEM-hosted agent.
 * `O_NOFOLLOW` is inert on Windows, so the path is re-checked for a reparse
 * point first — the owning directory is still expected to be account-private.
 * @param file - absolute state-file path, used for the Windows ACL lookup.
 * @param info - stat result already read from the open handle.
 * @param maxBytes - declared size ceiling for the state document.
 * @param signal - caller cancellation for the Windows ACL probe.
 * @param aclProbe - Windows ACL verdict resolver; defaults to a fresh PowerShell spawn.
 * @returns 'private' when the file may hold credentials; otherwise a declared reason.
 */
export async function privateFileState(file: string, info: { isFile(): boolean; size: number; mode: number; uid: number },
  maxBytes: number, signal?: AbortSignal, aclProbe: WindowsAclProbe = probeWindowsAclPrivate): Promise<PrivateFileState> {
  if (!info.isFile() || info.size > maxBytes) return 'not-private'
  if (process.platform !== 'win32') {
    return (info.mode & 0o077) === 0 && info.uid === process.getuid!() ? 'private' : 'not-private'
  }
  return await windowsAclPrivate(file, signal, aclProbe)
}

// Foreign modification rights: DeleteSubdirectoriesAndFiles (0x40),
// Delete (0x10000), ChangePermissions (0x40000), TakeOwnership (0x80000),
// WriteExtendedAttributes (0x10), WriteAttributes (0x100), plus the GENERIC_ALL
// (0x10000000) and GENERIC_WRITE (0x40000000) aliases. Create-only grants
// (WriteData/CreateFiles 0x2, AppendData/CreateDirectories 0x4) are excluded:
// on a directory they let a stranger plant entries — which private checks then
// reject — but cannot rename, rewrite, or remove existing ones, matching the
// substitution attack the POSIX `mode & 0o022` ancestor test actually excludes.
const WINDOWS_MODIFY_RIGHTS_MASK = 0x500d0150

// Reports the owner SID, the count of non-Allow rules, and the count of Allow
// rules whose SID is outside the owner/OS boundary and whose rights include
// any modification-class bit from WINDOWS_MODIFY_RIGHTS_MASK. Both counts skip
// InheritOnly (PropagationFlags bit 2) rules — templates like CREATOR OWNER
// grant nothing on the directory itself, which is all the POSIX mode test sees.
function windowsProtectionProbe(mask: number,requireReferenceOwner: boolean,allowService: boolean):string { return '& { ' + [
  '$acl = if ([IO.Directory]::Exists($args[0])) { [IO.Directory]::GetAccessControl($args[0]) } else { [IO.File]::GetAccessControl($args[0]) }',
  '$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value',
  ...(allowService?['$service=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value']:[]),
  '$deny = 0; $foreign = 0',
  'foreach ($r in $acl.Access) { if (($r.PropagationFlags.value__ -band 2) -eq 0) { if ($r.AccessControlType -ne "Allow") { $deny++ } else { $sid = try { $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { "S-1-0-0" }; if ((($r.FileSystemRights.value__) -band ' + `0x${mask.toString(16)}` + ') -ne 0 -and $sid -ne $owner ' + (allowService ? '-and $sid -ne $service ' : '') + '-and $sid -ne "S-1-5-18" -and $sid -ne "S-1-5-32-544") { $foreign++ } } } }',
  ...(requireReferenceOwner ? ["$refAcl = if ([IO.Directory]::Exists($args[1])) { [IO.Directory]::GetAccessControl($args[1]) } else { [IO.File]::GetAccessControl($args[1]) }","$referenceOwner = [System.Security.Principal.NTAccount]::new($refAcl.Owner).Translate([System.Security.Principal.SecurityIdentifier]).Value","if ($owner -ne $referenceOwner -and $owner -ne 'S-1-5-18' -and $owner -ne 'S-1-5-32-544') { $foreign++ }"] : []),
  "'{{\"owner\":\"{0}\",\"deny\":{1},\"foreignWriters\":{2}}}' -f $owner,$deny,$foreign",
].join('; ') + ' }' }

/** @returns static PowerShell checks for a service's own SQLite store and protected ancestors. */
export function windowsServiceStoreAclChecks():string {
  return `function Test-HgwAcl($path,$private,$reference) {
    if($private) { $raw=${windowsPrivateProbe(true)} $path $reference
      $deny=[int][regex]::Match($raw,'"deny":(\\d+)').Groups[1].Value; $owner=[regex]::Match($raw,'"owner":"([^"]+)"').Groups[1].Value
      $sids=@(); foreach($m in [regex]::Matches([regex]::Match($raw,'"sids":\\[(.*?)\\]').Groups[1].Value,'"([^"]*)"')) { $sids += $m.Groups[1].Value }
      if($deny -ne 0 -or $sids.Count -eq 0) { throw 'private acl' }
      foreach($sid in $sids) { if($sid -notin @($owner,'S-1-5-18','S-1-5-32-544')) { throw 'foreign access' } }
    } else { $raw=${windowsProtectionProbe(WINDOWS_MODIFY_RIGHTS_MASK,false,true)} $path
      $deny=[int][regex]::Match($raw,'"deny":(\\d+)').Groups[1].Value; $foreign=[int][regex]::Match($raw,'"foreignWriters":(\\d+)').Groups[1].Value; $owner=[regex]::Match($raw,'"owner":"([^"]+)"').Groups[1].Value
      if($deny -ne 0 -or $foreign -ne 0 -or $owner -notin @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')) { throw 'ancestor acl' }
    }
  }`
}

const windowsProtectionSchema = z.object({
  owner: z.string().regex(/^S-1(?:-[0-9]+)+$/u), deny: z.number().int().nonnegative().max(1024),
  foreignWriters: z.number().int().nonnegative().max(1024),
}).strict()

/** Declared protected-directory verdicts for ancestor walks. */
export type ProtectedDirectoryState = 'protected' | 'unreadable' | 'unprotected'

/**
 * Check whether a directory is protected against substitution by foreign
 * principals, for callers scanning ancestors of a private store. POSIX verdicts
 * come from the mode (`mode & 0o022` — no group/other write) and device match
 * handled by the caller; Windows instead requires zero Deny rules and no Allow
 * rule granting modification-class rights to a SID outside the owner and the
 * OS-boundary principals — creation-only grants stay benign for the same
 * reason POSIX permits non-writable ancestors under shared parents.
 * @param directory - absolute directory path.
 * @param info - stat result already read from the path.
 * @param signal - caller cancellation for the Windows ACL probe.
 * @param ownerReference - optional reference owner for the object.
 * @returns 'protected' when foreign accounts cannot alter existing entries.
 */
export async function protectedDirectoryState(directory: string,
  info: { isDirectory(): boolean; mode: number }, signal?: AbortSignal, ownerReference?:string): Promise<ProtectedDirectoryState> {
  return info.isDirectory() ? protectedObjectState(directory,info.mode,false,signal,ownerReference) : 'unprotected'
}

/** Check an operator-owned release file that a separate Runtime account may read.
 * @param path - canonical regular file. @param info - open-file metadata. @param signal - cancellation for the ACL probe.
 * @returns whether other accounts are prevented from modifying this object.
 */
export async function protectedFileState(path:string,info:{isFile():boolean;mode:number},signal?:AbortSignal,ownerReference?:string):Promise<ProtectedDirectoryState>{
  return info.isFile() ? protectedObjectState(path,info.mode,true,signal,ownerReference) : 'unprotected'
}

async function protectedObjectState(directory:string,mode:number,file:boolean,signal?:AbortSignal,ownerReference?:string):Promise<ProtectedDirectoryState>{
  if (process.platform !== 'win32') return (mode & 0o022) === 0 ? 'protected' : 'unprotected'
  const link = await lstat(directory).catch(() => undefined)
  if (link === undefined) return 'unreadable'
  if (link.isSymbolicLink()) return 'unprotected'
  const probe = await runWindowsShellProbe(
    aclArguments(windowsProtectionProbe(WINDOWS_MODIFY_RIGHTS_MASK | (file ? 6 : 0), ownerReference !== undefined, false),
      directory, ...(ownerReference === undefined ? [] : [ownerReference])),
    30_000, signal, 4096).catch((e:unknown) => { console.warn('acl-probe-failed', e); return undefined })
  let acl: z.infer<typeof windowsProtectionSchema> | undefined
  try { acl = probe === undefined ? undefined : windowsProtectionSchema.parse(JSON.parse(probe.stdout)) } catch { acl = undefined }
  if (acl === undefined || acl.deny !== 0) return 'unprotected'
  return acl.foreignWriters === 0 ? 'protected' : 'unprotected'
}

/**
 * Check whether a directory stays private to its owning account, for callers
 * whose private records live under it. POSIX verdicts come from the mode and
 * owner uid; Windows applies the same owner-anchored ACL probe as
 * {@link privateFileState} — `Get-Acl` covers directories identically.
 * @param directory - absolute directory path.
 * @param info - stat result already read from the path.
 * @param signal - caller cancellation for the Windows ACL probe.
 * @param aclProbe - Windows ACL verdict resolver; defaults to a fresh PowerShell spawn.
 * @returns 'private' when only the owner and OS-boundary principals hold grants.
 */
export async function privateDirectoryState(directory: string,
  info: { isDirectory(): boolean; mode: number; uid: number }, signal?: AbortSignal,
  aclProbe: WindowsAclProbe = probeWindowsAclPrivate): Promise<PrivateFileState> {
  if (!info.isDirectory()) return 'not-private'
  if (process.platform !== 'win32') {
    return (info.mode & 0o077) === 0 && info.uid === process.getuid!() ? 'private' : 'not-private'
  }
  return await windowsAclPrivate(directory, signal, aclProbe)
}

// `O_NOFOLLOW` is inert on Windows, so the reparse-point check re-lstats the
// path on every call; only the PowerShell verdict itself is delegable.
async function windowsAclPrivate(file: string, signal: AbortSignal | undefined, aclProbe: WindowsAclProbe): Promise<PrivateFileState> {
  const link = await lstat(file).catch(() => undefined)
  if (link === undefined) return 'unreadable'
  if (link.isSymbolicLink()) return 'not-private'
  return await aclProbe(file, signal)
}

/**
 * Spawn the PowerShell ACL probe for one path.
 * @param file - absolute file or directory path.
 * @param signal - caller cancellation for the child process.
 * @returns 'private' when every Allow grant is the owner SID or an OS-boundary principal.
 */
export async function probeWindowsAclPrivate(file: string, signal?: AbortSignal): Promise<PrivateFileState> {
  const probe = await runWindowsShellProbe(
    aclArguments(windowsPrivateProbe(false), file), 30_000, signal, 4096).catch((e:unknown) => { console.warn('acl-probe-failed', e); return undefined })
  let acl: z.infer<typeof windowsAclSchema> | undefined
  try { acl = probe === undefined ? undefined : windowsAclSchema.parse(JSON.parse(probe.stdout)) } catch { acl = undefined }
  if (acl === undefined || acl.deny !== 0 || acl.sids.length === 0) return 'not-private'
  return acl.sids.every(sid => sid === acl.owner || WINDOWS_BOUNDARY_SIDS.has(sid)) ? 'private' : 'not-private'
}

/**
 * Tighten a freshly renamed state file to its owner SID plus OS-boundary principals.
 * No-op outside Windows, where the 0600 create mode already carries the boundary.
 * @param file - state-file path just moved into place.
 * @param signal - caller cancellation.
 */
export async function tightenPrivateFileAcl(file: string, signal?: AbortSignal): Promise<void> {
  if (process.platform !== 'win32') return
  await runWindowsShellProbe(aclArguments(WINDOWS_ACL_TIGHTEN, file), 30_000, signal, 4096)
}

/**
 * Flush directory metadata where the platform exposes it.
 * Windows NTFS journals the rename itself; a read handle cannot fsync a directory.
 * @param path - directory containing the committed file.
 */
export async function syncStateDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const directory = await open(path, 'r')
  try { await directory.sync() } finally { await directory.close() }
}
