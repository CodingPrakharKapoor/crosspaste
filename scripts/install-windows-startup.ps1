# install-windows-startup.ps1
# Creates a startup shortcut that launches Chrome on Windows boot, so the
# CrossPaste extension's service worker wakes and reconnects automatically.
#
# Run in PowerShell (no admin needed — writes to the per-user Startup folder):
#   pwsh scripts\install-windows-startup.ps1
#   pwsh scripts\install-windows-startup.ps1 -ChromeProfile "Profile 1"
#
# To remove: scripts\uninstall-windows-startup.ps1

param([string]$ChromeProfile = "Default")

$ErrorActionPreference = "Stop"

# --- Locate chrome.exe ---
$candidates = @(
    "${env:ProgramFiles}\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "${env:LOCALAPPDATA}\Google\Chrome\Application\chrome.exe"
)
$chromePath = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $chromePath) {
    Write-Error "Chrome not found in any of the standard locations. Install Chrome or edit this script."
    exit 1
}

Write-Host "[1/3] Chrome found: $chromePath"

# --- Build the launch argument for the chosen profile ---
$profileArg = "--profile-directory=`"$ChromeProfile`""

# --- Create the startup shortcut ---
$startupFolder = [Environment]::GetFolderPath('Startup')
$shortcutPath  = Join-Path $startupFolder "CrossPaste-Chrome.lnk"

if (Test-Path $shortcutPath) {
    Write-Host "[2/3] Existing shortcut found, replacing it."
    Remove-Item $shortcutPath -Force
} else {
    Write-Host "[2/3] No existing shortcut, creating fresh."
}

$shell    = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath       = $chromePath
$shortcut.Arguments        = $profileArg
$shortcut.WindowStyle      = 7   # minimized
$shortcut.IconLocation     = $chromePath
$shortcut.Description      = "Launches Chrome on Windows boot so CrossPaste stays connected."
$shortcut.Save()

Write-Host "[3/3] Startup shortcut created: $shortcutPath"
Write-Host ""
Write-Host "Done. Chrome will auto-launch on the next Windows login (profile: $ChromeProfile)."
Write-Host "Verify: open Task Manager > Startup tab, or run 'shell:startup' in Win+R."
