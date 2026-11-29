# Phase 2B Step 3 — apply guide

Pairing + end-to-end encryption, **plus bidirectional clipboard sync**. After this step, your phone and computer share a 6-char pairing code and an AES-256 key; clips travel as opaque ciphertext through the relay, which can't read them. Multiple users can share the relay without seeing each other's traffic. Copying on either device mirrors to the other within a second, and multi-line text (code with indentation) is preserved end-to-end.

> Prerequisite: Step 2B.2 is applied (relay v0.3.3, extension 0.4.0+, Android 0.4.1). The storm must already be fixed — this step builds on the stable reconnect logic.

## What changed

| Component | Version | Key change |
|---|---|---|
| Relay | 0.4.0 → **0.4.1** | Bidirectional routing: tracks whether each socket is a phone or the extension; FCM-pushes only when the *extension* sends (so a phone never gets its own clip echoed back); buffers the last encrypted clip per room and replays it to a reconnecting extension (MV3 service-worker eviction no longer drops the most recent phone clip) |
| Extension | 0.5.0 → **0.5.1** | **Receives** phone-originated clips: `decryptClip` + an offscreen document that writes the OS clipboard (`navigator.clipboard.writeText`, preserves newlines); right-click now reads `window.getSelection().toString()` so multi-line code keeps its `\n` |
| Android | 0.5.0 → **0.5.1** | **Sends** outgoing clipboard: a `ClipboardManager` listener encrypts each copy and pushes `clip-encrypted` to the relay; echo-suppression flag + dedupe so an incoming clip doesn't bounce straight back; `CryptoHelper.encrypt` mirrors the extension's `encryptClip` byte-for-byte |
| New files | — | `chrome-extension/offscreen.html`, `offscreen.js` (clipboard writer for the MV3 service worker) |

## Apply (Windows PowerShell)

Assuming repo at `C:\Users\prakh\crosspaste`, zip extracted to `C:\Users\prakh\Downloads\crosspaste-phase2b-step3\`.

```powershell
cd C:\Users\prakh\Downloads
Expand-Archive crosspaste-phase2b-step3.zip -DestinationPath .

cd C:\Users\prakh\crosspaste

# --- Relay ---
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\relay\server.js    relay\server.js -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\relay\package.json relay\package.json -Force

# --- Extension (whole folder, to pick up new pair.html/pair.js/vendor/offscreen) ---
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\background.js   chrome-extension\background.js -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\pair.html        chrome-extension\pair.html -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\pair.js          chrome-extension\pair.js -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\popup.html       chrome-extension\popup.html -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\popup.js         chrome-extension\popup.js -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\manifest.json    chrome-extension\manifest.json -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\offscreen.html   chrome-extension\offscreen.html -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\offscreen.js     chrome-extension\offscreen.js -Force
New-Item -ItemType Directory -Force chrome-extension\vendor | Out-Null
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\chrome-extension\vendor\qrcode.js chrome-extension\vendor\qrcode.js -Force

# --- Android ---
$kt = "app-android\app\src\main\java\com\crosspaste\app"
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\$kt\ClipboardForegroundService.kt $kt\ClipboardForegroundService.kt -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\$kt\CrossPasteFirebaseMessagingService.kt $kt\CrossPasteFirebaseMessagingService.kt -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\$kt\MainActivity.kt $kt\MainActivity.kt -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\$kt\CryptoHelper.kt   $kt\CryptoHelper.kt   -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\$kt\SecureStore.kt    $kt\SecureStore.kt    -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\$kt\PairingActivity.kt $kt\PairingActivity.kt -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\app-android\app\src\main\res\layout\activity_main.xml   app-android\app\src\main\res\layout\activity_main.xml -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\app-android\app\src\main\res\layout\activity_pairing.xml app-android\app\src\main\res\layout\activity_pairing.xml -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\app-android\app\src\main\AndroidManifest.xml app-android\app\src\main\AndroidManifest.xml -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\app-android\app\build.gradle app-android\app\build.gradle -Force

# --- Docs ---
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\docs\phase-notes.md docs\phase-notes.md -Force
Copy-Item C:\Users\prakh\Downloads\crosspaste-phase2b-step3\docs\step3-apply.md docs\step3-apply.md -Force

# --- Commit + push ---
git add relay/server.js relay/package.json chrome-extension app-android docs
git commit -m "Phase 2B.3: bidirectional encrypted clipboard (relay v0.4.1, ext 0.5.1, android 0.5.1)"
git push origin main
```

## Deploy / build / install

### Relay (Render auto-deploys on push)
```powershell
# Wait ~60s, then verify:
curl https://crosspaste-relay.onrender.com/health
# Expect "version":"0.4.1" and "activeRooms":0 (until you pair)
```

### Extension
1. `chrome://extensions` → CrossPaste → **reload** ↻
2. Click the toolbar icon → popup now has a **Pair device** section.
3. The toolbar badge: green ✓ (paired+connected), amber ↻ (not paired/connecting), red ✕ (stopped).

### Android
```powershell
cd C:\Users\prakh\crosspaste\app-android
.\build-apk.ps1
adb uninstall com.crosspaste.app
adb install app\build\outputs\apk\debug\app-debug.apk
```
> First build after adding ZXing + security-crypto will download new deps — give Gradle a couple of minutes.

## Pair your devices (one time)

1. **Phone:** open CrossPaste, enter the relay URL (`wss://crosspaste-relay.onrender.com`), tap **Start**.
2. **Computer:** click the CrossPaste toolbar icon → **Pair device**. A new tab opens showing a QR + a 6-char code.
3. **Phone:** tap **Pair device (encrypted sync)** → choose:
   - **Scan QR code** → point the phone at the QR on your computer screen, *or*
   - **Type the code** → enter the 6 chars shown on the computer.
4. Both sides confirm paired within ~1 s. The phone shows a 4-char fingerprint (e.g. `3F7A`) — if you used the type-code path, eyeball that it matches (the extension logs the same fingerprint in its service-worker console).
5. Done. The badge turns green ✓. The code is no longer needed — both devices remember the key.

## Test encryption

1. On the computer, select any text on a webpage → right-click → **Send selection to phone**. Or type into the popup textarea → **Send text**.
2. The phone's clipboard updates within a second.
3. **Verify the relay can't read it:** in Render → Logs you should see `[>] Encrypted clip A4K9QX ct=NNb | WS:1 FCM-ok:0/1 FCM-fail:0` — note it logs only the ciphertext length, never plaintext.
4. **Kill the phone app** (force-stop) and send another clip from the computer. The relay FCM-pushes the encrypted blob; the phone's FCM service decrypts it on arrival and writes to the clipboard even with the app closed.

## Test bidirectional (phone → laptop) + multiline

Once both devices are paired and connected:

1. **Phone → laptop:** copy any text on the phone (long-press → Copy in any app). Within ~1 s it appears on the laptop's clipboard — paste anywhere with Ctrl+V. In Render logs you'll see `[>] Encrypted clip A4K9QX (phone->ext) ct=NNb | WS:1 FCM-ok:0 ...` — note the direction is `phone->ext`, and FCM is skipped (the phone is the sender, so no push back to phones).
2. **Multiline / code indentation:** copy a block of indented code on the phone (or paste one into the popup textarea on the laptop and send). It arrives with every `\n` and leading space intact. The crypto round-trip preserves newlines by construction — verified by `scripts/crypto-parity-check.js` (reverse direction: "indentation kept: true").
3. **No echo loop:** send a clip laptop → phone, then immediately copy something else on the phone. The phone's incoming write does NOT bounce back to the laptop (echo-suppression flag), and re-copying the exact same text is deduped.
4. **Extension was asleep:** close the laptop's browser for ~30 s, copy text on the phone, reopen. The relay replayed the buffered clip on the extension's reconnect ("Catch-up replay" in logs) — you get the last phone clip even though the SW was evicted.

> Known limit: phone → laptop only delivers while the extension is (or recently was) connected. Extensions have no push channel, so if the laptop is fully off when you copy on the phone, that clip is missed (only the most recent one is replayed on reconnect via the catch-up buffer). Laptop → phone has no such limit (FCM reaches an offline phone).

## Unpair

- Extension popup → **Unpair** (clears the stored key; badge returns to amber).
- Or phone: re-pairing overwrites the old key. A full reset = uninstall + reinstall.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Extension pair page shows "Cannot reach background service" | Reload the extension at `chrome://extensions`. The service worker may have been evicted. |
| Phone "Pairing failed: Enter the relay URL and Start first" | You opened PairingActivity before entering the relay URL + Start on the main screen. Go back, enter the URL, tap Start, then pair. |
| Phone scans QR but nothing happens | The QR must start with `crosspaste://pair?`. If you scanned something else, the scan is rejected. Re-scan. |
| `Encrypted clip failed to decrypt (bad tag)` in logs | The phone's stored key doesn't match the extension's (e.g. you re-paired one side but not the other). Unpair both, re-pair. |
| Build fails on `androidx.security:security-crypto` | Ensure `mavenCentral()` is in `settings.gradle` (it is by default in modern AGP). The dep needs `compileSdk 34` (already set). |
| Phone won't pair via code (hangs on "Pairing…") | The extension's service worker may be asleep. Open the pair page on the computer (wakes the SW) and keep that tab visible while typing the code on the phone. |

## Crypto details (for the curious)

| | Extension | Android | Match |
|---|---|---|---|
| Symmetric cipher | AES-256-GCM (Web Crypto) | AES/GCM/NoPadding (javax.crypto) | ✓ |
| Nonce | 12-byte random | 12-byte random | ✓ |
| Tag | 128-bit, appended to ciphertext | 128-bit, appended to ciphertext | ✓ |
| Key agreement | ECDH P-256 (`deriveBits` 256) | ECDH secp256r1 (`KeyAgreement`) | ✓ |
| Public key format | SPKI (`exportKey 'spki'`) | X.509 SPKI (`.encoded`) | ✓ |
| Shared secret | 32 bytes raw → AES key | 32 bytes raw → AES key | ✓ |
| base64 | `btoa`/`atob` (standard) | `Base64.NO_WRAP` (standard) | ✓ |

Verified by `scripts/crypto-parity-check.js` in **both directions**:
- Forward (extension encrypts → Android decrypts): round-trip ✓, tamper rejected ✓, ECDH 32-byte match ✓.
- Reverse (Android-style encrypt → extension decrypts): round-trip ✓, **newlines + indentation preserved** ✓.
