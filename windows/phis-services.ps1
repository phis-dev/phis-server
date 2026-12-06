<#
  The stages' services around an install, upgrade or uninstall of the MSI (windows\phis.wxs).

  A running stage service (`phis-<stage>`, defined by `phis install`, src\cli\service.mts) holds
  %ProgramFiles%\phis\node\node.exe and the server's files open, so the MSI stops the running ones before it
  replaces or removes files and starts them again afterwards. The script is not installed: the packaging
  script (scripts\build-windows-package.mjs) puts it into the MSI once per mode, as the -EncodedCommand of a
  quiet custom action, so the MSI that runs it always brings its own copy -- before an upgrade the old
  version's files are what is on disk, and before a first install nothing is.

  $Mode is set by the line the packaging script puts before this text:

    stop       stops every running stage service and records its name, before the files change
    start      starts the recorded services again and clears the record (after an install or upgrade, and
               as the rollback of `stop`)
    uninstall  sets every stage service to Disabled and clears the record, at the end of an uninstall: the
               services stay registered with their stages, but node.exe is gone, so they must not start at
               boot. `phis install` after a new install enables and starts the stage's service again.

  A stage service is one whose name is `phis-<stage>` and whose program is the WinSW copy
  %ProgramData%\phis\stages\<stage>\service\phis-<stage>.exe with its XML beside it; no other service is
  touched. The record is a registry value only administrators can write, so it can name nothing else either,
  and every name in it is checked again before a start.

  Exit code 1 fails the install (and rolls it back) only when a service does not stop within the timeout:
  then files would be in use. A service that does not start again is reported in the installer's log and
  leaves the install as it is -- the new files are in place, and the cause (a database that is down, a
  stage's configuration) is the stage's, not the package's.
#>
$ErrorActionPreference = 'Stop'
$RecordKey = 'HKLM:\SOFTWARE\Phisys\phis\Installer'
$RecordName = 'RestartServices'
$Timeout = [TimeSpan]::FromSeconds(60)

function Write-PhisLog([string]$Message) {
  [Console]::Out.WriteLine("phis services: $Message")
}

# The program a service's image path names: the quoted part, or up to the first `.exe`.
function Get-PhisImagePath([string]$PathName) {
  $value = "$PathName".Trim()
  if ($value.StartsWith('"')) {
    $end = $value.IndexOf('"', 1)
    if ($end -lt 0) { return $value.Substring(1) }
    return $value.Substring(1, $end - 1)
  }
  $exe = $value.IndexOf('.exe', [StringComparison]::OrdinalIgnoreCase)
  if ($exe -lt 0) { return $value }
  return $value.Substring(0, $exe + 4)
}

function Test-PhisStageService([string]$Name, [string]$PathName, [string]$StagesRoot) {
  if ($Name -notmatch '^phis-([a-z0-9_-]+)$') { return $false }
  $expected = [IO.Path]::Combine($StagesRoot, $Matches[1], 'service', "$Name.exe")
  if ((Get-PhisImagePath $PathName) -ine $expected) { return $false }
  return Test-Path -LiteralPath ([IO.Path]::ChangeExtension($expected, '.xml')) -PathType Leaf
}

# Every stage service of this machine: Name, State (Running, Stopped, ...) and StartMode (Auto, Disabled, ...).
function Get-PhisStageServices {
  $stagesRoot = [IO.Path]::Combine($env:ProgramData, 'phis', 'stages')
  @(Get-CimInstance -ClassName Win32_Service -Filter "Name LIKE 'phis-%'" |
    Where-Object { Test-PhisStageService $_.Name $_.PathName $stagesRoot } |
    ForEach-Object { [pscustomobject]@{ Name = $_.Name; State = $_.State; StartMode = $_.StartMode } })
}

function Read-PhisRecord {
  $item = Get-ItemProperty -LiteralPath $RecordKey -Name $RecordName -ErrorAction SilentlyContinue
  if ($null -eq $item) { return @() }
  @($item.$RecordName | Where-Object { $_ })
}

function Write-PhisRecord([string[]]$Names) {
  if (-not (Test-Path -LiteralPath $RecordKey)) { New-Item -Path $RecordKey -Force | Out-Null }
  New-ItemProperty -LiteralPath $RecordKey -Name $RecordName -PropertyType MultiString -Value $Names -Force | Out-Null
}

function Clear-PhisRecord {
  if (Test-Path -LiteralPath $RecordKey) { Remove-Item -LiteralPath $RecordKey -Recurse -Force }
}

# The controller from Get-Service, not New-Object: Windows PowerShell 5.1 under -NoProfile has not loaded
# System.ServiceProcess until a cmdlet of Microsoft.PowerShell.Management has run, and the type is unknown.
function Stop-PhisService([string]$Name) {
  $service = Get-Service -Name $Name
  if ($service.Status -ne 'Stopped' -and $service.Status -ne 'StopPending') { $service.Stop() }
  $service.WaitForStatus('Stopped', $Timeout)
}

function Start-PhisService([string]$Name) {
  $service = Get-Service -Name $Name
  if ($service.Status -ne 'Running' -and $service.Status -ne 'StartPending') { $service.Start() }
  $service.WaitForStatus('Running', $Timeout)
}

function Set-PhisStartMode([string]$Name, [string]$Mode) {
  Set-Service -Name $Name -StartupType $Mode
}

function Invoke-PhisStop {
  $running = @(Get-PhisStageServices | Where-Object { $_.State -ne 'Stopped' } | ForEach-Object { $_.Name })
  if ($running.Count -eq 0) { Write-PhisLog 'no stage service runs'; return 0 }
  # Recorded before the first stop, together with what an earlier, interrupted run left, so a rollback
  # or the next install starts every service this one stopped.
  $record = @(@(Read-PhisRecord) + $running | Sort-Object -Unique)
  Write-PhisRecord $record
  foreach ($name in $running) {
    Write-PhisLog "stopping $name"
    try {
      Stop-PhisService $name
    } catch {
      Write-PhisLog "ERROR: $name did not stop within $($Timeout.TotalSeconds) s ($($_.Exception.Message)). Stop it (Stop-Service $name) and run the installer again."
      return 1
    }
  }
  Write-PhisLog "stopped $($running -join ', ')"
  return 0
}

function Invoke-PhisStart {
  $record = @(Read-PhisRecord)
  if ($record.Count -eq 0) { Write-PhisLog 'no stage service to start again'; return 0 }
  $services = @(Get-PhisStageServices)
  foreach ($name in $record) {
    $service = $services | Where-Object { $_.Name -eq $name } | Select-Object -First 1
    if ($null -eq $service) { Write-PhisLog "$name is no stage service any more; left alone"; continue }
    Write-PhisLog "starting $name"
    try {
      # It ran when it was stopped, so a Disabled one was disabled by an uninstall this run rolls back.
      if ($service.StartMode -eq 'Disabled') { Set-PhisStartMode $name 'Automatic' }
      Start-PhisService $name
      Write-PhisLog "$name runs"
    } catch {
      Write-PhisLog "WARNING: $name did not start ($($_.Exception.Message)); see its log under $env:ProgramData\phis\logs and start it with Start-Service $name"
    }
  }
  Clear-PhisRecord
  return 0
}

function Invoke-PhisUninstall {
  foreach ($service in @(Get-PhisStageServices)) {
    if ($service.State -ne 'Stopped') {
      # `stop` ran before the files went; a service running now was started since.
      try { Stop-PhisService $service.Name } catch { Write-PhisLog "WARNING: $($service.Name) did not stop: $($_.Exception.Message)" }
    }
    if ($service.StartMode -ne 'Disabled') {
      try {
        Set-PhisStartMode $service.Name 'Disabled'
        Write-PhisLog "$($service.Name) disabled; it stays registered with its stage"
      } catch {
        Write-PhisLog "WARNING: $($service.Name) could not be disabled: $($_.Exception.Message)"
      }
    }
  }
  Clear-PhisRecord
  return 0
}

function Invoke-PhisServices([string]$Mode) {
  switch ($Mode) {
    'stop' { return Invoke-PhisStop }
    'start' { return Invoke-PhisStart }
    'uninstall' { return Invoke-PhisUninstall }
    default { Write-PhisLog "ERROR: unknown mode '$Mode'"; return 2 }
  }
}

# Run when the packaging script set a mode; dot-sourced without one (the tests), it only defines the functions.
if ($Mode) {
  try {
    exit (Invoke-PhisServices $Mode)
  } catch {
    Write-PhisLog "ERROR: $($_.Exception.Message)"
    if ($Mode -eq 'stop') { exit 1 }
    exit 0
  }
}
