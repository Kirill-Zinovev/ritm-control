@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ritmLauncherDir=%~dp0"

if not "%ritmLauncherDir:~0,2%"=="\\" goto start_local
if /i not "%COMPUTERNAME%"=="ZZZ" goto local_path_error
if /i not "%ritmLauncherDir:~0,6%"=="\\ZZZ\" goto local_path_error

rem The Projects share on ZZZ points to the same folder on its local G: disk.
set "ritmLocalDir=G:\%ritmLauncherDir:~6%"
"%SystemRoot%\System32\fc.exe" /b "%ritmLauncherDir%Stage.ps1" "%ritmLocalDir%Stage.ps1" >nul 2>&1
if errorlevel 1 goto local_path_error
set "ritmLauncherDir=%ritmLocalDir%"

:start_local
pushd "%ritmLauncherDir%" || goto local_path_error
set "ritmPowerShell=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if /i "%~1"=="baseline" (
    "%ritmPowerShell%" -NoProfile -ExecutionPolicy RemoteSigned -File "%ritmLauncherDir%Stage.ps1" -Action Start -BaselineMain
) else (
    "%ritmPowerShell%" -NoProfile -ExecutionPolicy RemoteSigned -File "%ritmLauncherDir%Stage.ps1" -Action Start
)
set "ritmStageResult=%ERRORLEVEL%"
popd
pause
exit /b %ritmStageResult%

:local_path_error
echo Open Start-RITM-Stage.cmd from the local G: drive on ZZZ.
pause
exit /b 1
