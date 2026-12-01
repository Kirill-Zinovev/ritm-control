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
    return [Diagnostics.Process]::Start($info)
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
        if (!$confirmed) {
            if (Wait-ForExistingStage $lockPath) { exit 0 }
            throw 'stage-start-failed'
        }
        if ($stage.ExitCode -ne 0) { throw 'stage-exited-with-error' }
        Write-RunReceipt 'waiting' @() 'stage-stopped'
        Write-AutoLog 'stage-stopped'
    } finally { $stage.Dispose() }
} catch {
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
