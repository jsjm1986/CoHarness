# Windows Scheduled Task host for the Harness node agent. Install and removal
# need elevation; the registered task runs as SYSTEM at startup with restart
# on failure, mirroring the systemd unit and launchd KeepAlive forms.
# Install also registers a watchdog task that re-runs the agent task every five
# minutes whenever it is not Running: RestartOnFailure does not cover manual
# stops or exhausted retries, and the node agent is the node's only outbound
# control channel, so 'stopped' must never be a persistent state. -Restart is
# the atomic stop+start form: it runs entirely on the node, so a remote caller
# losing its channel mid-restart cannot strand the task.
# The agent itself needs no inbound listener and holds no PostgreSQL credential.
[CmdletBinding(DefaultParameterSetName = 'Help')]
param(
  [Parameter(ParameterSetName = 'Install', Mandatory = $true)][switch]$Install,
  [Parameter(ParameterSetName = 'Uninstall', Mandatory = $true)][switch]$Uninstall,
  [Parameter(ParameterSetName = 'Run', Mandatory = $true)][switch]$Run,
  [Parameter(ParameterSetName = 'Watchdog', Mandatory = $true)][switch]$Watchdog,
  [Parameter(ParameterSetName = 'Restart', Mandatory = $true)][switch]$Restart,
  [Parameter(ParameterSetName = 'Install')][Parameter(ParameterSetName = 'Uninstall')][Parameter(ParameterSetName = 'Watchdog')][Parameter(ParameterSetName = 'Restart')][string]$TaskName = 'HarnessNodeAgent',
  [Parameter(ParameterSetName = 'Install', Mandatory = $true)][Parameter(ParameterSetName = 'Run', Mandatory = $true)][string]$GatewayDir,
  [Parameter(ParameterSetName = 'Install', Mandatory = $true)][Parameter(ParameterSetName = 'Run', Mandatory = $true)][string]$StateRoot,
  [Parameter(ParameterSetName = 'Install')][Parameter(ParameterSetName = 'Run')][string]$ConnectionFile,
  [Parameter(ParameterSetName = 'Install')][Parameter(ParameterSetName = 'Run')][string]$EnvFile,
  [Parameter(ParameterSetName = 'Install')][Parameter(ParameterSetName = 'Run')][string]$NodeExe = 'node.exe',
  [Parameter(ParameterSetName = 'Install')][Parameter(ParameterSetName = 'Run')][Parameter(ParameterSetName = 'Watchdog')][string]$LogFile,
  # Extra Scheduled Tasks the watchdog keeps running alongside the agent task,
  # e.g. the node's local Gateway task — peer death must not persist either.
  # A single comma/semicolon-delimited string, not string[]: a quoted "a","b"
  # argument arrives as one literal token when the task invokes -File, so an
  # array parameter would bind one element 'a,b' and silently watch nothing.
  [Parameter(ParameterSetName = 'Install')][Parameter(ParameterSetName = 'Watchdog')][string]$AlsoWatch = ''
)
$ErrorActionPreference = 'Stop'
# The template manages literal task leaves in Task Scheduler's root folder.
function Assert-RegisteredRelease([string]$Gateway, [string]$Node) {
  $root = Split-Path -Parent (Resolve-Path -LiteralPath $Gateway).Path
  $managed = (Split-Path -Leaf $root) -like 'coharness-v*' -or (Test-Path Env:HGW_RELEASE_AUTHORITY)
  foreach ($file in @('coharness-release.json', 'coharness-compiler.json', 'coharness-installation.json')) {
    if (Test-Path -LiteralPath (Join-Path $root $file)) { $managed = $true }
  }
  if (-not $managed) { return }
  if (-not $env:HGW_RELEASE_TOOLS -or -not $env:HGW_RELEASE_AUTHORITY) { throw 'managed node requires trusted release tools and host approval' }
  $tools = (Resolve-Path -LiteralPath $env:HGW_RELEASE_TOOLS).Path
  $parent = (Split-Path -Parent $root).TrimEnd('\') + '\'
  if (($tools.TrimEnd('\') + '\').StartsWith($parent, [StringComparison]::OrdinalIgnoreCase)) { throw 'release tools cannot reside under releases' }
  $priorOptions = $env:NODE_OPTIONS
  $priorPath = $env:NODE_PATH
  Push-Location -LiteralPath $tools
  try {
    $env:NODE_OPTIONS = $null
    $env:NODE_PATH = $null
    & $Node --import tsx/esm scripts/coharness-release.ts guard $root
    if ($LASTEXITCODE -ne 0) { throw 'unverified node installation' }
  } finally {
    $env:NODE_OPTIONS = $priorOptions
    $env:NODE_PATH = $priorPath
    Pop-Location
  }
}

function Assert-TaskLeaf([string]$Name) {
  if ([string]::IsNullOrWhiteSpace($Name) -or $Name -ne $Name.Trim() -or $Name.EndsWith('.') -or $Name -match '[\x00-\x1f<>:"/\\|?*%,;]') {
    throw 'TaskName and AlsoWatch entries must be literal task names in the root folder'
  }
}
function Get-RootTask([string]$Name) {
  Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -eq $Name }
}
# CommandLineToArgvW treats a backslash immediately before the final quote as an escape.
function Quote-TaskArgument([string]$Value) {
  if ($Value -match '[\x00-\x1f"]') { throw 'task arguments must not contain quotes or control characters' }
  return '"' + ($Value -replace '(\\+)$', '$1$1') + '"'
}
Assert-TaskLeaf $TaskName
$watchNames = @($AlsoWatch -split '[,;]' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($name in $watchNames) { Assert-TaskLeaf $name }
# True only when the task hosts the agent itself: the watchdog's registered
# action also names this script, so matching the -Run invocation keeps a
# watchdog (or ad-hoc restart) task restart from sweeping a live agent.
function Test-HostsAgent([object[]]$Actions) {
  foreach ($action in $Actions) {
    if ("$($action.Execute) $($action.Arguments)" -match 'node-agent-task\.ps1.*?-Run\b') { return $true }
  }
  return $false
}
# Kill processes still running this install's agent entry. No executable-name
# filter: -NodeExe may name a pinned binary, and a surviving cmd.exe shim holds
# the same command line. The GatewayDir scope keeps a co-hosted second install
# or a manual dev run alive.
function Sweep-AgentOrphans([object[]]$Actions) {
  $gatewayDir = $null
  foreach ($action in $Actions) {
    if ($action.Arguments -match '-GatewayDir\s+"([^"]+)"') { $gatewayDir = $Matches[1] }
  }
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'node-agent-main\.js' -and ($null -eq $gatewayDir -or $_.CommandLine -like ('*' + [WildcardPattern]::Escape($gatewayDir) + '*')) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
# Manual connection changes are not a Runtime handoff protocol. Keep the
# channel and its task untouched until this installation has stopped its work.
function Assert-AgentControlSafe([object]$Task, [string]$ScriptFile) {
  if (@($Task.Actions).Count -ne 1) { throw 'task must contain exactly one owned agent action; no task or process was stopped' }
  $gatewayDir = $null
  $owned = $false
  foreach ($action in $Task.Actions) {
    if ($action.Arguments -notmatch '-File\s+"([^"]+)"') { continue }
    $script = [IO.Path]::GetFullPath($Matches[1])
    if (-not $script.Equals([IO.Path]::GetFullPath($ScriptFile), [StringComparison]::OrdinalIgnoreCase)) { continue }
    if ($action.Arguments -notmatch '-Run\b' -or $action.Arguments -notmatch '-GatewayDir\s+"([^"]+)"') { continue }
    $gatewayPath = [IO.Path]::GetFullPath($Matches[1])
    $gatewayDir = $gatewayPath.Replace('/', '\')
    if ($action.Arguments -notmatch '-StateRoot\s+"([^"]+)"') { continue }
    $ownerDirectory = Join-Path ([IO.Path]::GetFullPath($Matches[1])) 'local-runtime-supervisors'
    $owned = $true
  }
  if (-not $owned) { throw 'task is not the node agent hosted by this exact script; no task or process was stopped' }
  $releaseRoot = ([IO.Path]::GetDirectoryName($gatewayPath)).Replace('/', '\')
  foreach ($peer in @(Get-ScheduledTask -ErrorAction Stop)) {
    if ($peer.State -eq 'Disabled' -or (Test-HostsAgent $peer.Actions)) { continue }
    foreach ($action in $peer.Actions) {
      if ($action.Arguments -match '-Watchdog\b' -or -not $action.WorkingDirectory) { continue }
      $directory = [IO.Path]::GetFullPath($action.WorkingDirectory).Replace('/', '\')
      if ($directory.Equals($gatewayDir, [StringComparison]::OrdinalIgnoreCase)) {
        throw "task $($peer.TaskName) can run in this Gateway installation; pause its automatic launch and confirm its work has stopped before changing the agent connection; no task or process was stopped"
      }
    }
  }
  if (-not (Test-Path -LiteralPath $ownerDirectory -PathType Container)) {
    throw 'Runtime ownership inventory is unavailable; no task or process was stopped'
  }
  foreach ($file in @(Get-ChildItem -LiteralPath $ownerDirectory -File -Filter '*.json' -ErrorAction Stop)) {
    try { $record = Get-Content -LiteralPath $file.FullName -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop }
    catch { throw 'Runtime ownership inventory cannot be read; no task or process was stopped' }
    if ($record.version -ne 1 -or $record.phase -ne 'stopped') {
      throw 'Runtime ownership does not confirm every retained generation stopped; no task or process was stopped'
    }
  }
  $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  foreach ($process in $processes) {
    $command = ([string]$process.CommandLine).Replace('/', '\')
    if (-not ($command.IndexOf($releaseRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -ge 0)) { continue }
    if ($command -match 'local-runtime-supervisor|apps\\cli\\lib\\bin\.js' -or
        (($command.IndexOf($gatewayDir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) -ge 0) -and $command -match '(?:gateway\\)?lib\\index\.js')) {
      throw "managed Gateway or Runtime pid $($process.ProcessId) is running; long tasks and schedules may still need this connection; no task or process was stopped"
    }
  }
}
if ($Uninstall -or $Restart) {
  $controlled = Get-RootTask $TaskName
  if ($controlled) { Assert-AgentControlSafe $controlled $PSCommandPath }
  elseif ($Restart) { throw "task $TaskName is not registered" }
}
if ($Install -or $Uninstall -or $Restart) {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'registering, removing, or restarting the agent task requires an elevated shell'
  }
}
# Every path and executable name lands inside cmd /c quoting or the registered
# argument string; a literal " breaks quoting and %FOO% is env-expanded by cmd.
foreach ($p in @($GatewayDir, $StateRoot, $LogFile, $ConnectionFile, $EnvFile, $NodeExe)) {
  if ($p -match '[\x00-\x1f"%]') { throw 'paths and executable names must not contain quotes, percent signs, or control characters' }
}
if ($Uninstall) {
  # Unregistering never terminates a running instance: the watchdog goes first
  # so it cannot relaunch the agent, then the agent task is ended and swept, or
  # the orphaned node.exe keeps heartbeating on its channel lease indefinitely.
  $watchdogTask = Get-RootTask "$TaskName-watchdog"
  if ($watchdogTask) { Unregister-ScheduledTask -InputObject $watchdogTask -Confirm:$false }
  $task = Get-RootTask $TaskName
  if ($task) {
    $actions = $task.Actions
    if (Test-HostsAgent $actions) {
      if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
      $deadline = (Get-Date).AddSeconds(30)
      do {
        Start-Sleep -Milliseconds 500
        $task = Get-RootTask $TaskName
      } until ($task.State -ne 'Running' -or (Get-Date) -gt $deadline)
      Sweep-AgentOrphans $actions
    }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false
  }
  Write-Output "removed tasks $TaskName and $TaskName-watchdog"
  return
}
if ($Install) {
  if (-not $PSCommandPath -or -not [IO.Path]::IsPathRooted($PSCommandPath)) { throw 'install must run the script by absolute -File path (PSCommandPath unresolved)' }
  $GatewayDir = (Resolve-Path -LiteralPath $GatewayDir).Path
  if (-not (Test-Path -LiteralPath (Join-Path $GatewayDir 'lib\node-agent-main.js'))) { throw 'compiled gateway entry lib\node-agent-main.js not found under GatewayDir' }
  $StateRoot = [IO.Path]::GetFullPath($StateRoot)
  if (-not $LogFile) { $LogFile = Join-Path $StateRoot 'node-agent.log' } else { $LogFile = [IO.Path]::GetFullPath($LogFile) }
  if ($ConnectionFile) { $ConnectionFile = [IO.Path]::GetFullPath($ConnectionFile) }
  # The first launch appends to the agent log with cmd >> — it fails silently
  # when its parent directory does not exist yet, leaving no diagnostics.
  New-Item -ItemType Directory -Path $StateRoot -Force | Out-Null
  $logDir = Split-Path -Parent $LogFile
  if ($logDir) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
  if ($ConnectionFile) { $connectionDir = Split-Path -Parent $ConnectionFile; if ($connectionDir) { New-Item -ItemType Directory -Path $connectionDir -Force | Out-Null } }
  $runArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (Quote-TaskArgument $PSCommandPath) + ' -Run'
  $runArgs += ' -GatewayDir ' + (Quote-TaskArgument $GatewayDir) + ' -StateRoot ' + (Quote-TaskArgument $StateRoot)
  if ($ConnectionFile) { $runArgs += ' -ConnectionFile ' + (Quote-TaskArgument $ConnectionFile) }
  if ($EnvFile) { $runArgs += ' -EnvFile ' + (Quote-TaskArgument (Resolve-Path -LiteralPath $EnvFile).Path) }
  if ($NodeExe -ne 'node.exe') { $runArgs += ' -NodeExe ' + (Quote-TaskArgument $NodeExe) }
  $runArgs += ' -LogFile ' + (Quote-TaskArgument $LogFile)
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $runArgs -WorkingDirectory $GatewayDir
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskPath '\' -TaskName $TaskName -Action $action -Trigger (New-ScheduledTaskTrigger -AtStartup) `
    -Principal $principal -Settings $settings -Description 'DeepSeek Harness outbound computer connection' -Force | Out-Null
  $watchdogLog = Join-Path $StateRoot 'logs\node-agent-watchdog.log'
  $watchdogArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (Quote-TaskArgument $PSCommandPath)
  $watchdogArgs += ' -Watchdog -TaskName ' + (Quote-TaskArgument $TaskName) + ' -LogFile ' + (Quote-TaskArgument $watchdogLog)
  if ($watchNames.Count) { $watchdogArgs += ' -AlsoWatch ' + (Quote-TaskArgument ($watchNames -join ',')) }
  $watchdogAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $watchdogArgs -WorkingDirectory $GatewayDir
  $watchdogTrigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(2)) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $watchdogSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskPath '\' -TaskName "$TaskName-watchdog" -Action $watchdogAction -Trigger $watchdogTrigger `
    -Principal $principal -Settings $watchdogSettings -Description 'Restarts the Harness node agent task whenever it is not running' -Force | Out-Null
  Write-Output "registered tasks $TaskName and $TaskName-watchdog; start the agent with: schtasks /Run /TN $TaskName"
  return
}
if ($Watchdog) {
  foreach ($name in @($TaskName) + $watchNames) {
    $task = Get-RootTask $name
    if (-not $task) { Write-Output "watchdog: task $name is not registered"; continue }
    # Disabled means someone turned the task off on purpose; a clean exit 0 is
    # a deliberate park (a terminal refusal). A kill-style stop such as
    # 'schtasks /end' reports 0x41306 — not 0 — so it is deliberately revived:
    # to park the agent, disable or -Uninstall the task. Everything else that
    # is not Running is a dead process and gets restarted.
    if ($task.State -eq 'Running' -or $task.State -eq 'Disabled') { continue }
    $info = $task | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue
    if ($info -and $info.LastTaskResult -eq 0) { continue }
    try { Start-ScheduledTask -InputObject $task } catch { Write-Output "watchdog: starting $name failed: $_"; continue }
    if ($LogFile) {
      $logDir = Split-Path -Parent $LogFile
      if ($logDir -and -not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
      # A sustained crash loop appends one line per pass forever; roll at 1MB.
      if ((Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 1MB) {
        Move-Item -LiteralPath $LogFile -Destination "$LogFile.1" -Force
      }
      Add-Content -LiteralPath $LogFile -Value ('{0} watchdog: restarted {1} (state was {2})' -f (Get-Date -Format 'o'), $name, $task.State)
    }
  }
  return
}
if ($Restart) {
  # One atomic operation on the node: remote callers may lose their channel the
  # moment the agent stops, so the whole sequence must run inside this script —
  # and outside the agent task's own process tree, or stopping the task kills
  # this script with it (launch it as an ad-hoc task or from another service).
  $current = Get-RootTask $TaskName
  if (-not $current) { throw "task $TaskName is not registered" }
  if ($current.State -eq 'Disabled') { throw "task $TaskName is Disabled; enable it before restarting" }
  if ($current.State -eq 'Running') { Stop-ScheduledTask -InputObject $current }
  # Task Scheduler ends only the process it started (powershell.exe); a node.exe
  # descendant would keep heartbeating on its lease as an orphan. Sweep survivors
  # before the next start or the second agent loops on already-connected while
  # the orphan holds the channel lease — but only when the task being restarted
  # is the agent host itself, or a sibling task restart would kill a live agent.
  $hostsAgent = Test-HostsAgent $current.Actions
  if ($hostsAgent) { Sweep-AgentOrphans $current.Actions }
  $deadline = (Get-Date).AddSeconds(30)
  $stoppedSeen = $false
  do {
    Start-Sleep -Milliseconds 500
    $task = Get-RootTask $TaskName
    $state = if ($task) { $task.State } else { '' }
    if ($state -ne 'Running') { $stoppedSeen = $true }
  } until ($stoppedSeen -or (Get-Date) -gt $deadline)
  # A still-Running state means /end never landed (access denied, scheduler
  # stall); starting now would be dropped by IgnoreNew while reporting success.
  if (-not $stoppedSeen -and $state -eq 'Running') { throw "task $TaskName did not stop within 30 seconds" }
  # A mid-launch cmd.exe shim can spawn the agent between the first sweep and
  # the confirmed stop; sweep again while the task is down. Skip when the state
  # is Running: that agent is the watchdog's legitimate relaunch, not an orphan.
  if ($hostsAgent -and $stoppedSeen -and $state -ne 'Running') { Sweep-AgentOrphans $current.Actions }
  # Running again after a real stop means the watchdog beat us to it — that is
  # the restart we wanted, not a failure.
  if ($state -ne 'Running') {
    Start-ScheduledTask -InputObject $current
    $deadline = (Get-Date).AddSeconds(30)
    do { Start-Sleep -Milliseconds 500; $task = Get-RootTask $TaskName; $state = if ($task) { $task.State } else { '' } } until ($state -eq 'Running' -or (Get-Date) -gt $deadline)
    if ($state -ne 'Running') { throw "task $TaskName did not reach Running after restart" }
  }
  Write-Output "restarted task $TaskName"
  return
}
if ($Run) {
  # Same role as the systemd unit's EnvironmentFile: optional KEY=VALUE lines
  # for deployment-only settings such as a first-run enrollment ticket. It is
  # applied before the unit's own assignments, matching systemd precedence
  # (Environment= overrides EnvironmentFile=).
  if ($EnvFile -and (Test-Path -LiteralPath $EnvFile)) {
    $lines = @(Get-Content -LiteralPath $EnvFile -Encoding UTF8)
    # A UTF-16 file (what PowerShell 5.1 '>' redirect writes) decodes as
    # mojibake under UTF8 so every KEY= line silently fails; re-read with BOM
    # auto-detection when nothing parsed.
    if (-not ($lines | Where-Object { $_ -match '^\s*[A-Za-z_][A-Za-z0-9_]*=' } | Select-Object -First 1)) {
      $lines = @(Get-Content -LiteralPath $EnvFile)
    }
    foreach ($line in $lines) {
      if ($line -match '^\s*#' -or $line -notmatch '^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { continue }
      $value = $Matches[2].Trim()
      # systemd EnvironmentFile strips one pair of surrounding quotes; match it.
      if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) { $value = $value.Substring(1, $value.Length - 2) }
      [Environment]::SetEnvironmentVariable($Matches[1], $value, 'Process')
    }
  }
  $env:HGW_STATE_ROOT = $StateRoot
  if ($ConnectionFile) { $env:HGW_NODE_CONNECTION_FILE = $ConnectionFile }
  Assert-RegisteredRelease $GatewayDir $NodeExe
  $entry = Join-Path $GatewayDir 'lib\node-agent-main.js'
  # Unbounded append grows for the lifetime of a SYSTEM task; roll at 10MB on
  # each launch so restarts keep a bounded pair (systemd has journald limits).
  if ($LogFile -and (Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 10MB) {
    Move-Item -LiteralPath $LogFile -Destination "$LogFile.1" -Force
  }
  if ($LogFile) {
    # PowerShell stream redirection wraps native stderr in error records that do
    # not reliably reach the file; cmd redirection merges at the OS level.
    & cmd.exe /c "`"$NodeExe`" `"$entry`" >> `"$LogFile`" 2>&1"
  } else {
    & $NodeExe $entry
  }
  exit $LASTEXITCODE
}
Write-Output 'usage: node-agent-task.ps1 -Install -GatewayDir <gateway> -StateRoot <dir> [-EnvFile <file>] [-AlsoWatch <task,task>] | -Uninstall | -Run -GatewayDir <gateway> -StateRoot <dir> | -Watchdog -TaskName <name> -LogFile <file> [-AlsoWatch <task,task>] | -Restart -TaskName <name>'
