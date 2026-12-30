param(
  [Parameter(Mandatory = $true)][string]$BaseSha,
  [Parameter(Mandatory = $true)][string]$HeadSha,
  [Parameter(Mandatory = $true)][string]$Part
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$d = Join-Path $env:RUNNER_TEMP 'check'
$out = Join-Path $env:RUNNER_TEMP 'results'
New-Item -ItemType Directory -Force -Path $out | Out-Null

$expectedPkgHash = 'e5656d581b77bd4e1dd83adf5459f6a85e705081a5e7f46bdf710fab69bd3e0d'
$setupExe = Join-Path $env:RUNNER_TEMP 'orca-windows-setup.exe'
$pkgUrl = 'https://github.com/stablyai/orca-hourly/releases/download/v1.4.328-hourly.202612300801/orca-windows-setup.exe'

& curl.exe -fsSL --retry 2 -o $setupExe $pkgUrl
if ($LASTEXITCODE -ne 0) { throw "Package download failed with exit code $LASTEXITCODE" }

$pkgHash = (Get-FileHash -Algorithm SHA256 -Path $setupExe).Hash.ToLowerInvariant()
if ($pkgHash -ne $expectedPkgHash) {
  throw "Unexpected package SHA-256: $pkgHash"
}

$sevenZip = (Get-Command 7z.exe -ErrorAction SilentlyContinue)?.Source
if (-not $sevenZip) { $sevenZip = 'C:\Program Files\7-Zip\7z.exe' }
if (-not (Test-Path $sevenZip)) { throw '7z.exe not found' }

$stage1 = Join-Path $env:RUNNER_TEMP 'pkg-stage1'
$stage2 = Join-Path $env:RUNNER_TEMP 'pkg-stage2'
New-Item -ItemType Directory -Force -Path $stage1, $stage2 | Out-Null

& $sevenZip e -y "-o$stage1" $setupExe '$PLUGINSDIR\app-64.7z' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "7z stage1 extract failed ($LASTEXITCODE)" }

$appArchive = Join-Path $stage1 'app-64.7z'
if (-not (Test-Path $appArchive)) { throw 'app-64.7z not found inside installer' }

& $sevenZip x -y "-o$stage2" $appArchive 'resources\bin\orca-terminal-host.exe' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "7z stage2 host extract failed ($LASTEXITCODE)" }
& $sevenZip x -y "-o$stage2" $appArchive 'resources\bin\conpty\*' 'resources\node_modules\node-pty\build\Release\conpty\*' 'resources\app.asar.unpacked\node_modules\node-pty\build\Release\conpty\*' *> $null
$global:LASTEXITCODE = 0

$extractedHost = Join-Path $stage2 'resources\bin\orca-terminal-host.exe'
if (-not (Test-Path $extractedHost)) { throw 'orca-terminal-host.exe not found in package' }

$hostVersion = (& $extractedHost --version | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or -not ($hostVersion -match '^orca-terminal-host ')) {
  throw "orca-terminal-host --version failed ($LASTEXITCODE): $hostVersion"
}
$hostHash = (Get-FileHash -Algorithm SHA256 -Path $extractedHost).Hash.ToLowerInvariant()

@(
  "$pkgHash  orca-windows-setup.exe"
  "$hostHash  orca-terminal-host.exe"
  $hostVersion
) | Set-Content -Encoding utf8 -Path (Join-Path $out 'checksums')

$goExe = (Get-Command go.exe -ErrorAction Stop).Source
& $goExe build -o (Join-Path $d 'standin.exe') (Join-Path $d 'standin.go')
if ($LASTEXITCODE -ne 0) { throw "go build standin failed ($LASTEXITCODE)" }
& $goExe build -o (Join-Path $d 'blocked.exe') (Join-Path $d 'blocked.go')
if ($LASTEXITCODE -ne 0) { throw "go build blocked failed ($LASTEXITCODE)" }

$standinVer = (& (Join-Path $d 'standin.exe') --version | Out-String).Trim()
if ($standinVer -ne '1.0.0') { throw "Unexpected standin --version: $standinVer" }

function Invoke-TimedCmd {
  param(
    [string]$Label,
    [string]$Command,
    [string]$LogPath,
    [int]$TimeoutMs = 480000
  )
  Write-Host "[build] start $Label"
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $p = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/d', '/s', '/c', "`"$Command < NUL > `"$LogPath`" 2>&1`"") -NoNewWindow -PassThru
  if (-not $p.WaitForExit($TimeoutMs)) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
    Write-Host "[build] TIMEOUT $Label after $($sw.Elapsed.TotalSeconds.ToString('F1'))s"
    if (Test-Path $LogPath) {
      Get-Content $LogPath -Tail 50 | ForEach-Object { $_ -replace 'C:\\Users\\[^\\]+', '<home>' }
    }
    throw "$Label timed out"
  }
  $sw.Stop()
  Write-Host "[build] done $Label exit=$($p.ExitCode) in $($sw.Elapsed.TotalSeconds.ToString('F1'))s"
  return $p.ExitCode
}

$env:COREPACK_ENABLE_DOWNLOAD_PROMPT = '0'
$env:GIT_TERMINAL_PROMPT = '0'

Push-Location $env:GITHUB_WORKSPACE
try {
  $names = if ($Part -eq 'b') { @('head', 'base') } else { @('head') }
  if ($Part -eq 'b') {
    Write-Host '[build] fetching v1.4.327'
    & git fetch --quiet --depth=1 https://github.com/stablyai/orca.git refs/tags/v1.4.327
    if ($LASTEXITCODE -ne 0) { throw "git fetch v1.4.327 failed ($LASTEXITCODE)" }
  }

  foreach ($name in $names) {
    $sha = if ($name -eq 'base') { $BaseSha } else { $HeadSha }
    Write-Host "[build] checkout $name ($sha)"
    & git checkout -q --detach $sha
    if ($LASTEXITCODE -ne 0) { throw "git checkout $sha failed ($LASTEXITCODE)" }
    (& git rev-parse HEAD).Trim() | Add-Content -Encoding utf8 -Path (Join-Path $out 'checksums')

    $env:VITE_EXPOSE_STORE = 'true'
    $buildLog = Join-Path $env:RUNNER_TEMP "build-$name.log"
    $rc = Invoke-TimedCmd -Label "electron-vite-$name" -Command 'pnpm run build:electron-vite --mode e2e' -LogPath $buildLog
    if ($rc -ne 0) {
      Get-Content $buildLog -Tail 40 | ForEach-Object { $_ -replace 'C:\\Users\\[^\\]+', '<home>' }
      throw "electron-vite build failed for $name ($rc)"
    }
    if ($name -eq 'head') {
      $cliLog = Join-Path $env:RUNNER_TEMP 'cli.log'
      $rcCli = Invoke-TimedCmd -Label 'build-cli' -Command 'pnpm run build:cli' -LogPath $cliLog
      if ($rcCli -ne 0 -or -not (Test-Path (Join-Path $env:GITHUB_WORKSPACE 'out\cli\index.js'))) {
        Get-Content $cliLog -Tail 30 | ForEach-Object { $_ -replace 'C:\\Users\\[^\\]+', '<home>' }
        throw "CLI build failed ($rcCli)"
      }
    }
    $targetOut = Join-Path $env:RUNNER_TEMP $name
    if (Test-Path $targetOut) { Remove-Item -Recurse -Force $targetOut }
    Move-Item -Path (Join-Path $env:GITHUB_WORKSPACE 'out') -Destination $targetOut
  }

  if ($Part -eq 'b') {
    Write-Host "[build] restoring head ($HeadSha)"
    & git checkout -q --detach $HeadSha
    if ($LASTEXITCODE -ne 0) { throw "git checkout head failed ($LASTEXITCODE)" }
  }

  $destDir = Join-Path $env:GITHUB_WORKSPACE 'native\orca-terminal-host\.build\win32-x64'
  New-Item -ItemType Directory -Force -Path $destDir | Out-Null
  $destHost = Join-Path $destDir 'orca-terminal-host.exe'
  Copy-Item -Force -Path $extractedHost -Destination $destHost

  foreach ($conptySrc in @(
    (Join-Path $stage2 'resources\bin\conpty'),
    (Join-Path $stage2 'resources\node_modules\node-pty\build\Release\conpty'),
    (Join-Path $stage2 'resources\app.asar.unpacked\node_modules\node-pty\build\Release\conpty')
  )) {
    if ((Test-Path (Join-Path $conptySrc 'conpty.dll')) -and (Test-Path (Join-Path $conptySrc 'OpenConsole.exe'))) {
      $destConpty = Join-Path $destDir 'conpty'
      New-Item -ItemType Directory -Force -Path $destConpty | Out-Null
      Copy-Item -Force -Path (Join-Path $conptySrc 'conpty.dll') -Destination (Join-Path $destConpty 'conpty.dll')
      Copy-Item -Force -Path (Join-Path $conptySrc 'OpenConsole.exe') -Destination (Join-Path $destConpty 'OpenConsole.exe')
      break
    }
  }

  $stagedHash = (Get-FileHash -Algorithm SHA256 -Path $destHost).Hash.ToLowerInvariant()
  if ($stagedHash -ne $hostHash) { throw 'Staged host checksum mismatch' }
  if (-not (Test-Path (Join-Path $env:GITHUB_WORKSPACE 'node_modules\electron\dist\electron.exe'))) {
    throw 'electron.exe not found'
  }
} finally {
  Pop-Location
}
