@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Stage.ps1" -Action RecoverOwner
set "ritmRecoveryResult=%ERRORLEVEL%"
pause
exit /b %ritmRecoveryResult%
