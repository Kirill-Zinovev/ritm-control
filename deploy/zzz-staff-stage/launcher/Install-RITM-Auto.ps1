$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Assert-FixedPath([string]$Path) {
    $current = [IO.Path]::GetFullPath($Path)
    if ($current -notmatch '^[A-Za-z]:\\' -or
        [IO.DriveInfo]::new([IO.Path]::GetPathRoot($current)).DriveType -ne [IO.DriveType]::Fixed) { throw 'Expected a fixed Windows volume.' }
    while ($current) {
        if (([IO.File]::Exists($current) -or [IO.Directory]::Exists($current)) -and
            (([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw 'Unexpected link in RITM path.' }
        $current = [IO.Path]::GetDirectoryName($current)
    }
}

function Assert-AutoAcl([string]$Path) {
    Assert-FixedPath $Path
    $acl = Get-Acl -LiteralPath $Path
    $allowed = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value, 'S-1-5-32-544')) {
        throw 'Откройте установщик под тем же пользователем Windows, под которым работает РИТМ.'
    }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
        Where-Object AccessControlType -EQ 'Allow')
    if (@($rules | Where-Object {$_.IdentityReference.Value -notin $allowed}).Count -or
        @($rules | Where-Object {$_.IdentityReference.Value -eq $sid.Value}).Count -eq 0) {
        throw 'Закрытый профиль РИТМа имеет неожиданные права доступа.'
    }
}

function Get-FileDigest([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-BytesDigest([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Get-FixedPackage([string]$Source) {
    try { Assert-FixedPath $Source; return $Source } catch {}
    $path = $Source
    if ($path -match '^[A-Za-z]:\\') {
        try {
            $drive = [IO.Path]::GetPathRoot($path).TrimEnd('\')
            $mapping = @(Get-SmbMapping -LocalPath $drive -ErrorAction Stop)
            if ($mapping.Count -eq 1) { $path = Join-Path $mapping[0].RemotePath $path.Substring($drive.Length).TrimStart('\') }
        } catch { return }
    }
    if ($path -notmatch '^\\\\(?<server>[^\\]+)\\(?<share>[^\\]+)\\(?<tail>.+)$') { return }
    if ($Matches.server -ine 'ZZZ' -or $Matches.share -ine 'проекты' -or
        $Matches.tail -inotin @('не трогать\RITM\check-local-20261130\staff', 'RITM\check-local-20261130\staff')) { return }
    try {
        $localShare = @(Get-SmbShare -Name $Matches.share -ErrorAction Stop | Where-Object Name -EQ $Matches.share)
        if ($localShare.Count -ne 1) { return }
        $physical = [IO.Path]::GetFullPath((Join-Path $localShare[0].Path $Matches.tail))
        Assert-FixedPath $physical
        if ((Get-FileDigest (Join-Path $physical 'staff-release.json')) -ceq
            (Get-FileDigest (Join-Path $Source 'staff-release.json'))) { return $physical }
    } catch { return }
}

function Write-PrivateFile([string]$Target, [byte[]]$Bytes) {
    Assert-FixedPath $Target
    $parent = [IO.Path]::GetDirectoryName($Target)
    [void][IO.Directory]::CreateDirectory($parent)
    Assert-AutoAcl $parent
    $temp = Join-Path $parent ('.autostart-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllBytes($temp, $Bytes)
        if ([IO.File]::Exists($Target)) {
            Assert-AutoAcl $Target
            [IO.File]::Replace($temp, $Target, [Management.Automation.Language.NullString]::Value)
        } else { [IO.File]::Move($temp, $Target) }
        Assert-AutoAcl $Target
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Copy-AutoFile([string]$Source, [string]$Target, [string]$Expected) {
    if ($Expected -cnotmatch '^[a-f0-9]{64}$' -or (Get-FileDigest $Source) -cne $Expected) {
        throw ('Контрольная сумма пакета изменилась: ' + [IO.Path]::GetFileName($Source))
    }
    Assert-FixedPath $Target
    if ([IO.File]::Exists($Target) -and (Get-FileDigest $Target) -ceq $Expected) {
        Assert-AutoAcl $Target
        return
    }
    $bytes = [IO.File]::ReadAllBytes($Source)
    if ((Get-BytesDigest $bytes) -cne $Expected) { throw 'Пакет РИТМа изменился во время копирования.' }
    Write-PrivateFile $Target $bytes
    if ((Get-FileDigest $Target) -cne $Expected) { throw 'Копия пакета для автозапуска повреждена.' }
}

function Copy-AutoPackage([string]$Source, [string]$Target) {
    $manifestPath = Join-Path $Source 'staff-release.json'
    $manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
    $manifestHash = Get-BytesDigest $manifestBytes
    $manifest = [Text.Encoding]::UTF8.GetString($manifestBytes).TrimStart([char]0xfeff) | ConvertFrom-Json
    $mandatory = @('gateway/proxy.mjs', 'gateway/start.mjs', 'runtime/staff-media.mjs', 'runtime/staff-runtime.mjs')
    $optional = @('runtime/owner-recovery.mjs', 'runtime/current-supply.mjs')
    $returnsRuntime = @('runtime/returns.mjs', 'runtime/returns-catalog.mjs')
    if (@($returnsRuntime | Where-Object { $_ -cin $manifest.files.path }).Count) { $mandatory += $returnsRuntime }
    $cityAtlas = @('gateway/city-atlas-service.mjs','gateway/city-atlas-update.mjs','gateway/city-atlas-seed.json')
    if (@($cityAtlas | Where-Object { $_ -cin $manifest.files.path }).Count) { $mandatory += $cityAtlas }
    $seen = @()
    if ($manifest.format -ne 1) { throw 'Неизвестный формат пакета РИТМа.' }
    foreach ($entry in $manifest.files) {
        $name = [string]$entry.path
        if ($name -cnotin ($mandatory + $optional) -or $name -cin $seen) { throw 'Некорректный список файлов РИТМа.' }
        $seen += $name
        Copy-AutoFile (Join-Path $Source $name) (Join-Path $Target $name) ([string]$entry.sha256)
    }
    if (@($mandatory | Where-Object { $_ -cnotin $seen }).Count) { throw 'В пакете не хватает файлов РИТМа.' }
    foreach ($kind in @('main','printing','assembly')) {
        $digest = [string]$manifest.$kind.sha256
        if ($digest -cnotmatch '^[a-f0-9]{64}$') { throw 'В пакете отсутствует проверенный архив приложения.' }
        $name = 'bundles/' + $digest + '.zip'
        Copy-AutoFile (Join-Path $Source $name) (Join-Path $Target $name) $digest
    }
    if ($manifest.PSObject.Properties['stockSeed']) {
        $seed = $manifest.stockSeed
        if ($seed.name -cne 'stock-seed.json' -or $seed.sha256 -cnotmatch '^[a-f0-9]{64}$' -or
            $seed.sealedSha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'Некорректный архив начальных запасов.' }
        $name = 'bundles/' + $seed.sealedSha256 + '/stock-seed.json.gz.p7m'
        Copy-AutoFile (Join-Path $Source $name) (Join-Path $Target $name) ([string]$seed.sealedSha256)
    }
    Copy-AutoFile $manifestPath (Join-Path $Target 'staff-release.json') $manifestHash
}

function Get-TaskSid([string]$User) {
    if ($User -match '^S-1-') { return $User }
    return ([Security.Principal.NTAccount]::new($User)).Translate([Security.Principal.SecurityIdentifier]).Value
}

function Write-InstallReceipt([string]$Target, $Receipt) {
    if (!$Target) { return }
    $parent = [IO.Path]::GetDirectoryName($Target)
    $temp = Join-Path $parent ('.autostart-receipt-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, ($Receipt | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
        if ([IO.File]::Exists($Target)) {
            [IO.File]::Replace($temp, $Target, [Management.Automation.Language.NullString]::Value)
        } else { [IO.File]::Move($temp, $Target) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Wait-AutoReceipt([string]$File, [DateTimeOffset]$After) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt 75) {
        if ([IO.File]::Exists($File)) {
            Assert-AutoAcl $File
            try { $proof = Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $proof = $null }
            if ($proof -and $proof.PSObject.Properties['checkedAt']) {
                [DateTimeOffset]$when = [DateTimeOffset]::MinValue
                if ([DateTimeOffset]::TryParse([string]$proof.checkedAt, [ref]$when) -and $when -ge $After) {
                    if ($proof.ok -eq $true -and $proof.mode -in @('existing-running','started') -and
                        ((@($proof.healthyPorts | Sort-Object -Unique) -join ',') -ceq '8671,8672,8673')) { return $proof }
                    if ($proof.mode -eq 'error') { throw 'Windows запустила задачу, но проверка РИТМа завершилась ошибкой. Откройте отчёт последнего запуска.' }
                }
            }
        }
        Start-Sleep -Seconds 1
    }
    throw 'Задача зарегистрирована. Отчёт проверки не появился за 75 секунд.'
}

$installStatus = $null
$installReceipt = [ordered]@{ok=$false; host='ZZZ'; taskName='RITM ZZZ'; registered=$false; checkedAt=$null}
try {
    if ($env:COMPUTERNAME -ine 'ZZZ' -or ![Environment]::UserInteractive -or [Console]::IsInputRedirected) {
        throw 'Установщик запускается в консоли на ZZZ.'
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $sid = $identity.User
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Откройте Install-RITM-Auto.cmd от имени администратора под учётной записью, которая запускала РИТМ.'
    }
    $localProfile = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $stageHome = Join-Path $localProfile 'RITM-ZZZ\staff-stage-20261130'
    $current = Join-Path $stageHome 'current'
    if (![IO.Directory]::Exists($current)) { throw 'В этой учётной записи Windows нет подготовленного профиля РИТМа.' }
    Assert-AutoAcl $stageHome
    Assert-AutoAcl $current
    $autoHome = Join-Path $stageHome 'autostart'
    Assert-FixedPath $autoHome
    [void][IO.Directory]::CreateDirectory($autoHome)
    Assert-AutoAcl $autoHome
    $status = Join-Path $autoHome 'last-run-ZZZ.json'
    $taskName = 'RITM ZZZ'
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $tasks = $scheduler.GetFolder('\')
    $existing = @($tasks.GetTasks(1) | Where-Object Name -EQ $taskName)
    if ($existing.Count) {
        $previous = $existing[0]
        if ($previous.Definition.RegistrationInfo.URI -cne ('\' + $taskName) -or
            (Get-TaskSid $previous.Definition.Principal.UserId) -ne $sid.Value) {
            throw 'В планировщике уже есть другая задача с именем RITM ZZZ.'
        }
        if ($previous.State -in 2,4) { throw 'Автозапуск РИТМа уже выполняется.' }
    }
    $source = (Resolve-Path -LiteralPath ([IO.Path]::GetDirectoryName($PSScriptRoot))).ProviderPath
    $installStatus = Join-Path $source 'last-autostart-install-ZZZ.json'
    $fixedPackage = Get-FixedPackage $source
    Copy-AutoPackage $source (Join-Path $autoHome 'package-cache')
    foreach ($file in @('Stage.ps1','seed-stage.mjs','Start-RITM-Auto.ps1')) {
        $original = Join-Path $PSScriptRoot $file
        Copy-AutoFile $original (Join-Path $autoHome $file) (Get-FileDigest $original)
    }
    $shareStatus = if ($fixedPackage) { Join-Path $fixedPackage 'last-autostart-ZZZ.json' } else { $null }
    $settings = [ordered]@{sid=$sid.Value;packageRoot=$fixedPackage;receiptPath=$shareStatus;cache='package-cache'}
    Write-PrivateFile (Join-Path $autoHome 'settings.json') ([Text.UTF8Encoding]::new($false).GetBytes(($settings | ConvertTo-Json -Compress)))

    $definition = $scheduler.NewTask(0)
    $definition.RegistrationInfo.URI = '\' + $taskName
    $definition.RegistrationInfo.Description = 'Запуск трёх локальных приложений РИТМ после включения ZZZ.'
    $definition.Principal.UserId = $identity.Name
    $definition.Principal.LogonType = 1
    $definition.Principal.RunLevel = 0
    $trigger = $definition.Triggers.Create(8)
    $trigger.Delay = 'PT45S'
    $trigger.ExecutionTimeLimit = 'PT0S'
    $definition.Settings.ExecutionTimeLimit = 'PT0S'
    $definition.Settings.RestartInterval = 'PT1M'
    $definition.Settings.RestartCount = 8
    $definition.Settings.MultipleInstances = 2
    $definition.Settings.StartWhenAvailable = $true
    $definition.Settings.DisallowStartIfOnBatteries = $false
    $definition.Settings.StopIfGoingOnBatteries = $false
    $action = $definition.Actions.Create(0)
    $action.Path = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    $action.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + (Join-Path $autoHome 'Start-RITM-Auto.ps1') + '"'
    $action.WorkingDirectory = $autoHome
    Write-Host ('Введите пароль входа в Windows для ' + $identity.Name + '.')
    $secret = Read-Host -AsSecureString 'Пароль Windows'
    $pointer = [IntPtr]::Zero
    $plain = $null
    try {
        if ($secret.Length -eq 0) { throw 'Для фонового входа Windows нужен пароль этой учётной записи.' }
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
        $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        try { $task = $tasks.RegisterTaskDefinition($taskName, $definition, 6, $identity.Name, $plain, 1, $null) }
        catch {
            $failure = $_.Exception
            while ($failure.InnerException) { $failure = $failure.InnerException }
            $installReceipt.schedulerError = ('0x{0:X8}' -f $failure.HResult)
            throw ('Планировщик Windows отклонил регистрацию. Код ' + $installReceipt.schedulerError + '.')
        }
    } finally {
        $plain = $null
        if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
        $secret.Dispose()
    }
    $installReceipt.registered = $true
    $stored = $task.Definition
    if ($stored.Principal.LogonType -ne 1 -or $stored.Principal.RunLevel -ne 0 -or
        (Get-TaskSid $stored.Principal.UserId) -ne $sid.Value -or
        $stored.Triggers.Count -ne 1 -or $stored.Triggers.Item(1).Type -ne 8 -or
        [Xml.XmlConvert]::ToTimeSpan($stored.Triggers.Item(1).Delay).TotalSeconds -ne 45 -or
        [Xml.XmlConvert]::ToTimeSpan($stored.Triggers.Item(1).ExecutionTimeLimit) -ne [TimeSpan]::Zero -or
        [Xml.XmlConvert]::ToTimeSpan($stored.Settings.ExecutionTimeLimit) -ne [TimeSpan]::Zero -or
        [Xml.XmlConvert]::ToTimeSpan($stored.Settings.RestartInterval).TotalSeconds -ne 60 -or
        $stored.Settings.RestartCount -ne 8 -or $stored.Settings.MultipleInstances -ne 2) {
        throw 'Планировщик сохранил неожиданные параметры автозапуска.'
    }
    $installReceipt.settings = [ordered]@{trigger='boot'; delaySeconds=45; logon='Password'; runLevel='Limited';
        executionTimeLimit='PT0S'; restartDelaySeconds=60; restartCount=8; multipleInstances='IgnoreNew'; sameWindowsProfile=$true}
    $after = [DateTimeOffset]::UtcNow
    [void]$task.Run($null)
    Write-Host 'Проверяю запуск задачи под сохранённой учётной записью Windows.'
    $proof = Wait-AutoReceipt $status $after
    $installReceipt.probe = [ordered]@{ checkedAt=$proof.checkedAt; mode=$proof.mode; healthyPorts=@($proof.healthyPorts) }
    $installReceipt.checkedAt = [DateTimeOffset]::UtcNow.ToString('O')
    $installReceipt.ok = $true
    try { Write-InstallReceipt $installStatus $installReceipt }
    catch { Write-Host 'Общий отчёт недоступен. Отчёт проверки сохранён в профиле ZZZ.' }
    Write-Host ('Задача установлена. Проверены порты ' + ($proof.healthyPorts -join ', ') + '.')
    Write-Host ('Отчёт: ' + $status)
    exit 0
} catch {
    if ($installStatus -and !$installReceipt.ok) {
        $installReceipt.checkedAt = [DateTimeOffset]::UtcNow.ToString('O')
        $installReceipt.outcome = if ($installReceipt.registered) { 'verification-pending' } else { 'registration-failed' }
        try { Write-InstallReceipt $installStatus $installReceipt } catch {}
    }
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
