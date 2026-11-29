# Phase 2B Step 2 — apply guide

This step fixes the reconnect storm you saw in logs (the 2–3 "New connection" entries per second) and adds the popup features you asked for: a free-text box, a Stop connection button, and a QR code for the relay URL.

## What changed

| Layer | File | Change |
|---|---|---|
| Relay | `relay/server.js` (v0.3.2) | Per-IP rate limit (max 5 conns / 10 s, then 30-s cooldown). Tracks `activeConnections` separately from `registeredPhones`. Logs a phone registration once per new token. |
| Relay | `relay/package.json` | Version bump to 0.3.2. |
| Android | `app-android/app/src/main/java/com/crosspaste/app/ClipboardForegroundService.kt` | Single `Handler`-based reconnect (no more `Thread{}` spawn). `isConnecting` flag prevents concurrent connects. Exponential backoff 2 s → 4 s → 8 s → 16 s → 30 s. HTTP HEAD to `/health` every 5 min (Render keep-alive). |
| Android | `app-android/app/build.gradle` | `versionCode 4`, `versionName "0.4.0"`. |
| Extension | `chrome-extension/manifest.json` (v0.4.0) | Adds `alarms` permission. Bumps version. |
| Extension | `chrome-extension/background.js` | `chrome.alarms` every 30 s keeps the MV3 service worker alive. `shouldConnect` + `isConnecting` flags. Exponential backoff. New messages: `send-text`, `stop-connection`, `start-connection`. |
| Extension | `chrome-extension/popup.html` | Adds free-text `<textarea>`, "Send text" button, "Stop connection" / "Start connection" toggle, "Show QR code" button. |
| Extension | `chrome-extension/popup.js` | Wires up the new UI; status line now reflects `shouldConnect` / `isConnecting` / `backoffMs`. |

No schema changes — the wire protocol is still `{type:"clipboard",text}` and `{type:"register",fcmToken}`. Old clients still work against the new relay.

## Apply order (do the relay first)

### 1. Relay (Render)

The relay is the only thing that needs redeploying to the cloud.

```powershell
# from your crosspaste repo root
git pull              # or copy relay/server.js + relay/package.json into relay/
git add relay/server.js relay/package.json
git commit -m "relay v0.3.2: rate limit + activeConnections in /health"
git push
```

Render auto-deploys on push. Wait ~1 min, then verify the new version:

```powershell
curl https://crosspaste-relay.onrender.com/health
# expect: {"ok":true,"service":"crosspaste-relay","version":"0.3.2",
#          "registeredPhones":N,"activeConnections":N,"uptimeSec":N}
```

`activeConnections` is the new field — it shows how many WebSocket clients are currently connected (separate from `registeredPhones`, which counts FCM tokens we can push to).

### 2. Chrome extension

```powershell
# Copy these over the existing chrome-extension/ folder:
#   chrome-extension/manifest.json
#   chrome-extension/background.js
#   chrome-extension/popup.html
#   chrome-extension/popup.js
```

Then reload:

1. Open `chrome://extensions`
2. Find **CrossPaste**
3. Click the **reload** icon (circular arrow)
4. Click the CrossPaste toolbar icon → popup should now show:
   - "Stop connection" button (red) next to "Save & Connect"
   - A textarea labeled "Send any text to phone"
   - "Send text" + "Show QR code" buttons below it

### 3. Android app

Copy the new `ClipboardForegroundService.kt` over the existing one:

```powershell
# from your crosspaste repo root
Copy-Item crosspaste-phase2b-step2/app-android/app/src/main/java/com/crosspaste/app/ClipboardForegroundService.kt `
          app-android/app/src/main/java/com/crosspaste/app/ClipboardForegroundService.kt -Force
```

The `build.gradle` version bump (`versionCode 4 / versionName "0.4.0"`) is optional — it just stops Android from thinking the "new" APK is older than the one you might have already installed. If you want to apply it:

```powershell
Copy-Item crosspaste-phase2b-step2/app-android/app/build.gradle app-android/app/build.gradle -Force
```

Then rebuild:

```powershell
cd app-android
.\build-apk.ps1
# produces app\build\outputs\apk\debug\app-debug.apk
```

Uninstall the old CrossPaste first (so the FCM token refresh and `shouldConnect` storage default don't carry over from the buggy version):

```powershell
adb uninstall com.crosspaste.app
adb install app\build\outputs\apk\debug\app-debug.apk
```

Or just tap the new APK on the phone to install over the old one.

## What to test

### Test 1 — reconnect storm is gone

After everything is applied and connected:

1. Open Render → your service → **Logs**
2. Watch for 60 seconds with the phone idle
3. Expected: ONE `[+] New connection from <ip>` followed by `[+] Phone registered (total: 1)`, then silence. Maybe one `[+] New connection` per ~5 min if the service worker gets evicted and wakes up.
4. **Before this fix:** 2–3 entries per second. **After:** essentially silent.

If you still see flapping, the phone is probably on a network that's killing idle WebSockets (some captive Wi-Fi does this). The backoff now means each retry waits longer, so it's much less noisy even in that case.

### Test 2 — Stop connection button works

1. Click the CrossPaste toolbar icon
2. Status should show "✓ Connected to ..."
3. Click **Stop connection**
4. Status should switch to "Disconnected — connection stopped by you. Click 'Start connection' to resume."
5. Render logs: should see `[-] Last connection closed (active: 0)` and then nothing — no auto-reconnect attempts.
6. Click **Start connection** → status returns to "✓ Connected" within ~1 s.

The state persists across popup closes and even Chrome restarts (it's saved to `chrome.storage.local`).

### Test 3 — Free-text box works

1. Click the CrossPaste toolbar icon
2. Type or paste something into the textarea (e.g. "test from popup 1")
3. Click **Send text**
4. Status shows "✓ Sent N chars" briefly
5. Paste on the phone — should see the text you typed
6. Bonus: Ctrl+Enter (or Cmd+Enter on Mac) also sends from the textarea.

### Test 4 — QR code works

1. Click the CrossPaste toolbar icon
2. Click **Show QR code**
3. A 240×240 QR should appear, encoding the relay URL
4. Open your phone's camera app, point it at the QR
5. The phone offers to copy the URL → paste it into CrossPaste's URL field on the phone
6. Click **Show QR code** again to hide it.

### Test 5 — /health shows both counters

```powershell
curl https://crosspaste-relay.onrender.com/health
```

- `registeredPhones` — phones whose FCM token the relay knows about (persists even if the phone's WebSocket is currently off)
- `activeConnections` — phones currently connected over WebSocket right now

With the phone app running and connected, both should be ≥ 1. If you stop the phone service, `activeConnections` drops to 0 but `registeredPhones` stays at 1 (so FCM push still works).

### Test 6 — Cross-city still works

After all of the above:

1. Switch phone to mobile data (turn off Wi-Fi)
2. Select text on laptop → right-click → "Send selection to phone"
3. Should arrive within 1–2 seconds via FCM push
4. The phone's WebSocket may be off (mobile data, different network) — that's fine; FCM delivers it.

## If something breaks

- **Popup shows "Not connected — retrying in Ns" forever:** the relay URL is wrong, or Render is asleep. Wait 30 s (the cold-start) and check `/health`.
- **`activeConnections` stays at 0 in /health but the phone says "Connected":** the phone's WebSocket isn't actually reaching the relay. Check the phone's network — captive Wi-Fi portals sometimes block `wss://`.
- **Rate limit triggered in logs:** the relay saw > 5 connections from one IP in 10 s. The client backs off automatically. If this keeps happening, the client is misbehaving — capture `adb logcat | grep CrossPaste` and Relay logs side by side.
- **QR code doesn't load:** the popup can't reach `api.qrserver.com`. Check your laptop's internet. The QR is a nice-to-have; the URL field is the primary input.
