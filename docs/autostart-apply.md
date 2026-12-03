# Auto-start on phone boot + Windows boot — apply guide

This package adds two auto-start behaviours to CrossPaste:

1. **Android** — after the phone reboots, `BootReceiver` starts
   `ClipboardForegroundService` automatically (only if the device is already
   paired).
2. **Windows** — a startup shortcut launches Chrome on login; the extension's
   new `onStartup` listener reconnects the WebSocket immediately.

---

## What's in this package

```
crosspaste-autostart-v14/
├── app-android/
│   └── app/src/main/
│       ├── AndroidManifest.xml                                    ← REPLACES existing
│       └── java/com/crosspaste/app/
│           └── BootReceiver.kt                                    ← NEW
├── chrome-extension/
│   └── patch-background-onstartup.ps1                             ← RUN to patch background.js
├── scripts/
│   ├── install-windows-startup.ps1                                ← NEW
│   └── uninstall-windows-startup.ps1                              ← NEW
└── docs/
    └── autostart-apply.md                                         ← you are here
```

> Folder name note: GitHub uses `chrome-extension/`. If your local working
> copy still has the older `extension/` folder name, copy the patch script
> there instead and adjust the `-BgPath` argument.

---

## Apply steps

### 1. Extract + copy into the project

```powershell
cd C:\Users\prakh\crosspaste

$zip = "$env:USERPROFILE\Downloads\crosspaste-autostart-v14.zip"
$dest = "$env:TEMP\cp-autostart"
Remove-Item -Recurse -Force $dest -ErrorAction SilentlyContinue
Expand-Archive -Path $zip -DestinationPath $dest -Force
Copy-Item "$dest\*" C:\Users\prakh\crosspaste -Recurse -Force
Remove-Item -Recurse -Force $dest
```

### 2. Android — verify the new files landed

```powershell
Test-Path app-android\app\src\main\java\com\crosspaste\app\BootReceiver.kt
Get-Content app-android\app\src\main\AndroidManifest.xml | Select-String "RECEIVE_BOOT_COMPLETED|BootReceiver"
```

Both should return matches.

### 3. Extension — patch background.js

```powershell
pwsh chrome-extension\patch-background-onstartup.ps1
# or, if your folder is still named extension\:
pwsh patch-background-onstartup.ps1 -BgPath .\extension\background.js
```

It is idempotent — running it twice does nothing the second time.

### 4. Windows — install the startup shortcut

```powershell
pwsh scripts\install-windows-startup.ps1
```

To pick a non-default Chrome profile:

```powershell
pwsh scripts\install-windows-startup.ps1 -Profile "Profile 1"
```

---

## Build + run

### Android APK

```powershell
cd C:\Users\prakh\crosspaste\app-android
.\gradlew assembleDebug
# Output: app-android\app\build\outputs\apk\debug\app-debug.apk
```

Install on the phone:

```powershell
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

Or use the existing helper:

```powershell
.\build-apk.ps1
```

### Extension reload

1. `chrome://extensions`
2. Toggle **Developer mode** on
3. Click the reload arrow on the CrossPaste card
4. Click **Service worker** → confirm console shows
   `[crosspaste] onStartup: reconnected to room …` (only after step 5 below)

---

## Test the auto-start

### A. Android boot test

1. Pair the phone with the laptop (so `sharedKey` + `room` are stored).
2. Confirm the foreground notification "CrossPaste — Clipboard sync active"
   is visible.
3. **Reboot the phone** (full power off → on, not just screen lock).
4. After boot completes, unlock the phone and wait ~15–30 seconds.
5. Expected: the "CrossPaste" foreground notification reappears.
6. Verify with adb:

   ```powershell
   adb logcat -d | Select-String "BootReceiver"
   ```

   You should see:
   `BootReceiver: android.intent.action.BOOT_COMPLETED — starting ClipboardForegroundService`

7. Functional check: copy text on the laptop → paste in any app on the
   freshly-booted phone (no manual app launch needed).

### B. Windows boot test

1. Run `pwsh scripts\install-windows-startup.ps1`.
2. Verify the shortcut exists:
   `Win+R` → `shell:startup` → you should see `CrossPaste-Chrome.lnk`.
3. **Sign out of Windows** (or reboot) and sign back in.
4. Chrome should launch automatically (minimized).
5. Within ~5 seconds, the extension service worker fires `onStartup` and
   reconnects to the relay.
6. Functional check: copy text on the phone → `Ctrl+V` in any app on the
   freshly-logged-in laptop.

### C. Roll-back

- Windows: `pwsh scripts\uninstall-windows-startup.ps1`
- Android: remove the `<receiver>` block and the `RECEIVE_BOOT_COMPLETED`
  permission from the manifest, delete `BootReceiver.kt`, rebuild.

---

## Commit + push + tag

```powershell
cd C:\Users\prakh\crosspaste
git add -A
git status   # eyeball: BootReceiver.kt, AndroidManifest.xml, background.js, scripts/*
git commit -m "feat: auto-start on phone boot (BootReceiver) + Windows boot (Chrome startup shortcut + onStartup)"
git push origin main

git tag -a v0.6.1 -m "v0.6.1: auto-start on Android boot + Windows login"
git push origin v0.6.1
```

---

## Known limitations / things to watch

- **Android 14+ (API 34):** background start of a `dataSync` foreground service
  from `BOOT_COMPLETED` works, but the OS enforces a 6-hour runtime cap on
  `dataSync` FGS. If the service stops after ~6h, the existing FCM push path
  wakes it again on the next clipboard event. This is a pre-existing
  constraint, not introduced by this change.
- **Android OEM battery optimisation:** some vendors (Xiaomi, Huawei, OnePlus,
  Samsung) kill background services aggressively. If the service does not
  survive boot on a specific device, guide the user to Settings → Battery →
  CrossPaste → "Don't optimise" / "Allow autostart".
- **First-launch requirement:** `BOOT_COMPLETED` is only delivered to apps the
  user has launched at least once. Pairing the device satisfies this.
- **Windows:** the shortcut launches Chrome with the `Default` profile; if the
  extension is installed in a different profile, pass `-Profile "Profile 1"`.
