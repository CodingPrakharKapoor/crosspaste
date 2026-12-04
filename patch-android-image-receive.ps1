# patch-android-image-receive.ps1
# Patches ClipboardForegroundService.kt to fix the inbound image path.
#
# The current writeImageToClipboard() may be a stub that just logs. This
# script replaces it with a working implementation that:
#   1. Writes the PNG bytes to a cache file.
#   2. Gets a FileProvider URI for that file.
#   3. Sets the system clipboard with ClipData.newUri().
#
# Uses simple string Replace (no regex) for PS 5.1 compatibility.
# Writes back without BOM.
#
# Run from the project root:
#   powershell -ExecutionPolicy Bypass -File patch-android-image-receive.ps1

$svc = "app-android\app\src\main\java\com\crosspaste\app\ClipboardForegroundService.kt"
if (-not (Test-Path $svc)) { Write-Error "ClipboardForegroundService.kt not found"; exit 1 }

$content = Get-Content $svc -Raw

# Check if the real implementation is already there (look for FileProvider.getUriForFile)
if ($content.Contains("FileProvider.getUriForFile") -and $content.Contains("ClipData.newUri")) {
    Write-Host "Working writeImageToClipboard already present - nothing to do."
    exit 0
}

# Check if the required imports are present; add them if missing.
$needsImport = $false
if (-not $content.Contains("import androidx.core.content.FileProvider")) {
    $needsImport = $true
}
if (-not $content.Contains("import java.io.File")) {
    $needsImport = $true
}

if ($needsImport) {
    # Insert imports after the last existing import line
    $lastImport = ($content -split "`n" | Where-Object { $_ -match "^import " } | Select-Object -Last 1).TrimEnd("`r")
    if ($lastImport) {
        $newImports = $lastImport + "`r`n" +
            "import androidx.core.content.FileProvider`r`n" +
            "import java.io.File"
        $content = $content.Replace($lastImport, $newImports)
        Write-Host "Added missing imports (FileProvider, File)"
    }
}

# --- Replace the writeImageToClipboard method ---
# We look for the method signature and replace everything from the signature
# to the matching closing brace of the method. Since we can't easily find the
# exact end brace with string ops, we look for a known marker.
#
# Two scenarios:
#   A) The method is a stub that logs and does nothing else.
#   B) The method already has some implementation but is buggy.
#
# We handle both by replacing the ENTIRE method body.

# Find the method start
$methodStart = "    private fun writeImageToClipboard(pngBytes: ByteArray) {"
if (-not $content.Contains($methodStart)) {
    # Try alternate naming
    $methodStart = "    fun writeImageToClipboard(pngBytes: ByteArray) {"
}
if (-not $content.Contains($methodStart)) {
    Write-Warning "Could not find writeImageToClipboard method."
    Write-Host ""
    Write-Host "MANUAL FIX: open ClipboardForegroundService.kt and replace the"
    Write-Host "writeImageToClipboard method with the code printed below:"
    Write-Host ""
    Write-Host $methodReplacementCode
    exit 1
}

# The new implementation
$newMethod = @'
    private fun writeImageToClipboard(pngBytes: ByteArray) {
        try {
            // 1. Write PNG bytes to a cache file
            val dir = File(cacheDir, "images").apply { mkdirs() }
            val file = File(dir, "clip_${System.currentTimeMillis()}.png")
            file.writeBytes(pngBytes)

            // 2. Get a FileProvider URI for the file
            val uri = FileProvider.getUriForFile(
                this,
                "${packageName}.fileprovider",
                file
            )

            // 3. Grant clipboard permission to whoever pastes
            val cd = android.content.ClipData.newUri(contentResolver, "image", uri)
            clip.setPrimaryClip(cd)

            android.util.Log.i("cp", "image written to clipboard bytes=${pngBytes.size} uri=$uri")
        } catch (e: Exception) {
            android.util.Log.e("cp", "writeImageToClipboard failed", e)
        }
    }
'@

# Find the end of the method: we need to find the closing brace.
# Strategy: find the method start, then find the next line that is exactly
# "    }" (4 spaces + closing brace) after it.
$lines = $content -split "`r`n"
$startIdx = -1
$endIdx = -1
for ($i = 0; $i -lt $lines.Length; $i++) {
    if ($lines[$i].TrimStart() -match "^private fun writeImageToClipboard\(pngBytes: ByteArray\) \{" -or
        $lines[$i].TrimStart() -match "^fun writeImageToClipboard\(pngBytes: ByteArray\) \{") {
        $startIdx = $i
        $braceCount = 0
        for ($j = $i; $j -lt $lines.Length; $j++) {
            $opens = ([regex]::Matches($lines[$j], "\{")).Count
            $closes = ([regex]::Matches($lines[$j], "\}")).Count
            $braceCount += $opens - $closes
            if ($braceCount -eq 0 -and $j -gt $i) {
                $endIdx = $j
                break
            }
        }
        break
    }
}

if ($startIdx -ge 0 -and $endIdx -gt $startIdx) {
    # Replace lines startIdx..endIdx with the new method (split into lines)
    $newLines = $newMethod -split "`r`n"
    $before = $lines[0..($startIdx - 1)]
    $after = $lines[($endIdx + 1)..($lines.Length - 1)]
    $lines = @($before) + @($newLines) + @($after)
    $content = $lines -join "`r`n"

    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText((Resolve-Path $svc), $content, $utf8NoBom)
    Write-Host "Replaced writeImageToClipboard() with working FileProvider implementation."
    Write-Host "Rebuild: cd app-android && .\build-apk.ps1"
} else {
    Write-Error "Could not locate the method boundaries."
    Write-Host "Manual fix needed — paste the new method into ClipboardForegroundService.kt:"
    Write-Host $newMethod
    exit 1
}
