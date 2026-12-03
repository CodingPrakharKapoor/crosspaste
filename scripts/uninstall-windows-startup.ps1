# uninstall-windows-startup.ps1
# Removes the CrossPaste Chrome startup shortcut created by install-windows-startup.ps1.

$ErrorActionPreference = "SilentlyContinue"

$startupFolder = [Environment]::GetFolderPath('Startup')
$shortcutPath  = Join-Path $startupFolder "CrossPaste-Chrome.lnk"

if (Test-Path $shortcutPath) {
    Remove-Item $shortcutPath -Force
    Write-Host "Removed: $shortcutPath"
    Write-Host "Chrome will no longer auto-launch on Windows boot."
} else {
    Write-Host "No CrossPaste startup shortcut found at: $shortcutPath"
    Write-Host "Nothing to remove."
}
