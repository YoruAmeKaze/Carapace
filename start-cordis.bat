@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem =====================================================
rem  Orca (Cordis) launcher: service + public tunnels
rem  8000 (feishu webhook) -> localhost:8100
rem  8101 (direct upload)  -> localhost:8101
rem  Public: http://47.76.188.165:8000 / :8101
rem  Stop: close the windows (Orca-Cordis-QQ / Orca-Tunnel-* / Orca-Ollama)
rem =====================================================

set NODE=D:\node\node.exe
set SSH=C:\Windows\System32\OpenSSH\ssh.exe
set KEY=D:\Keys\AliyunKey11.pem
set SERVER=root@47.76.188.165
set TSC=app-cordis\node_modules\typescript\bin\tsc
set OLLAMA_EXE=C:\Users\ASUS\AppData\Local\Programs\Ollama\ollama.exe
set OLLAMA_MODELS_DIR=D:\Ollama

if not exist "%NODE%" (echo [ERROR] node not found: %NODE% & pause & exit /b 1)
if not exist "%SSH%"  (echo [ERROR] ssh not found: %SSH% & pause & exit /b 1)
if not exist "%KEY%"  (echo [ERROR] ssh key not found: %KEY% & pause & exit /b 1)

echo ============================================
echo   Orca (Cordis) - Start
echo ============================================

rem [1/5] Kill stale local windows (previous runs)
echo [1/5] Cleaning stale local windows...
taskkill /f /fi "WINDOWTITLE eq Orca-Cordis-QQ"   >nul 2>&1
taskkill /f /fi "WINDOWTITLE eq Orca-Cordis"      >nul 2>&1
taskkill /f /fi "WINDOWTITLE eq Orca-Tunnel-8000" >nul 2>&1
taskkill /f /fi "WINDOWTITLE eq Orca-Tunnel-8101" >nul 2>&1
taskkill /f /fi "WINDOWTITLE eq Orca-Ollama"      >nul 2>&1

rem Kill anything still holding Orca's own local ports (3000 QQ / 8100 Cordis / 8101 receiver / 8200 Dashboard / 11434 Ollama).
rem NOTE: 8000 is left alone (CampusPilot/other projects may use it).
for %%P in (3000 8100 8101 8200 11434) do (
  for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":%%P " ^| findstr "LISTENING"') do (
    taskkill /f /pid %%a >nul 2>&1
  )
)

rem [2/5] Build (keep dist in sync with src)
echo [2/5] Building app-cordis...
"%NODE%" "%TSC%" -p app-cordis\tsconfig.json
if errorlevel 1 (echo [ERROR] build failed & pause & exit /b 1)

rem [3/5] Start Ollama (local LLM backend; ORCA_LLM_BACKEND=ollama)
echo [3/5] Starting Ollama (models=%OLLAMA_MODELS_DIR%)...
if not exist "%OLLAMA_EXE%" (
  echo [WARN] Ollama not found at %OLLAMA_EXE% - Orca will fallback to DeepSeek
) else (
  rem path has spaces; put dir on PATH so `ollama` resolves without quoting
  for %%A in ("%OLLAMA_EXE%") do set "OLLAMA_DIR=%%~dpA"
  set "PATH=%OLLAMA_DIR%;%PATH%"
 start "Orca-Ollama" /min cmd /k "set OLLAMA_MODELS=%OLLAMA_MODELS_DIR%&&set OLLAMA_HOST=127.0.0.1:11434&&ollama serve"
  timeout /t 2 /nobreak >nul
  echo   ollama startup kicked off - check Orca-Ollama window for Listening line
)

rem [4/5] Clean stale tunnel forwards on the server (best effort)
echo [4/5] Cleaning server tunnel ports...
"%SSH%" -i %KEY% -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o ConnectTimeout=10 %SERVER% "fuser -k 8000/tcp 8101/tcp 2>/dev/null; exit 0"

rem [5/5] Start tunnels + service (minimized windows)
echo [5/5] Starting tunnels + ORCA QQ service (tsx watch mode)...
start "Orca-Tunnel-8000" /min cmd /c ""%SSH%" -R 0.0.0.0:8000:localhost:8100 -i %KEY% -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -N %SERVER%"
start "Orca-Tunnel-8101" /min cmd /c ""%SSH%" -R 0.0.0.0:8101:localhost:8101 -i %KEY% -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -N %SERVER%"
rem One dedicated window owns the Node/tsx process, Dashboard (8200), and QQ adapter (3000).
rem Press Ctrl+C in this window to stop the complete local ORCA runtime cleanly.
start "Orca-Cordis-QQ" cmd /k "title Orca-Cordis-QQ && cd /d %~dp0app-cordis && %NODE% node_modules\tsx\dist\cli.cjs watch src/index.ts"

echo.
echo Orca started. Windows:
echo   Orca-Ollama       - local LLM (11434)
echo   Orca-Cordis-QQ    - Node/tsx service (3000 QQ + 8100 Cordis + 8200 Dashboard + 8101 receiver)
echo   Orca-Tunnel-8000  - public 8000 -feishu webhook
echo   Orca-Tunnel-8101  - public 8101 - direct upload
echo Public: http://47.76.188.165:8000/feishu/webhook | http://47.76.188.165:8101
echo If a tunnel window shows "remote port forwarding failed", the server still
echo has a stale forward - rerun this script or kill it server-side, then rerun.
echo If ollama fails to start, Orca will fallback to DeepSeek automatically.
echo.
pause
