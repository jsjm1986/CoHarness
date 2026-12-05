# The caller owns a private fixture directory on a Windows Task Scheduler host.
param([Parameter(Mandatory=$true)][string]$Template,[Parameter(Mandatory=$true)][string]$VssSource)
$ErrorActionPreference='Stop'
$nonce=[Guid]::NewGuid().ToString('N')
$taskName='DSH audit '+$nonce
$peerName='DSH peer '+$nonce
$root=Join-Path ([IO.Path]::GetTempPath()) ('dsh-task-proof-'+$nonce)
$release=Join-Path $root 'Release one'
$gateway=Join-Path $release 'Gateway files'
$state=Join-Path $root 'State files'
$scriptFile=Join-Path $gateway 'node-agent-task.ps1'
$peer=$null
function Assert-Equal($Actual,$Expected) { if ($Actual -cne $Expected) { throw "Expected '$Expected', received '$Actual'" } }
function Wait-Proof([string]$Path) {
  $timeout=(Get-Date).AddSeconds(25)
  while (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    if ((Get-Date) -ge $timeout) { throw 'Scheduled fixture failed to publish its proof' }
    Start-Sleep -Milliseconds 150
  }
}
try {
  $null=New-Item -ItemType Directory -Path $root
  $trustee='*'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  & icacls.exe $root /inheritance:r /grant:r ($trustee+':(OI)(CI)(F)') '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Fixture ACL setup failed' }
  $null=New-Item -ItemType Directory -Path (Join-Path $gateway 'lib'),(Join-Path $state 'local-runtime-supervisors') -Force
  Copy-Item -LiteralPath $Template -Destination $scriptFile
  $entry=Join-Path $gateway 'lib\node-agent-main.js'
  Set-Content -LiteralPath $entry -Encoding Ascii -Value "const fs = require('node:fs'), path = require('node:path').join(process.env.HGW_STATE_ROOT,'proof.json'); fs.writeFileSync(path+'.tmp', JSON.stringify({pid:process.pid, state:process.env.HGW_STATE_ROOT, config:process.env.HGW_NODE_CONNECTION_FILE})); fs.renameSync(path+'.tmp',path); setTimeout(()=>{},60000);"
  $connection=Join-Path $root 'Connection file.json'
  $node=(Get-Command node.exe).Source
  $log=Join-Path $state 'Agent log.txt'
  # A successful park is retained even as the watchdog restarts the independent peer.
  $peerProof=Join-Path $root 'peer-proof.txt'
  $peerScript=Join-Path $root 'Peer job.ps1'
  Set-Content -LiteralPath $peerScript -Encoding Ascii -Value 'Set-Content -LiteralPath (Join-Path $PSScriptRoot "peer-proof.txt") -Value ready'
  $peerAction=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -File "'+$peerScript+'"')
  $peer=Register-ScheduledTask -TaskPath '\' -TaskName $peerName -Action $peerAction -User 'SYSTEM' -RunLevel Highest
  & $scriptFile -Install -TaskName $taskName -GatewayDir ($gateway+'\') -StateRoot ($state+'\') -ConnectionFile $connection -LogFile $log -NodeExe $node -AlsoWatch ('Unused '+$nonce+'; '+$peerName)
  $installed=Get-ScheduledTask -TaskPath '\' -TaskName $taskName
  $watch=Get-ScheduledTask -TaskPath '\' -TaskName ($taskName+'-watchdog')
  Start-ScheduledTask -InputObject $installed
  $proof=Join-Path $state 'proof.json'
  Wait-Proof $proof
  $r=Get-Content -Raw -LiteralPath $proof | ConvertFrom-Json
  Assert-Equal $r.state ([IO.Path]::GetFullPath($state+'\'))
  Assert-Equal $r.config $connection
  if (!(Test-Path -LiteralPath $log)) { throw 'Log did not arrive at its configured path' }
  Remove-Item -LiteralPath $proof
  & $scriptFile -Restart -TaskName $taskName
  Wait-Proof $proof
  $next=Get-Content -Raw -LiteralPath $proof | ConvertFrom-Json
  if ($next.pid -eq $r.pid) { throw 'A fresh node agent was not started' }
  Write-Output 'PASS a guarded restart replaces the fixture node agent'
  Start-ScheduledTask -InputObject $watch
  Wait-Proof $peerProof
  Write-Output 'PASS scheduled -File action preserves spaces and trailing backslash; peer with a spaced name runs'
  foreach ($invalid in @('test%name','nested\name','wild*card')) {
    try { & $scriptFile -Watchdog -TaskName $invalid; throw 'invalid task accepted' }
    catch { if ($_.Exception.Message -notmatch 'literal task names') { throw } }
    try { & $scriptFile -Install -TaskName $taskName -GatewayDir $gateway -StateRoot $state -AlsoWatch ('good;'+$invalid); throw 'invalid peer accepted' }
    catch { if ($_.Exception.Message -notmatch 'literal task names') { throw } }
  }
  Write-Output 'PASS primary and additional task names are validated before scheduler changes'
  Add-Type -Path $VssSource
  [HgwVssFiles]::Inspect($root,@('missing\valid'),20)
  try { [HgwVssFiles]::Inspect($root,@('missing\'),20); throw 'invalid empty segment accepted' }
  catch { if ($_.Exception.ToString() -notmatch 'Invalid path within the selected volume') { throw } }
  Write-Output 'PASS VSS scanner checks every segment of a missing path before lookup'
  & $scriptFile -Uninstall -TaskName $taskName
  if ((Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq $taskName -or $_.TaskName -eq ($taskName+'-watchdog') })) { throw 'Owned tasks survived uninstall' }
  if (!(Get-ScheduledTask -TaskPath '\' -TaskName $peerName -ErrorAction SilentlyContinue)) { throw 'Uninstall removed an additional watched task' }
  if (Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($entry,[StringComparison]::OrdinalIgnoreCase) -ge 0 }) { throw 'Uninstall left the fixture agent running' }
  Write-Output 'PASS guarded uninstall removes only the fixture task and its watchdog'
} finally {
  foreach ($name in @(($taskName+'-watchdog'),$taskName,$peerName)) {
    $item=Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq $name }
    if ($item) { if ($item.State -eq 'Running') { Stop-ScheduledTask -InputObject $item }; Unregister-ScheduledTask -InputObject $item -Confirm:$false }
  }
  if ($entry) {
    Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.IndexOf($entry,[StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  }
  if ((Split-Path -Leaf $root) -ceq ('dsh-task-proof-'+$nonce) -and (Test-Path -LiteralPath $root)) { Remove-Item -LiteralPath $root -Recurse -Force }
}
