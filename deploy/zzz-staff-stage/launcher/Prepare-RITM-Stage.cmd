@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Stage.ps1" -Action Prepare
set "ritmStageResult=%ERRORLEVEL%"
pause
exit /b %ritmStageResult%
