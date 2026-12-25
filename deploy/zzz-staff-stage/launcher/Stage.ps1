[CmdletBinding()]
param(
    [ValidateSet('Prepare','Start','RecoverOwner','VerifyStartup')][string]$Action = 'Prepare',
    [switch]$BaselineMain,
    [string]$PackageRootOverride,
    [switch]$RequireExisting
)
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
function Suspend-ConsoleQuickEdit {
    if ([Console]::IsInputRedirected) { return }
    if (-not ('RitmStageConsole' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class RitmStageConsole {
    [DllImport("kernel32.dll")]
    public static extern IntPtr GetStdHandle(int standardHandle);

    [DllImport("kernel32.dll")]
    public static extern bool GetConsoleMode(IntPtr handle, out uint mode);

    [DllImport("kernel32.dll")]
    public static extern bool SetConsoleMode(IntPtr handle, uint mode);
}
'@
    }
    $handle = [RitmStageConsole]::GetStdHandle(-10)
    [uint32]$mode = 0
    if (![RitmStageConsole]::GetConsoleMode($handle, [ref]$mode) -or ($mode -band 0x40) -eq 0) { return }
    # Keep Ctrl+C and the other input flags while disabling mouse selection.
    $runtimeMode = ($mode -bor 0x80) -bxor 0x40
    if ([RitmStageConsole]::SetConsoleMode($handle, $runtimeMode)) { return @{Handle=$handle; Mode=$mode} }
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

function Assert-RecoveryContext([string]$Package, [string]$StageHome) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
        ![Environment]::UserInteractive -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected) {
        throw 'Для восстановления откройте локальную консоль ZZZ от имени администратора в исходной учётной записи Windows.'
    }
    if ($env:RITM_OWNER_PIN_KEY) { throw 'В профиле запуска уже задан исходный ключ владельца. Используйте действующий вход.' }
    $toolsFolder = Join-Path $StageHome 'recovery-tools'
    if ([IO.Path]::GetDirectoryName($Package) -ine $toolsFolder -or [IO.Path]::GetFileName($Package) -notmatch '\A(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\z') {
        throw 'Используйте проверенный комплект восстановления, установленный в закрытый профиль ZZZ.'
    }
    foreach ($path in @($toolsFolder,$Package,(Join-Path $Package 'launcher'),(Join-Path $Package 'launcher\Stage.ps1'),
        (Join-Path $Package 'runtime'),(Join-Path $Package 'runtime\owner-recovery.mjs'),(Join-Path $Package 'owner-recovery-approval.p7m'))) {
        Assert-LocalTree $path
        Assert-PrivateAcl $path
    }
}

function Get-LocalOwnerKey([string]$StageRoot, [switch]$Create) {
    Add-Type -AssemblyName System.Security
    $file = Join-Path $StageRoot 'owner-pin-local.dpapi'
    $receipt = Join-Path $StageRoot 'stage.json'
    Assert-LocalTree $file
    Assert-LocalTree $receipt
    Assert-PrivateAcl $StageRoot
    Assert-PrivateAcl $receipt
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $utf8 = [Text.UTF8Encoding]::new($false,$true)
    $receiptHash = (Get-FileHash -LiteralPath $receipt -Algorithm SHA256).Hash
    $entropy = $utf8.GetBytes(('RITM-ZZZ/owner-pin/1|' + $sid.Value + '|' + $receiptHash))
    if (![IO.File]::Exists($file)) {
        if (!$Create) { throw 'В защищённом профиле отсутствует сохранённый ключ владельца.' }
        $random = [byte[]]::new(32)
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($random) } finally { $rng.Dispose() }
        $plain = $utf8.GetBytes([BitConverter]::ToString($random).Replace('-','').ToLowerInvariant())
        [Array]::Clear($random,0,$random.Length)
        try { $sealed = [Security.Cryptography.ProtectedData]::Protect($plain,$entropy,$scope) }
        finally { [Array]::Clear($plain,0,$plain.Length) }
        $temp = Join-Path $StageRoot ('.owner-' + [guid]::NewGuid().ToString('N') + '.tmp')
        try {
            $stream = [IO.File]::Open($temp,'CreateNew','Write','None')
            try { $stream.Write($sealed,0,$sealed.Length); $stream.Flush($true) } finally { $stream.Dispose() }
            Assert-PrivateAcl $temp
            [IO.File]::Move($temp,$file)
        } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
    }
    Assert-PrivateAcl $file
    if ([IO.FileInfo]::new($file).Length -gt 8KB) { throw 'Повреждён защищённый файл ключа владельца.' }
    $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file),$entropy,$scope)
    try {
        $key = $utf8.GetString($plain)
        if ($key -cnotmatch '\A[0-9a-f]{64}\z') { throw 'Защищённый файл содержит неподходящий ключ.' }
        return $key
    } finally { [Array]::Clear($plain,0,$plain.Length) }
}

function Read-PrivatePin([string]$Prompt) {
    $secure = Read-Host $Prompt -AsSecureString
    try {
        $buffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($buffer) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($buffer) }
    } finally { $secure.Dispose() }
}

function Assert-OwnerPin([string]$Pin, [string]$Confirm) {
    if ($Pin -cne $Confirm) { throw 'Введённые PIN не совпали.' }
    if ($Pin -cnotmatch '\A[0-9]{4}\z' -or $Pin -match '^([0-9])\1{3}$' -or
        '0123456789012'.Contains($Pin) -or '9876543210987'.Contains($Pin)) {
        throw 'Выберите четыре цифры без простого повтора или последовательности.'
    }
}

function Invoke-PrivateNode([string[]]$Arguments, [string]$InputJson, [string]$OwnerKey) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $nodeExe
    $info.WorkingDirectory = [IO.Path]::GetDirectoryName($Arguments[0])
    if ($OwnerKey) { $info.WorkingDirectory = [IO.Path]::GetDirectoryName($info.WorkingDirectory) }
    # Arguments are fixed actions/paths. Confidential values go only to the child.
    if ($Arguments | Where-Object { $_ -match '["\r\n\x00]' -or $_.EndsWith('\') }) { throw 'Invalid private runtime argument.' }
    $info.Arguments = (($Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' ')
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = [bool]$InputJson
    foreach ($name in @('NODE_OPTIONS','NODE_PATH','NODE_DEBUG','NODE_DEBUG_NATIVE','NODE_V8_COVERAGE','NODE_COMPILE_CACHE','SSLKEYLOGFILE','RITM_OWNER_PIN_KEY')) {
        $info.EnvironmentVariables.Remove($name)
    }
    if (!$OwnerKey) {
        $info.EnvironmentVariables['PATH'] = [Environment]::SystemDirectory
        $info.EnvironmentVariables['ComSpec'] = [IO.Path]::Combine([Environment]::SystemDirectory,'cmd.exe')
    }
    if ($OwnerKey) { $info.EnvironmentVariables['RITM_OWNER_PIN_KEY'] = $OwnerKey }
    $proc = [Diagnostics.Process]::Start($info)
    try {
        if ($InputJson) {
            $proc.StandardInput.WriteLine($InputJson)
            $proc.StandardInput.Close()
        }
        $proc.WaitForExit()
        return $proc.ExitCode
    } finally {
        $info.EnvironmentVariables.Remove('RITM_OWNER_PIN_KEY')
        if (!$proc.HasExited) { $proc.Kill(); $proc.WaitForExit() }
        $proc.Dispose()
    }
}

function Open-PrivateGrant([string]$Package, $Certificate, [string]$ExpectedCertHash) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($hash.ComputeHash($Certificate.RawData)).Replace('-','') } finally { $hash.Dispose() }
    if (!$Certificate.HasPrivateKey -or $digest -cne $ExpectedCertHash) { throw 'Нужен исходный сертификат профиля ZZZ для этого разрешения.' }
    $file = Join-Path $Package 'owner-recovery-approval.p7m'
    Assert-LocalTree $file
    Assert-PrivateAcl $file
    if ([IO.FileInfo]::new($file).Length -gt 16KB) { throw 'Недопустимый размер зашифрованного разрешения.' }
    $cms = [Security.Cryptography.Pkcs.EnvelopedCms]::new()
    $cms.Decode([IO.File]::ReadAllBytes($file))
    if ($cms.RecipientInfos.Count -ne 1) { throw 'У разрешения должен быть один получатель ZZZ.' }
    $recipient = $cms.RecipientInfos[0]
    if ($recipient.RecipientIdentifier.Type -ne 'IssuerAndSerialNumber' -or
        $recipient.RecipientIdentifier.Value.IssuerName -ine $Certificate.Issuer -or
        $recipient.RecipientIdentifier.Value.SerialNumber -ine $Certificate.SerialNumber) { throw 'Разрешение зашифровано для другого получателя.' }
    $cms.Decrypt($recipient,[Security.Cryptography.X509Certificates.X509Certificate2Collection]::new($Certificate))
    $bytes = $cms.ContentInfo.Content
    $stream = $null
    try {
        $path = Join-Path $Package ('.owner-approval-' + [guid]::NewGuid().ToString('N') + '.json')
        $stream = [IO.FileStream]::new($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,([IO.FileShare]::Read -bor [IO.FileShare]::Delete),4096,[IO.FileOptions]::DeleteOnClose)
        Assert-PrivateAcl $path
        $stream.Write($bytes,0,$bytes.Length)
        $stream.Flush($true)
        return $stream
    } catch { if ($stream) { $stream.Dispose() }; throw }
    finally { [Array]::Clear($bytes,0,$bytes.Length) }
}

function Invoke-OwnerRecovery([string]$Package, [string]$StageRoot) {
    Add-Type -AssemblyName System.Security
    $tool = Join-Path $Package 'runtime\owner-recovery.mjs'
    Assert-ApprovedOwnerTool $tool
    $certificate = Get-Item -LiteralPath 'Cert:\CurrentUser\My\3D7E15557BFF174789DAD70B3F43F6876690D4ED'
    try { $grantFile = Open-PrivateGrant $Package $certificate 'B45B83EA307042DE39713D5E69F0DDF745D3101E4DDA6C18D7744E1D2617C93D' }
    finally { $certificate.Dispose() }
    try { Complete-OwnerRecovery $tool $StageRoot $grantFile.Name }
    finally { $grantFile.Dispose() }
}

function Assert-ApprovedOwnerTool([string]$Tool) {
    Assert-LocalTree $Tool
    Assert-PrivateAcl $Tool
    Assert-Hash $Tool 'FED314E4B90EC9C09C9EAE8DACB559C08886096D6FFF84CD0647F242FC937B92'
}

function Complete-OwnerRecovery([string]$Tool, [string]$StageRoot, [string]$Grant) {
    $status = Invoke-PrivateNode @($tool,'check',$StageRoot,$grant) '' ''
    if ($status -eq 3) {
        $key = Get-LocalOwnerKey $StageRoot
        if ((Invoke-PrivateNode @($tool,'active',$StageRoot) (@{key=$key} | ConvertTo-Json -Compress) '') -ne 0) {
            throw 'Разрешение уже использовано. Проверьте состояние восстановленной копии.'
        }
        Write-Host 'Восстановление уже завершено. Действует PIN, заданный при восстановлении.'
        return
    }
    if ($status -ne 0) { throw 'Восстановление отклонено при проверке разрешения и локальной учётной записи.' }
    $pin = Read-PrivatePin 'Новый PIN владельца этой копии (4 цифры)'
    $confirm = Read-PrivatePin 'Ещё раз введите PIN'
    try {
        Assert-OwnerPin $pin $confirm
        $key = Get-LocalOwnerKey $StageRoot -Create
        $payload = @{pin=$pin;key=$key} | ConvertTo-Json -Compress
        if ((Invoke-PrivateNode @($tool,'apply',$StageRoot,$grant) $payload '') -ne 0) {
            throw 'Изменение не подтверждено. Для проверки результата повторно откройте восстановление с тем же разрешением.'
        }
        Write-Host 'PIN владельца проверочной копии восстановлен. Закройте окно администратора и запустите стенд обычным способом.'
    } finally { $pin = $null; $confirm = $null; $key = $null; $payload = $null }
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

function Get-ProgramFileMap($Release, [ValidateSet('main','printing','assembly')][string]$Kind = 'main') {
    if ($Release.sha256 -cnotmatch '^[0-9a-f]{64}$' -or $Release.files.Count -gt 2000) { throw 'Invalid program release manifest.' }
    $client = 'client/'
    $required = @('server/index.js')
    $optional = @()
    if ($Kind -eq 'main') {
        $optional = @('client/returns-ocr/tessdata-best-int-v1/eng.traineddata.gz',
            'client/returns-ocr/tessdata-best-int-v1/rus.traineddata.gz')
    }
    if ($Kind -eq 'printing') {
        $client = 'printing-app/client/'
        $required = @('printing-app/server/index.mjs','printing-app/migrations.json','printing-app/release.json',
            'office-printing-sync.mjs','office-print-inbox.mjs','office-stock-inbox.mjs','office-stock-schema.mjs')
        $optional = @('office-print-route.mjs')
    }
    if ($Kind -eq 'assembly') { $required = @('server/index.mjs') }
    $clientPattern = '^' + [regex]::Escape($client) + '(?:[a-z0-9_-][a-z0-9_.-]*/)*[a-z0-9_-][a-z0-9_.-]*\.(?:html|js|css|bin|json|mp4|png|svg|txt|vtt|webp|ico)$'
    $map = @{}
    foreach ($item in $Release.files) {
        $name = [string]$item.path
        if (($name -cnotin $required -and $name -cnotin $optional -and $name -notmatch $clientPattern) -or
            $name -match '(?:^|/)(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:[./]|$)|\./' -or
            $map.ContainsKey($name) -or $item.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'Unexpected file in program release manifest.' }
        $map[$name] = [string]$item.sha256
    }
    foreach ($name in @($required + ($client + 'index.html'))) {
        if (!$map.ContainsKey($name)) { throw 'Program release entry point missing.' }
    }
    return $map
}
function Expand-Program([string]$Archive, $Release, [string]$Into, [string]$Kind = 'main') {
    $files = Get-ProgramFileMap $Release $Kind
    Assert-Hash $Archive $Release.sha256
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
    try {
        $seen = @{}
        $size = [int64]0
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName
            if (!$files.ContainsKey($name) -or $seen.ContainsKey($name)) { throw 'Unexpected or duplicate ZIP entry.' }
            $size += $entry.Length
            if ($entry.Length -gt 64MB -or $size -gt 256MB) { throw 'Program ZIP exceeds limits.' }
            $seen[$name] = $true
            $out = Join-Path $Into $name
            Assert-LocalTree $out
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($out)) | Out-Null
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $out, $false)
            Assert-Hash $out $files[$name]
        }
        if ($seen.Count -ne $files.Count) { throw 'Incomplete program ZIP.' }
    } finally { $zip.Dispose() }
}
function Test-PrivateProgram([string]$Folder, $Files) {
    Assert-LocalTree $Folder
    $todo = [Collections.Generic.Stack[string]]::new()
    $todo.Push($Folder)
    $count = 0
    while ($todo.Count) {
        foreach ($file in [IO.Directory]::EnumerateFileSystemEntries($todo.Pop())) {
            $attrs = [IO.File]::GetAttributes($file)
            if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link in program release.' }
            if ($attrs -band [IO.FileAttributes]::Directory) { $todo.Push($file); continue }
            $name = $file.Substring($Folder.Length + 1).Replace('\','/')
            if (!$Files.ContainsKey($name)) { throw 'Unexpected file in program release.' }
            Assert-Hash $file $Files[$name]
            $count++
        }
    }
    if ($count -ne $Files.Count) { throw 'Incomplete private program.' }
}

function Assert-PhotoSource([string]$Path, [bool]$Directory) {
    $attrs = [IO.File]::GetAttributes($Path)
    if (($attrs -band [IO.FileAttributes]::ReparsePoint) -or [bool]($attrs -band [IO.FileAttributes]::Directory) -ne $Directory) {
        throw 'Unexpected file or link in photo cache source.'
    }
}
function Publish-PhotoFile([string]$Temp, [string]$Final) {
    if ([IO.File]::Exists($Final)) {
        [IO.File]::Replace($Temp, $Final, [Management.Automation.Language.NullString]::Value)
    } else { [IO.File]::Move($Temp, $Final) }
}
function Install-PhotoCache([string]$Package, [string]$StageRoot) {
    $source = Join-Path $Package 'photo-cache'
    $sourceIndex = Join-Path $source 'index.json'
    if (![IO.File]::Exists($sourceIndex)) { return }
    $sourceFiles = Join-Path $source 'files'
    Assert-PhotoSource $source $true
    Assert-PhotoSource $sourceIndex $false
    Assert-PhotoSource $sourceFiles $true
    if ([IO.FileInfo]::new($sourceIndex).Length -gt 40MB) { throw 'Oversized photo cache index.' }
    $json = [IO.File]::ReadAllText($sourceIndex, [Text.UTF8Encoding]::new($false, $true))
    $index = $json | ConvertFrom-Json
    if (!($index.format -is [int] -or $index.format -is [long]) -or $index.format -ne 1 -or !($index.images -is [array]) -or $index.images.Count -gt 100000) { throw 'Invalid photo cache index format.' }
    $ids = @{}
    $objects = @{}
    foreach ($entry in $index.images) {
        if (!($entry.id -is [string]) -or !($entry.sha256 -is [string]) -or $entry.id -cnotmatch '\A[0-9a-f]{64}\z' -or $entry.sha256 -cnotmatch '\A[0-9a-f]{64}\z' -or
            !($entry.bytes -is [int] -or $entry.bytes -is [long]) -or $entry.bytes -lt 1 -or $entry.bytes -gt 8MB -or
            $ids.ContainsKey($entry.id) -or ($objects.ContainsKey($entry.sha256) -and $objects[$entry.sha256] -ne $entry.bytes)) { throw 'Invalid photo cache entry.' }
        $ids[$entry.id] = $true
        $objects[$entry.sha256] = $entry.bytes
    }
    $cache = Join-Path $StageRoot 'photo-cache'
    $files = Join-Path $cache 'files'
    $currentIndex = Join-Path $cache 'index.json'
    Assert-LocalTree $files
    Assert-LocalTree $currentIndex
    [void][IO.Directory]::CreateDirectory($files)
    foreach ($object in $objects.GetEnumerator()) {
        $target = Join-Path $files $object.Key
        Assert-LocalTree $target
        if ([IO.File]::Exists($target) -and [IO.FileInfo]::new($target).Length -eq $object.Value -and
            (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ieq $object.Key) { continue }
        $from = Join-Path $sourceFiles $object.Key
        Assert-PhotoSource $from $false
        if ([IO.FileInfo]::new($from).Length -ne $object.Value) { throw 'Photo cache file size mismatch.' }
        $temp = Join-Path $files ('.photo-' + [guid]::NewGuid().ToString('N') + '.tmp')
        try {
            [IO.File]::Copy($from, $temp, $false)
            if ([IO.FileInfo]::new($temp).Length -ne $object.Value) { throw 'Incomplete photo cache copy.' }
            Assert-Hash $temp $object.Key
            Publish-PhotoFile $temp $target
        } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
    }
    if ([IO.File]::Exists($currentIndex) -and [IO.File]::ReadAllText($currentIndex) -ceq $json) { return }
    $temp = Join-Path $cache ('.index-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, $json, [Text.UTF8Encoding]::new($false))
        Publish-PhotoFile $temp $currentIndex
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Install-PrivateRelease([string]$Package, [string]$StageHome) {
    $manifestFile = Join-Path $Package 'staff-release.json'
    $bytes = [IO.File]::ReadAllBytes($manifestFile)
    $manifest = [Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xfeff) | ConvertFrom-Json
    if ($BaselineMain -and ($manifest.PSObject.Properties['main'] -or $manifest.PSObject.Properties['printing'] -or
        $manifest.PSObject.Properties['assembly'] -or $manifest.PSObject.Properties['stockSeed'])) {
        foreach ($kind in @('main','printing','assembly','stockSeed')) { $manifest.PSObject.Properties.Remove($kind) }
        $bytes = [Text.Encoding]::UTF8.GetBytes(($manifest | ConvertTo-Json -Compress -Depth 4))
    }
    $sum = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sum.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() } finally { $sum.Dispose() }
    $paths = @($manifest.files | ForEach-Object { $_.path } | Sort-Object)
    $allowed = @('gateway/proxy.mjs','gateway/start.mjs','runtime/staff-media.mjs','runtime/staff-runtime.mjs')
    if ($paths -ccontains 'runtime/owner-recovery.mjs') { $allowed = @($allowed + 'runtime/owner-recovery.mjs' | Sort-Object) }
    if ($paths -ccontains 'runtime/current-supply.mjs') { $allowed = @($allowed + 'runtime/current-supply.mjs' | Sort-Object) }
    $returnsRuntime = @('runtime/returns.mjs','runtime/returns-catalog.mjs')
    if (@($returnsRuntime | Where-Object { $_ -cin $paths }).Count) { $allowed = @($allowed + $returnsRuntime | Sort-Object) }
    $cityAtlas = @('gateway/city-atlas-service.mjs','gateway/city-atlas-update.mjs','gateway/city-atlas-seed.json')
    if (@($cityAtlas | Where-Object { $_ -cin $paths }).Count) { $allowed = @($allowed + $cityAtlas | Sort-Object) }
    if ($manifest.format -ne 1 -or $paths.Count -ne $allowed.Count -or ($paths -join '|') -cne ($allowed -join '|')) { throw 'Unexpected staff program release file list.' }
    $programs = @{}
    foreach ($kind in @('main','printing','assembly')) {
        $program = $manifest.PSObject.Properties[$kind]
        if ($program) { $programs[$kind] = Get-ProgramFileMap $program.Value $kind }
    }
    $seed = $manifest.PSObject.Properties['stockSeed']
    if ($seed -and ($seed.Value.name -cne 'stock-seed.json' -or
        $seed.Value.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $seed.Value.sealedSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        $seed.Value.PSObject.Properties['parts'])) { throw 'Invalid stock seed manifest.' }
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
            foreach ($kind in $programs.Keys) {
                $program = $manifest.PSObject.Properties[$kind].Value
                $archive = Join-Path $Package ('bundles\' + $program.sha256 + '.zip')
                Expand-Program $archive $program (Join-Path $scratch $kind) $kind
            }
            if ($seed) {
                Add-Type -AssemblyName System.Security
                $cert = Get-Item -LiteralPath 'Cert:\CurrentUser\My\3D7E15557BFF174789DAD70B3F43F6876690D4ED'
                try {
                    if (!$cert.HasPrivateKey) { throw 'Откройте стенд под исходным пользователем Windows на ZZZ.' }
                    $bundle = Join-Path (Join-Path $Package 'bundles') $seed.Value.sealedSha256
                    Expand-PrivateBackup $seed.Value $bundle $scratch $cert
                } finally { $cert.Dispose() }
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
    foreach ($kind in $programs.Keys) {
        Test-PrivateProgram (Join-Path $dest $kind) $programs[$kind]
    }
    if ($seed) {
        $seedFile = Join-Path $dest 'stock-seed.json'
        Assert-LocalTree $seedFile
        Assert-PrivateAcl $seedFile
        Assert-Hash $seedFile $seed.Value.sha256
    }
    return $dest
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$kit = 'D:\RITM\pilot-20261124\kit'
$nodeExe = Join-Path $kit 'runtime\node.exe'
$ready = (Get-Content -LiteralPath (Join-Path $kit 'pilot-kit.ready') -Raw).Trim()
if ($ready -ine '5F5C6EC3E25C71B7169F5120AAB97E927A82C8572D8A71CF10AFD6C11CA758C4' -or -not [IO.File]::Exists($nodeExe)) { throw 'The verified RITM runtime is required at D:\RITM\pilot-20261124\kit.' }
$packageRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetDirectoryName($PSScriptRoot))).ProviderPath
if ($PackageRootOverride) {
    if (!$RequireExisting -or $Action -notin @('Start','VerifyStartup') -or $BaselineMain) {
        throw 'Явный путь пакета доступен только для запуска подготовленного рабочего профиля.'
    }
    Assert-LocalTree $PackageRootOverride
    $packageRoot = (Resolve-Path -LiteralPath $PackageRootOverride).ProviderPath
}
$local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$profileRoot = Join-Path $local 'RITM-ZZZ'
$stageHome = Join-Path $profileRoot 'staff-stage-20261130'
$current = Join-Path $stageHome 'current'
Assert-LocalTree $stageHome
if (-not [IO.Directory]::Exists($profileRoot)) { throw 'Не найден профиль офисного РИТМа. Войдите в Windows под учётной записью, которую использовали на ZZZ.' }
if (($RequireExisting -or $Action -eq 'VerifyStartup') -and ![IO.Directory]::Exists($current)) {
    throw 'Рабочие данные РИТМа не найдены в этом профиле Windows.'
}
if ($Action -eq 'VerifyStartup') {
    Assert-PrivateAcl $stageHome
    Assert-LocalTree $current
    Assert-PrivateAcl $current
    Assert-LocalTree $nodeExe
    Assert-Hash $nodeExe 'D702DAA815EABBFF763C7D3808E235CF031CF2CA70211B56847BC72F51E240E5'
    foreach ($path in @('native-access\access.json','tls\server.pfx','tls\server-key.txt')) {
        $file = Join-Path (Join-Path $profileRoot 'office-20261124') $path
        Assert-LocalTree $file
        $reader = [IO.File]::OpenRead($file)
        $reader.Dispose()
    }
    if ([IO.File]::Exists((Join-Path $current 'owner-pin-local.dpapi'))) {
        $null = Get-LocalOwnerKey $current
    }
    Invoke-Node @((Join-Path $PSScriptRoot 'seed-stage.mjs'),'verify',$current,$kit)
    return
}
if ($Action -eq 'RecoverOwner') {
    Assert-RecoveryContext $packageRoot $stageHome
    Assert-LocalTree $current
    Assert-PrivateAcl $current
    Assert-LocalTree $nodeExe
    Assert-Hash $nodeExe 'D702DAA815EABBFF763C7D3808E235CF031CF2CA70211B56847BC72F51E240E5'
}
if (-not [IO.Directory]::Exists($stageHome)) { New-PrivateStage $stageHome }
Assert-PrivateAcl $stageHome
$lockFile = Join-Path $stageHome 'operation.lock'
Assert-LocalTree $lockFile
$lockMode = if ($Action -eq 'RecoverOwner') { 'Open' } else { 'OpenOrCreate' }
try { $lock = [IO.File]::Open($lockFile, $lockMode,'ReadWrite','None') }
catch [IO.IOException] { throw 'Стенд уже подготавливается или работает. Если другое окно запуска закрыто, проверьте права на папку стенда.' }
try {
    if ($Action -eq 'RecoverOwner') {
        Invoke-OwnerRecovery $packageRoot $current
        return
    }
    $privateRelease = Install-PrivateRelease $packageRoot $stageHome
    if (-not [IO.Directory]::Exists($current)) {
        if ($RequireExisting) { throw 'Рабочие данные РИТМа не найдены в этом профиле Windows.' }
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
    Install-PhotoCache $packageRoot $current
    if ($Action -eq 'Prepare') { Write-Host 'Проверочная копия готова. Для запуска стенда на ZZZ откройте Start-RITM-Stage.cmd.' }
    else {
        $consoleInput = $null
        Push-Location -LiteralPath $privateRelease
        $mainVersion = 'baseline'
        $releaseManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $privateRelease 'staff-release.json') | ConvertFrom-Json
        if (!$BaselineMain -and $releaseManifest.PSObject.Properties['main']) { $mainVersion = $releaseManifest.main.sha256 }
        try {
            try { $consoleInput = Suspend-ConsoleQuickEdit }
            catch { Write-Warning 'Не удалось отключить выделение мышью в окне РИТМа. Если в заголовке появится «Выбрать», нажмите Esc.' }
            $argsForGateway = @((Join-Path $privateRelease 'gateway\start.mjs'),$current,$kit,$privateRelease,$mainVersion)
            $file = Join-Path $current 'owner-pin-local.dpapi'
            Assert-LocalTree $file
            if ([IO.File]::Exists($file)) {
                $localOwnerKey = Get-LocalOwnerKey $current
                try {
                    if ($env:RITM_OWNER_PIN_KEY -and $env:RITM_OWNER_PIN_KEY -cne $localOwnerKey) {
                        throw 'В профиле и в проверочной копии заданы разные ключи владельца. Проверьте конфигурацию запуска.'
                    }
                    $recover = Join-Path $privateRelease 'runtime\owner-recovery.mjs'
                    Assert-ApprovedOwnerTool $recover
                    $activeArgs = @($recover,'active',$current)
                    if (!($releaseManifest.files | Where-Object path -CEQ 'runtime/owner-recovery.mjs') -or
                        (Invoke-PrivateNode $activeArgs (@{key=$localOwnerKey} | ConvertTo-Json -Compress) '') -ne 0) {
                        throw 'Состояние восстановленного входа не подтверждено. Завершите локальное восстановление владельца.'
                    }
                    if ((Invoke-PrivateNode $argsForGateway '' $localOwnerKey) -ne 0) { throw 'Запуск стенда завершился ошибкой.' }
                } finally { $localOwnerKey = $null }
            } else { Invoke-Node $argsForGateway }
        }
        finally {
            if ($consoleInput) { [void][RitmStageConsole]::SetConsoleMode($consoleInput.Handle, $consoleInput.Mode -bor 0x80) }
            Pop-Location
        }
    }
} finally { $lock.Dispose() }
