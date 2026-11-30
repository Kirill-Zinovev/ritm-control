@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Stage.ps1" -Action Start
set "ritmStageResult=%ERRORLEVEL%"
pause
exit /b %ritmStageResult%
