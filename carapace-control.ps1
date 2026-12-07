param(
  [ValidateSet('start', 'stop')][string]$Action = 'start',
  [switch]$SkipOllama,
  [switch]$SkipPortCheck
)

$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
$runDir = Join-Path $root 'app-cordis\run'
$stateFile = Join-Path $runDir 'windows-services.json'
$runner = Join-Path $root 'carapace-service.bat'
$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant()))).Replace('-', '') }
finally { $sha.Dispose() }
$mutex = New-Object Threading.Mutex($false, ('Local\CARAPACE-Launcher-' + $hash))
$locked = $false
$startingServices = $false

function Import-CarapaceEnvironment {
  foreach ($envPath in @((Join-Path $root '.env'), (Join-Path $root 'app-cordis\.env'))) {
    if (-not (Test-Path -LiteralPath $envPath)) { continue }
    foreach ($line in [IO.File]::ReadAllLines($envPath)) {
      if ($line -match '^\s*(CARAPACE_WINDOWS_MCP_ENABLED|CARAPACE_WINDOWS_MCP_ENDPOINT|CARAPACE_WINDOWS_MCP_TOKEN|CARAPACE_SCREEN_ANALYZE_ENABLED|CARAPACE_SCREEN_VL_ENABLED|CARAPACE_SCREEN_VL_MODEL)\s*=\s*(.*?)\s*$') {
        $name = $Matches[1]; $value = $Matches[2].Trim().Trim('"').Trim("'")
        if ($value.StartsWith('#')) { continue }
        [Environment]::SetEnvironmentVariable($name, $value, 'Process')
      }
    }
  }
}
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
    $details = Get-CimInstance Win32_Process -Filter "ProcessId = $id" -ErrorAction SilentlyContinue
    $commandLine = if ($null -ne $details -and $details.CommandLine -is [string]) { $details.CommandLine } else { '' }
    $started = ''
    $processName = ''
    try {
      $startTime = $process.StartTime
      if ($null -ne $startTime) { $started = [string]$startTime.ToUniversalTime().Ticks }
      $processName = [string]$process.ProcessName
    } catch {
      Write-Warning "Skipping PID ${id}: process metadata is unavailable."
      continue
    }
    $matchesExpectedProcess = if ($entry.name -eq 'windows-mcp') {
      $processName -eq 'uv' -and $process.Path -and [IO.Path]::GetFullPath($process.Path) -eq [IO.Path]::GetFullPath((Join-Path $env:APPDATA 'Python\Python313\Scripts\uv.exe')) -and $commandLine -match 'run --python 3\.14 --offline windows-mcp serve.*127\.0\.0\.1.*8765'
    } else {
      $processName -eq 'cmd' -and -not [string]::IsNullOrWhiteSpace($commandLine) -and $commandLine.IndexOf($runner, [StringComparison]::OrdinalIgnoreCase) -ge 0
    }
    if ([string]::IsNullOrWhiteSpace($started) -or $started -ne [string]$entry.started -or -not $matchesExpectedProcess) {
      Write-Warning "Skipping PID ${id}: it no longer matches the recorded CARAPACE service."
      continue
    }
    Write-Host "Stopping $($entry.name) (PID $id)..."
    & "$env:SystemRoot\System32\taskkill.exe" /PID $id /T /F | Out-Null
    if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $id -ErrorAction SilentlyContinue)) { throw "Could not stop PID $id." }
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    while ([DateTime]::UtcNow -lt $deadline) {
      if (-not (Get-Process -Id $id -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 100
    }
    if (Get-Process -Id $id -ErrorAction SilentlyContinue) { throw "PID $id did not exit." }
  }
  Save-State @()
}

function Ensure-WindowsMcpEnvironment {
  if ($env:CARAPACE_WINDOWS_MCP_ENABLED -ne '1') { return }
  if ([string]::IsNullOrWhiteSpace($env:CARAPACE_WINDOWS_MCP_TOKEN)) { throw 'CARAPACE_WINDOWS_MCP_ENABLED=1 requires CARAPACE_WINDOWS_MCP_TOKEN in the root .env.' }
  $endpoint = $env:CARAPACE_WINDOWS_MCP_ENDPOINT
  if ([string]::IsNullOrWhiteSpace($endpoint)) {
    $env:CARAPACE_WINDOWS_MCP_ENDPOINT = 'http://127.0.0.1:8765/mcp'
  } elseif ($endpoint -ne 'http://127.0.0.1:8765/mcp') {
    throw 'Managed Windows-MCP endpoint must be http://127.0.0.1:8765/mcp.'
  }
  $uv = Join-Path $env:APPDATA 'Python\Python313\Scripts\uv.exe'
  if (-not (Test-Path -LiteralPath $uv)) { throw 'uv.exe is missing; install uv with Python 3.13 first.' }
  $env:CARAPACE_WINDOWS_MCP_UV = $uv
  $env:WINDOWS_MCP_AUTH_KEY = $env:CARAPACE_WINDOWS_MCP_TOKEN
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
    if (-not ($line -is [string]) -or [string]::IsNullOrWhiteSpace($line) -or $line.IndexOf($root + '\', [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    if ($line -notmatch '(?i)(title\s+Carapace-(Cordis-QQ|QQ-Bridge)|start-cordis\.bat)') { continue }
    Write-Host "Stopping old CARAPACE window (PID $($item.ProcessId))..."
    & "$env:SystemRoot\System32\taskkill.exe" /PID $item.ProcessId /T /F | Out-Null
    if ($LASTEXITCODE -ne 0 -and (Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue)) { throw "Could not stop old CARAPACE window $($item.ProcessId)." }
  }
}

function Start-WindowsMcpProcess([array]$services) {
  $logDir = Join-Path $env:USERPROFILE '.windows-mcp'
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $stdout = Join-Path $logDir 'carapace-server.log'
  $stderr = Join-Path $logDir 'carapace-server.error.log'
  $mcpArguments = @('run', '--python', '3.14', '--offline', 'windows-mcp', 'serve', '--transport', 'streamable-http', '--host', '127.0.0.1', '--port', '8765', '--tools', 'Screenshot,Snapshot,DisplayInventory,ControlStatus')
  $process = Start-Process -FilePath $env:CARAPACE_WINDOWS_MCP_UV -ArgumentList $mcpArguments -WorkingDirectory $root -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
  try {
    $record = @{ name = 'windows-mcp'; pid = $process.Id; started = $process.StartTime.ToUniversalTime().Ticks.ToString() }
    $services = @($services) + @($record)
    Save-State $services
  } catch {
    & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F 2>$null | Out-Null
    throw
  }
  Write-Host "Started Windows-MCP via uv (PID $($process.Id)); token is environment-only; logs in user profile."
  return ,$services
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
  if (-not $locked) { throw 'Another CARAPACE launcher is busy.' }
  Import-CarapaceEnvironment
  if ($Action -eq 'stop') {
    Stop-RecordedServices
    Stop-LegacyWindows
    Write-Host 'CARAPACE launcher-managed services stopped. Independently started services were not changed.'
    exit 0
  }
  $node = if (Test-Path -LiteralPath 'D:\node\node.exe') { 'D:\node\node.exe' } else { (Get-Command node.exe -ErrorAction Stop).Source }
  $tsc = Join-Path $root 'app-cordis\node_modules\typescript\bin\tsc'
  if (-not (Test-Path -LiteralPath $tsc)) { throw 'TypeScript is missing. Run npm install in app-cordis first.' }
  Write-Host '[1/3] Building app-cordis...'
  & $node $tsc -p (Join-Path $root 'app-cordis\tsconfig.json')
  if ($LASTEXITCODE -ne 0) { throw 'Build failed; existing CARAPACE services were left running.' }
  Write-Host '[2/3] Stopping previous launcher-managed services...'
  Stop-RecordedServices
  Stop-LegacyWindows
  if (-not $SkipPortCheck) {
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if (@($listeners | Where-Object { $_.Port -eq 8200 }).Count -gt 0) { throw 'Dashboard port 8200 is already in use by another process. It was not stopped.' }
  }
  Ensure-WindowsMcpEnvironment
  $mcpAlreadyRunning = $false
  if ($env:CARAPACE_WINDOWS_MCP_ENABLED -eq '1') {
    $mcpListeners = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq 8765 })
    $mcpAlreadyRunning = $mcpListeners.Count -gt 0
  }
  Write-Host '[3/3] Starting local services...'
  $startingServices = $true
  $services = @()
  $ollama = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
  $ollamaRunning = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq 11434 }).Count -gt 0
  if (-not $SkipOllama -and (Test-Path -LiteralPath $ollama) -and -not $ollamaRunning) { $services = Start-ServiceWindow 'ollama' $ollama $services }
  elseif ($ollamaRunning) { Write-Host 'Existing service on port 11434 left unchanged.' }
  else { Write-Host 'Ollama not started; local vision may be unavailable.' }
  if ($env:CARAPACE_WINDOWS_MCP_ENABLED -eq '1') {
    if ($mcpAlreadyRunning) {
      Write-Host 'Reusing existing Windows-MCP listener on 127.0.0.1:8765.'
    } else {
      $services = Start-WindowsMcpProcess $services
      $mcpDeadline = [DateTime]::UtcNow.AddSeconds(30)
      $mcpReady = $false
      while ([DateTime]::UtcNow -lt $mcpDeadline) {
        if (@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq 8765 }).Count -gt 0) { $mcpReady = $true; break }
        Start-Sleep -Milliseconds 500
      }
      if (-not $mcpReady) { throw 'Windows-MCP did not begin listening on 127.0.0.1:8765 within 30 seconds.' }
    }
  }
  $services = Start-ServiceWindow 'cordis' $node $services
  $bridgeDir = Join-Path $root 'modules\qq-bridge-carapace'
  if (-not (Test-Path -LiteralPath (Join-Path $bridgeDir 'config.json'))) {
    Copy-Item -LiteralPath (Join-Path $bridgeDir 'config.example.json') -Destination (Join-Path $bridgeDir 'config.json')
  }
  $services = Start-ServiceWindow 'bridge' $node $services
  Write-Host 'Service windows opened. Dashboard: http://127.0.0.1:8200/dashboard'
} catch {
  $errorLine = if ($_.InvocationInfo -and $_.InvocationInfo.ScriptLineNumber) { $_.InvocationInfo.ScriptLineNumber } else { 'unknown' }
  Write-Host "[ERROR] $($_.Exception.Message) (carapace-control.ps1:$errorLine)" -ForegroundColor Red
  if ($startingServices) {
    try { Stop-RecordedServices } catch { Write-Warning "Partial startup cleanup failed: $($_.Exception.Message)" }
  }
  exit 1
} finally {
  if ($null -ne $mutex) {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
}
