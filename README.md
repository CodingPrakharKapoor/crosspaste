# CrossPaste
Copy on Windows laptop -> paste on Android phone, in any app, from anywhere. Bidirectional, end-to-end encrypted, auto-starts on boot. Text + image sync.

## Repository structure
```
crosspaste/
├── README.md
├── app-android/             # Android app (Kotlin)
├── chrome-extension/        # Chrome extension (MV3)
├── relay/                   # Node.js relay (Render)
├── scripts/                 # Windows startup install/uninstall
├── docs/
│   ├── firebase-setup.md
│   ├── cloud-deploy.md
│   ├── phone-laptop-fix.md
│   ├── chrome-web-store-publishing.md
│   ├── web-store-render-answer.md
│   └── image-sync-fix.md
└── phase1/                  # frozen snapshot (Phase 1 POC)
```

## Current status - v0.8.0

| Feature | Status |
|---|---|
| Foreground service keeps WebSocket alive | Done |
| FCM push delivery (works on mobile data) | Done |
| Cloud relay on Render | Done |
| Reconnect storm fix + exponential backoff | Done |
| chrome.alarms keepalive | Done |
| Free-text box + QR code + Stop/Start button | Done |
| End-to-end encryption (AES-GCM 256-bit) | Done |
| Image clipboard sync (laptop -> phone) | Done |
| Image clipboard sync (phone -> laptop) | Done |
| Send clipboard image button (extension popup) | Done v0.8.0 |
| Send clipboard image button (Android app) | Done v0.8.0 |
| Notification with two buttons (Send text + Send image) | Done v0.8.0 |
| Side panel (stays open across tabs) | Done v0.8.0 |
| Responsive popup (works in side panel + popup) | Done v0.8.0 |
| Auto-start on phone boot (BootReceiver) | Done |
| Auto-start on Windows boot (Chrome startup shortcut) | Done |
| WorkManager heartbeat (restarts killed service) | Done |
| FileProvider for inbound images | Done |
| Upload image file to phone (image.html) | Done |

## Architecture

```
+-------------+     WSS (AES-GCM encrypted)      +-------------+
|  Chrome     |<--------------------------------->|  Android    |
|  extension  |          |  Render relay  |        |  app        |
|  (MV3 SW)   |          |  (Node + ws)   |        |  (FG service)|
+-------------+          +----------------+        +-------------+
      |                                                    |
      | chrome.storage.local                               | SharedPreferences
      |   relayUrl, room, sharedKey                        |   room, sharedKey, fcmToken
      |                                                    |
      v                                                    v
  onStartup reconnect                              BootReceiver -> startForegroundService
  + chrome.alarms keepalive                        + HeartbeatWorker (15-min periodic)
  + Side panel (iframes popup.html)                + Notification: 2 buttons (text + image)
```

## Quick start

1. **Relay**: deploy `relay/` to Render (see `docs/cloud-deploy.md`).
2. **Extension**: load `chrome-extension/` unpacked in `chrome://extensions`. Enter the relay URL. Pair.
3. **Android**: build the APK, install, pair with the 6-char code.
4. **Auto-start**: run `scripts/install-windows-startup.ps1` on the laptop.

## Sending images

### From the extension (laptop -> phone)

Two ways:
- **"Send clipboard image" button** in the popup: reads whatever image is on your clipboard (screenshot, copied image) and sends it.
- **"Upload image file to phone" link** at the bottom of the popup: opens `image.html` where you can drag-drop or pick a file.

### From the phone (phone -> laptop)

Two ways:
- **"Send clipboard image" button** in the app: reads the clipboard image URI and sends it.
- **Notification "Send image" button**: the persistent notification now has two buttons - "Send text" and "Send image". Tap "Send image" to send the clipboard image.

## Build commands

### Build the APK
```powershell
cd C:\Users\prakh\crosspaste\app-android
.\build-apk.ps1
```

### Install on the phone
```powershell
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

### Reload the extension
1. `chrome://extensions`
2. Click the reload arrow on CrossPaste

## Chrome Web Store

See `docs/chrome-web-store-publishing.md` for the full publishing guide ($5 one-time fee).

The Render relay works for all Web Store users - each pair joins a different room (6-char code), and the relay cannot decrypt anything (E2E encrypted). Free tier handles ~100 concurrent connections. See `docs/web-store-render-answer.md` for scaling details.

## Apply patches (Python scripts)

All patches are Python scripts (not PowerShell) to avoid encoding issues.

```powershell
# From the project root:
python chrome-extension\patch_background.py        # image decrypt + send handler
python chrome-extension\patch_popup.py              # side panel + image links
python patch_android.py                             # writeImageToClipboard fix
python patch_android_v2.py                          # (if v1 failed - uses any signature)
python app-android\patch_android_service.py         # notification image button + send method
python app-android\patch_android_mainactivity.py    # in-app image button + layout
```
