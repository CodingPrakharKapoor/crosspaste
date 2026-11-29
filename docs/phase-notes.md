# Phase notes

## Phase 1 — POC (Chrome extension + Expo Go)

**Goal:** prove the basic flow works end-to-end.

**Architecture:**
- Chrome extension captures selected text on right-click
- Mock relay (Node.js + `ws`) just echoes messages to all WebSocket clients
- Expo Go app on phone connects to relay, writes incoming text to clipboard

**What it proved:** The trick works. Text selected on laptop appears on phone's clipboard.

**Wall hit:** Expo Go is just a regular foreground app. Android kills its WebSocket when it's backgrounded. Paste only worked while Expo Go was open.

**Files:** `phase1/` (frozen)

---

## Phase 2A — Native Kotlin APK with foreground service

**Goal:** solve the backgrounding wall.

**Architecture:**
- Replaced Expo Go with a real installed APK
- Added a foreground service (`ClipboardForegroundService`) that holds the WebSocket open
- Persistent notification ("CrossPaste — Connected") keeps Android from killing the service
- Auto-reconnect every 2 seconds on disconnect

**What it proved:** Paste works while switching apps, locking the phone, or using other apps.

**Walls remaining:**
- Same Wi-Fi only (no mobile data support)
- Relay sees plaintext (no encryption)
- Manual IP entry every time
- Relay must be started manually

**Files:** `phase2a/` (frozen)

---

## Phase 2B — FCM push + cloud relay + stability

**Goal:** make it usable daily, from anywhere, without manual setup.

### Step 2B.1 — FCM push integration

**Architecture changes:**
- Phone registers its FCM token with the relay on WebSocket connect
- Relay stores tokens in memory
- When Chrome extension sends clipboard text:
  - Relay broadcasts via WebSocket to connected phones (instant)
  - Relay pushes via FCM to all registered tokens (works on mobile data)
- New `CrossPasteFirebaseMessagingService` on phone receives FCM push, writes to clipboard

**What this proved:** Paste works on mobile data, not just same Wi-Fi — but only if the phone already registered its FCM token with the relay (which still required being on the same network initially).

**Files:** `app-android/`, `chrome-extension/`, `relay/`, `docs/` (live at repo root)

### Step 2B.1.5 — Cloud relay deploy

**Architecture changes:**
- Relay runs on Render (free tier) instead of on the laptop
- Relay listens on `process.env.PORT`, uses HTTP server + WebSocket.Server
- Firebase credentials read from `FIREBASE_SERVICE_ACCOUNT` env var (no secret file in git)
- `/health` endpoint for Render health checks
- Android app accepts full `wss://...` URLs (not just IPs) — backward compatible with bare IPs
- Chrome extension popup updated to suggest cloud URLs

**What this proved:** Cross-network clipboard sync. A phone in another city can connect to the cloud relay, register its FCM token, and receive pastes from your laptop anywhere in the world.

**Walls hit in practice:**
- Render free tier sleeps the service after 15 min of inactivity (cold-start ~30 s)
- A reconnect storm appeared in logs: 2–3 "New connection" entries per second from a single phone
- The Chrome MV3 service worker kept getting evicted, killing its WebSocket, triggering reconnects

**Mitigation:** External `cron-job.org` heartbeat every 10 min prevents Render sleep. (Does not fix the reconnect storm — see Step 2B.2.)

**Files changed:**
- `relay/server.js` — uses `process.env.PORT`, HTTP server wraps WebSocket, env-var credentials
- `relay/package.json` — added `engines.node`
- `relay/render.yaml` — Render blueprint
- `relay/README.md` — local + cloud deploy instructions
- `app-android/app/src/main/java/com/crosspaste/app/MainActivity.kt` — accepts full URLs, has `normalizeRelayUrl()` helper
- `app-android/app/src/main/java/com/crosspaste/app/ClipboardForegroundService.kt` — uses full URL instead of host
- `app-android/app/src/main/res/layout/activity_main.xml` — updated hint to mention cloud URL
- `chrome-extension/popup.html` — updated hint
- `chrome-extension/README.md` — updated
- `docs/cloud-deploy.md` — full Render walkthrough
- `docs/phase-notes.md` — this file

### Step 2B.2 — Stability + UX polish (this step)

**Root cause of the reconnect storm:**

1. **Android:** Both `onClosed` AND `onFailure` can fire for the same disconnect. The old `scheduleReconnect()` spawned a fresh `Thread{}` on each call, so one disconnect → 2 threads → 2 reconnects → 2 more disconnects → 4 threads → exponential explosion. Compounded by `connectWebSocket()` calling `webSocket?.cancel()`, which fires `onClosed` on the old socket and schedules yet another reconnect.

2. **Chrome extension (MV3):** Chrome evicts Manifest V3 service workers after ~30 sec of inactivity. A held-open idle WebSocket does not count as activity, so Chrome killed the worker → the socket died → the next popup open or context-menu click woke the worker → a new socket opened → died again → loop.

3. **Relay:** No rate limiting, so a buggy client could hammer the connection handler and flood the logs.

**Fixes:**

- **Android `ClipboardForegroundService.kt`:**
  - Replaced `Thread{}` with a single `Handler`-based `reconnectRunnable`. `removeCallbacks` is called before every `postDelayed`, so there is never more than one pending reconnect.
  - Added `isConnecting` flag — `connectWebSocket()` returns early if a connect is already in flight.
  - Exponential backoff: 2 s → 4 s → 8 s → 16 s → 30 s (capped). Reset to 2 s on a successful `onOpen`.
  - Periodic HTTP HEAD to `/health` every 5 min, async via `OkHttpClient.newCall().enqueue()`. Render's free tier sleeps services after 15 min of HTTP inactivity; WebSocket ping frames don't always count, so this is the reliable keep-alive. (The external `cron-job.org` heartbeat is the backup for when the phone itself is off.)

- **Chrome extension `background.js`:**
  - `chrome.alarms.create('crosspaste-keepalive', { periodInMinutes: 0.5 })` — 30-sec alarm pokes the service worker back to life. The `onAlarm` listener checks if we should be connected and aren't, and reconnects if so.
  - `shouldConnect` flag — user can fully stop the connection from the popup (new "Stop connection" button). Persisted to `chrome.storage.local` so it survives Chrome restarts.
  - `isConnecting` flag — prevents concurrent `connectRelay()` calls.
  - Same exponential backoff as Android.
  - New popup messages: `send-text`, `stop-connection`, `start-connection`.

- **Chrome extension popup (`popup.html` + `popup.js`):**
  - Free-text `<textarea>` + "Send text" button — send anything, not just webpage selections. Ctrl+Enter also sends.
  - "Stop connection" / "Start connection" toggle button (red ↔ green) — fully disconnects from the relay.
  - "Show QR code" button — renders the relay URL as a 240×240 QR via `api.qrserver.com` (no key, no CC). Phone camera scans it, user copies URL, pastes into CrossPaste on the phone.
  - Status line now reflects the new states: "Connected", "Connecting", "Disconnected — stopped by you", "Not connected — retrying in N s".

- **Relay `server.js` (v0.3.2):**
  - Per-IP rate limit: max 5 new WebSocket connections per 10 sec per IP, then a 30-sec cooldown. The client gets a `1008 policy violation` close and (with backoff) waits before retrying.
  - `getActiveConnectionCount()` — counts currently-open WebSocket clients. Surfaced in `/health` as `activeConnections`, separate from `registeredPhones` (FCM tokens).
  - Phone registration deduped — re-registrations of an already-known FCM token no longer spam the log.
  - `register-ack` sent back to the phone so future re-registration logic can be added cleanly.

**What this proves:** The reconnect storm is gone (one connection per phone, held open for hours), the extension stays connected across Chrome restarts, and the user can fully disconnect from the relay from the popup.

**Follow-up storm fix (shipped after initial 2B.2):** The first 2B.2 build still stormed at a flat 2-second cadence with the active-connection count climbing to 12. Two bugs:
- Backoff reset on every `onOpen`. The relay closes rate-limited sockets with `1008` *after* the handshake, so `onOpen` fired for doomed connections and pinned backoff at 2 s forever. Fixed: backoff now resets only after a connection survives 10 s (`STABLE_RESET_MS`), so rate-limited sockets (which close in ms) never reset it and reconnects escalate 2→4→8→16→30 s.
- `isConnecting` clobbered by a race. `webSocket?.cancel()` fires the old socket's `onClosed`/`onFailure` asynchronously on OkHttp's dispatcher, which set `isConnecting = false` mid-connect and let overlapping connects stack up (the 12-socket leak). Fixed: every callback checks `ws !== webSocket` and returns if stale; `connectWebSocket` nulls `webSocket` *before* cancelling the old socket so its late callbacks no-op.

Also v0.3.3: the relay now logs and rate-limits by the real client IP (`x-forwarded-for`) instead of `req.socket.remoteAddress` (`::1` on Render), so each client gets its own rate-limit bucket and the logs show who is actually reconnecting.

**Files changed:**
- `relay/server.js` — rate limit + activeConnections + register dedup + register-ack (v0.3.2); real client IP via x-forwarded-for (v0.3.3)
- `relay/package.json` — version 0.3.3
- `app-android/app/src/main/java/com/crosspaste/app/ClipboardForegroundService.kt` — single Handler reconnect + isConnecting + staleness guard + backoff (reset after 10 s stable) + 5-min HTTP keepalive
- `app-android/app/build.gradle` — versionCode 5 / versionName 0.4.1
- `chrome-extension/manifest.json` — alarms permission, version 0.4.0
- `chrome-extension/background.js` — chrome.alarms keepalive + flags + backoff + new messages + toolbar badge (green check / amber arrow / red X)
- `chrome-extension/popup.html` — textarea + stop/start toggle + QR button
- `chrome-extension/popup.js` — wires up new UI
- `docs/step2-apply.md` — apply guide
- `docs/phase-notes.md` — this file

### Step 2B.3 — Pairing + end-to-end encryption (this step)

**Goal:** multiple users share the relay without seeing each other's traffic, and the relay cannot read anyone's clipboard.

**Architecture:**

Pairing is a one-time event that establishes a shared AES-256 key between a phone and a computer, routed through the relay by a 6-char room code. The relay handles only opaque base64 blobs — it never sees a key.

```
Chrome extension ──wss──> relay (room A4K9QX) ──wss──> phone
                          relay ──FCM (encrypted blob)──> phone (offline push)
```

**Two pairing paths, same result:**

1. **QR scan** — the extension generates a 32-byte symmetric AES key and embeds it (plus the code) in a `crosspaste://pair?code=XXXX&key=<b64>` QR. The phone scans it → has the key immediately, no relay round-trip for the key. Camera is the secure channel.

2. **Type the code** — the phone only has the 6-char code. Both sides do ECDH on P-256: the phone sends its public key (SPKI) via `pair-register`; the extension derives the shared secret and replies with its public key via `pair-handshake`; both arrive at the same 32-byte key. The relay forwards only public keys (which it can't use). A 4-hex-char fingerprint is shown on the phone for visual MITM verification.

**Crypto (cross-platform parity verified):**
- Symmetric: AES-256-GCM, 12-byte nonce, 128-bit tag appended to ciphertext. Extension uses Web Crypto (`crypto.subtle`); Android uses `javax.crypto` (`Cipher AES/GCM/NoPadding`). Both produce the identical `ciphertext || tag` layout, verified by a round-trip test (`scripts/crypto-parity-check.js`).
- Key agreement: ECDH on P-256 (secp256r1). Public keys as X.509 SPKI, private as PKCS8 — the formats Web Crypto's `exportKey` and Java's `.encoded` both produce, so keys round-trip between platforms.
- The 32-byte raw ECDH shared secret is used directly as the AES key (a stricter design would HKDF it; deferred).

**Persistence:**
- Extension: `chrome.storage.local` holds `{paired, pairCode, activeKeyB64}` + pairing-in-progress state (incl. the ECDH private key as PKCS8) so a service-worker eviction mid-handshake can resume rather than drop.
- Android: `EncryptedSharedPreferences` (Android Keystore-backed) holds the pair code + active key. The FCM service can decrypt offline pushes even when the foreground service isn't running, because the key is on disk (encrypted at rest).

**Relay v0.4.0 changes:**
- `rooms` (code → Set\<ws\>) for transient membership; `roomPhoneTokens` (code → Set\<fcmToken\>) persists across socket disconnects so encrypted clips can be FCM-pushed to offline phones.
- `pair-register` joins a room + notifies existing members (`pair-peer-joined`, forwarding `pubKey`/`via` for ECDH).
- `pair-handshake` forwarded to other room members (extension → phone ECDH reply).
- `clip-encrypted` forwarded verbatim within the room + FCM-pushed to the room's tokens. Relay never decrypts.
- `pair-leave` clears room + tokens (explicit unpair).
- Legacy `{type:'clipboard', text}` still broadcasts to non-paired clients (single-user backward compat) — encrypted rooms ignore plaintext.

**Files changed:**
- `relay/server.js` — v0.4.0, pairing rooms + encrypted routing
- `relay/package.json` — version 0.4.0
- `chrome-extension/background.js` — Web Crypto (P-256 ECDH + AES-GCM), pair flow, encrypted clip send, key persistence + resume
- `chrome-extension/pair.html` + `pair.js` — full-page pairing UI (QR + 6-char code), polls SW for paired status
- `chrome-extension/popup.html` + `popup.js` — Pair/Unpair buttons + pairing status banner
- `chrome-extension/manifest.json` — version 0.5.0
- `chrome-extension/vendor/qrcode.js` — vendored QR generator (davidshimjs, MIT)
- `app-android/app/src/main/java/com/crosspaste/app/CryptoHelper.kt` — new, javax.crypto + java.security ECDH/AES-GCM (parity with Web Crypto)
- `app-android/app/src/main/java/com/crosspaste/app/SecureStore.kt` — new, EncryptedSharedPreferences wrapper
- `app-android/app/src/main/java/com/crosspaste/app/PairingActivity.kt` — new, scan-QR / type-code UI, polls service pairing state
- `app-android/app/src/main/java/com/crosspaste/app/ClipboardForegroundService.kt` — pair actions, ECDH handshake, decrypt-on-receive, room re-join on reconnect
- `app-android/app/src/main/java/com/crosspaste/app/CrossPasteFirebaseMessagingService.kt` — decrypt FCM `clip-encrypted` pushes
- `app-android/app/src/main/java/com/crosspaste/app/MainActivity.kt` — Pair button, persist relay URL, pair-status banner
- `app-android/app/src/main/res/layout/activity_main.xml` + `activity_pairing.xml` — UI
- `app-android/app/src/main/AndroidManifest.xml` — PairingActivity + CAMERA permission
- `app-android/app/build.gradle` — ZXing + security-crypto deps, versionCode 6 / versionName 0.5.0
- `docs/step3-apply.md` — apply guide
- `docs/phase-notes.md` — this file
- `scripts/crypto-parity-check.js` — extension↔Android crypto format verification

**Walls remaining:**
- Phone→computer direction is still plaintext-only (the phone doesn't encrypt outgoing clips yet — only the extension does). Adding phone-side encrypt is a small follow-up once the phone has a "send to computer" UI.
- No key rotation / re-pairing flow beyond manual Unpair + pair again.
- EncryptedSharedPreferences falls back to plain prefs if the Keystore is reset (rare; logged loudly).

### Step 2B.4 — Phone→computer clipboard sync (planned)

Currently clips flow one way (computer → phone). Add the reverse: the phone detects clipboard changes and sends encrypted clips to the computer. Reuses the 2B.3 key + room routing — the phone just needs an encrypt path (the symmetric counterpart of the existing decrypt path) and a clipboard-change listener (`ClipboardManager.OnPrimaryClipChangedListener`).

### Step 2B.5 — Auto-start on boot (planned)

- Android: `BOOT_COMPLETED` receiver starts the foreground service
- Windows: relay runs as a scheduled task / NSSM service (only relevant if going back to laptop-hosted relay)
- URL + shouldConnect persisted in SharedPreferences (no manual entry on relaunch)
