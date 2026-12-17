# Keeps a WSL distro running in the background and starts it at Windows logon.
# Windows otherwise shuts WSL down soon after its last window closes.
# Called by "wsl-mcp autostart on|off".
param(
    [Parameter(Mandatory)][string]$Distro,
    [string]$Folder = [Environment]::GetFolderPath('Startup'),
    [switch]$Remove,
    [switch]$NoStart
)
$ErrorActionPreference = 'Stop'
$lnk = Join-Path $Folder "wsl-mcp $Distro.lnk"
if ($Remove) {
    if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk }
    Write-Output 'Autostart is off.'
    exit 0
}

$conhost = Join-Path $env:WINDIR 'System32\conhost.exe'
$wsl = Join-Path $env:WINDIR 'System32\wsl.exe'
$arguments = "--headless `"$wsl`" -d `"$Distro`" --exec bash -c `"exec -a wsl-mcp-keepalive sleep infinity`""

$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$shortcut.TargetPath = $conhost
$shortcut.Arguments = $arguments
$shortcut.WindowStyle = 7
$shortcut.Description = 'Keeps WSL running for wsl-mcp'
$shortcut.Save()
if (-not $NoStart) { Start-Process -FilePath $conhost -ArgumentList $arguments -WindowStyle Hidden }
Write-Output 'Autostart is on: WSL starts at Windows logon and stays running.'
