[CmdletBinding()]
param([ValidateSet('Prepare','Start')][string]$Action = 'Prepare')
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ([Environment]::MachineName -ine 'ZZZ') { throw 'Откройте этот файл на сервере ZZZ под той же учётной записью Windows, под которой запускали офисный РИТМ.' }

function Assert-LocalTree([string]$Path) {
    $p = [IO.Path]::GetFullPath($Path)
    if ($p -notmatch '^[a-zA-Z]:\\') { throw 'Private state must be on a local Windows volume.' }
    while ($p) {
        if ([IO.File]::Exists($p) -or [IO.Directory]::Exists($p)) {
            if (([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Unexpected link in private stage path.' }
        }
        $p = [IO.Path]::GetDirectoryName($p)
    }
}
function Assert-Hash([string]$FilePath, [string]$Digest) {
    if ($Digest -notmatch '^[0-9a-fA-F]{64}$' -or (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash -ine $Digest) {
        throw ('Не совпала контрольная сумма файла ' + [IO.Path]::GetFileName($FilePath))
    }
}
function Invoke-Node([string[]]$NodeArguments) {
    & $nodeExe @NodeArguments
    if ($LASTEXITCODE -ne 0) { throw 'Подготовка или запуск остановлены. Причина указана строкой выше.' }
}
function Assert-PrivateAcl([string]$Path) {
    $acl = Get-Acl -LiteralPath $Path
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value, 'S-1-5-32-544')) { throw 'Incorrect owner of private stage.' }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    foreach ($rule in $rules) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($sid.Value, 'S-1-5-18','S-1-5-32-544')) {
            throw 'Stage access includes a principal other than the office user, SYSTEM or local administrators.'
        }
    }
    if (-not ($rules | Where-Object { $_.IdentityReference.Value -eq $sid.Value -and $_.AccessControlType -eq 'Allow' })) { throw 'Missing stage user ACL.' }
}
function New-PrivateStage([string]$Path) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in @($sid.Value, 'S-1-5-18','S-1-5-32-544')) {
        $identity = [Security.Principal.SecurityIdentifier]::new($id)
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
    }
    $dir = [IO.DirectoryInfo]::new($Path)
    if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::Create($dir, $acl) }
    else { $dir.Create($acl) }
}
function Expand-PrivateBackup($Item, [string]$Source, [string]$Into, $Certificate) {
    $parted = $null -ne $Item.PSObject.Properties['parts']
    if ($parted) { $hashes = @($Item.parts) } else { $hashes = @($Item.sealedSha256) }
    $dest = Join-Path $Into $Item.name
    $stream = [IO.File]::Open($dest,'CreateNew','Write','None')
    try {
        for ($i = 0; $i -lt $hashes.Count; $i++) {
            $file = $Item.name + '.gz.p7m'
            if ($parted) { $file = '{0}.part{1:d2}.gz.p7m' -f $Item.name, ($i + 1) }
            $sealed = Join-Path $Source $file
            Assert-Hash $sealed $hashes[$i]
            $cms = [Security.Cryptography.Pkcs.EnvelopedCms]::new()
            $cms.Decode([IO.File]::ReadAllBytes($sealed))
            $cms.Decrypt([Security.Cryptography.X509Certificates.X509Certificate2Collection]::new($Certificate))
            $mem = [IO.MemoryStream]::new([byte[]]$cms.ContentInfo.Content, $false)
            try {
                $gz = [IO.Compression.GZipStream]::new($mem, [IO.Compression.CompressionMode]::Decompress)
                try { $gz.CopyTo($stream) } finally { $gz.Dispose() }
            } finally { $mem.Dispose() }
        }
    } finally { $stream.Dispose() }
    Assert-Hash $dest $Item.sha256
}
function Remove-Scratch([string]$Path) {
    # Only direct children minted by this launcher qualify; nothing outside them may be followed.
    $actual = (Resolve-Path -LiteralPath $Path).ProviderPath
    $parent = (Resolve-Path -LiteralPath $stageHome).ProviderPath
    if ([IO.Path]::GetDirectoryName($actual) -ine $parent -or [IO.Path]::GetFileName($actual) -cnotmatch '^prepare-(?:[0-9a-f]{16}|[0-9a-f]{32})$') { throw 'Unexpected staging cleanup path.' }
    Assert-LocalTree $actual
    $todo = [Collections.Generic.Stack[string]]::new()
    $todo.Push($actual)
    while ($todo.Count) {
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($todo.Pop())) {
            $attrs = [IO.File]::GetAttributes($entry)
            if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Unexpected link in private staging tree.' }
            if (($attrs -band [IO.FileAttributes]::Directory) -ne 0) { $todo.Push($entry) }
        }
    }
    Remove-Item -LiteralPath $actual -Recurse -Force -ErrorAction Stop
}

function Install-PrivateRelease([string]$Package, [string]$StageHome) {
    $manifestFile = Join-Path $Package 'staff-release.json'
    $bytes = [IO.File]::ReadAllBytes($manifestFile)
    $sum = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sum.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() } finally { $sum.Dispose() }
    $manifest = [Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xfeff) | ConvertFrom-Json
    $allowed = @('gateway/proxy.mjs','gateway/start.mjs','runtime/staff-media.mjs','runtime/staff-runtime.mjs')
    $paths = @($manifest.files | ForEach-Object { $_.path } | Sort-Object)
    if ($manifest.format -ne 1 -or $paths.Count -ne $allowed.Count -or ($paths -join '|') -cne ($allowed -join '|')) { throw 'Unexpected staff program release file list.' }
    $dest = Join-Path $StageHome ('release-' + $digest.Substring(0,16))
    Assert-LocalTree $dest
    if (-not [IO.Directory]::Exists($dest)) {
        $scratch = Join-Path $StageHome ('prepare-' + [guid]::NewGuid().ToString('N').Substring(0,16))
        try {
            [IO.Directory]::CreateDirectory($scratch) | Out-Null
            foreach ($folder in @('gateway','runtime')) { [IO.Directory]::CreateDirectory((Join-Path $scratch $folder)) | Out-Null }
            foreach ($entry in $manifest.files) {
                $out = Join-Path $scratch $entry.path
                Copy-Item -LiteralPath (Join-Path $Package $entry.path) -Destination $out
                Assert-Hash $out $entry.sha256
            }
            [IO.File]::WriteAllBytes((Join-Path $scratch 'staff-release.json'), $bytes)
            $from = (Resolve-Path -LiteralPath $scratch).ProviderPath
            $homeDir = (Resolve-Path -LiteralPath $StageHome).ProviderPath
            if ([IO.Path]::GetDirectoryName($from) -ine $homeDir -or [IO.Path]::GetFileName($from) -cnotmatch '^prepare-[0-9a-f]{16}$' -or [IO.Path]::GetFullPath($dest) -ine [IO.Path]::Combine($homeDir, ('release-' + $digest.Substring(0,16))) -or (Test-Path -LiteralPath $dest)) { throw 'Unexpected stage release destination.' }
            [IO.Directory]::Move($from, $dest)
        } finally { if ([IO.Directory]::Exists($scratch)) { Remove-Scratch $scratch } }
    }
    Assert-PrivateAcl $dest
    Assert-Hash (Join-Path $dest 'staff-release.json') $digest
    foreach ($entry in $manifest.files) {
        $out = Join-Path $dest $entry.path
        Assert-LocalTree $out
        Assert-Hash $out $entry.sha256
    }
    return $dest
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$kit = 'D:\RITM\pilot-20261124\kit'
$nodeExe = Join-Path $kit 'runtime\node.exe'
$ready = (Get-Content -LiteralPath (Join-Path $kit 'pilot-kit.ready') -Raw).Trim()
if ($ready -ine '5F5C6EC3E25C71B7169F5120AAB97E927A82C8572D8A71CF10AFD6C11CA758C4' -or -not [IO.File]::Exists($nodeExe)) { throw 'The verified RITM runtime is required at D:\RITM\pilot-20261124\kit.' }
$packageRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetDirectoryName($PSScriptRoot))).ProviderPath
$local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$profileRoot = Join-Path $local 'RITM-ZZZ'
$stageHome = Join-Path $profileRoot 'staff-stage-20261130'
$current = Join-Path $stageHome 'current'
Assert-LocalTree $stageHome
if (-not [IO.Directory]::Exists($profileRoot)) { throw 'Не найден профиль офисного РИТМа. Войдите в Windows под учётной записью, которую использовали на ZZZ.' }
if (-not [IO.Directory]::Exists($stageHome)) { New-PrivateStage $stageHome }
Assert-PrivateAcl $stageHome
$lockFile = Join-Path $stageHome 'operation.lock'
Assert-LocalTree $lockFile
try { $lock = [IO.File]::Open($lockFile, 'OpenOrCreate','ReadWrite','None') }
catch [IO.IOException] { throw 'Стенд уже подготавливается или работает. Если другое окно запуска закрыто, проверьте права на папку стенда.' }
try {
    $privateRelease = Install-PrivateRelease $packageRoot $stageHome
    if (-not [IO.Directory]::Exists($current)) {
        $parentPackage = [IO.Path]::GetDirectoryName($packageRoot)
        if ([IO.Path]::GetFileName($parentPackage) -ceq 'check-local-20261130') { $snapshots = $parentPackage }
        else { $snapshots = Join-Path $parentPackage 'check-local-20261130' }
        $manifestPath = Join-Path $snapshots 'manifest.json'
        Assert-Hash $manifestPath '165ebfecc296b5006c12e66a6344511e7828ce75be94213e167d18365f312301'
        $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestPath | ConvertFrom-Json
        Add-Type -AssemblyName System.Security
        $cert = Get-Item -LiteralPath 'Cert:\CurrentUser\My\3D7E15557BFF174789DAD70B3F43F6876690D4ED'
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $certHash = [BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-','') } finally { $sha.Dispose() }
        if (-not $cert.HasPrivateKey -or $certHash -ine $manifest.recipientCertificateSha256) { throw 'Нужен сертификат восстановления из профиля пользователя, который запускал офисный РИТМ.' }
        $build = Join-Path $stageHome ('prepare-' + [guid]::NewGuid().ToString('N').Substring(0,16))
        try {
            # Unpublished build directories can remain after power loss. Remove only our reserved names.
            foreach ($old in [IO.Directory]::EnumerateDirectories($stageHome, 'prepare-*')) { Remove-Scratch $old }
            [IO.Directory]::CreateDirectory($build) | Out-Null
            $program = Join-Path $build 'program'
            $zip = Join-Path $build 'check.zip'
            Copy-Item -LiteralPath (Join-Path $snapshots 'check.zip') -Destination $zip
            Assert-Hash $zip $manifest.archive
            $tar = (Get-Command tar.exe -CommandType Application).Source
            [IO.Directory]::CreateDirectory($program) | Out-Null
            & $tar -xf $zip -C $program
            if ($LASTEXITCODE -ne 0) { throw 'Cannot extract verified program bundle.' }
            Write-Host '1/3. Восстанавливаю копии трёх баз и сверяю количество записей.'
            foreach ($name in @('ritm.sql','assembly.sql','printing.sql','media.tar')) {
                $selected = @($manifest.files | Where-Object name -CEQ $name)
                if ($selected.Count -ne 1) { throw 'Invalid recovery source manifest.' }
                Expand-PrivateBackup $selected[0] $snapshots $build $cert
            }
            Invoke-Node @((Join-Path $program 'restore-databases.mjs'),(Join-Path $build 'db'),(Join-Path $build 'ritm.sql'),(Join-Path $build 'assembly.sql'),(Join-Path $build 'printing.sql'))
            Write-Host '2/3. Восстанавливаю фотографии и этикетки. Проверяю контрольные суммы.'
            Invoke-Node @((Join-Path $program 'restore-r2.mjs'),(Join-Path $build 'media.tar'),(Join-Path $build 'r2-bulk'),$kit)
            Write-Host '3/3. Готовлю постоянное хранилище стенда и ключи внутреннего обмена.'
            Invoke-Node @((Join-Path $PSScriptRoot 'seed-stage.mjs'),'seed',$build,$kit)
            foreach ($name in @('ritm.sql','assembly.sql','printing.sql','media.tar','check.zip','db\ritm.sqlite','db\printing.sqlite','db\assembly.sqlite')) {
                $file = Join-Path $build $name
                Assert-LocalTree $file
                Remove-Item -LiteralPath $file -Force
            }
            $resolvedBuild = (Resolve-Path -LiteralPath $build).ProviderPath
            $resolvedHome = (Resolve-Path -LiteralPath $stageHome).ProviderPath
            if ([IO.Path]::GetDirectoryName($resolvedBuild) -ine $resolvedHome -or [IO.Path]::GetFileName($resolvedBuild) -cnotmatch '^prepare-(?:[a-f0-9]{16}|[a-f0-9]{32})$' -or [IO.Path]::GetFullPath($current) -ine [IO.Path]::Combine($resolvedHome,'current') -or (Test-Path -LiteralPath $current)) { throw 'Unexpected destination during stage promotion.' }
            [IO.Directory]::Move($resolvedBuild, $current)
        } finally {
            $cert.Dispose()
            if ([IO.Directory]::Exists($build)) { Remove-Scratch $build }
        }
    }
    Assert-LocalTree $current
    Assert-PrivateAcl $current
    Invoke-Node @((Join-Path $PSScriptRoot 'seed-stage.mjs'),'verify',$current,$kit)
    if ($Action -eq 'Prepare') { Write-Host 'Проверочная копия готова. Для запуска стенда на ZZZ откройте Start-RITM-Stage.cmd.' }
    else {
        Push-Location -LiteralPath $privateRelease
        try { Invoke-Node @((Join-Path $privateRelease 'gateway\start.mjs'),$current,$kit,$privateRelease) }
        finally { Pop-Location }
    }
} finally { $lock.Dispose() }
