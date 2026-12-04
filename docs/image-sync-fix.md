# Image Sync Fix + Side Panel + Upload — apply guide

## What was broken

1. **Phone → laptop (image):** the phone correctly sent image envelopes
   (`kind:'image'`, PNG bytes encrypted), but the extension's
   `background.js` decrypted everything as UTF-8 text and called
   `writeToSystemClipboard(text)`. Binary PNG bytes decoded as UTF-8 =
   garbage, so the laptop clipboard got mojibake instead of an image.

2. **Laptop → phone (image):** there was no image-send path in the
   extension at all. You could send text but not upload an image.

3. **Android image receive:** `writeImageToClipboard()` was a stub that
   only logged — it never wrote the image to the clipboard.

4. **Side panel:** not implemented. The extension only opened as a popup
   that closed when you switched tabs.

## What this package fixes

| File | Change |
|---|---|
| `chrome-extension/manifest.json` | Full replacement. Adds `sidePanel` permission, `side_panel` key, fixes `host_permissions`, bumps to v0.7.0 |
| `chrome-extension/side_panel.html` | NEW. Iframes `popup.html` — **zero CSS change** to the popup |
| `chrome-extension/offscreen.js` | Full replacement. Adds `write-clipboard-image` handler (ClipboardItem + execCommand fallback) |
| `chrome-extension/image.html` | NEW. Standalone image upload UI (drag-drop or file picker) |
| `chrome-extension/image.js` | NEW. Reads image → canvas downscale → AES-GCM encrypt → sends to background SW |
| `chrome-extension/patch-background-image.ps1` | Patches `background.js`: adds image decrypt branch, `send-image` handler, side panel setup, `onStartup` reconnect |
| `chrome-extension/patch-popup-link.ps1` | Patches `popup.html`: appends two links (📷 Send Image + 📌 Side Panel) before `</body>`. **Does not touch existing CSS** |
| `patch-android-image-receive.ps1` | Patches `ClipboardForegroundService.kt`: replaces stub `writeImageToClipboard()` with real FileProvider implementation |

---

## Apply steps

### 1. Extract + copy

```powershell
cd C:\Users\prakh\crosspaste

$zip = "$env:USERPROFILE\Downloads\crosspaste-image-v16.zip"
$dest = "$env:TEMP\cp-image"
Remove-Item -Recurse -Force $dest -ErrorAction SilentlyContinue
Expand-Archive -Path $zip -DestinationPath $dest -Force
Copy-Item "$dest\*" C:\Users\prakh\crosspaste -Recurse -Force
Remove-Item -Recurse -Force $dest

git status
```

### 2. Patch background.js (image decrypt + send + side panel + onStartup)

```powershell
cd C:\Users\prakh\crosspaste
powershell -ExecutionPolicy Bypass -File chrome-extension\patch-background-image.ps1
```

Expected output:
```
[1/4] Added decryptClipBytes() + writeToSystemClipboardImage()
[2/4] Added image branch in clip-encrypted handler
[3/4] Added send-image handler + side panel + onStartup at end of file
[4/4] Done. Reload the extension in chrome://extensions.
```

### 3. Patch popup.html (add image + side panel links)

```powershell
powershell -ExecutionPolicy Bypass -File chrome-extension\patch-popup-link.ps1
```

Expected output:
```
Added image + side panel links to chrome-extension\popup.html
```

### 4. Patch Android image receive

```powershell
powershell -ExecutionPolicy Bypass -File patch-android-image-receive.ps1
```

Expected output:
```
Replaced writeImageToClipboard() with working FileProvider implementation.
```

### 5. Reload the extension

1. `chrome://extensions`
2. Reload arrow on the CrossPaste card
3. Click **Service worker** → confirm no parse errors in the console

### 6. Build + install the APK

```powershell
cd C:\Users\prakh\crosspaste\app-android
.\build-apk.ps1
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

---

## Test

### A. Phone → laptop (image)

1. On the phone: copy an image (screenshot, or long-press an image in
   Gallery → Copy).
2. On the laptop: open Paint, or any chat (WhatsApp Web, Slack), or an
   `<input type="file">` page → `Ctrl+V`. The image should paste.
3. Check the service worker console:
   `CrossPaste: received image NNNN bytes (ok=true)`

### B. Laptop → phone (image upload)

1. Click the CrossPaste icon → click **📷 Send Image to Phone**.
2. `image.html` opens in a new tab. Drag-drop an image or click to pick.
3. Preview appears. Click **Encrypt & Send**.
4. Status shows `✓ Sent!`.
5. On the phone: open WhatsApp / Keep / any image-aware app → long-press
   in the message box → **Paste**. The image appears.

### C. Side panel (stays open across tabs)

1. Click the CrossPaste icon → click **📌 Dock as Side Panel**.
2. The panel docks to the right of Chrome.
3. Switch tabs — the panel stays open. Switch windows — it stays.
4. The panel shows the exact same UI as the popup (it's an iframe of
   `popup.html`). **No CSS was changed.**

### D. Side panel via icon click

After the patch, clicking the CrossPaste toolbar icon opens the side
panel directly (because of `setPanelBehavior({ openPanelOnActionClick: true })`).
If you prefer the popup, change `true` to `false` in `background.js`.

---

## Commit + push + tag

```powershell
cd C:\Users\prakh\crosspaste
git add -A
git status
git commit -m "feat: image sync (both directions) + side panel + image upload UI

- background.js: image decrypt branch (kind:'image'), send-image handler,
  sidePanel.setPanelBehavior, onStartup reconnect
- offscreen.js: write-clipboard-image (ClipboardItem + execCommand fallback)
- side_panel.html: iframes popup.html (zero CSS change)
- image.html + image.js: standalone image upload + encrypt + downscale
- popup.html: appended image + side panel links (no CSS change)
- manifest.json: sidePanel permission, side_panel key, v0.7.0
- Android: writeImageToClipboard uses FileProvider (was a stub)"
git push origin main

git tag -a v0.7.0 -m "v0.7.0: image sync both directions + side panel + image upload"
git push origin v0.7.0
```
