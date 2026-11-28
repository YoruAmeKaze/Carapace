@echo off
setlocal
set "ORCA_ROOT=%~dp0"
if /i "%~1"=="cordis" goto cordis
if /i "%~1"=="bridge" goto bridge
if /i "%~1"=="ollama" goto ollama
exit /b 1

:cordis
title Orca-Cordis-QQ
cd /d "%ORCA_ROOT%app-cordis" || exit /b 1
"%~2" node_modules\tsx\dist\cli.cjs watch src/index.ts
exit /b %errorlevel%

:bridge
title Orca-QQ-Bridge
cd /d "%ORCA_ROOT%modules\qq-bridge-orca" || exit /b 1
"%~2" src\bridge.js
exit /b %errorlevel%

:ollama
title Orca-Ollama
set "OLLAMA_MODELS=D:\Ollama"
set "OLLAMA_HOST=127.0.0.1:11434"
"%~2" serve
exit /b %errorlevel%
