# Only the three names and the private directory derived from this run's nonce belong to the fixture.
param([Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{32}$')][string]$Nonce)
$ErrorActionPreference='Stop'
$root=Join-Path ([IO.Path]::GetTempPath()) ('dsh-task-proof-'+$Nonce)
$entry=Join-Path $root 'Release one\Gateway files\lib\node-agent-main.js'
$agentArgument='"'+$entry+'"'
$prefix=$root+[IO.Path]::DirectorySeparatorChar
$names=@(('DSH audit '+$Nonce+'-watchdog'),('DSH audit '+$Nonce),('DSH peer '+$Nonce))
$clock=[Diagnostics.Stopwatch]::StartNew()
function Wait-ForRelease([string]$resource) {
  if ($clock.ElapsedMilliseconds -ge 15000) { throw "Fixture did not release $resource within 15 seconds" }
  Start-Sleep -Milliseconds 100
}

# Stop producers before their children. Unregistering a task alone does not stop its action.
foreach ($name in $names) {
  $item=Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -ceq $name }
  if (!$item) { continue }
  if ($item.State -in @('Running','Queued')) {
    Stop-ScheduledTask -InputObject $item
    do {
      $item=Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -ceq $name }
      if (!$item -or $item.State -notin @('Running','Queued')) { break }
      Wait-ForRelease $name
    } while ($true)
  }
  if ($item) { Unregister-ScheduledTask -InputObject $item -Confirm:$false }
}
if (Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -cin $names }) {
  throw 'Fixture tasks survived cleanup'
}

# The action host can exit before its Node descendant. Do not remove its working directory
# while the process or a scheduled PowerShell wrapper still holds it.
$stopping=@{}
do {
  $owned=@(Get-CimInstance Win32_Process | Where-Object {
    $_.ProcessId -ne $PID -and $_.Name -in @('node.exe','powershell.exe','cmd.exe') -and
    $_.CommandLine -and $_.CommandLine.IndexOf($prefix,[StringComparison]::OrdinalIgnoreCase) -ge 0
  })
  if (!$owned.Count) { break }
  foreach ($child in $owned) {
    if ($child.Name -ne 'node.exe' -or $child.CommandLine.IndexOf($agentArgument,[StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    if (!$stopping[$child.ProcessId]) {
      $stopping[$child.ProcessId]=$true
      try { Stop-Process -Id $child.ProcessId -Force }
      catch [Microsoft.PowerShell.Commands.ProcessCommandException] {
        if ($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId,*') { throw }
      }
    }
  }
  Wait-ForRelease 'scheduled processes'
} while ($true)

# NTFS can defer the final unlink beyond process exit. Retry only the private directory
# on sharing, lock, access or nonempty-directory errors. A permanent failure stays visible.
while (Test-Path -LiteralPath $root) {
  try { Remove-Item -LiteralPath $root -Recurse -Force }
  catch {
    $cause=$_.Exception.GetBaseException()
    if ($cause -isnot [IO.IOException] -and $cause -isnot [UnauthorizedAccessException]) { throw }
    # Windows PowerShell can wrap a failed recursive remove in COR_E_IO without a Win32 code.
    $wrapped=$cause.HResult -eq 0x80131620 -and $_.FullyQualifiedErrorId -like 'RemoveFileSystemItemIOError,*'
    if (!$wrapped -and ($cause.HResult -band 0xffff) -notin @(5,32,33,145)) { throw }
    if ($clock.ElapsedMilliseconds -ge 15000) { throw }
  }
  if (Test-Path -LiteralPath $root) { Wait-ForRelease 'the private directory' }
}
Write-Output 'PASS fixture tasks, processes and directory released'
