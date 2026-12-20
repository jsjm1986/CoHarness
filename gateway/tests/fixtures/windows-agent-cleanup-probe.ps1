# No real task, process or file is mutated. State advances only at the cleanup wait points.
param([Parameter(Mandatory=$true)][string]$Cleanup)
$ErrorActionPreference='Stop'
$id=[Guid]::NewGuid().ToString('N')
$onlyTask='DSH audit '+$id
$dir=Join-Path ([IO.Path]::GetTempPath()) ('dsh-task-proof-'+$id)
$probe=@{task='Running';wrapper=$true;child=$true;exists=$true;attempts=0;fatal=$false}
function Get-ScheduledTask($TaskPath) {
  [pscustomobject]@{TaskName=$onlyTask+'-other';State='Running'}
  if ($probe.task) { [pscustomobject]@{TaskName=$onlyTask;State=$probe.task} }
}
function Stop-ScheduledTask($InputObject) {
  if ($InputObject.TaskName -cne $onlyTask) { throw 'Stopped an unrelated task' }
  $probe.stopping=$true
}
function Unregister-ScheduledTask($InputObject,[switch]$Confirm) {
  if ($InputObject.TaskName -cne $onlyTask -or $probe.task -ne 'Ready') { throw 'Removed the wrong task or removed it too early' }
  $probe.task=$null
}
function Get-CimInstance($ClassName) {
  [pscustomobject]@{ProcessId=-1;Name='node.exe';CommandLine=(Join-Path ($dir+'-other') 'node.exe')}
  if ($probe.child) {
    $js=Join-Path $dir 'Release one\Gateway files\lib\node-agent-main.js'
    [pscustomobject]@{ProcessId=-3;Name='node.exe';CommandLine=('node "'+$js+'"')}
  }
  if ($probe.wrapper) {
    [pscustomobject]@{ProcessId=-2;Name='powershell.exe';CommandLine=(Join-Path $dir 'Peer job.ps1')}
  }
}
function Stop-Process($Id,[switch]$Force) {
  if ($Id -ne -3 -or $probe.task -or !$probe.child) { throw 'Unexpected process stop' }
  $probe.child=$false
}
function Start-Sleep($Milliseconds) {
  if ($probe.stopping) { $probe.task='Ready';$probe.stopping=$false }
  elseif (!$probe.task) { $probe.wrapper=$false }
}
function Test-Path($LiteralPath) {
  if ($LiteralPath -cne $dir) { throw 'Unexpected fixture path' }
  return $probe.exists
}
function Remove-Item($LiteralPath,[switch]$Recurse,[switch]$Force) {
  if ($LiteralPath -cne $dir -or $probe.task -or $probe.wrapper -or $probe.child) { throw 'Premature or unrelated directory removal' }
  $probe.attempts++
  if ($probe.fatal) { throw [IO.IOException]::new('storage error',0x80070070) }
  if ($probe.attempts -eq 1) { throw [IO.IOException]::new('directory not empty',0x80070091) }
  $probe.exists=$false
}
& $Cleanup -Nonce $id
if ($probe.attempts -ne 2 -or $probe.exists) { throw 'A deferred close left the directory behind' }
$probe.exists=$true
$probe.fatal=$true
try { & $Cleanup -Nonce $id; throw 'Lost a permanent error' }
catch { if ($_.Exception.GetBaseException().Message -ne 'storage error' -or $probe.attempts -ne 3) { throw } }
Write-Output 'PASS release ordering and error propagation'
