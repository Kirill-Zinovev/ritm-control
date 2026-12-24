param([switch]$Watch)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

function Assert-FixedPath([string]$Path) {
    if (!$Path -or $Path -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($Path) -ine $Path.TrimEnd('\')) {
        throw 'expected-local-path'
    }
    $volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))
    if ($volume.DriveType -ne [IO.DriveType]::Fixed) { throw 'expected-fixed-drive' }
    for ($entry = $Path; $entry; $entry = [IO.Path]::GetDirectoryName($entry)) {
        if ([IO.File]::Exists($entry) -or [IO.Directory]::Exists($entry)) {
            if (([IO.File]::GetAttributes($entry) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw 'unexpected-link'
            }
        }
    }
}

function Resolve-Package($Settings, [string]$AutoRoot) {
    if ($Settings.packageRoot) {
        $primary = [string]$Settings.packageRoot
        if ($primary -notmatch '^[A-Za-z]:\\') { throw 'invalid-primary-path' }
        $manifest = [IO.Path]::Combine($primary, 'staff-release.json')
        if ([IO.File]::Exists($manifest)) {
            Assert-FixedPath $manifest
            return @{ Path = $primary; Kind = 'primary' }
        }
    }
    if ($Settings.cache -cne 'package-cache') { throw 'invalid-cache-config' }
    $cache = Join-Path $AutoRoot $Settings.cache
    $manifest = Join-Path $cache 'staff-release.json'
    Assert-FixedPath $manifest
    if (![IO.File]::Exists($manifest)) { throw 'package-unavailable' }
    return @{ Path = $cache; Kind = 'cache' }
}

function Write-AtomicText([string]$Path, [string]$Text) {
    Assert-FixedPath $Path
    $temp = Join-Path ([IO.Path]::GetDirectoryName($Path)) ('.autostart-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, $Text, [Text.UTF8Encoding]::new($false))
        if ([IO.File]::Exists($Path)) {
            [IO.File]::Replace($temp, $Path, [Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($temp, $Path)
        }
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

function Write-AutoLog([string]$Code) {
    $log = Join-Path $PSScriptRoot 'startup.log'
    $previous = Join-Path $PSScriptRoot 'startup.previous.log'
    Assert-FixedPath $log
    Assert-FixedPath $previous
    if ([IO.File]::Exists($log) -and [IO.FileInfo]::new($log).Length -ge 64KB) {
        if ([IO.File]::Exists($previous)) { [IO.File]::Delete($previous) }
        [IO.File]::Move($log, $previous)
    }
    [IO.File]::AppendAllText($log, ('{0} {1}{2}' -f [DateTime]::UtcNow.ToString('o'), $Code, [Environment]::NewLine),
        [Text.UTF8Encoding]::new($false))
}

function Write-RunReceipt([string]$Mode, [int[]]$Ports, [string]$Reason) {
    $data = @{
        ok = ($Mode -in @('started', 'existing-running') -and $Ports.Count -eq 3)
        checkedAt = [DateTime]::UtcNow.ToString('o')
        mode = $Mode
        healthyPorts = @($Ports)
        package = $packageKind
    }
    if ($Reason) { $data.reason = $Reason }
    $document = ($data | ConvertTo-Json -Compress) + [Environment]::NewLine
    Write-AtomicText (Join-Path $PSScriptRoot 'last-run-ZZZ.json') $document
    if ($receiptMirror) {
        try {
            if ([IO.Path]::GetFileName($receiptMirror) -ine 'last-autostart-ZZZ.json') { throw 'invalid-mirror' }
            Write-AtomicText $receiptMirror $document
        } catch { Write-AutoLog 'receipt-mirror-unavailable' }
    }
}

function Test-StageLock([string]$LockPath) {
    Assert-FixedPath $LockPath
    if (![IO.File]::Exists($LockPath)) { return $false }
    try {
        $file = [IO.File]::Open($LockPath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        $file.Dispose()
        return $false
    } catch [IO.IOException] {
        if (($_.Exception.HResult -band 0xffff) -in @(32, 33)) { return $true }
        throw 'lock-unavailable'
    }
}

function Test-StageAddress {
    foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        foreach ($address in $adapter.GetIPProperties().UnicastAddresses) {
            if ($address.Address.ToString() -ceq $stageIp) { return $true }
        }
    }
    return $false
}

function Find-HealthyPorts {
    if (![IO.File]::Exists($curl) -or ![IO.File]::Exists($healthCert)) { return }
    foreach ($port in @(8671, 8672, 8673)) {
        $endpoint = switch ($port) {
            8671 { '/api/runtime' }
            8672 { '/api/access' }
            8673 { '/api/printing-access' }
        }
        try {
            $arguments = @('--disable', '--fail', '--silent', '--noproxy', '*', '--proto', '=https', '--tlsv1.2',
                '--connect-timeout', '2', '--max-time', '3', '--max-filesize', '16384', '--cacert', $healthCert,
                '--resolve', ('zzz:{0}:{1}' -f $port, $stageIp), ('https://zzz:{0}{1}' -f $port, $endpoint))
            $body = (& $curl @arguments 2>$null) -join [Environment]::NewLine
            if ($LASTEXITCODE -ne 0 -or !$body -or $body.Length -gt 16384) { continue }
            $state = $body | ConvertFrom-Json
            $healthy = switch ($port) {
                8671 { $state.ok -eq $true -and $state.mode -ceq 'cloud' -and $state.authorized -eq $false }
                8672 { $null -ne $state.PSObject.Properties['role'] -and $null -eq $state.role }
                8673 { $state.configured -eq $true -and $state.cloud -eq $true }
            }
            if ($healthy) { $port }
        } catch { continue }
    }
}

function Initialize-ExitTrace {
    if ('RitmExitTrace' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
public static class RitmExitTrace {
    static readonly Regex known = new Regex(@"\b(ERR_STREAM_WRITE_AFTER_END|ERR_HTTP_HEADERS_SENT|ERR_UNHANDLED_ERROR|ERR_STREAM_DESTROYED|ERR_WORKER_OUT_OF_MEMORY|ERR_OUT_OF_RANGE|ECONNRESET|EADDRINUSE|EPIPE|ENOMEM|ENOSPC|EACCES|SQLITE_BUSY|SQLITE_FULL|SQLITE_IOERR|TypeError|RangeError|ReferenceError|SyntaxError|heap out of memory|FATAL ERROR|uncaughtException|unhandledRejection)\b",RegexOptions.IgnoreCase);
    static readonly Regex source = new Regex(@"\b(start|proxy|staff-runtime|staff-media|returns|current-supply)\.mjs:\d{1,7}:\d{1,6}\b");
    static readonly object gate = new object();
    static string recent = "";
    public static string Summary() {lock(gate){return recent;}}
    public static void Read(TextReader reader) {
        try {
            char[] buf=new char[2048];
            string tail="";
            int n;
            while((n=reader.Read(buf,0,buf.Length))>0) {
                string s=tail+new string(buf,0,n);
                tail=s.Substring(Math.Max(0,s.Length-64));
                foreach(Regex rule in new [] {known,source}) foreach(Match m in rule.Matches(s)) {
                    lock(gate) {
                        if (recent.Contains(" "+m.Value+" ")) continue;
                        recent=recent+" "+m.Value+" ";
                        if(recent.Length>400) recent=recent.Substring(recent.Length-400);
                    }
                }
            }
        } catch(IOException) {} catch(ObjectDisposedException) {}
    }
    public static Thread Start(TextReader input) {
        Thread t=new Thread(()=>Read(input)); t.IsBackground=true; t.Start(); return t;
    }
}
'@
}

function Get-WatchDecision($Mode,$Reason,$TaskState,$Healthy,$Busy,$Failures,$Attempts,$Paused) {
    if ($Healthy -eq 3) { return 'healthy' }
    if ($Paused) { return 'maintenance' }
    if ($Busy -or $TaskState -ne 3 -or $Healthy -gt 0) { return 'busy-or-degraded' }
    if ($Mode -ne 'error' -or $Reason -notin 'stage-exited-with-error','stage-start-failed') { return 'no-crash-receipt' }
    if ($Failures -lt 2) { return 'confirming' }
    if ($Attempts -ge 3) { return 'retry-limit' }
    return 'start'
}

function Invoke-RitmWatch {
    $healthCert = Join-Path $PSScriptRoot 'health-certificate.pem'
    $curl = Join-Path ([Environment]::SystemDirectory) 'curl.exe'
    $receipt = Join-Path $PSScriptRoot 'last-run-ZZZ.json'
    $statePath = Join-Path $PSScriptRoot 'watch-state.json'
    $pausePath = Join-Path $PSScriptRoot 'maintenance.pause'
    $lockPath = Join-Path $stageHome 'operation.lock'
    foreach ($path in $receipt,$statePath,$healthCert) { Assert-FixedPath $path }
    $now = [DateTime]::UtcNow
    $attempts = @()
    $failures = 0
    if (Test-Path -LiteralPath $statePath) {
        $prior = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
        $attempts = @($prior.attempts | Where-Object { [long]$_ -gt $now.AddMinutes(-30).Ticks })
        if ($prior.ticks -gt $now.AddMinutes(-3).Ticks) { $failures = [int]$prior.failures }
    }
    $ports = @(Find-HealthyPorts)
    if ($ports.Count -eq 3) { $failures = 0 } else { $failures++ }
    $svc = New-Object -ComObject 'Schedule.Service'
    $svc.Connect()
    $task = $svc.GetFolder('\').GetTask('RITM ZZZ')
    $expected = '"' + (Join-Path $PSScriptRoot 'Start-RITM-Auto.ps1') + '"'
    if ($task.Definition.Actions.Count -ne 1 -or !$task.Definition.Actions.Item(1).Arguments.EndsWith($expected,[StringComparison]::OrdinalIgnoreCase)) { throw 'unexpected-launcher' }
    $last = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
    $reason = if ($last.PSObject.Properties['reason']) { $last.reason } else { '' }
    $busy = $task.State -ne 3 -or !$task.Enabled -or (Test-StageLock $lockPath)
    if (!$busy) {
        $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        $busy = @($listeners | Where-Object { $_.Port -in 8671,8672,8673 }).Count -gt 0
    }
    $paused = (Test-Path -LiteralPath $pausePath) -or !(Test-StageAddress) -or !$settings.packageRoot -or !(Test-Path -LiteralPath (Join-Path $settings.packageRoot 'staff-release.json'))
    $decision = Get-WatchDecision $last.mode $reason $task.State $ports.Count $busy $failures $attempts.Count $paused
    if ($decision -eq 'start') {
        $attempts += $now.Ticks
        $failures = 0
    }
    $status = [ordered]@{ checkedAt=$now.ToString('o'); ticks=$now.Ticks; ports=$ports; decision=$decision; failures=$failures; attempts=$attempts }
    $json = $status | ConvertTo-Json -Compress
    Write-AtomicText $statePath $json
    if ($settings.packageRoot) {
        try { Write-AtomicText (Join-Path $settings.packageRoot 'last-watch-ZZZ.json') $json } catch { Write-AutoLog 'watch-mirror-failed' }
    }
    if ($decision -eq 'start' -and $task.State -eq 3 -and !(Test-Path -LiteralPath $pausePath) -and !(Test-StageLock $lockPath)) {
        Write-AutoLog 'watch-recovery-request'
        $null = $task.Run($null)
    }
}

function Start-StageProcess([string]$Action, [string]$Package) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    $info.WorkingDirectory = $PSScriptRoot
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $entry = Join-Path $PSScriptRoot 'Stage.ps1'
    Assert-FixedPath $entry
    if ($entry -match '["\r\n]' -or $Package -match '["\r\n]' -or $Package.EndsWith('\')) { throw 'invalid-stage-argument' }
    $info.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "{0}" -Action {1} -PackageRootOverride "{2}" -RequireExisting' -f $entry, $Action, $Package
    if ($Action -eq 'Start') {
        try { Initialize-ExitTrace; $info.RedirectStandardError = $true }
        catch { Write-AutoLog 'trace-unavailable' }
    }
    $child = [Diagnostics.Process]::Start($info)
    if ($info.RedirectStandardError) { $script:trace = [RitmExitTrace]::Start($child.StandardError) }
    return $child
}

function Wait-ForExistingStage([string]$LockPath) {
    $until = [DateTime]::UtcNow.AddMinutes(2)
    do {
        if (!(Test-StageLock $LockPath)) { return $false }
        $ports = @(Find-HealthyPorts)
        if ($ports.Count -eq 3 -and (Test-StageLock $LockPath)) {
            Write-RunReceipt 'existing-running' $ports ''
            Write-AutoLog 'existing-running'
            return $true
        }
        Start-Sleep -Seconds 5
    } while ([DateTime]::UtcNow -lt $until)
    throw 'existing-stage-not-ready'
}

$receiptMirror = $null
$packageKind = $null
$failure = 'initialization-failed'
$stageIp = '192.168.0.35'
try {
    if ([Environment]::MachineName -ine 'ZZZ') { throw 'wrong-host' }
    $profile = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $stageHome = Join-Path $profile 'RITM-ZZZ\staff-stage-20261130'
    if ($PSScriptRoot -ine (Join-Path $stageHome 'autostart')) { throw 'wrong-profile-location' }
    Assert-FixedPath $PSScriptRoot
    $settingsPath = Join-Path $PSScriptRoot 'settings.json'
    Assert-FixedPath $settingsPath
    $settings = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($settings.sid -cne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'wrong-windows-account' }
    if ($Watch) { Invoke-RitmWatch; exit 0 }
    $trace = $null
    $receiptMirror = $settings.receiptPath
    $failure = 'package-unavailable'
    $package = Resolve-Package $settings $PSScriptRoot
    $packageKind = $package.Kind
    $failure = 'stage-preflight-failed'
    $verify = Start-StageProcess 'VerifyStartup' $package.Path
    try {
        $verify.WaitForExit()
        if ($verify.ExitCode -ne 0) { throw 'stage-preflight-failed' }
    } finally { $verify.Dispose() }

    $failure = 'certificate-unavailable'
    $der = Join-Path $profile 'RITM-ZZZ\office-20261124\tls\ZZZ-office.cer'
    Assert-FixedPath $der
    $publicCert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
    try {
        $material = [Convert]::ToBase64String($publicCert.RawData, [Base64FormattingOptions]::InsertLineBreaks)
        $healthCert = Join-Path $PSScriptRoot 'health-certificate.pem'
        $certificateLines = @('-----BEGIN CERTIFICATE-----', $material, '-----END CERTIFICATE-----', '')
        Write-AtomicText $healthCert ($certificateLines -join [Environment]::NewLine)
    } finally { $publicCert.Dispose() }
    $curl = Join-Path ([Environment]::SystemDirectory) 'curl.exe'
    $failure = 'health-client-unavailable'
    if (![IO.File]::Exists($curl)) { throw 'health-client-unavailable' }

    $failure = 'office-network-unavailable'
    $until = [DateTime]::UtcNow.AddMinutes(2)
    if (!(Test-StageAddress)) {
        Write-RunReceipt 'waiting' @() $failure
        Write-AutoLog $failure
        while (!(Test-StageAddress) -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Seconds 5 }
        if (!(Test-StageAddress)) { throw 'office-network-unavailable' }
    }

    $failure = 'existing-stage-not-ready'
    $lockPath = Join-Path $stageHome 'operation.lock'
    if (Wait-ForExistingStage $lockPath) { exit 0 }

    $failure = 'stage-start-failed'
    Write-RunReceipt 'waiting' @() 'stage-starting'
    Write-AutoLog 'stage-starting'
    $stage = Start-StageProcess 'Start' $package.Path
    try {
        $confirmed = $false
        while (!$stage.HasExited -and !$confirmed) {
            $ports = @(Find-HealthyPorts)
            if ($ports.Count -eq 3 -and (Test-StageLock $lockPath)) {
                Write-RunReceipt 'started' $ports ''
                Write-AutoLog 'started'
                $confirmed = $true
            }
            if (!$confirmed) { Start-Sleep -Seconds 5 }
        }
        $stage.WaitForExit()
        $signature = ''
        if ($trace) { $null = $trace.Join(1000); $signature = [RitmExitTrace]::Summary() }
        $summary = 'stage-exit ' + $stage.ExitCode + ' ' + $signature
        try {
            Write-AutoLog $summary
            if ($settings.packageRoot) {
                Write-AtomicText (Join-Path $settings.packageRoot 'last-exit-ZZZ.json') (@{checkedAt=[DateTime]::UtcNow.ToString('o');exitCode=$stage.ExitCode;markers=$signature} | ConvertTo-Json -Compress)
            }
        } catch {}
        if (!$confirmed) {
            if (Wait-ForExistingStage $lockPath) { exit 0 }
            throw 'stage-start-failed'
        }
        if ($stage.ExitCode -ne 0) { throw 'stage-exited-with-error' }
        Write-RunReceipt 'waiting' @() 'stage-stopped'
        Write-AutoLog 'stage-stopped'
    } finally { $stage.Dispose() }
} catch {
    if ($Watch) { try { Write-AutoLog 'watch-check-failed' } catch {}; exit 1 }
    if ($_.Exception.Message -ceq 'stage-exited-with-error') { $failure = 'stage-exited-with-error' }
    try {
        if ([Environment]::MachineName -ieq 'ZZZ' -and $PSScriptRoot -ieq (Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)) 'RITM-ZZZ\staff-stage-20261130\autostart')) {
            Write-RunReceipt 'error' @() $failure
            Write-AutoLog $failure
        }
    } catch {}
    [Console]::Error.WriteLine('RITM ZZZ autostart: ' + $failure)
    exit 1
}
