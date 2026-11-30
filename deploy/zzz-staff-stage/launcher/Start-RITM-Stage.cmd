@echo off
setlocal
if /i "%~1"=="baseline" (
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Stage.ps1" -Action Start -BaselineMain
) else (
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Stage.ps1" -Action Start
)
set "ritmStageResult=%ERRORLEVEL%"
pause
exit /b %ritmStageResult%
