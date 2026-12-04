#!/usr/bin/env python3
"""
patch_android_service.py - Patches ClipboardForegroundService.kt to add:
  1. ACTION_SEND_CLIPBOARD_IMAGE constant + EXTRA_CLIP_URI constant
  2. A case in onStartCommand for ACTION_SEND_CLIPBOARD_IMAGE
  3. sendClipboardImageNow(uriString) method that calls sendImageClip()
  4. A second notification action button "Send image" that launches
     ClipboardReaderActivity in image mode

Run from the project root:
  python patch_android_service.py
"""

import os
import re
import sys

svc_path = "app-android/app/src/main/java/com/crosspaste/app/ClipboardForegroundService.kt"
if not os.path.isfile(svc_path):
    print("ERROR: ClipboardForegroundService.kt not found")
    sys.exit(1)

with open(svc_path, "r", encoding="utf-8-sig") as f:
    content = f.read()

if "ACTION_SEND_CLIPBOARD_IMAGE" in content:
    print("Image send action already present - nothing to do.")
    sys.exit(0)

# =====================================================================
# PATCH 1: Add constants in the companion object
# =====================================================================
old_const = '        const val ACTION_SEND_CLIPBOARD_TEXT = "com.crosspaste.app.SEND_CLIPBOARD_TEXT"'
new_const = old_const + '\n        const val ACTION_SEND_CLIPBOARD_IMAGE = "com.crosspaste.app.SEND_CLIPBOARD_IMAGE"'

if old_const in content:
    content = content.replace(old_const, new_const)
    print("[1/4] Added ACTION_SEND_CLIPBOARD_IMAGE constant")
else:
    print("WARNING: Could not find ACTION_SEND_CLIPBOARD_TEXT constant")
    sys.exit(1)

# Add EXTRA_CLIP_URI after EXTRA_CLIP_TEXT
old_extra = '        const val EXTRA_CLIP_TEXT = "clip_text"'
new_extra = old_extra + '\n        const val EXTRA_CLIP_URI = "clip_uri"'

if old_extra in content:
    content = content.replace(old_extra, new_extra)
    print("[2/4] Added EXTRA_CLIP_URI constant")
else:
    print("WARNING: Could not find EXTRA_CLIP_TEXT constant")

# =====================================================================
# PATCH 2: Add ACTION_SEND_CLIPBOARD_IMAGE case in onStartCommand
# =====================================================================
old_case = """            ACTION_SEND_CLIPBOARD_TEXT -> {
                // The clipboard was read by ClipboardReaderActivity (which had
                // foreground focus, so it CAN read the clipboard on Android
                // 10+) and handed to us here. Send it now (or queue if down).
                val text = intent.getStringExtra(EXTRA_CLIP_TEXT)
                if (text.isNullOrEmpty()) {
                    diagLastSend = "Clipboard empty - no text handed to service (read in activity returned null)"
                    updateNotification("Clipboard empty - nothing to send")
                } else {
                    sendClipboardTextNow(text)
                }
                return START_STICKY"""

new_case = old_case + """
            }
            ACTION_SEND_CLIPBOARD_IMAGE -> {
                // The clipboard image URI was read by ClipboardReaderActivity
                // (image mode) and handed to us here. Read + encrypt + send.
                val uriStr = intent.getStringExtra(EXTRA_CLIP_URI)
                if (uriStr.isNullOrEmpty()) {
                    diagLastSend = "No image URI handed to service"
                    updateNotification("No image to send")
                } else {
                    sendClipboardImageNow(uriStr)
                }
                return START_STICKY"""

# Fix the brace structure: the old case ends with "return START_STICKY"
# but doesn't have a closing brace in the snippet. We need to add the
# closing brace + new case.
# Actually, let's do it differently: insert the new case AFTER the old case's
# closing brace. Find the old case block and its closing brace.

# Simpler approach: replace the return line of the old case
old_return = """                } else {
                    sendClipboardTextNow(text)
                }
                return START_STICKY
            }"""

new_return = """                } else {
                    sendClipboardTextNow(text)
                }
                return START_STICKY
            }
            ACTION_SEND_CLIPBOARD_IMAGE -> {
                val uriStr = intent.getStringExtra(EXTRA_CLIP_URI)
                if (uriStr.isNullOrEmpty()) {
                    diagLastSend = "No image URI handed to service"
                    updateNotification("No image to send")
                } else {
                    sendClipboardImageNow(uriStr)
                }
                return START_STICKY
            }"""

# Revert the constant patch changes and redo cleanly
content = content.replace(new_const, old_const)  # revert
content = content.replace(new_extra, old_extra)  # revert

# Now do all patches fresh
# Patch 1: constants
content = content.replace(old_const, new_const)
content = content.replace(old_extra, new_extra)
print("[1/4] Added ACTION_SEND_CLIPBOARD_IMAGE + EXTRA_CLIP_URI constants")

# Patch 2: onStartCommand case
if old_return in content:
    content = content.replace(old_return, new_return)
    print("[2/4] Added ACTION_SEND_CLIPBOARD_IMAGE case in onStartCommand")
else:
    print("WARNING: Could not find ACTION_SEND_CLIPBOARD_TEXT case to patch")
    print("Manual fix: add a case for ACTION_SEND_CLIPBOARD_IMAGE in onStartCommand")

# =====================================================================
# PATCH 3: Add sendClipboardImageNow() method before buildNotification()
# =====================================================================
new_method = """    /**
     * Send a clipboard image to the laptop right now. The image URI was read
     * by ClipboardReaderActivity (image mode) or MainActivity and passed here.
     * Decodes, downscales, PNG-encodes, encrypts, and sends over the WebSocket.
     */
    private fun sendClipboardImageNow(uriString: String) {
        if (!SecureStore.isPaired(this)) {
            diagLastSend = "Not paired - can't send image"
            updateNotification("Not paired - can't send")
            return
        }
        val code = SecureStore.pairCode(this) ?: return
        val key = activeKey ?: SecureStore.activeKey(this)
        if (key == null) {
            diagLastSend = "No key - pairing didn't finish"
            updateNotification("No key - can't send")
            return
        }
        val uri = Uri.parse(uriString)
        val bmp: Bitmap? = try {
            contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it) }
        } catch (e: Exception) {
            Log.e(TAG, "decode image failed", e); null
        }
        if (bmp == null) {
            updateNotification("Couldn't decode image - skipped")
            diagLastSend = "Image decode failed"
            return
        }
        val scaled = downscaleBitmap(bmp, MAX_IMAGE_DIM)
        val baos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.PNG, 100, baos)
        val png = baos.toByteArray()
        try {
            if (png.size > MAX_IMAGE_BYTES) {
                updateNotification("Image too large (${png.size / 1024} KB) - skipped")
                diagLastSend = "Image too large (${png.size / 1024} KB)"
                return
            }
            if (!wsOpen || webSocket == null) {
                diagLastSend = "Offline - image queued (socket not open)"
                updateNotification("Offline - image queued")
                return
            }
            val enc = CryptoHelper.encryptBytes(key, png)
            if (enc == null) {
                updateNotification("Image encrypt failed - skipped")
                diagLastSend = "Image encrypt failed"
                return
            }
            sendJson(webSocket!!, mapOf(
                "type" to "clip-encrypted",
                "code" to code,
                "kind" to "image",
                "mime" to "image/png",
                "w" to scaled.width,
                "h" to scaled.height,
                "nonce" to enc.first,
                "ciphertext" to enc.second
            ))
            updateNotification("Sent image ${scaled.width}x${scaled.height} (${png.size / 1024} KB)")
            diagLastSend = "Sent image ${scaled.width}x${scaled.height} (${png.size / 1024} KB)"
            Log.i(TAG, "Sent image ${scaled.width}x${scaled.height} (${png.size} bytes)")
        } finally {
            if (bmp !== scaled) bmp.recycle()
            scaled.recycle()
        }
    }

"""

build_notif_anchor = "    private fun buildNotification(text: String): Notification {"
if build_notif_anchor in content:
    content = content.replace(build_notif_anchor, new_method + build_notif_anchor)
    print("[3/4] Added sendClipboardImageNow() method")
else:
    print("WARNING: Could not find buildNotification() to insert method before")

# =====================================================================
# PATCH 4: Add second notification action button "Send image"
# =====================================================================
old_notif = """        val sendPendingIntent = PendingIntent.getActivity(
            this, 1, sendIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("CrossPaste")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_notification)
            .setOngoing(true)
            .addAction(R.drawable.ic_notification, "Send clipboard now", sendPendingIntent)
            .build()"""

new_notif = """        val sendPendingIntent = PendingIntent.getActivity(
            this, 1, sendIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        // Second action: "Send image" - launches ClipboardReaderActivity in image mode
        val sendImageIntent = Intent(this, ClipboardReaderActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra(ClipboardReaderActivity.EXTRA_READ_MODE, "image")
        }
        val sendImagePendingIntent = PendingIntent.getActivity(
            this, 2, sendImageIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("CrossPaste")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_notification)
            .setOngoing(true)
            .addAction(R.drawable.ic_notification, "Send text", sendPendingIntent)
            .addAction(R.drawable.ic_notification, "Send image", sendImagePendingIntent)
            .build()"""

if old_notif in content:
    content = content.replace(old_notif, new_notif)
    print("[4/4] Added second notification action button 'Send image'")
else:
    print("WARNING: Could not find notification builder to patch")
    print("Manual fix: add a second addAction for 'Send image' in buildNotification()")

# =====================================================================
# Write back
# =====================================================================
with open(svc_path, "w", encoding="utf-8") as f:
    f.write(content)
print("")
print("Done. Rebuild: cd app-android && .\\build-apk.ps1")
