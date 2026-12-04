# CrossPaste
Copy on Windows laptop → paste on Android phone, in any app, from anywhere. Bidirectional, end-to-end encrypted, auto-starts on boot.

## Repository structure
Starting Phase 2B, the live code lives at the **root level** (not in phase-named folders). Earlier phases are kept frozen for history.

```
crosspaste/
├── README.md                ← you are here
├── .gitignore
├── app-android/             ← live Android app
├── chrome-extension/        ← live Chrome extension
├── relay/                   ← live Node.js relay (Render)
├── scripts/                 ← Windows startup install/uninstall
├── docs/
│   ├── phase-notes.md
│   ├── firebase-setup.md
│   ├── cloud-deploy.md
│   ├── step2-apply.md
│   ├── autostart-apply.md
│   ├── phone-laptop-fix.md
│   └── chrome-web-store-publishing.md
├── phase1/                  ← frozen snapshot (Phase 1 POC)
└── phase2a/                 ← frozen snapshot (Phase 2A native APK)
```

## Current status — Phase 2B Step 5 (auto-start + resilience)

| Feature | Status | Phase |
|---|---|---|
| Foreground service keeps WebSocket alive in background | ✅ | Phase 2A |
| FCM push delivery (works on mobile data) | ✅ | Phase 2B Step 1 |
| Cloud relay on Render (works from anywhere) | ✅ | Phase 2B Step 1.5 |
| Reconnect storm fix + exponential backoff | ✅ | Phase 2B Step 2 |
| chrome.alarms keepalive (extension stays connected across Chrome restarts) | ✅ | Phase 2B Step 2 |
| Free-text box in popup (send anything, not just selections) | ✅ | Phase 2B Step 2 |
| Stop / Start connection button | ✅ | Phase 2B Step 2 |
| QR code for relay URL | ✅ | Phase 2B Step 2 |
| Per-IP rate limiting on relay + activeConnections in /health | ✅ | Phase 2B Step 2 |
| End-to-end encryption (AES-GCM 256-bit via device pairing) | ✅ | Phase 2B Step 3 |
| Image clipboard sync (laptop → phone, phone → laptop) | ✅ | Phase 2B Step 3.5 |
| FileProvider for inbound image clipboard on Android | ✅ | Phase 2B Step 3.5 |
| Auto-start on phone boot (BootReceiver) | ✅ | Phase 2B Step 5 |
| Auto-start on Windows boot (Chrome startup shortcut + onStartup) | ✅ | Phase 2B Step 5 |
| WorkManager heartbeat (restarts foreground service if OS kills it) | ✅ | Phase 2B Step 5 |
| Multi-user + pairing codes | ❌ | Not needed (single-user design) |

### What "auto-start + resilience" means in practice

- **Laptop:** the Windows startup shortcut launches Chrome at login; the extension's `chrome.runtime.onStartup` listener reconnects the WebSocket immediately. Set the relay URL + pair once → it reconnects on every boot.
- **Phone:** `BootReceiver` starts the foreground service on `BOOT_COMPLETED`; `HeartbeatWorker` (WorkManager, 15-min periodic) restarts the service if the OS killed it. On stock Android this is fully automatic. On aggressive OEMs (OPPO/ColorOS, Xiaomi/MIUI, Huawei/EMUI) you must also exempt the app from battery optimization — see `docs/phone-laptop-fix.md`.

## Architecture

```
┌──────────────┐      WSS (AES-GCM encrypted)      ┌──────────────┐
│  Chrome      │◄──────────────────────────────────►│  Android     │
│  extension   │           │  Render relay  │        │  app         │
│  (MV3 SW)    │           │  (Node + ws)   │        │  (FG service)│
└──────────────┘           └────────────────┘        └──────────────┘
      │                                                      │
      │ chrome.storage.local                                │ SharedPreferences
      │   relayUrl, room, sharedKey                         │   room, sharedKey, fcmToken
      │                                                      │
      ▼                                                      ▼
  onStartup reconnect                              BootReceiver → startForegroundService
  + chrome.alarms keepalive                        + HeartbeatWorker (15-min periodic)
```

## Quick start

1. **Relay** — deploy `relay/` to Render (see `docs/cloud-deploy.md`).
2. **Extension** — load `chrome-extension/` unpacked in `chrome://extensions`, enter the relay URL.
3. **Android** — build the APK (`cd app-android && .\build-apk.ps1`), install, pair with the 6-char code.
4. **Auto-start** — run `scripts/install-windows-startup.ps1` on the laptop; pair the phone once so `BootReceiver` has a key to act on.

See `docs/autostart-apply.md` for the full walkthrough.
