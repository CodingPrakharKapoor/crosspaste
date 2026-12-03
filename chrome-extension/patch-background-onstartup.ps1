# patch-background-onstartup.ps1
# Idempotently adds a chrome.runtime.onStartup listener to background.js so the
# WebSocket reconnects the moment Chrome launches (covers the Windows auto-start
# case: Chrome opens at login → onStartup fires → connect() runs).
#
# Run from the project root:
#   pwsh patch-background-onstartup.ps1
# or from inside chrome-extension\:
#   pwsh ..\patch-background-onstartup.ps1 -BgPath .\background.js

param(
    [string]$BgPath = "chrome-extension\background.js"
)

if (-not (Test-Path $BgPath)) {
    # Fall back to the older local folder name if the user hasn't renamed yet.
    $alt = "extension\background.js"
    if (Test-Path $alt) { $BgPath = $alt }
    else { Write-Error "background.js not found at $BgPath or $alt"; exit 1 }
}

$content = Get-Content $BgPath -Raw

if ($content -match "chrome\.runtime\.onStartup") {
    Write-Host "onStartup listener already present in $BgPath — nothing to do."
    exit 0
}

# Insert the onStartup block right after the onInstalled listener, if present;
# otherwise prepend it near the top after the const declarations.
$snippet = @'

// NEW (auto-start): reconnect the WebSocket the moment Chrome launches.
// This pairs with the Windows startup shortcut — Chrome opens at login,
// onStartup fires, and we immediately re-establish the relay connection.
chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.get(["room"], (r) => {
    if (r.room) {
      roomCode = r.room;
      connect();
      console.log("[crosspaste] onStartup: reconnected to room " + roomCode);
    }
  });
});
'@

$inserted = $false

# Try to anchor after the onInstalled block's closing });
if ($content -match "(chrome\.runtime\.onInstalled\.addListener\(\(\) => \{[\s\S]*?\}\);)") {
    $content = $content -replace "(chrome\.runtime\.onInstalled\.addListener\(\(\) => \{[\s\S]*?\}\);)", "`$1$snippet"
    $inserted = $true
}

if (-not $inserted) {
    # Fallback: insert right after the `let ws = null;` / `let roomCode = null;` lines
    if ($content -match "(let roomCode = null;)") {
        $content = $content -replace "(let roomCode = null;)", "`$1$snippet"
        $inserted = $true
    }
}

if (-not $inserted) {
    # Last resort: prepend
    $content = $snippet + "`n" + $content
}

Set-Content -Path $BgPath -Value $content -Encoding UTF8
Write-Host "Patched $BgPath — added chrome.runtime.onStartup listener."
Write-Host "Reload the extension in chrome://extensions to apply."
