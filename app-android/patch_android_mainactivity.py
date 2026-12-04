#!/usr/bin/env python3
"""
patch_android_mainactivity.py - Patches MainActivity.kt to add a
"Send clipboard image" button that reads the clipboard image URI
and sends it to the service via ACTION_SEND_CLIPBOARD_IMAGE.

Also patches activity_main.xml to add the button to the layout.

Run from the project root:
  python patch_android_mainactivity.py
"""

import os
import sys

# =====================================================================
# PART 1: Patch MainActivity.kt
# =====================================================================
ma_path = "app-android/app/src/main/java/com/crosspaste/app/MainActivity.kt"
if not os.path.isfile(ma_path):
    print("ERROR: MainActivity.kt not found")
    sys.exit(1)

with open(ma_path, "r", encoding="utf-8-sig") as f:
    ma_content = f.read()

if "sendClipImageBtn" in ma_content:
    print("MainActivity already has image button - skipping.")
else:
    # Add the button reference after sendClipBtn
    old_ref = '        val sendClipBtn = findViewById<Button>(R.id.sendClipBtn)'
    new_ref = old_ref + '\n        val sendClipImageBtn = findViewById<Button>(R.id.sendClipImageBtn)'

    if old_ref in ma_content:
        ma_content = ma_content.replace(old_ref, new_ref)
        print("[1/3] Added sendClipImageBtn reference in MainActivity")
    else:
        print("WARNING: Could not find sendClipBtn reference")

    # Add the click handler after the sendClipBtn.setOnClickListener block.
    # Find the end of the sendClipBtn listener (it ends right before diagBtn comment).
    old_handler_end = """        }

        // Diagnostic: prints the real clipboard state + the AppOps read-clipboard"""

    new_handler_end = """        }

        // In-app "Send clipboard image" button. Reads the clipboard image URI
        // (the app is foreground, so the read works on all ROMs) and sends it
        // to the service via ACTION_SEND_CLIPBOARD_IMAGE.
        sendClipImageBtn.setOnClickListener {
            var imageUri: android.net.Uri? = null
            var hasClip = false
            try {
                val cm = getSystemService(android.content.ClipboardManager::class.java)
                if (cm != null && cm.hasPrimaryClip()) {
                    val clip = cm.primaryClip
                    if (clip != null && clip.itemCount > 0) {
                        imageUri = clip.getItemAt(0)?.uri
                    }
                }
            } catch (e: Exception) {
                Log.w(ClipboardForegroundService.TAG, "MainActivity: image clipboard read failed", e)
            }
            if (imageUri == null) {
                Toast.makeText(this, "No image on clipboard. Copy an image first (screenshot or long-press an image).", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            val intent = Intent(this, ClipboardForegroundService::class.java).apply {
                action = ClipboardForegroundService.ACTION_SEND_CLIPBOARD_IMAGE
                putExtra(ClipboardForegroundService.EXTRA_CLIP_URI, imageUri.toString())
            }
            startService(intent)
            Toast.makeText(this, "Sending image to laptop...", Toast.LENGTH_SHORT).show()
            Handler(Looper.getMainLooper()).postDelayed({ showDiagnostic() }, 1200)
        }

        // Diagnostic: prints the real clipboard state + the AppOps read-clipboard"""

    if old_handler_end in ma_content:
        ma_content = ma_content.replace(old_handler_end, new_handler_end)
        print("[2/3] Added sendClipImageBtn click handler in MainActivity")
    else:
        print("WARNING: Could not find sendClipBtn handler end-anchor")

    with open(ma_path, "w", encoding="utf-8") as f:
        f.write(ma_content)

# =====================================================================
# PART 2: Patch activity_main.xml
# =====================================================================
xml_path = "app-android/app/src/main/res/layout/activity_main.xml"
if not os.path.isfile(xml_path):
    print("ERROR: activity_main.xml not found")
    sys.exit(1)

with open(xml_path, "r", encoding="utf-8-sig") as f:
    xml_content = f.read()

if "sendClipImageBtn" in xml_content:
    print("Layout already has image button - skipping.")
else:
    # Insert the new button right after the sendClipBtn button
    old_xml = """        <Button
            android:id="@+id/sendClipBtn"
            android:layout_width="match_parent"
            android:layout_height="wrap_content"
            android:text="Send clipboard now"
            android:layout_marginBottom="4dp" />"""

    new_xml = old_xml + """
        <Button
            android:id="@+id/sendClipImageBtn"
            android:layout_width="match_parent"
            android:layout_height="wrap_content"
            android:text="Send clipboard image"
            android:layout_marginBottom="4dp" />"""

    if old_xml in xml_content:
        xml_content = xml_content.replace(old_xml, new_xml)
        with open(xml_path, "w", encoding="utf-8") as f:
            f.write(xml_content)
        print("[3/3] Added Send clipboard image button to layout")
    else:
        print("WARNING: Could not find sendClipBtn in layout XML")
        print("Manual fix: add a Button with id sendClipImageBtn after sendClipBtn")

print("")
print("Done. Rebuild: cd app-android && .\\build-apk.ps1")
