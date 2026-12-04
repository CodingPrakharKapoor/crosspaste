#!/usr/bin/env python3
"""
patch_background.py - Patches chrome-extension/background.js to add:
  1. Image RECEIVE: decrypt bytes (not text) when kind=='image', route to offscreen.
  2. Image SEND: 'send-image' message handler from image.js.
  3. Side panel setup: openPanelOnActionClick.
  4. onStartup reconnect.

Python handles UTF-8 correctly so there are no encoding issues (unlike PS 5.1).
Run from the project root:
  python patch_background.py
"""

import os
import sys

# --- locate background.js ---
candidates = [
    "chrome-extension/background.js",
    "extension/background.js",
    os.path.join(os.path.dirname(__file__), "..", "chrome-extension", "background.js"),
]
bg_path = None
for c in candidates:
    if os.path.isfile(c):
        bg_path = c
        break
if not bg_path:
    print("ERROR: background.js not found")
    sys.exit(1)

# --- read (strip BOM if present) ---
with open(bg_path, "r", encoding="utf-8-sig") as f:
    content = f.read()

if "write-clipboard-image" in content:
    print("Image handling already present in {} - nothing to do.".format(bg_path))
    sys.exit(0)

patched = False

# =====================================================================
# PATCH 1: Add decryptClipBytes() + writeToSystemClipboardImage()
#           right after decryptClip()
# =====================================================================
decrypt_clip_end = """        return new TextDecoder().decode(pt);
    } catch (e) {
        console.error('CrossPaste: decrypt failed (bad tag or key)', e);
        return null;
    }
}"""

new_functions = decrypt_clip_end + """

// NEW: decrypt image bytes (no UTF-8 decode). Returns Uint8Array or null.
async function decryptClipBytes(nonceB64, ciphertextB64) {
    try {
        const pt = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: base64ToBytes(nonceB64) },
            activeKey,
            base64ToBytes(ciphertextB64)
        );
        return new Uint8Array(pt);
    } catch (e) {
        console.error('CrossPaste: image decrypt failed', e);
        return null;
    }
}

// NEW: write image bytes to the system clipboard via the offscreen document.
async function writeToSystemClipboardImage(pngBytes, w, h) {
    try {
        const ready = await ensureOffscreen();
        if (!ready) return { ok: false, method: '', error: 'offscreen document not created' };
        // Convert bytes -> data URL
        let bin = '';
        for (let i = 0; i < pngBytes.length; i++) bin += String.fromCharCode(pngBytes[i]);
        const dataUrl = 'data:image/png;base64,' + btoa(bin);
        const resp = await chrome.runtime.sendMessage({ type: 'write-clipboard-image', dataUrl });
        if (resp && resp.ok) {
            return { ok: true, method: resp.method || 'unknown', error: '' };
        }
        return { ok: false, method: '', error: (resp && resp.error) || 'write-clipboard-image: no response' };
    } catch (e) {
        console.error('CrossPaste: image clipboard write failed', e);
        return { ok: false, method: '', error: String(e) };
    }
}"""

if decrypt_clip_end in content:
    content = content.replace(decrypt_clip_end, new_functions)
    patched = True
    print("[1/4] Added decryptClipBytes() + writeToSystemClipboardImage()")
else:
    print("WARNING: Could not find decryptClip() end-anchor. Manual patch needed for image decrypt.")

# =====================================================================
# PATCH 2: Insert image branch before the text decrypt call
#           in the clip-encrypted handler
# =====================================================================
old_decrypt_call = "        const plain = await decryptClip(msg.nonce, msg.ciphertext);"

new_decrypt_branch = """        // NEW: image branch - decrypt bytes, write image to clipboard.
        if (msg.kind === 'image') {
            const imgBytes = await decryptClipBytes(msg.nonce, msg.ciphertext);
            if (imgBytes == null) {
                lastReceive = { ts: Date.now(), len: 0, ok: false, method: '', error: 'image decrypt failed' };
                persistLastReceive();
                return;
            }
            const wr = await writeToSystemClipboardImage(imgBytes, msg.w || 0, msg.h || 0);
            lastReceive = { ts: Date.now(), len: imgBytes.length, ok: wr.ok, method: wr.method || '', error: wr.error || '' };
            persistLastReceive();
            console.log('CrossPaste: received image', imgBytes.length, 'bytes (ok=' + wr.ok + ')');
            updateBadge();
            return;
        }
        const plain = await decryptClip(msg.nonce, msg.ciphertext);"""

if old_decrypt_call in content:
    content = content.replace(old_decrypt_call, new_decrypt_branch)
    patched = True
    print("[2/4] Added image branch in clip-encrypted handler")
else:
    print("WARNING: Could not find decryptClip() call to patch. Manual edit needed.")

# =====================================================================
# PATCH 3: Append send-image handler + side panel + onStartup
#           at the END of background.js
# =====================================================================
append_block = """

// =================================================================
// NEW (image send + side panel + onStartup) - appended by patch script
// =================================================================

// Side panel: clicking the extension icon opens the side panel instead of
// the popup. The side_panel.html iframes popup.html so the CSS is unchanged.
if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
        .catch((e) => console.warn('CrossPaste: sidePanel.setPanelBehavior failed', e));
}

// onStartup: reconnect the WebSocket when Chrome launches (pairs with the
// Windows startup shortcut that auto-launches Chrome at login).
chrome.runtime.onStartup.addListener(() => {
    console.log('CrossPaste: onStartup fired, reconnecting...');
    if (typeof connect === 'function') {
        try { connect(); } catch (e) { console.warn('onStartup connect failed', e); }
    }
});

// send-image handler: called by image.js when the user uploads an image.
// We wrap the encrypted bytes as a clip-encrypted envelope and send it
// over the WebSocket, same as the text path but with kind:'image'.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type !== 'send-image') return; // let other listeners handle it

    (async () => {
        try {
            if (!ws || ws.readyState !== WebSocket.OPEN) {
                sendResponse({ ok: false, error: 'WebSocket not connected. Click Save & Connect first.' });
                return;
            }
            if (!paired || !activeKey) {
                sendResponse({ ok: false, error: 'Not paired. Pair your phone first.' });
                return;
            }

            const envelope = {
                type: 'clip-encrypted',
                code: pairCode,
                kind: 'image',
                mime: msg.mime || 'image/png',
                w: msg.w || 0,
                h: msg.h || 0,
                nonce: msg.nonceB64,
                ciphertext: msg.ciphertextB64,
                ts: Date.now()
            };
            ws.send(JSON.stringify(envelope));
            console.log('CrossPaste: sent image envelope', msg.w + 'x' + msg.h, 'ciphertext=' + msg.ciphertextB64.length + 'b64chars');
            sendResponse({ ok: true });
        } catch (e) {
            sendResponse({ ok: false, error: String(e) });
        }
    })();
    return true; // async response
});
"""

content = content.rstrip() + "\n" + append_block
patched = True
print("[3/4] Added send-image handler + side panel + onStartup at end of file")

# =====================================================================
# Write back as UTF-8 (no BOM - Python 3 open() never writes BOM by default)
# =====================================================================
with open(bg_path, "w", encoding="utf-8") as f:
    f.write(content)

if patched:
    print("")
    print("[4/4] Done. Reload the extension in chrome://extensions.")
else:
    print("ERROR: No patches were applied - check warnings above.")
    sys.exit(1)
