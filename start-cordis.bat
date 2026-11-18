@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem Orca local launcher: Cordis + Dashboard + QQ bridge.
rem Cloud LLM/MCP/reverse-geocode use direct public endpoints.
rem Feishu and SSH reverse tunnels are intentionally not started.
rem Running this file again cleans the previous local Orca instance first.

set NODE=D:\node\node.exe
set TSC=app-cordis\node_modules\typescript\bin\tsc
set OLLAMA_EXE=C:\Users\ASUS\AppData\Local\Programs\Ollama\ollama.exe
set OLLAMA_MODELS_DIR=D:\Ollama
set ORCA_QQ_BRIDGE_DIR=%~dp0modules\qq-bridge-orca

if not exist "%NODE%" (echo [ERROR] node not found: %NODE% & pause & exit /b 1)

echo ============================================
echo   Orca (Cordis) - Local Start / Restart
echo ============================================

rem Clean stale local windows and listeners. This makes repeated launches safe.
echo [1/3] Cleaning stale local Orca processes...
taskkill /f /fi "WINDOWTITLE eq Orca-Cordis-QQ" >nul 2>&1
taskkill /f /fi "WINDOWTITLE eq Orca-QQ-Bridge" >nul 2>&1
taskkill /f /fi "WINDOWTITLE eq Orca-Ollama" >nul 2>&1
rem Window-title cleanup does not always terminate child Node processes. Match
rem the actual Orca command lines as a second cleanup path.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$root=[regex]::Escape('%~dp0'); $self=$PID; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $self -and (($_.CommandLine -match ($root + 'app-cordis') -and $_.CommandLine -match 'tsx|src[\\/]index|node_modules') -or ($_.CommandLine -match ($root + 'modules[\\/]qq-bridge-orca') -and $_.CommandLine -match 'bridge\.js|node\.exe') -or ($_.Name -eq 'ollama.exe' -and $_.CommandLine -match 'serve')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
for %%P in (8100 8101 8200 11434) do (
  for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":%%P " ^| findstr "LISTENING"') do (
    taskkill /f /pid %%a >nul 2>&1
  )
)
timeout /t 1 /nobreak >nul

echo [2/3] Building app-cordis...
"%NODE%" "%TSC%" -p app-cordis\tsconfig.json
if errorlevel 1 (echo [ERROR] build failed & pause & exit /b 1)

echo [3/3] Starting local services...
if not exist "%OLLAMA_EXE%" (
  echo [WARN] Ollama not found at %OLLAMA_EXE% - local vision will be unavailable.
) else (
  start "Orca-Ollama" /min cmd /k "set OLLAMA_MODELS=%OLLAMA_MODELS_DIR%&&set OLLAMA_HOST=127.0.0.1:11434&&call \"%OLLAMA_EXE%\" serve"
  timeout /t 2 /nobreak >nul
)

start "Orca-Cordis-QQ" cmd /k "title Orca-Cordis-QQ && cd /d %~dp0app-cordis && %NODE% node_modules\tsx\dist\cli.cjs watch src/index.ts"
if not exist "%ORCA_QQ_BRIDGE_DIR%\config.json" copy /y "%ORCA_QQ_BRIDGE_DIR%\config.example.json" "%ORCA_QQ_BRIDGE_DIR%\config.json" >nul
start "Orca-QQ-Bridge" cmd /k "title Orca-QQ-Bridge && cd /d %ORCA_QQ_BRIDGE_DIR% && %NODE% src\bridge.js"

echo.
echo Orca started. Windows:
echo   Orca-Ollama       - local vision backend (11434)
echo   Orca-Cordis-QQ    - Cordis + Dashboard (8100 / 8200)
echo   Orca-QQ-Bridge    - local QQ bridge ingress
echo Dashboard: http://127.0.0.1:8200/dashboard
echo Feishu webhook and SSH reverse tunnels are disabled in local mode.
echo Cloud LLM, MCP and reverse-geocode calls use configured public endpoints directly.
echo.
pause
