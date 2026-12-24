$ErrorActionPreference='Stop'
Set-StrictMode -Version 2
$file=Join-Path (Split-Path $PSScriptRoot) 'launcher\Start-RITM-Auto.ps1'
$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($file,[ref]$null,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
foreach ($fn in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
    . ([ScriptBlock]::Create($fn.Extent.Text))
}
Initialize-ExitTrace
$proc=New-Object Diagnostics.Process
$proc.StartInfo.FileName=(Get-Command node.exe).Source
$proc.StartInfo.UseShellExecute=$false
$proc.StartInfo.RedirectStandardError=$true
$proc.StartInfo.Arguments='-e "console.error(''private-data''.repeat(30000));console.error(''TypeError proxy.mjs:162:33 ERR_STREAM_WRITE_AFTER_END'');process.exitCode=1"'
$null=$proc.Start()
$reader=[RitmExitTrace]::Start($proc.StandardError)
if (!$proc.WaitForExit(8000) -or !$reader.Join(3000) -or $proc.ExitCode -ne 1) { throw 'exit not captured' }
$markers=[RitmExitTrace]::Summary()
if ($markers -notmatch 'ERR_STREAM_WRITE_AFTER_END' -or $markers -notmatch 'proxy.mjs:162:33' -or $markers -match 'private-data') { throw 'unsafe or missing markers' }
Write-Host "exit captured $markers"
function Test-Decision($expected,$mode='error',$reason='stage-exited-with-error',$task=3,$ports=0,$busy=$false,$failures=2,$attempts=0,$paused=$false) {
    $decision=Get-WatchDecision $mode $reason $task $ports $busy $failures $attempts $paused
    if($decision -ne $expected){ throw "expected $expected got $decision" }
}
Test-Decision 'start'
Test-Decision 'healthy' -ports 3
Test-Decision 'busy-or-degraded' -task 4
Test-Decision 'busy-or-degraded' -busy $true
Test-Decision 'busy-or-degraded' -ports 1
Test-Decision 'maintenance' -paused $true
Test-Decision 'no-crash-receipt' -mode waiting -reason stage-stopped
Test-Decision 'no-crash-receipt' -mode waiting -reason stage-starting
Test-Decision 'confirming' -failures 1
Test-Decision 'retry-limit' -attempts 3
Test-Decision 'no-crash-receipt' -reason wrong-windows-account
Write-Host '11 recovery checks passed'

