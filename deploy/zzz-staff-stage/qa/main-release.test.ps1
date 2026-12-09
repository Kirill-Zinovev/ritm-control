param([string]$BuiltDist, [string]$PrintingRelease)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$source = [IO.Path]::GetDirectoryName($PSScriptRoot)
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $source 'launcher\Stage.ps1'), [ref]$null, [ref]$null)
foreach ($fn in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
    . ([scriptblock]::Create($fn.Extent.Text))
}
function Expect-Failure([scriptblock]$Test, [string]$Message) {
    try { & $Test | Out-Null } catch { return }
    throw $Message
}
function Pack-Fixture {
    node (Join-Path $package 'launcher\build-manifest.mjs') --main $dist | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot pack main release.' }
    return Get-Content -LiteralPath (Join-Path $package 'staff-release.json') -Raw -Encoding utf8 | ConvertFrom-Json
}
function Test-PhotoInstall([string]$Package, [string]$Current) {
    $source = Join-Path $Package 'photo-cache'
    $blobs = Join-Path $source 'files'
    $sourceIndex = Join-Path $source 'index.json'
    $active = Join-Path $Current 'photo-cache\index.json'
    $encoding = [Text.UTF8Encoding]::new($false)
    Install-PhotoCache $Package $Current
    if ([IO.File]::Exists($active)) { throw 'Unexpected cache without a source.' }
    [void][IO.Directory]::CreateDirectory($blobs)
    $payload = [Text.Encoding]::ASCII.GetBytes('test image')
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($payload)).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
    $from = Join-Path $blobs $hash
    $dst = Join-Path (Join-Path $Current 'photo-cache\files') $hash
    [IO.File]::WriteAllBytes($from, $payload)
    $first = @{id=('1' * 64);sha256=$hash;bytes=$payload.Length}
    $doc = @{format=1;images=@($first)}
    [IO.File]::WriteAllText($sourceIndex, ($doc | ConvertTo-Json -Depth 4), $encoding)
    Install-PhotoCache $Package $Current
    Assert-Hash $dst $hash
    $prior = [IO.File]::ReadAllText($active)
    $time = [IO.File]::GetLastWriteTimeUtc($active)
    Install-PhotoCache $Package $Current
    if ([IO.File]::GetLastWriteTimeUtc($active) -ne $time) { throw 'Repeated cache install rewrote the index.' }
    $second = @{id=('2' * 64);sha256=('3' * 64);bytes=$payload.Length}
    $doc.images = @($first,$second)
    [IO.File]::WriteAllText($sourceIndex, ($doc | ConvertTo-Json -Depth 4), $encoding)
    Expect-Failure { Install-PhotoCache $Package $Current } 'Missing cached image was accepted.'
    [IO.File]::WriteAllBytes((Join-Path $blobs $second.sha256), $payload)
    Expect-Failure { Install-PhotoCache $Package $Current } 'Wrong bytes were accepted.'
    $second.sha256 = '../outside'
    [IO.File]::WriteAllText($sourceIndex, ($doc | ConvertTo-Json -Depth 4), $encoding)
    Expect-Failure { Install-PhotoCache $Package $Current } 'Invalid blob name was accepted.'
    if ([IO.File]::ReadAllText($active) -cne $prior) { throw 'Failed update published a partial index.' }
    $second.sha256 = $hash
    [IO.File]::WriteAllText($sourceIndex, ($doc | ConvertTo-Json -Depth 4), $encoding)
    [IO.File]::WriteAllText($dst, 'damaged cached copy', $encoding)
    Install-PhotoCache $Package $Current
    Assert-Hash $dst $hash
    if (([IO.File]::ReadAllText($active) | ConvertFrom-Json).images.Count -ne 2) { throw 'Index replacement failed.' }
    Write-Output 'PASS optional photo cache, repeat, missing/corrupt blob, invalid path, retained index, repair and atomic update'
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$BaselineMain = $false
$parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$root = Join-Path $parent ('ritm-main-qa-' + [guid]::NewGuid().ToString('N'))
$package = Join-Path $root 'staff'
$stageHome = Join-Path $root 'stage'
$dist = Join-Path $root 'dist'
try {
    foreach ($name in @('staff','dist\server','dist\client\assets')) { [void][IO.Directory]::CreateDirectory((Join-Path $root $name)) }
    foreach ($name in @('launcher','gateway','runtime')) { Copy-Item -LiteralPath (Join-Path $source $name) -Destination $package -Recurse }
    New-PrivateStage $stageHome
    Test-PhotoInstall $package (Join-Path $stageHome 'current')
    $server = Join-Path $dist 'server\index.js'
    [IO.File]::WriteAllText($server, 'first')
    [IO.File]::WriteAllText((Join-Path $dist 'client\index.html'), '<title>First</title>')
    [IO.File]::WriteAllText((Join-Path $dist 'client\assets\main.js'), 'first-ui')
    $manifest = Pack-Fixture
    $prior = Install-PrivateRelease $package $stageHome
    if ((Install-PrivateRelease $package $stageHome) -ne $prior) { throw 'Repeat install was not idempotent.' }
    $assemblyDist = Join-Path $root 'assembly-dist'
    foreach ($name in @('server','client')) { [void][IO.Directory]::CreateDirectory((Join-Path $assemblyDist $name)) }
    [IO.File]::WriteAllText((Join-Path $assemblyDist 'server\index.mjs'), 'assembly-worker')
    [IO.File]::WriteAllText((Join-Path $assemblyDist 'client\index.html'), '<title>Assembly</title>')
    $retired = 'RITM-BOX-123456789'
    $manifest | Add-Member -NotePropertyName retiredAssemblyShipmentIds -NotePropertyValue @($retired)
    $manifest | Add-Member -NotePropertyName printingReviewerPinEnvelope -NotePropertyValue 'fixture-only-envelope'
    $manifestPath = Join-Path $package 'staff-release.json'
    [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
    node (Join-Path $package 'launcher\build-manifest.mjs') --assembly $assemblyDist | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot pack assembly release.' }
    $assemblyManifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding utf8 | ConvertFrom-Json
    if ($assemblyManifest.main.sha256 -cne $manifest.main.sha256 -or
        @($assemblyManifest.retiredAssemblyShipmentIds).Count -ne 1 -or
        $assemblyManifest.retiredAssemblyShipmentIds[0] -cne $retired -or
        $assemblyManifest.printingReviewerPinEnvelope -cne 'fixture-only-envelope') { throw 'Assembly update lost existing release metadata.' }
    $privateAssembly = Install-PrivateRelease $package $stageHome
    Test-PrivateProgram (Join-Path $privateAssembly 'assembly') (Get-ProgramFileMap $assemblyManifest.assembly 'assembly')
    if ((Install-PrivateRelease $package $stageHome) -ne $privateAssembly -or
        (Test-Path -LiteralPath (Join-Path $prior 'assembly'))) { throw 'Assembly update changed the prior release or its reinstall path.' }
    $other = [pscustomobject]@{sha256=$assemblyManifest.assembly.sha256;files=@($assemblyManifest.assembly.files |
        Where-Object path -cne 'server/index.mjs')}
    Expect-Failure { Get-ProgramFileMap $other 'assembly' } 'Missing assembly worker was accepted.'
    Write-Output 'PASS versioned assembly worker and UI, retained main and retirement metadata'
    $ocrPath = 'client/returns-ocr/tessdata-best-int-v1/eng.traineddata.gz'
    $fixtureOcr = Join-Path $dist $ocrPath
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($fixtureOcr))
    [IO.File]::WriteAllText($fixtureOcr, 'ocr-fixture')
    [IO.File]::WriteAllText($server, 'second')
    $update = Pack-Fixture
    if ($update.assembly.sha256 -cne $assemblyManifest.assembly.sha256) { throw 'Main update dropped the existing assembly release.' }
    $next = Install-PrivateRelease $package $stageHome
    if ([IO.File]::ReadAllText((Join-Path $next "main/$ocrPath")) -cne 'ocr-fixture') {
        throw 'Exact Main OCR asset was not installed.'
    }
    $unexpectedOcr = [pscustomobject]@{sha256=$update.main.sha256;files=@($update.main.files) + @(
        [pscustomobject]@{path='client/returns-ocr/tessdata-best-int-v1/test.traineddata.gz';sha256=$update.main.files[0].sha256})}
    Expect-Failure { Get-ProgramFileMap $unexpectedOcr } 'Unexpected OCR language was accepted.'
    $unexpectedOcr.files = @($assemblyManifest.assembly.files) + @($update.main.files | Where-Object path -ceq $ocrPath)
    Expect-Failure { Get-ProgramFileMap $unexpectedOcr 'assembly' } 'Assembly accepted a Main OCR asset.'
    if ($next -eq $prior -or [IO.File]::ReadAllText((Join-Path $prior 'main\server\index.js')) -ne 'first' -or
        [IO.File]::ReadAllText((Join-Path $next 'main\server\index.js')) -ne 'second') { throw 'Versioned update changed the prior release.' }
    $other = [pscustomobject]@{sha256=$manifest.main.sha256;files=@([pscustomobject]@{path='../outside';sha256=$manifest.main.files[0].sha256})}
    Expect-Failure { Get-ProgramFileMap $other } 'Unsafe manifest path was accepted.'
    $other.files = @($manifest.main.files) + @($manifest.main.files[0])
    Expect-Failure { Get-ProgramFileMap $other } 'Duplicate manifest member was accepted.'
    $mainDir = Join-Path $next 'main'
    [IO.File]::WriteAllText((Join-Path $mainDir 'unexpected.js'), 'x')
    Expect-Failure { Test-PrivateProgram $mainDir (Get-ProgramFileMap $update.main) } 'Unexpected local file was accepted.'
    [IO.File]::Delete((Join-Path $mainDir 'unexpected.js'))
    [IO.File]::WriteAllText((Join-Path $mainDir 'server\index.js'), 'changed')
    Expect-Failure { Install-PrivateRelease $package $stageHome } 'Changed private worker was accepted.'
    $archive = Join-Path $package ('bundles\' + $manifest.main.sha256 + '.zip')
    $other = [pscustomobject]@{sha256=$manifest.main.sha256;files=@($manifest.main.files | Where-Object path -ne 'client/assets/main.js')}
    Expect-Failure { Expand-Program $archive $other (Join-Path $root 'unpack') } 'Unexpected ZIP member was accepted.'
    [IO.File]::WriteAllText($archive, 'corrupt')
    Expect-Failure { Expand-Program $archive $manifest.main (Join-Path $root 'corrupt') } 'Wrong ZIP hash was accepted.'
    [IO.File]::Delete((Join-Path $package ('bundles\' + $update.main.sha256 + '.zip')))
    $BaselineMain = $true
    $fallback = Install-PrivateRelease $package $stageHome
    if ((Test-Path -LiteralPath (Join-Path $fallback 'main')) -or
        (Test-Path -LiteralPath (Join-Path $fallback 'assembly')) -or $fallback -eq $next) {
        throw 'Baseline rollback referenced an optional program.'
    }
    Write-Output 'PASS versioned install, restart, retained baseline, archive hash, path, duplicate, additional member, changed private worker and rollback without ZIP'
    if ($BuiltDist -or $PrintingRelease) {
        if ($BuiltDist) { $dist = (Resolve-Path -LiteralPath $BuiltDist).ProviderPath }
        else { [IO.File]::WriteAllText($server, 'restored-test') }
        $BaselineMain = $false
        $mainRelease = Pack-Fixture
        $verified = Install-PrivateRelease $package $stageHome
        Test-PrivateProgram (Join-Path $verified 'main') (Get-ProgramFileMap $mainRelease.main)
        Write-Output ('PASS built main worker and UI, verified ' + $mainRelease.main.files.Count + ' files')
    }
    if ($PrintingRelease) {
        $printingSource = (Resolve-Path -LiteralPath $PrintingRelease).ProviderPath
        node (Join-Path $package 'launcher\build-manifest.mjs') --printing $printingSource --cutter-employee 'QA cutter' | Out-Null
        if ($LASTEXITCODE) { throw 'Cannot pack printing release.' }
        $manifestPath = Join-Path $package 'staff-release.json'
        $printingReleaseManifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding utf8 | ConvertFrom-Json
        if ($printingReleaseManifest.main.sha256 -cne $mainRelease.main.sha256 -or $printingReleaseManifest.cutterEmployee -cne 'QA cutter') {
            throw 'Printing update replaced existing main metadata or lost the cutter assignment.'
        }
        $installed = Install-PrivateRelease $package $stageHome
        $privatePrinting = Join-Path $installed 'printing'
        Test-PrivateProgram $privatePrinting (Get-ProgramFileMap $printingReleaseManifest.printing 'printing')
        if ((Install-PrivateRelease $package $stageHome) -ne $installed) { throw 'Repeated printing install changed the directory.' }
        $other = [pscustomobject]@{sha256=$printingReleaseManifest.printing.sha256;files=@($printingReleaseManifest.printing.files |
            Where-Object path -cne 'office-stock-schema.mjs')}
        Expect-Failure { Get-ProgramFileMap $other 'printing' } 'Missing stock schema helper was accepted.'
        [IO.File]::WriteAllText((Join-Path $privatePrinting 'office-stock-schema.mjs'),'changed')
        Expect-Failure { Install-PrivateRelease $package $stageHome } 'Changed printing schema helper was accepted.'
        Write-Output ('PASS printing worker, UI, and sync bundle, verified ' + $printingReleaseManifest.printing.files.Count + ' files')
    }
} finally {
    if ([IO.Directory]::Exists($root) -and [IO.Path]::GetDirectoryName((Resolve-Path -LiteralPath $root).ProviderPath) -ieq $parent -and
        [IO.Path]::GetFileName($root) -cmatch '^ritm-main-qa-[a-f0-9]{32}$') {
        Assert-LocalTree $root
        if (!(Get-ChildItem -LiteralPath $root -Recurse -Force | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })) {
            Remove-Item -LiteralPath $root -Recurse -Force
        }
    }
}
