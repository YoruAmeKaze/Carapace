@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell -NoProfile -Command "$root=[regex]::Escape('%~dp0'); Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match ($root + 'src[\\/]bridge\\.js') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul
start "Carapace-QQ-Bridge" cmd /c start.bat
