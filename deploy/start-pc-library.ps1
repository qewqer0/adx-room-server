[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9.-]*$')][string]$Server,
    [Parameter(Mandatory)][string]$ChartRoot,
    [ValidateRange(1,65535)][int]$SshPort = 22,
    [long]$Quota = 4294967296
)
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$local = Join-Path $project '.local'
$library = Join-Path $project 'library.py'
$secretFile = Join-Path $local 'pc.env'
$identity = Join-Path $local 'pc-tunnel'
$knownHosts = (Join-Path $local 'known_hosts').Replace('\','/')
foreach ($file in @($library, $secretFile, $identity, $knownHosts)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing file: $file" }
}
if ($Quota -lt 1 -or -not (Test-Path -LiteralPath $ChartRoot -PathType Container)) { throw 'Check chart directory and quota.' }
$root = (Get-Item -LiteralPath $ChartRoot).FullName
if ($root -eq [IO.Path]::GetPathRoot($root)) { throw 'Select a dedicated chart directory.' }
$data = Join-Path $root '.adx-library'
if (-not (Select-String -LiteralPath $secretFile -Pattern '^ADX_STORAGE_SECRET=[0-9a-f]{64}$' -Quiet)) { throw 'Invalid pc.env' }
$python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
$pythonw = Join-Path (Split-Path -Parent $python) 'pythonw.exe'
if (Test-Path -LiteralPath $pythonw) { $python = $pythonw }
$ssh = (Get-Command ssh.exe -CommandType Application | Select-Object -First 1).Source
$pyArgs = '-B "{0}" --port 18766 --data "{1}" --root "{2}" --quota {3} --secret-file "{4}"' -f $library,$data,$root,$Quota,$secretFile
$sshArgs = '-F none -N -o "UserKnownHostsFile=' + $knownHosts + '" -o GlobalKnownHostsFile=none -o StrictHostKeyChecking=yes ' +
    '-o HostKeyAlgorithms=ssh-ed25519 -o BatchMode=yes -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes ' +
    '-o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o ConnectTimeout=15 -i "' + $identity +
    '" -R 127.0.0.1:18766:127.0.0.1:18766 -p ' + $SshPort + ' adx-room-tunnel@' + $Server
if (-not $PSCmdlet.ShouldProcess($Server, 'Register ADX Room PC storage and tunnel at logon')) { return }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$logon = New-ScheduledTaskTrigger -AtLogOn -User $sid
$retry = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$tasks = [ordered]@{
    'ADX Room PC Library' = (New-ScheduledTaskAction -Execute $python -Argument $pyArgs -WorkingDirectory $project)
    'ADX Room PC Tunnel' = (New-ScheduledTaskAction -Execute $ssh -Argument $sshArgs -WorkingDirectory $project)
}
$existing = (Get-ScheduledTask -TaskPath '\').TaskName
foreach ($name in $tasks.Keys) {
    if ($name -in $existing) { throw "Existing task, inspect before changing: $name" }
}
foreach ($name in $tasks.Keys) {
    Register-ScheduledTask -TaskName $name -Action $tasks[$name] -Trigger @($logon,$retry) -Principal $principal -Settings $settings | Out-Null
    Start-ScheduledTask -TaskName $name
    Get-ScheduledTask -TaskName $name | Select-Object TaskName,State
}
