@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Install-RITM-Auto.ps1"
set "ritmAutoResult=%ERRORLEVEL%"
pause
exit /b %ritmAutoResult%
