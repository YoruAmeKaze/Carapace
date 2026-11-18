@echo off
chcp 65001 >nul
cd /d "%~dp0"
:loop
node src\bridge.js
echo [%date% %time%] QQ bridge exited; restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop
