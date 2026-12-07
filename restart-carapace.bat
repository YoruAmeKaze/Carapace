@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo Restarting local Carapace...
call "%~dp0start-carapace.bat"
