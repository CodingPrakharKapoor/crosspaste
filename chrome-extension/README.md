# CrossPaste Chrome extension

Right-click any selected text on a webpage → "Send selection to phone". Or type/paste anything into the popup and click **Send text**.

The extension connects to the relay via WebSocket (local or cloud) and forwards text to the relay. The relay then pushes it to the phone via WebSocket (instant) or FCM (push for offline phones).

## What's new in Phase 2B Step 2 (v0.4.0)

- **Free-text box** — type or paste anything in the popup and send it directly, no need to right-click a webpage selection. Ctrl+Enter also sends.
- **Stop connection button** — fully disconnects the extension from the relay. The state persists across popup closes and Chrome restarts. Click "Start connection" to resume.
- **QR code** — "Show QR code" renders the relay URL as a 240×240 scannable QR. Scan with your phone camera, copy the URL, paste into CrossPaste on the phone.
- **chrome.alarms keepalive** — a 30-sec alarm pokes the MV3 service worker back to life so the WebSocket stays open across Chrome's idle-eviction. This was the root cause of the reconnect storm.
- **Exponential backoff** — 2 s → 4 s → 8 s → 16 s → 30 s (capped), reset on successful open. Combined with the relay's new per-IP rate limit, this stops the log flooding we saw.
- **Better status** — the popup now distinguishes "Connected", "Connecting", "Disconnected — stopped by you", and "Not connected — retrying in N s".

## Install (one-time)

1. Open `chrome://extensions` in Chrome or Edge
2. Toggle **Developer mode** ON (top-right)
3. Click **Load unpacked**
4. Select this folder (`C:\Users\prakh\crosspaste\chrome-extension`)
5. The CrossPaste icon appears in your toolbar

## Configure

1. Click the CrossPaste icon in your toolbar
2. Enter the relay URL:
   - **Cloud (recommended):** `wss://crosspaste-relay-xxxx.onrender.com` (your Render URL)
   - **Local (same Wi-Fi only):** `ws://LAPTOP-IP:8080` (the IP printed by the relay on startup)
3. Click **Save & Connect**
4. Status should show: **✓ Connected to ...**

## Use

### Send a webpage selection
1. Select any text on any webpage
2. Right-click → "Send selection to phone"
3. The text appears on your phone's clipboard

### Send arbitrary text
1. Click the CrossPaste icon
2. Type or paste into the textarea
3. Click **Send text** (or press Ctrl+Enter)
4. The text appears on your phone's clipboard

### Stop the connection
1. Click the CrossPaste icon
2. Click **Stop connection** (red)
3. Status shows "Disconnected — connection stopped by you"
4. The extension no longer talks to the relay. Click **Start connection** (green) to resume.

### Pair a new phone via QR
1. Click the CrossPaste icon
2. Click **Show QR code**
3. Point your phone's camera at the QR
4. Copy the URL the camera app offers
5. Paste it into CrossPaste's URL field on the phone
6. Tap Start on the phone

## Works whether the phone is on Wi-Fi, mobile data, or in another city

The relay tries WebSocket delivery first (instant, ~50 ms). If no phone is currently connected over WebSocket, it falls back to FCM push (1–2 s, works on mobile data anywhere in the world).

## Troubleshooting

- **Status stuck on "Not connected — retrying in N s"**: the relay URL is wrong, or Render is cold-starting. Wait 30 s and check `/health`.
- **"Stop connection" doesn't actually stop**: reload the extension at `chrome://extensions`. The state is saved to `chrome.storage.local` so it persists across reloads.
- **QR code doesn't load**: the popup can't reach `api.qrserver.com`. Check your laptop's internet. The URL field is the primary input; the QR is a convenience.

## Encryption (Phase 2B Step 3, planned)

Currently the relay sees plaintext (it's your own laptop running your own relay, so that's fine for personal use). Phase 2B.3 will add libsodium encryption so the relay is just a dumb pipe — necessary before multi-user support.
