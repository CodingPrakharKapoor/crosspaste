# Phone → Laptop "Offline - queued" fix

## Diagnosis

Your diagnostic output shows:

```
socket open: false
relayUrl: (service not started)
lastSend: Offline - queued 156 chars (socket not open - check URL/Start)
```

**Root cause:** the `ClipboardForegroundService` is **not running** on the
phone. The WebSocket is closed, so nothing can be sent. The read path works
(clipboard is accessible) but the send path is dead because there is no socket.

This is **not a code bug** — the auto-start code (BootReceiver) is correct.
The service was killed by your phone's OS.

Your device: **OPPO CPH2729, Android 16 (SDK 36), ColorOS**. OPPO/ColorOS is
one of the most aggressive OEMs at killing background services. Even with
`BOOT_COMPLETED` + a foreground service + `dataSync` type, ColorOS kills it
within minutes unless the app is explicitly exempted from battery
optimisation.

---

## The fix (one-time, 2 minutes on the phone)

### Step 1 — Allow autostart

1. **Settings** → **Battery** → **More battery settings** (or **App battery
   management**).
2. Find **CrossPaste** in the list.
3. Toggle **Allow auto-start** → **ON**.
4. Toggle **Allow background activity** → **ON**.

### Step 2 — Disable battery optimisation for CrossPaste

1. **Settings** → **Battery** → **CrossPaste** (or **App battery
   optimisation** → find CrossPaste).
2. Select **Don't optimise** (or **No restrictions** / **Allow unrestricted
   battery usage**).

### Step 3 — Lock the app in recent apps

1. Open the recent apps screen (square / three-line navigation button).
2. Find CrossPaste.
3. Tap the **lock icon** (or pull down and tap **Lock**) so it gets a
   padlock badge. This prevents ColorOS from killing it when it cleans up
   recent apps.

### Step 4 — Pin the notification

1. Pull down the notification shade.
2. Find the **"CrossPaste — Clipboard sync active"** notification.
3. Long-press it → **Keep** (or pin it). This prevents the notification
   from being dismissed and keeps the foreground service alive.

### Step 5 — Restart the service now

Open CrossPaste → tap **Start**. The notification should appear and
`socket open: true` on the next diagnostic.

---

## Why the WorkManager heartbeat helps but isn't enough

The new `HeartbeatWorker` (included in this package) runs every 15 minutes
via WorkManager and restarts the foreground service if it was killed. On
stock Android this is sufficient. On **OPPO/ColorOS**, WorkManager periodic
work is also throttled/killed unless Step 1 + Step 2 above are done.

**Bottom line:** the code is correct; the phone's OS is the blocker. Do
the 5 steps above once and the "connect once, auto-connect forever" flow
will work on your OPPO.

---

## How to verify the fix

After the 5 steps + tapping Start:

1. Run the in-app diagnostic again. You should see:
   ```
   socket open: true
   relayUrl: wss://crosspaste-relay.onrender.com/?room=XXXXXX
   ```
2. Copy text on the phone → paste on the laptop. Should arrive within
   1–2 seconds.
3. Reboot the phone. After 30 seconds, the "CrossPaste" notification
   should reappear on its own (BootReceiver fired).
4. If it doesn't reappear after reboot on OPPO, the HeartbeatWorker will
   restart it within 15 minutes — check with:
   ```
   adb logcat -d | findstr HeartbeatWorker
   ```

---

## The "connect once and it works forever" answer

**Yes — after these changes + the OPPO battery exemption, the flow is:**

1. Install the app → pair once (enter relay URL + 6-char code).
2. Install the extension → pair once (enter relay URL + same code).
3. Run `scripts/install-windows-startup.ps1` on the laptop.
4. Do the OPPO battery exemption steps above.

After that:
- **Laptop reboots** → Chrome auto-launches (startup shortcut) → extension
  `onStartup` reconnects to the relay → catches up on the last 60 seconds
  of missed clips via the relay's catch-up buffer.
- **Phone reboots** → BootReceiver starts the foreground service →
  WebSocket reconnects → HeartbeatWorker keeps it alive.

You never have to open either app again.
