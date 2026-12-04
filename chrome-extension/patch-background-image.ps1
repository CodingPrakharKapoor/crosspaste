# patch-background-image.ps1
# Patches chrome-extension/background.js to add:
#   1. Image RECEIVE: when an incoming clip-encrypted has kind:'image',
#      decrypt bytes (not text) and route to offscreen 'write-clipboard-image'.
#   2. Image SEND: a 'send-image' message handler (from image.js) that
#      wraps the encrypted bytes as a clip-encrypted envelope and sends
#      it over the WebSocket.
#   3. Side panel setup: opens the side panel on action click.
#   4. onStartup reconnect (if not already present).
#
# Uses simple string Replace (no regex) for PS 5.1 compatibility.
#
# Run from the project root:
#   powershell -ExecutionPolicy Bypass -File chrome-extension\patch-background-image.ps1

$bg = "chrome-extension\background.js"
if (-not (Test-Path $bg)) { $bg = "extension\background.js" }
if (-not (Test-Path $bg)) { Write-Error "background.js not found"; exit 1 }

$content = Get-Content $bg -Raw

if ($content.Contains("write-clipboard-image")) {
    Write-Host "Image handling already present in $bg - nothing to do."
    exit 0
}

$patched = $false

# ---------------------------------------------------------------
# PATCH 1: Add decryptClipBytes() right after decryptClip()
# ---------------------------------------------------------------
$decryptClipEnd = "        return new TextDecoder().decode(pt);`r`n    } catch (e) {`r`n        console.error('CrossPaste: decrypt failed (bad tag or key)', e);`r`n        return null;`r`n    }`r`n}"

if ($content.Contains($decryptClipEnd)) {
    $decryptClipBytesFn = $decryptClipEnd + "`r`n`r`n" + @'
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
        if (!ready) return { ok: false, error: 'offscreen document not created' };
        // Convert bytes -> data URL
        let bin = '';
        for (let i = 0; i < pngBytes.length; i++) bin += String.fromCharCode(pngBytes[i]);
        const dataUrl = 'data:image/png;base64,' + btoa(bin);
        const resp = await chrome.runtime.sendMessage({ type: 'write-clipboard-image', dataUrl });
        if (resp && resp.ok) {
            return { ok: true, method: resp.method || 'unknown', error: '' };
        }
        return { ok: false, error: (resp && resp.error) || 'write-clipboard-image: no response' };
    } catch (e) {
        console.error('CrossPaste: image clipboard write failed', e);
        return { ok: false, error: String(e) };
    }
}
'@
    $content = $content.Replace($decryptClipEnd, $decryptClipBytesFn)
    $patched = $true
    Write-Host "[1/4] Added decryptClipBytes() + writeToSystemClipboardImage()"
} else {
    Write-Warning "Could not find decryptClip() end-anchor. Manual patch needed for image decrypt."
}

# ---------------------------------------------------------------
# PATCH 2: In the clip-encrypted handler, add an image branch before
#           the existing text decrypt. We insert the kind check right
#           after the "const plain = await decryptClip(...)" line's
#           preceding context. Instead, we insert BEFORE the try block
#           that calls decryptClip.
# ---------------------------------------------------------------
# Target: the line that calls decryptClip inside the clip-encrypted case.
# We find:  "const plain = await decryptClip(msg.nonce, msg.ciphertext);"
# And replace it with an image-first branch.
$oldDecryptCall = "        const plain = await decryptClip(msg.nonce, msg.ciphertext);"
$newDecryptBranch = @'
        // NEW: image branch — decrypt bytes, write image to clipboard.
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
        const plain = await decryptClip(msg.nonce, msg.ciphertext);
'@

if ($content.Contains($oldDecryptCall)) {
    $content = $content.Replace($oldDecryptCall, $newDecryptBranch)
    $patched = $true
    Write-Host "[2/4] Added image branch in clip-encrypted handler"
} else {
    Write-Warning "Could not find decryptClip() call to patch. Manual edit needed."
}

# ---------------------------------------------------------------
# PATCH 3: Add 'send-image' message handler + side panel setup + onStartup.
#           Append at the END of background.js.
# ---------------------------------------------------------------
$appendBlock = @'


// =================================================================
// NEW (image send + side panel + onStartup) — appended by patch script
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
    console.log('CrossPaste: onStartup fired, reconnecting…');
    // The existing connect() function re-reads relayUrl from storage and
    // re-joins. We just need to kick it; if already connected this is a no-op.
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
                sendResponse({ ok: false, error: 'WebSocket not connected. Click "Save & Connect" first.' });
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
'@

$content = $content.TrimEnd() + "`r`n" + $appendBlock
$patched = $true
Write-Host "[3/4] Added send-image handler + side panel + onStartup at end of file"

# ---------------------------------------------------------------
# Write back WITHOUT BOM (Gradle/chrome choke on BOM)
# ---------------------------------------------------------------
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[System.IO.File]::WriteAllText((Resolve-Path $bg), $content, $utf8NoBom)

if ($patched) {
    Write-Host ""
    Write-Host "[4/4] Done. Reload the extension in chrome://extensions."
    Write-Host "Verify: open the service worker console, you should see no parse errors."
} else {
    Write-Error "No patches were applied — check warnings above."
    exit 1
}
