@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo Restarting local Orca...
call "%~dp0start-cordis.bat"
