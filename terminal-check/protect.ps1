param(
  [Parameter(Mandatory = $true)][string]$Part
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$d = Join-Path $env:RUNNER_TEMP 'check'
$out = Join-Path $env:RUNNER_TEMP 'results'
New-Item -ItemType Directory -Force -Path $out | Out-Null

$electronExe = (Resolve-Path (Join-Path $env:GITHUB_WORKSPACE 'node_modules\electron\dist\electron.exe')).Path
$hostExe = (Resolve-Path (Join-Path $env:GITHUB_WORKSPACE 'native\orca-terminal-host\.build\win32-x64\orca-terminal-host.exe')).Path
$curlSrc = (Get-Command curl.exe -ErrorAction Stop).Source
$probeExe = Join-Path $env:RUNNER_TEMP 'fw-probe.exe'
Copy-Item -Force -Path $curlSrc -Destination $probeExe

$nonLoopbackV4 = @('0.0.0.0-126.255.255.255', '128.0.0.0-255.255.255.255')
$nonLoopbackV6 = @('::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
$ruleGroup = 'TerminalCheckOutboundBlock'

$fwLog = Join-Path $out 'firewall'
$fwLines = New-Object System.Collections.Generic.List[string]

try {
  $fwOut = Join-Path $env:RUNNER_TEMP 'fw.out'
  $fwErr = Join-Path $env:RUNNER_TEMP 'fw.err'
  $pPre = Start-Process -FilePath $probeExe -ArgumentList @('-fsSI', '--max-time', '6', 'https://github.com') -NoNewWindow -Wait -PassThru -RedirectStandardOutput $fwOut -RedirectStandardError $fwErr
  if ($pPre.ExitCode -ne 0) { throw "Pre-firewall probe failed ($($pPre.ExitCode))" }

  Set-NetFirewallProfile -Profile Domain,Private,Public -Enabled True -DefaultOutboundAction Allow
  foreach ($target in @(
    @{ Name = 'TCBlockProbe'; Path = $probeExe },
    @{ Name = 'TCBlockElectron'; Path = $electronExe },
    @{ Name = 'TCBlockHost'; Path = $hostExe }
  )) {
    New-NetFirewallRule -DisplayName "$($target.Name)V4" -Group $ruleGroup -Direction Outbound -Action Block -Program $target.Path -RemoteAddress $nonLoopbackV4 -Profile Any | Out-Null
    New-NetFirewallRule -DisplayName "$($target.Name)V6" -Group $ruleGroup -Direction Outbound -Action Block -Program $target.Path -RemoteAddress $nonLoopbackV6 -Profile Any | Out-Null
  }

  $pBlocked = Start-Process -FilePath $probeExe -ArgumentList @('-fsSI', '--max-time', '5', 'https://github.com') -NoNewWindow -Wait -PassThru -RedirectStandardOutput $fwOut -RedirectStandardError $fwErr
  if ($pBlocked.ExitCode -eq 0) { throw 'External probe was not blocked by Windows Firewall' }

  $pRunner = Start-Process -FilePath $curlSrc -ArgumentList @('-fsSI', '--max-time', '6', 'https://github.com') -NoNewWindow -Wait -PassThru -RedirectStandardOutput $fwOut -RedirectStandardError $fwErr
  if ($pRunner.ExitCode -ne 0) { throw "Runner external probe failed after firewall setup ($($pRunner.ExitCode))" }

  $rules = Get-NetFirewallRule -Group $ruleGroup | Select-Object DisplayName, Direction, Action, Enabled
  foreach ($r in $rules) {
    $fwLines.Add("$($r.DisplayName) $($r.Direction) $($r.Action) Enabled=$($r.Enabled)")
  }
  $fwLines.Add('External TCP allowed before, blocked for app and host executables, available for runner')
  $fwLines | Set-Content -Encoding utf8 -Path $fwLog

  $sessionRoot = Join-Path $env:RUNNER_TEMP 's'
  New-Item -ItemType Directory -Force -Path $sessionRoot | Out-Null
  $env:ORCA_CHECK_SESSION_ROOT = $sessionRoot
  $env:ORCA_CHECK_PART = $Part

  $runLog = Join-Path $out 'run.log'
  $nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
  $driveScript = Join-Path $d 'drive.mjs'
  $cmdLine = "`"$nodeExe`" `"$driveScript`" > `"$runLog`" 2>&1"
  $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/d', '/s', '/c', "`"$cmdLine`"") -NoNewWindow -Wait -PassThru
  $exitCode = $proc.ExitCode
  if ($exitCode -ne 0) {
    Get-Content $runLog -Tail 60 | ForEach-Object { $_ -replace 'C:\\Users\\[^\\]+', '<home>' }
    exit $exitCode
  }
} finally {
  Get-NetFirewallRule -Group $ruleGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  if (Test-Path $probeExe) { Remove-Item -Force $probeExe -ErrorAction SilentlyContinue }
}
