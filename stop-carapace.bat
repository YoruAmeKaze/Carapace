@echo off
setlocal
cd /d "%~dp0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0carapace-control.ps1" -Action stop
if errorlevel 1 (
  echo.
  echo CARAPACE could not be fully stopped. See the error above.
  pause
  exit /b 1
)
exit /b 0
