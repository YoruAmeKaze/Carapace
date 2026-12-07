@echo off
setlocal
set "CARAPACE_ROOT=%~dp0"
if /i "%~1"=="cordis" goto cordis
if /i "%~1"=="bridge" goto bridge
if /i "%~1"=="ollama" goto ollama
exit /b 1

:cordis
title Carapace-Cordis-QQ
cd /d "%CARAPACE_ROOT%app-cordis" || exit /b 1
"%~2" node_modules\tsx\dist\cli.cjs watch src/index.ts
exit /b %errorlevel%

:bridge
title Carapace-QQ-Bridge
cd /d "%CARAPACE_ROOT%modules\qq-bridge-carapace" || exit /b 1
"%~2" src\bridge.js
exit /b %errorlevel%

:ollama
title Carapace-Ollama
set "OLLAMA_MODELS=D:\Ollama"
set "OLLAMA_HOST=127.0.0.1:11434"
"%~2" serve
exit /b %errorlevel%
