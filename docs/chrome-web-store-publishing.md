# Publishing CrossPaste to the Chrome Web Store

## Prerequisites

1. **A Chrome Web Store developer account** ($5 USD one-time fee, paid via
   Google Pay). Register at
   https://chrome.google.com/webstore/devconsole/
   You need a Google account and to verify it with a phone number.

2. **The extension code** in `chrome-extension/` (your local copy, not the
   whole repo).

3. **Screenshots** — at least 1, up to 5. Size: 1280×800 or 640×400 PNG.
   Show: the popup, the pairing flow, a clipboard sync demo.

4. **A 128×128 icon** (you already have `icon128.png` if the extension
   loads — verify in `manifest.json` under `icons`).

---

## Step 1 — Prepare the store-ready ZIP

The Web Store wants a ZIP of **just the extension files** — no `.git`,
no `app-android/`, no `relay/`, no docs.

```powershell
cd C:\Users\prakh\crosspaste\chrome-extension

# Create a clean zip of ONLY the extension files
$storeZip = "$env:USERPROFILE\Desktop\crosspaste-extension-v1.0.0.zip"
Compress-Archive -Path .\* -DestinationPath $storeZip -Force

Write-Host "Store ZIP: $storeZip"
```

Verify the ZIP contains only:
- `manifest.json`
- `background.js`
- `offscreen.js`, `offscreen.html`
- `popup.html`, `popup.js`
- `pair.html`, `pair.js`
- `vendor/` (if present)
- `icon*.png` (if present)

---

## Step 2 — Bump the version

The Web Store requires a higher version number on every upload.

```powershell
# In chrome-extension\manifest.json, bump "version":
#   "0.6.0" → "0.6.1" → "0.6.2" ... or "1.0.0" for the first public release
```

Use `1.0.0` for your first store submission.

---

## Step 3 — Fill in the manifest store fields

Add these to `manifest.json` if missing (the Web Store requires them):

```json
{
  "name": "CrossPaste",
  "version": "1.0.0",
  "description": "Bidirectional clipboard sync between your laptop and phone. End-to-end encrypted.",
  "icons": {
    "16": "icon16.png",
    "48": "icon48.png",
    "128": "icon128.png"
  },
  "author": "Your Name"
}
```

If you don't have icon files, create them (128×128 PNG minimum). The icons
are mandatory for the store.

---

## Step 4 — Upload

1. Go to https://chrome.google.com/webstore/devconsole/
2. Click **Add new item**.
3. Upload the ZIP from Step 1.
4. If it parses, you'll see the listing form.

---

## Step 5 — Fill in the listing

| Field | Value |
|---|---|
| **Name** | CrossPaste |
| **Summary** (132 chars) | Sync your clipboard between laptop and phone. Encrypted. Auto-starts on boot. |
| **Description** | Full feature list, architecture, privacy notes. 16,000 char max. |
| **Category** | Productivity |
| **Language** | English |
| **Screenshots** | Upload your 1280×800 PNGs (minimum 1, recommended 3–5) |
| **Icon** | 128×128 PNG |
| **Promo image** | 440×280 PNG (optional but recommended) |
| **Homepage URL** | https://github.com/CodingPrakharKapoor/crosspaste |
| **Support URL** | https://github.com/CodingPrakharKapoor/crosspaste/issues |

---

## Step 6 — Privacy practice disclosure

The Web Store requires you to declare how you handle user data. CrossPaste
transports clipboard contents (text + images) over the relay, encrypted.

Answer the questionnaire:

- **Does your extension request or receive user data?** Yes — clipboard
  content (text and images).
- **Is the data encrypted in transit?** Yes — AES-GCM 256-bit.
- **Where is the data stored?** Temporarily in a relay buffer (max 60
  seconds), then deleted. Not stored at rest.
- **Do you sell or transfer user data to third parties?** No.
- **Privacy policy URL** — you need to host a privacy policy. Create a
  `docs/PRIVACY.md` in your repo and link the raw GitHub URL, or host on
  GitHub Pages.

A minimal privacy policy:

```markdown
# CrossPaste Privacy Policy

CrossPaste syncs your clipboard between your devices. All content is
end-to-end encrypted (AES-GCM 256-bit) before it leaves your device.

- We do not store your clipboard data. The relay holds encrypted
  envelopes for at most 60 seconds for delivery, then deletes them.
- We do not sell, share, or transfer your data to third parties.
- Pairing codes and encryption keys never leave your devices.
- The relay server (hosted on Render) sees only encrypted ciphertext
  and metadata (room code, timestamps).
```

Host this at `https://github.com/CodingPrakharKapoor/crosspaste/blob/main/docs/PRIVACY.md`
and use that URL.

---

## Step 7 — Permissions justification

The extension requests these permissions. You must justify each:

| Permission | Justification |
|---|---|
| `storage` | Stores the relay URL, room code, and encryption key locally. |
| `clipboardRead` | Reads clipboard content to send to the paired phone. |
| `clipboardWrite` | Writes received clipboard content from the paired phone. |
| `offscreen` | Offscreen document for clipboard access in MV3. |
| `alarms` | Keepalive to maintain the WebSocket connection. |
| `contextMenus` | Right-click menu to send selected text. |
| `scripting` | Injects content scripts where needed. |
| `activeTab` | Accesses the current tab for the "send selection" feature. |
| `notifications` | Shows a notification when a clip is received. |
| `host_permissions: <all_urls>` | Needed to write clipboard in any tab context. |

The `<all_urls>` host permission will trigger a longer review. If you can
narrow it to specific sites, review will be faster — but for a clipboard
sync tool, `<all_urls>` is justified.

---

## Step 8 — Submit for review

1. Click **Submit for review** in the dev console.
2. Review typically takes 1–3 business days for a new extension, up to a
   week for one with `<all_urls>`.
3. You'll get an email when it's approved or if changes are requested.

---

## Step 9 — After approval

- The extension gets a public listing URL like
  `https://chrome.google.com/webstore/detail/crosspaste/xxxxxxxxxxxxxxxx`
- Share that URL — users can install in one click.
- For updates: bump the version in `manifest.json`, re-zip, upload again.

---

## Cost summary

| Item | Cost |
|---|---|
| Chrome Web Store developer account | $5 one-time |
| Relay hosting (Render free tier) | $0 (up to 750h/month) |
| Firebase (FCM push) | $0 (free tier) |
| Android app (sideloaded APK) | $0 |
| **Total** | **$5** |

If you also want the Android app on the Play Store, that's a separate
$25 one-time Google Play developer fee.
