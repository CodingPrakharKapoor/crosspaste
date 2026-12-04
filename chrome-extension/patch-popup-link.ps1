# patch-popup-link.ps1
# Adds two links to the BOTTOM of popup.html (just before </body>):
#   1. "📷 Send Image" — opens image.html in a new tab
#   2. "📌 Open Side Panel" — opens the Chrome side panel
#
# This does NOT touch any existing CSS or HTML elements — it only inserts
# a small <div> with inline styles right before the closing </body> tag.
# Works in PS 5.1 and PS 7 (no regex, simple string Replace).
#
# Run from the project root:
#   powershell -ExecutionPolicy Bypass -File chrome-extension\patch-popup-link.ps1

$popup = "chrome-extension\popup.html"
if (-not (Test-Path $popup)) { $popup = "extension\popup.html" }
if (-not (Test-Path $popup)) { Write-Error "popup.html not found"; exit 1 }

$content = Get-Content $popup -Raw

if ($content.Contains("cp-image-link")) {
    Write-Host "Image + side panel links already present in $popup - nothing to do."
    exit 0
}

# The block to insert before </body>
$linkBlock = @'

<!-- Appended by patch-popup-link.ps1 — does not touch existing CSS -->
<div id="cp-extra-links" style="margin-top:12px;padding-top:10px;border-top:1px solid #e5e7eb;font-size:13px;line-height:1.8;">
  <a id="cp-image-link" href="image.html" target="_blank" style="color:#2563eb;text-decoration:none;cursor:pointer;display:inline-block;">
    📷 Send Image to Phone
  </a>
  <br>
  <a id="cp-sidepanel-link" href="#" style="color:#2563eb;text-decoration:none;cursor:pointer;display:inline-block;">
    📌 Dock as Side Panel (stays open across tabs)
  </a>
</div>
<script>
  // Open the side panel when the link is clicked.
  document.getElementById('cp-sidepanel-link').addEventListener('click', function(e) {
    e.preventDefault();
    if (chrome.sidePanel && chrome.sidePanel.open) {
      chrome.sidePanel.open().catch(function(err) { alert('Side panel open failed: ' + err); });
    } else {
      alert('Side panel not available in this Chrome version. Use Chrome 114+.');
    }
  });
</script>
'@

if ($content.Contains("</body>")) {
    $content = $content.Replace("</body>", $linkBlock + "`r`n</body>")
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText((Resolve-Path $popup), $content, $utf8NoBom)
    Write-Host "Added image + side panel links to $popup"
    Write-Host "Reload the extension in chrome://extensions to see them."
} else {
    Write-Error "Could not find </body> in $popup"
    exit 1
}
