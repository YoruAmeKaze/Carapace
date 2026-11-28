param(
  [ValidateSet('start', 'stop')][string]$Action = 'start',
  [switch]$SkipOllama,
  [switch]$SkipPortCheck
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
$runDir = Join-Path $root 'app-cordis\run'
$stateFile = Join-Path $runDir 'windows-services.json'
$runner = Join-Path $root 'orca-service.bat'
$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant()))).Replace('-', '') }
finally { $sha.Dispose() }
$mutex = New-Object Threading.Mutex($false, ('Local\ORCA-Launcher-' + $hash))
$locked = $false
$startingServices = $false

function Save-State($services) {
  New-Item -ItemType Directory -Force -Path $runDir | Out-Null
  @{ root = $root; services = @($services) } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $stateFile -Encoding UTF8
}

function Stop-RecordedServices {
  if (-not (Test-Path -LiteralPath $stateFile)) { return }
  $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
  if ($state.root -ne $root -or $null -eq $state.services) { throw 'Invalid launcher state; no processes were stopped.' }
  foreach ($entry in @($state.services)) {
    $id = [int]$entry.pid
    $process = Get-Process -Id $id -ErrorAction SilentlyContinue
    if (-not $process) { continue }
    $details = Get-CimInstance Win32_Process -Filter "ProcessId = $id" -ErrorAction Stop
    $started = $process.StartTime.ToUniversalTime().Ticks.ToString()
    if ($started -ne [string]$entry.started -or $process.ProcessName -ne 'cmd' -or -not $details.CommandLine -or $details.CommandLine.IndexOf($runner, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      Write-Warning "Skipping PID ${id}: it no longer matches the recorded ORCA service."
      continue
    }
    Write-Host "Stopping $($entry.name) (PID $id)..."
    & "$env:SystemRoot\System32\taskkill.exe" /PID $id /T /F | Out-Null
    if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $id -ErrorAction SilentlyContinue)) { throw "Could not stop PID $id." }
    $process.WaitForExit(5000) | Out-Null
    if (Get-Process -Id $id -ErrorAction SilentlyContinue) { throw "PID $id did not exit." }
  }
  Save-State @()
}

function Stop-LegacyWindows {
  $all = @(Get-CimInstance Win32_Process)
  $excluded = @{}
  $ancestor = $PID
  while ($ancestor -and -not $excluded.ContainsKey([int]$ancestor)) {
    $excluded[[int]$ancestor] = $true
    $item = $all | Where-Object { $_.ProcessId -eq $ancestor } | Select-Object -First 1
    if (-not $item) { break }
    $ancestor = [int]$item.ParentProcessId
  }
  foreach ($item in $all) {
    if ($item.Name -ine 'cmd.exe' -or $excluded.ContainsKey([int]$item.ProcessId) -or -not $item.CommandLine) { continue }
    $line = $item.CommandLine
    if ($line.IndexOf($root + '\', [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    if ($line -notmatch '(?i)(title\s+Orca-(Cordis-QQ|QQ-Bridge)|start-cordis\.bat)') { continue }
    Write-Host "Stopping old ORCA window (PID $($item.ProcessId))..."
    & "$env:SystemRoot\System32\taskkill.exe" /PID $item.ProcessId /T /F | Out-Null
    if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue)) { throw "Could not stop old ORCA window $($item.ProcessId)." }
  }
}

function Start-ServiceWindow([string]$name, [string]$executable, [array]$services) {
  $arguments = '/d /c call "{0}" {1} "{2}"' -f $runner, $name, $executable
  $process = Start-Process -FilePath $env:ComSpec -ArgumentList $arguments -WorkingDirectory $root -PassThru
  try {
    $record = @{ name = $name; pid = $process.Id; started = $process.StartTime.ToUniversalTime().Ticks.ToString() }
    $services = @($services) + @($record)
    Save-State $services
  } catch {
    & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F 2>$null | Out-Null
    throw
  }
  Start-Sleep -Milliseconds 700
  $process.Refresh()
  if ($process.HasExited) { throw "$name exited immediately (exit code $($process.ExitCode))." }
  Write-Host "Started $name window (PID $($process.Id))."
  return ,$services
}

try {
  try { $locked = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $locked = $true }
  if (-not $locked) { throw 'Another ORCA launcher is busy.' }
  if ($Action -eq 'stop') {
    Stop-RecordedServices
    Stop-LegacyWindows
    Write-Host 'ORCA launcher-managed services stopped. Independently started services were not changed.'
    exit 0
  }
  $node = if (Test-Path -LiteralPath 'D:\node\node.exe') { 'D:\node\node.exe' } else { (Get-Command node.exe -ErrorAction Stop).Source }
  $tsc = Join-Path $root 'app-cordis\node_modules\typescript\bin\tsc'
  if (-not (Test-Path -LiteralPath $tsc)) { throw 'TypeScript is missing. Run npm install in app-cordis first.' }
  Write-Host '[1/3] Building app-cordis...'
  & $node $tsc -p (Join-Path $root 'app-cordis\tsconfig.json')
  if ($LASTEXITCODE -ne 0) { throw 'Build failed; existing ORCA services were left running.' }
  Write-Host '[2/3] Stopping previous launcher-managed services...'
  Stop-RecordedServices
  Stop-LegacyWindows
  if (-not $SkipPortCheck) {
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if (@($listeners | Where-Object { $_.Port -eq 8200 }).Count -gt 0) { throw 'Dashboard port 8200 is already in use by another process. It was not stopped.' }
  }
  Write-Host '[3/3] Starting local services...'
  $startingServices = $true
  $services = @()
  $ollama = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
  $ollamaRunning = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq 11434 }).Count -gt 0
  if (-not $SkipOllama -and (Test-Path -LiteralPath $ollama) -and -not $ollamaRunning) { $services = Start-ServiceWindow 'ollama' $ollama $services }
  elseif ($ollamaRunning) { Write-Host 'Existing service on port 11434 left unchanged.' }
  else { Write-Host 'Ollama not started; local vision may be unavailable.' }
  $services = Start-ServiceWindow 'cordis' $node $services
  $bridgeDir = Join-Path $root 'modules\qq-bridge-orca'
  if (-not (Test-Path -LiteralPath (Join-Path $bridgeDir 'config.json'))) {
    Copy-Item -LiteralPath (Join-Path $bridgeDir 'config.example.json') -Destination (Join-Path $bridgeDir 'config.json')
  }
  $services = Start-ServiceWindow 'bridge' $node $services
  Write-Host 'Service windows opened. Dashboard: http://127.0.0.1:8200/dashboard'
} catch {
  Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
  if ($startingServices) {
    try { Stop-RecordedServices } catch { Write-Warning "Partial startup cleanup failed: $($_.Exception.Message)" }
  }
  exit 1
} finally {
  if ($locked) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
