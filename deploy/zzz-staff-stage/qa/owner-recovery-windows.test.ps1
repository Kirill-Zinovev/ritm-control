$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$source = [IO.Path]::GetDirectoryName($PSScriptRoot)
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $source 'launcher\Stage.ps1'),[ref]$null,[ref]$errors)
if ($errors) { throw ($errors | Out-String) }
foreach ($fn in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
    . ([scriptblock]::Create($fn.Extent.Text))
}
function Expect-Failure([scriptblock]$Operation) {
    try { & $Operation | Out-Null } catch { return }
    throw 'Unsafe input was accepted.'
}
function New-TestCertificate {
    $rsa = [Security.Cryptography.RSA]::Create(2048)
    try {
        $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=QA',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
        return $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1),[DateTimeOffset]::UtcNow.AddDays(1))
    } finally { $rsa.Dispose() }
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$root = Join-Path $temp ('ritm-recover-qa-' + [guid]::NewGuid().ToString('N'))
$nodeExe = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$utf8 = [Text.UTF8Encoding]::new($false)
New-PrivateStage $root
try {
    $stage = Join-Path $root 'current'
    New-PrivateStage $stage
    $receipt = Join-Path $stage 'stage.json'
    [IO.File]::WriteAllText($receipt,'first fixture',$utf8)
    $file = Join-Path $stage 'owner-pin-local.dpapi'
    Expect-Failure { Get-LocalOwnerKey $stage }
    $key = Get-LocalOwnerKey $stage -Create
    if ($key.Length -ne 64 -or (Get-LocalOwnerKey $stage -Create) -cne $key) { throw 'DPAPI repeat failed.' }
    $unchanged = (Get-FileHash -LiteralPath $file).Hash
    [IO.File]::WriteAllText($receipt,'different fixture',$utf8)
    Expect-Failure { Get-LocalOwnerKey $stage -Create }
    [IO.File]::WriteAllText($receipt,'first fixture',$utf8)
    if ((Get-LocalOwnerKey $stage) -cne $key -or (Get-FileHash -LiteralPath $file).Hash -cne $unchanged) { throw 'Existing DPAPI was changed.' }
    foreach ($bad in @('1111','9012','0987','0123','123','abcd','１２３４')) { Expect-Failure { Assert-OwnerPin $bad $bad } }
    Expect-Failure { Assert-OwnerPin '2501' '2502' }
    Assert-OwnerPin '2501' '2501'
    Write-Host 'PASS private DPAPI, scope mismatch, no overwrite and native PIN policy'

    $script = Join-Path $root 'fixture.mjs'
    [IO.File]::WriteAllText($script, @'
import { readFileSync } from "node:fs";
const mode = process.argv[2];
if (mode === "file") process.exit(readFileSync(process.argv[3], "utf8") === '{"ok":1}' ? 0 : 2);
if (mode === "env") process.exit(process.env.RITM_OWNER_PIN_KEY?.length === 64 && !process.argv.some(a=>a.length===64) ? 0 : 2);
const data = JSON.parse(readFileSync(0, "utf8"));
process.exit(data.key?.length === 64 && !process.env.RITM_OWNER_PIN_KEY && !process.env.NODE_OPTIONS ? 0 : 2);
'@, $utf8)
    $before = $env:RITM_OWNER_PIN_KEY
    if ((Invoke-PrivateNode @($script,'stdin') (@{key=$key}|ConvertTo-Json -Compress) '') -ne 0 -or
        (Invoke-PrivateNode @($script,'env') '' $key) -ne 0 -or $env:RITM_OWNER_PIN_KEY -cne $before) { throw 'Child process secret isolation failed.' }
    Write-Host 'PASS private child stdin and child-only environment'

    $cert = New-TestCertificate
    $other = New-TestCertificate
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $certHash = [BitConverter]::ToString($hash.ComputeHash($cert.RawData)).Replace('-','')
        $otherHash = [BitConverter]::ToString($hash.ComputeHash($other.RawData)).Replace('-','')
        $path = Join-Path $root 'owner-recovery-approval.p7m'
        Expect-Failure { Open-PrivateGrant $root $cert $certHash }
        $content = [Security.Cryptography.Pkcs.ContentInfo]::new([byte[]]$utf8.GetBytes('{"ok":1}'))
        $cipher = [Security.Cryptography.Pkcs.AlgorithmIdentifier]::new([Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.1.42'))
        $cms = [Security.Cryptography.Pkcs.EnvelopedCms]::new($content,$cipher)
        $cms.Encrypt([Security.Cryptography.Pkcs.CmsRecipient]::new($cert))
        [IO.File]::WriteAllBytes($path,$cms.Encode())
        Expect-Failure { Open-PrivateGrant $root $cert $otherHash }
        Expect-Failure { Open-PrivateGrant $root $other $otherHash }
        $stream = Open-PrivateGrant $root $cert $certHash
        $clear = $stream.Name
        try { if ((Invoke-PrivateNode @($script,'file',$clear) '' '') -ne 0) { throw 'Node could not read the open grant.' } }
        finally { $stream.Dispose() }
        if ([IO.File]::Exists($clear)) { throw 'Clear grant survived the closed handle.' }
    } finally { $hash.Dispose(); $cert.Dispose(); $other.Dispose() }
    Write-Host 'PASS pinned CMS recipient, missing or wrong envelope, Windows file sharing and automatic grant cleanup'

    $mockLog = [Collections.Generic.List[string]]::new()
    $script:checkStatus = 1
    $script:applyStatus = 1
    function Read-PrivatePin([string]$Prompt) { $mockLog.Add('prompt'); return '2501' }
    function Invoke-PrivateNode([string[]]$Arguments,[string]$InputJson,[string]$OwnerKey) {
        $mode = $Arguments[1]
        $mockLog.Add($mode)
        switch ($mode) { 'check' { return $script:checkStatus }; 'apply' { return $script:applyStatus }; 'active' { return 0 } }
        throw 'Unexpected test invocation.'
    }
    $retry = Join-Path $root 'retry'
    New-PrivateStage $retry
    [IO.File]::Copy($receipt,(Join-Path $retry 'stage.json'))
    $keyfile = Join-Path $retry 'owner-pin-local.dpapi'
    Expect-Failure { Complete-OwnerRecovery $script $retry 'grant' }
    if (($mockLog -join ',') -ne 'check' -or [IO.File]::Exists($keyfile)) { throw 'Rejected approval prompted or wrote a key.' }
    $script:checkStatus = 0
    Expect-Failure { Complete-OwnerRecovery $script $retry 'grant' }
    $hashBefore = (Get-FileHash -LiteralPath $keyfile).Hash
    $script:applyStatus = 0
    Complete-OwnerRecovery $script $retry 'grant'
    $script:checkStatus = 3
    $mockLog.Clear()
    Complete-OwnerRecovery $script $retry 'grant'
    if (($mockLog -join ',') -ne 'check,active' -or $hashBefore -cne (Get-FileHash -LiteralPath $keyfile).Hash) { throw 'Replay changed the key or prompted again.' }
    Write-Host 'PASS approval before prompt and persistence, retry and consumed approval'
} finally {
    $path = (Resolve-Path -LiteralPath $root).ProviderPath
    if ([IO.Path]::GetDirectoryName($path) -ine (Resolve-Path -LiteralPath $temp).ProviderPath -or [IO.Path]::GetFileName($path) -cnotmatch '^ritm-recover-qa-[0-9a-f]{32}$') { throw 'Unexpected QA directory.' }
    Assert-LocalTree $path
    Remove-Item -LiteralPath $path -Recurse -Force
}
