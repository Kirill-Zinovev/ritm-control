$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$launcher = Join-Path ([IO.Path]::GetDirectoryName($PSScriptRoot)) 'launcher'
$install = Join-Path $launcher 'Install-RITM-Auto.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($install, [ref]$null, [ref]$errors)
if ($errors.Count) { throw 'Installer syntax invalid.' }
foreach ($fn in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
    . ([ScriptBlock]::Create($fn.Extent.Text))
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$root = Join-Path $parent ('ritm-installer-qa-' + [guid]::NewGuid().ToString('N'))
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true, $false)
foreach ($id in @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')) {
    $who = [Security.Principal.SecurityIdentifier]::new($id)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($who, 'FullControl', 'ContainerInherit, ObjectInherit','None','Allow')
    $acl.AddAccessRule($rule)
}
$dir = [IO.DirectoryInfo]::new($root)
if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::Create($dir,$acl) } else { $dir.Create($acl) }
$from = Join-Path $root 'staff'
$into = Join-Path $root 'package-cache'
$utf8 = [Text.UTF8Encoding]::new($false)
try {
    $files = foreach ($name in @('gateway/proxy.mjs','gateway/start.mjs','runtime/staff-media.mjs','runtime/staff-runtime.mjs',
            'runtime/current-supply.mjs','runtime/returns.mjs','runtime/returns-catalog.mjs')) {
        $relative = Join-Path $from $name
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($relative))
        [IO.File]::WriteAllText($relative, $name, $utf8)
        @{path=$name;sha256=(Get-FileDigest $relative)}
    }
    [void][IO.Directory]::CreateDirectory((Join-Path $from 'bundles'))
    $manifest = [ordered]@{format=1;files=@($files)}
    foreach ($kind in @('main','printing','assembly')) {
        $version = Get-BytesDigest ($utf8.GetBytes($kind))
        [IO.File]::WriteAllText((Join-Path $from ('bundles/'+$version+'.zip')), $kind, $utf8)
        $manifest[$kind] = @{sha256=$version}
    }
    $sealedSha = Get-BytesDigest ($utf8.GetBytes('sealed-test'))
    $seedFolder = Join-Path $from ('bundles/'+$sealedSha)
    [void][IO.Directory]::CreateDirectory($seedFolder)
    [IO.File]::WriteAllText((Join-Path $seedFolder 'stock-seed.json.gz.p7m'), 'sealed-test', $utf8)
    $manifest.stockSeed = @{name='stock-seed.json';sha256=(Get-BytesDigest ($utf8.GetBytes('test')));sealedSha256=$sealedSha}
    $sourceManifest = Join-Path $from 'staff-release.json'
    [IO.File]::WriteAllText($sourceManifest, ($manifest | ConvertTo-Json -Depth 6),$utf8)
    if ((Get-FixedPackage $from) -ne $from) { throw 'Fixed volume package path was not recognized.' }
    & {
        function Get-SmbShare([string]$Name) { [pscustomobject]@{ Name=$Name; Path=$root } }
        function Get-FileDigest([string]$Path) { Get-BytesDigest ($utf8.GetBytes('verified package')) }
        $tails = @('RITM\check-local-20261130\staff','не трогать\RITM\check-local-20261130\staff')
        foreach ($tail in $tails) {
            $share = '\\ZZZ\Проекты\' + $tail
            if ((Get-FixedPackage $share) -ine (Join-Path $root $tail)) {
                throw 'Expected RITM share path was not mapped to the fixed disk.'
            }
        }
        if (Get-FixedPackage '\\ZZZ\Проекты\другая папка\RITM\check-local-20261130\staff') {
            throw 'Unexpected RITM share path was accepted.'
        }
    }
    Copy-AutoPackage $from $into
    Copy-AutoPackage $from $into
    foreach ($entry in $files) {
        if ((Get-FileDigest (Join-Path $into $entry.path)) -ne $entry.sha256) { throw 'Missing runtime copy.' }
    }
    if ((Get-FileDigest (Join-Path $into ('bundles/'+$sealedSha+'/stock-seed.json.gz.p7m'))) -ne $sealedSha) {
        throw 'Missing encrypted stock seed copy.'
    }
    $cached = Join-Path $into 'staff-release.json'
    if ((Get-FileDigest $cached) -ne (Get-FileDigest $sourceManifest)) { throw 'Unverified cache manifest.' }
    [IO.File]::WriteAllText((Join-Path $from 'runtime/staff-runtime.mjs'), 'changed-after-manifest', $utf8)
    $rejected = $false
    try { Copy-AutoPackage $from $into } catch { $rejected=$true }
    if (!$rejected -or (Get-FileDigest $cached) -ne (Get-FileDigest $sourceManifest)) {
        throw 'Tampered runtime reached the cache.'
    }
    $proof = Join-Path $root 'last-run-ZZZ.json'
    $startAt = [DateTimeOffset]::UtcNow.AddSeconds(-1)
    $expected = @{ok=$true;checkedAt=[DateTimeOffset]::UtcNow.ToString('O');mode='existing-running';healthyPorts=@(8671,8672,8673)}
    Write-PrivateFile $proof ($utf8.GetBytes(($expected | ConvertTo-Json -Depth 3)))
    $read = Wait-AutoReceipt $proof $startAt
    if ($read.mode -cne 'existing-running') { throw 'Valid private receipt was rejected.' }
    $shared = Join-Path $from 'last-autostart-install-ZZZ.json'
    Write-InstallReceipt $shared @{ok=$true;probe=$expected}
    Write-InstallReceipt $shared @{ok=$true;probe=$expected;registered=$true}
    if (!(Get-Content -LiteralPath $shared -Raw | ConvertFrom-Json).registered) { throw 'Shared install receipt replacement failed.' }
    Write-Output 'PASS verified private package fallback, tamper rejection and startup receipt'
} finally {
    if ([IO.Directory]::Exists($root)) {
        $actual = (Resolve-Path -LiteralPath $root).ProviderPath
        if ([IO.Path]::GetDirectoryName($actual) -ine $parent -or [IO.Path]::GetFileName($actual) -cnotmatch '^ritm-installer-qa-[a-f0-9]{32}$') {
            throw 'Unexpected installer QA cleanup path.'
        }
        Assert-FixedPath $actual
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
