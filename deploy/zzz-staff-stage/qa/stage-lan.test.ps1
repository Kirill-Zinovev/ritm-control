$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

# A clean Windows PowerShell 5 process is sufficient. All network policy reads
# and writes used by the launcher are shadowed here before loading its functions.
function Assert-Result([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

function Get-NetTCPConnection {
    [CmdletBinding()] param($State, $LocalAddress)
    $script:TestListeners | Where-Object { $_.LocalAddress -eq $LocalAddress -and $State -eq 'Listen' }
}
function Get-CimInstance {
    [CmdletBinding()] param($ClassName, $Filter)
    Assert-Result ($ClassName -eq 'Win32_Process') 'Unexpected CIM class.'
    $script:TestProcess
}
function Get-NetIPAddress {
    [CmdletBinding()] param($IPAddress, $AddressFamily)
    [pscustomobject]@{ IPAddress='192.168.0.35'; InterfaceIndex=20; InterfaceAlias='Test LAN'; PrefixLength=24 }
}
function Get-NetConnectionProfile {
    [CmdletBinding()] param($InterfaceIndex, $InterfaceAlias)
    [pscustomobject]@{ InterfaceIndex=20; InterfaceAlias='Test LAN'; NetworkCategory='Private' }
}
function Get-NetFirewallRule {
    [CmdletBinding()] param($Name, $PolicyStore)
    if ($PolicyStore -eq 'ActiveStore' -and -not $script:TestEffective) { return }
    if ($script:TestRule -and $script:TestRule.Name -eq $Name) { $script:TestRule }
}
function New-NetFirewallRule {
    [CmdletBinding()] param($Name, $DisplayName, $Description, $Enabled, $Direction, $Action, $Profile,
        $Protocol, $LocalAddress, $RemoteAddress, $LocalPort, $Program, $InterfaceAlias, $EdgeTraversalPolicy, $PolicyStore)
    Assert-Result (-not $script:TestRule) 'Duplicate rule creation attempted.'
    $script:CreateCount++
    $properties = @{}
    foreach ($key in $PSBoundParameters.Keys) { $properties[$key] = $PSBoundParameters[$key] }
    $script:TestRule = [pscustomobject]$properties
    $script:TestRule
}
function Set-NetFirewallRule {
    [CmdletBinding()] param($Name, $DisplayName, $Description, $Enabled, $Direction, $Action, $Profile,
        $Protocol, $LocalAddress, $RemoteAddress, $LocalPort, $Program, $InterfaceAlias, $EdgeTraversalPolicy, $PolicyStore)
    Assert-Result ($script:TestRule -and $script:TestRule.Name -eq $Name) 'Updated an unrelated rule.'
    $script:UpdateCount++
    foreach ($key in $PSBoundParameters.Keys) {
        $script:TestRule | Add-Member -NotePropertyName $key -NotePropertyValue $PSBoundParameters[$key] -Force
    }
}

$script:TestRule = $null
$script:TestEffective = $true
$script:CreateCount = 0
$script:UpdateCount = 0
$nodePath = 'D:\RITM\pilot-20261124\kit\runtime\node.exe'
$stageBase = Join-Path $env:LOCALAPPDATA 'RITM-ZZZ\staff-stage-20261130'
$gate = Join-Path $stageBase 'release-fa1c4c1b2f6e0a8a\gateway\start.mjs'
$script:TestProcess = [pscustomobject]@{ ProcessId=4444; ExecutablePath=$nodePath; CommandLine=('"{0}" "{1}"' -f $nodePath, $gate) }
$script:TestListeners = @(8671..8673 | ForEach-Object {
    [pscustomobject]@{ LocalAddress='192.168.0.35'; LocalPort=$_; OwningProcess=4444 }
})
$launcher = Join-Path $PSScriptRoot '..\launcher\Stage-LAN.ps1'
. $launcher

function Assert-Blocked([string]$Scenario) {
    $failed = $false
    try { Enable-StageLan | Out-Null } catch { $failed = $true }
    Assert-Result $failed "Expected rejection of $Scenario."
    Assert-Result ($script:CreateCount -eq 0 -and $script:UpdateCount -eq 0) "Firewall write for $Scenario."
}

$script:TestListeners[0].LocalAddress = '127.0.0.1'
Assert-Blocked 'one listener bound elsewhere'
$script:TestListeners[0].LocalAddress = '192.168.0.35'
$realProcess = $script:TestProcess
$script:TestProcess = $null
Assert-Blocked 'an absent listener process'
$script:TestProcess = $realProcess
$script:TestProcess.ExecutablePath = 'C:\unrelated\node.exe'
Assert-Blocked 'an unrelated executable'
$script:TestProcess.ExecutablePath = $nodePath
$script:TestRule = [pscustomobject]@{Name='RITM-ZZZ-Staff-Stage-HTTPS'; Description='Unrelated rule'}
Assert-Blocked 'an unrelated rule with the same name'
$script:TestRule = $null

Enable-StageLan | Out-Null
Assert-Result ($script:CreateCount -eq 1) 'Expected one new firewall rule.'
$rule = $script:TestRule
Assert-Result ($rule.Direction -eq 'Inbound' -and $rule.Action -eq 'Allow' -and $rule.Protocol -eq 'TCP') 'Unexpected rule policy.'
Assert-Result (($rule.LocalPort -join ',') -eq '8671,8672,8673') 'Unexpected port scope.'
Assert-Result ($rule.LocalAddress -eq '192.168.0.35' -and $rule.RemoteAddress -eq '192.168.0.0/24') 'Unexpected address scope.'
Assert-Result ($rule.Profile -eq 'Private' -and $rule.InterfaceAlias -eq 'Test LAN') 'Unexpected interface or profile.'
Assert-Result ($rule.Program -ieq $nodePath -and $rule.EdgeTraversalPolicy -eq 'Block') 'Unexpected application or edge policy.'
Enable-StageLan | Out-Null
Assert-Result ($script:CreateCount -eq 1) 'Another rule was created on rerun.'
$script:TestEffective = $false
$ineffectiveBlocked = $false
try { Enable-StageLan | Out-Null } catch { $ineffectiveBlocked = $true }
Assert-Result $ineffectiveBlocked 'Launcher reported success for a rule missing from ActiveStore.'
Write-Output 'PASS: wrong binding, missing process, foreign executable, rule-name collision, scoped rule, idempotent rerun, inactive policy'
