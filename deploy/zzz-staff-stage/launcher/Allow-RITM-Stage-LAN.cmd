@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Stage-LAN.ps1"
set "ritmResult=%ERRORLEVEL%"
pause
exit /b %ritmResult%
