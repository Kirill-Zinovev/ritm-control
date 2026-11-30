[CmdletBinding()]
param()

function Enable-StageLan {
    $stageAddress = '192.168.0.35'
    $ports = @(8671, 8672, 8673)
    $runtime = 'D:\RITM\pilot-20261124\kit\runtime\node.exe'
    $ruleName = 'RITM-ZZZ-Staff-Stage-HTTPS'
    $ruleDescription = 'RITM ZZZ staff rehearsal LAN HTTPS'
    $listeners = @(Get-NetTCPConnection -State Listen -LocalAddress $stageAddress -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalPort -in $ports })
    $listeningPorts = @($listeners.LocalPort | Sort-Object -Unique)
    $owners = @($listeners.OwningProcess | Sort-Object -Unique)
    if (($listeningPorts -join ',') -ne ($ports -join ',') -or $owners.Count -ne 1) {
        throw 'Стенд должен слушать все три порта. Сначала откройте Start-RITM-Stage.cmd на ZZZ и оставьте его окно открытым.'
    }
    $process = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + $owners[0])
    if ($process.ExecutablePath -ine $runtime -or $process.CommandLine -notmatch '\\staff-stage-20261130\\release-[0-9a-f]{16}\\gateway\\start\.mjs(?:"|\s|$)') {
        throw 'Порты заняты другим приложением. Правило для него создавать нельзя.'
    }
    $addresses = @(Get-NetIPAddress -AddressFamily IPv4 -IPAddress $stageAddress -ErrorAction Stop)
    if ($addresses.Count -ne 1 -or $addresses[0].PrefixLength -ne 24) {
        throw 'Адрес или маска офисной сети изменились. Проверьте сетевой интерфейс ZZZ.'
    }
    $adapter = $addresses[0]
    $connection = Get-NetConnectionProfile -InterfaceIndex $adapter.InterfaceIndex -ErrorAction Stop
    $profile = switch ([string]$connection.NetworkCategory) {
        'DomainAuthenticated' { 'Domain' }
        'Private' { 'Private' }
        'Public' { 'Public' }
        default { throw 'Не удалось определить профиль офисной сети.' }
    }
    $parameters = @{
        Direction = 'Inbound'
        Action = 'Allow'
        Enabled = 'True'
        Profile = $profile
        InterfaceAlias = $adapter.InterfaceAlias
        Program = $runtime
        Protocol = 'TCP'
        LocalAddress = $stageAddress
        RemoteAddress = '192.168.0.0/24'
        LocalPort = $ports
        EdgeTraversalPolicy = 'Block'
    }
    $rule = Get-NetFirewallRule -PolicyStore PersistentStore -Name $ruleName -ErrorAction SilentlyContinue
    if ($rule) {
        if ($rule.Description -ne $ruleDescription) { throw 'Это имя уже занято другим правилом Windows.' }
        Set-NetFirewallRule -PolicyStore PersistentStore -Name $ruleName @parameters -ErrorAction Stop | Out-Null
    } else {
        New-NetFirewallRule -PolicyStore PersistentStore -Name $ruleName -DisplayName 'RITM ZZZ - staff rehearsal HTTPS' -Description $ruleDescription @parameters -ErrorAction Stop | Out-Null
    }
    $effective = Get-NetFirewallRule -PolicyStore ActiveStore -Name $ruleName -ErrorAction SilentlyContinue
    if (!$effective -or [string]$effective.Enabled -ne 'True' -or [string]$effective.Action -ne 'Allow' -or [string]$effective.Direction -ne 'Inbound') {
        throw 'Windows сохранила локальное правило, но оно не активно. Проверьте сетевые политики ZZZ.'
    }
    [pscustomobject]@{host='ZZZ'; checkedAt=[DateTime]::UtcNow.ToString('o'); address=$stageAddress; ports=$ports; profile=$profile; rule=$ruleName; effective=$true}
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    try {
        if ([Environment]::MachineName -ine 'ZZZ') { throw 'Откройте этот файл на самом сервере ZZZ.' }
        $identity = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        if (!$identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'На ZZZ нажмите правой кнопкой на Allow-RITM-Stage-LAN.cmd и выберите «Запуск от имени администратора».'
        }
        $result = Enable-StageLan
        $dir = [IO.Path]::GetDirectoryName($PSScriptRoot)
        $receipt = Join-Path $dir 'last-lan-ZZZ.json'
        $temp = Join-Path $dir ('stage-lan-' + [guid]::NewGuid().ToString('N') + '.tmp')
        try {
            [IO.File]::WriteAllText($temp, ($result | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
            if ([IO.File]::Exists($receipt)) {
                [IO.File]::Replace($temp, $receipt, [Management.Automation.Language.NullString]::Value)
            } else {
                [IO.File]::Move($temp, $receipt)
            }
        } catch { Write-Warning 'Общее место для отчёта недоступно. Результат проверки показан в этом окне.' }
        finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
        Write-Host 'Правило Windows активно для офисной сети 192.168.0.0/24. Откройте https://zzz:8673/ на рабочем ПК для проверки соединения.'
        exit 0
    } catch {
        Write-Host $_.Exception.Message -ForegroundColor Red
        exit 1
    }
}
