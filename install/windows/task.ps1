# task.ps1 -Name <task> -Vbs <jobq.vbs> -Cmd <jobq-<what>.cmd> [-Start]: a logon task for this user
# that starts the cmd loop hidden. Replaces a task of the same name. Written for jobq install.
param([Parameter(Mandatory)][string]$Name, [string]$Vbs, [Parameter(Mandatory)][string]$Cmd, [string]$Temps, [switch]$Start)
$ErrorActionPreference = 'Stop'
if ($Temps) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Cmd`" -FilePath `"$Temps`""
} else {
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$Vbs`" `"$Cmd`""
}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
if ($Start) { Start-ScheduledTask -TaskName $Name }
