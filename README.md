# CrossPaste

Copy on Windows laptop → paste on Android phone, in any app, from anywhere.

## Repository structure

Starting Phase 2B, the live code lives at the **root level** (not in phase-named folders). Earlier phases are kept frozen for history.

```
crosspaste/
├── README.md                ← you are here
├── .gitignore
├── app-android/             ← live Android app (Phase 2B onwards)
├── chrome-extension/        ← live Chrome extension (Phase 2B onwards)
├── relay/                   ← live Node.js relay (Phase 2B onwards)
├── docs/
│   ├── phase-notes.md       ← brief notes per phase
│   ├── firebase-setup.md    ← one-time Firebase project setup
│   ├── cloud-deploy.md      ← Render deployment walkthrough
│   └── step2-apply.md       ← Phase 2B Step 2 apply guide
├── phase1/                  ← frozen snapshot (Phase 1 POC)
└── phase2a/                 ← frozen snapshot (Phase 2A native APK)
```

## Current status — Phase 2B Step 2 (stability + UX polish)

| Feature | Status |
|---|---|
| Foreground service keeps WebSocket alive in background | ✅ Phase 2A |
| FCM push delivery (works on mobile data) | ✅ Phase 2B Step 1 |
| Cloud relay on Render (works from anywhere) | ✅ Phase 2B Step 1.5 |
| **Reconnect storm fix + exponential backoff** | ✅ **Phase 2B Step 2** |
| **chrome.alarms keepalive (extension stays connected across Chrome restarts)** | ✅ **Phase 2B Step 2** |
| **Free-text box in popup (send anything, not just selections)** | ✅ **Phase 2B Step 2** |
| **Stop / Start connection button** | ✅ **Phase 2B Step 2** |
| **QR code for relay URL** | ✅ **Phase 2B Step 2** |
| **Per-IP rate limiting on relay + activeConnections in /health** | ✅ **Phase 2B Step 2** |
| End-to-end encryption (libsodium) | ⏳ Phase 2B Step 3 |
| Multi-user + pairing codes | ⏳ Phase 2B Step 4 |
| Auto-start on phone boot + Windows boot | ⏳ Phase 2B Step 5 |

## Quick start

### One-time setup (do these once)

1. **Firebase project** — see [docs/firebase-setup.md](docs/firebase-setup.md) (~10 min)
2. **Cloud relay on Render** — see [docs/cloud-deploy.md](docs/cloud-deploy.md) (~15 min)
3. **Build the Android APK** — `cd app-android && .\build-apk.ps1`
4. **Install APK on your phone** — allow "unknown apps"
5. **Load the Chrome extension** — `chrome://extensions` → Load unpacked → select `chrome-extension/`

### Daily workflow (after setup)

1. Open CrossPaste on your phone
2. Enter your Render URL: `wss://crosspaste-relay-xxxx.onrender.com`
3. Tap **Start**
4. On your laptop, select text → right-click → "Send selection to phone"
   — or click the CrossPaste icon and type/paste text into the popup's free-text box
5. Paste in any app on your phone — works on Wi-Fi, mobile data, or anywhere in the world

### When you don't want the extension connected

Click the CrossPaste icon → **Stop connection**. The extension fully disconnects from the relay. The state persists across popup closes and Chrome restarts. Click **Start connection** to resume.

## Applying Phase 2B Step 2

See [docs/step2-apply.md](docs/step2-apply.md) for the apply order (relay first, then extension, then Android), the file-by-file change list, and the test plan.

## Phases (history)

- **Phase 1** (`phase1/`) — Chrome extension + Expo Go app. Proved the basic flow but disconnected when Expo Go was backgrounded.
- **Phase 2A** (`phase2a/`) — Native Kotlin APK with foreground service. Solved the backgrounding problem. Same Wi-Fi only.
- **Phase 2B** — FCM push + cloud relay on Render + stability + (planned) encryption + multi-user + auto-start. Live code at root.

See [docs/phase-notes.md](docs/phase-notes.md) for what each phase proved and what's next.
