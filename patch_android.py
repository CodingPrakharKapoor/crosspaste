#!/usr/bin/env python3
"""
patch_android.py - Patches ClipboardForegroundService.kt to fix the inbound
image path. Replaces the writeImageToClipboard() stub with a working
FileProvider implementation.

Python handles UTF-8 correctly so there are no encoding issues.
Run from the project root:
  python patch_android.py
"""

import os
import re
import sys

# --- locate ClipboardForegroundService.kt ---
candidates = [
    "app-android/app/src/main/java/com/crosspaste/app/ClipboardForegroundService.kt",
    os.path.join(os.path.dirname(__file__), "..", "app-android", "app", "src", "main", "java", "com", "crosspaste", "app", "ClipboardForegroundService.kt"),
]
svc_path = None
for c in candidates:
    if os.path.isfile(c):
        svc_path = c
        break
if not svc_path:
    print("ERROR: ClipboardForegroundService.kt not found")
    sys.exit(1)

# --- read (strip BOM if present) ---
with open(svc_path, "r", encoding="utf-8-sig") as f:
    content = f.read()

# Check if working implementation already exists
if "FileProvider.getUriForFile" in content and "ClipData.newUri" in content:
    print("Working writeImageToClipboard already present - nothing to do.")
    sys.exit(0)

# --- Add missing imports ---
imports_to_add = []
if "import androidx.core.content.FileProvider" not in content:
    imports_to_add.append("import androidx.core.content.FileProvider")
if "import java.io.File" not in content:
    imports_to_add.append("import java.io.File")

if imports_to_add:
    lines = content.split("\n")
    last_import_idx = -1
    for i, line in enumerate(lines):
        if line.startswith("import "):
            last_import_idx = i
    if last_import_idx >= 0:
        for imp in imports_to_add:
            last_import_idx += 1
            lines.insert(last_import_idx, imp)
        content = "\n".join(lines)
        print("Added missing imports: " + ", ".join(imports_to_add))

# --- Find and replace writeImageToClipboard method ---
lines = content.split("\n")
start_idx = -1
end_idx = -1

for i, line in enumerate(lines):
    stripped = line.lstrip()
    if re.match(r"^(private\s+)?fun writeImageToClipboard\(pngBytes:\s*ByteArray\)\s*\{", stripped):
        start_idx = i
        brace_count = 0
        for j in range(i, len(lines)):
            opens = lines[j].count("{")
            closes = lines[j].count("}")
            brace_count += opens - closes
            if brace_count == 0 and j > i:
                end_idx = j
                break
        break

new_method_lines = [
    "    private fun writeImageToClipboard(pngBytes: ByteArray) {",
    "        try {",
    "            // 1. Write PNG bytes to a cache file",
    "            val dir = File(cacheDir, \"images\").apply { mkdirs() }",
    "            val file = File(dir, \"clip_${System.currentTimeMillis()}.png\")",
    "            file.writeBytes(pngBytes)",
    "",
    "            // 2. Get a FileProvider URI for the file",
    "            val uri = FileProvider.getUriForFile(",
    "                this,",
    "                \"${packageName}.fileprovider\",",
    "                file",
    "            )",
    "",
    "            // 3. Set the clipboard with the image URI",
    "            val cd = android.content.ClipData.newUri(contentResolver, \"image\", uri)",
    "            clip.setPrimaryClip(cd)",
    "",
    "            android.util.Log.i(\"cp\", \"image written to clipboard bytes=${pngBytes.size} uri=$uri\")",
    "        } catch (e: Exception) {",
    "            android.util.Log.e(\"cp\", \"writeImageToClipboard failed\", e)",
    "        }",
    "    }",
]

if start_idx >= 0 and end_idx > start_idx:
    # Replace lines start_idx..end_idx with the new method
    new_lines = lines[:start_idx] + new_method_lines + lines[end_idx + 1:]
    content = "\n".join(new_lines)

    with open(svc_path, "w", encoding="utf-8") as f:
        f.write(content)
    print("Replaced writeImageToClipboard() with working FileProvider implementation.")
    print("Rebuild: cd app-android && .\\build-apk.ps1")
else:
    print("ERROR: Could not find writeImageToClipboard method boundaries.")
    print("")
    print("Manual fix: open ClipboardForegroundService.kt and replace the")
    print("writeImageToClipboard method with:")
    print("")
    for line in new_method_lines:
        print(line)
    sys.exit(1)
