#!/usr/bin/env python3
"""
patch_popup.py - Adds two links to the bottom of popup.html (before </body>):
  1. "Send Image to Phone" - opens image.html in a new tab
  2. "Dock as Side Panel" - opens the Chrome side panel

Does NOT touch any existing CSS or HTML elements. Only inserts a small <div>
with inline styles right before </body>.

Python handles UTF-8 correctly so there are no encoding issues.
Run from the project root:
  python patch_popup.py
"""

import os
import sys

# --- locate popup.html ---
candidates = [
    "chrome-extension/popup.html",
    "extension/popup.html",
    os.path.join(os.path.dirname(__file__), "..", "chrome-extension", "popup.html"),
]
popup_path = None
for c in candidates:
    if os.path.isfile(c):
        popup_path = c
        break
if not popup_path:
    print("ERROR: popup.html not found")
    sys.exit(1)

# --- read (strip BOM if present) ---
with open(popup_path, "r", encoding="utf-8-sig") as f:
    content = f.read()

if "cp-image-link" in content:
    print("Image + side panel links already present in {} - nothing to do.".format(popup_path))
    sys.exit(0)

# The block to insert before </body>
link_block = """
<!-- Appended by patch_popup.py - does not touch existing CSS -->
<div id="cp-extra-links" style="margin-top:12px;padding-top:10px;border-top:1px solid #e5e7eb;font-size:13px;line-height:1.8;">
  <a id="cp-image-link" href="image.html" target="_blank" style="color:#2563eb;text-decoration:none;cursor:pointer;display:inline-block;">
    Send Image to Phone
  </a>
  <br>
  <a id="cp-sidepanel-link" href="#" style="color:#2563eb;text-decoration:none;cursor:pointer;display:inline-block;">
    Dock as Side Panel (stays open across tabs)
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
"""

if "</body>" in content:
    content = content.replace("</body>", link_block + "\n</body>")
    with open(popup_path, "w", encoding="utf-8") as f:
        f.write(content)
    print("Added image + side panel links to {}".format(popup_path))
    print("Reload the extension in chrome://extensions to see them.")
else:
    print("ERROR: Could not find </body> in {}".format(popup_path))
    sys.exit(1)
