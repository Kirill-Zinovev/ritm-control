param(
    [Parameter(Mandatory)][string]$Approval,
    [Parameter(Mandatory)][string]$PublicCertificate,
    [Parameter(Mandatory)][string]$OutputZip,
    [Parameter(Mandatory)][string]$OutputCmd
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.IO.Compression
$source = [IO.Path]::GetDirectoryName($PSScriptRoot)
$expected = 'B45B83EA307042DE39713D5E69F0DDF745D3101E4DDA6C18D7744E1D2617C93D'
if ((Get-FileHash -LiteralPath $PublicCertificate).Hash -cne $expected) { throw 'Unexpected ZZZ recipient certificate.' }
$recipient = [Security.Cryptography.X509Certificates.X509Certificate2]::new((Resolve-Path -LiteralPath $PublicCertificate).ProviderPath)
try {
    $proof = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $Approval).ProviderPath)
    if ($proof.Length -gt 8192) { throw 'Oversized approval.' }
    $cms = [Security.Cryptography.Pkcs.EnvelopedCms]::new(
        [Security.Cryptography.Pkcs.ContentInfo]::new($proof),
        [Security.Cryptography.Pkcs.AlgorithmIdentifier]::new([Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.1.42')))
    $cms.Encrypt([Security.Cryptography.Pkcs.CmsRecipient]::new($recipient))
    $encrypted = $cms.Encode()
} finally { $recipient.Dispose() }

$path = [IO.Path]::GetFullPath($OutputZip)
$temp = $path + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
try {
    $file = [IO.File]::Open($temp,'CreateNew','Write','None')
    try {
        $zip = [IO.Compression.ZipArchive]::new($file,[IO.Compression.ZipArchiveMode]::Create,$true)
        try {
            foreach ($name in @('launcher/Stage.ps1','launcher/Recover-RITM-Owner.cmd','runtime/owner-recovery.mjs','owner-recovery-approval.p7m')) {
                $data = if ($name -eq 'owner-recovery-approval.p7m') { ,$encrypted } else { ,([IO.File]::ReadAllBytes((Join-Path $source $name))) }
                $entry = $zip.CreateEntry($name).Open()
                try { $entry.Write($data,0,$data.Length) } finally { $entry.Dispose() }
            }
        } finally { $zip.Dispose() }
    } finally { $file.Dispose() }
    [IO.File]::Move($temp,$path)
    $digest = (Get-FileHash -LiteralPath $path).Hash
    $template = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'owner-recovery-bootstrap.cmd.template'))
    $script = $template.Replace('@ZIP_SHA256@',$digest).Replace('@ZIP_BASE64@',[Convert]::ToBase64String([IO.File]::ReadAllBytes($path)))
    $cmd = [IO.File]::Open([IO.Path]::GetFullPath($OutputCmd),'CreateNew','Write','None')
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes(($script.TrimEnd() -replace '\r?\n',"`r`n") + "`r`n")
        $cmd.Write($bytes,0,$bytes.Length)
    } finally { $cmd.Dispose() }
    [pscustomobject]@{ ZipSHA256=$digest; LauncherSHA256=(Get-FileHash -LiteralPath $OutputCmd).Hash }
} finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
