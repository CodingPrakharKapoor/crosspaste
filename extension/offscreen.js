// CrossPaste offscreen document - clipboard writer (text + image).
//
// Runs inside the offscreen document created by background.js. The service
// worker can't call navigator.clipboard (no document), so it sends a message
// here; this document has a real browsing context and can write the clipboard.
//
// Two message types (both sent by background.js):
//   {type:'write-clipboard', text}
//       Text forwarded verbatim, preserving \n and leading whitespace so
//       multi-line code keeps its indentation.
//   {type:'write-clipboard-image', nonce, ciphertext, mime, w?, h?}
//       An incoming encrypted image (phone -> laptop). The offscreen doc
//       decrypts the bytes with the shared key (read from storage), wraps
//       them in a Blob, and tries navigator.clipboard.write([ClipboardItem]).
//       That API normally needs a user gesture, which the offscreen doc has
//       none of - the clipboardWrite permission sometimes waives it for
//       extensions, so we try first. On failure we return {needsPopup:true}
//       and background.js stashes the image for the popup's copy button
//       (a real gesture there succeeds).

// ---- Shared crypto helpers (key read + AES-256-GCM decrypt) -----------------
// Mirrors CryptoHelper.decryptBytes on the phone: same key, same 12-byte nonce,
// same 128-bit tag layout, so a phone-originated image decrypts here byte-for-
// byte. The key is stored base64 under one of the common storage keys; adjust
// KEY_STORAGE_NAMES if background.js uses a different name.
const KEY_STORAGE_NAMES = ['sharedKey', 'activeKey', 'pairKey'];

async function cpGetSharedKeyRaw() {
    const data = await chrome.storage.local.get(KEY_STORAGE_NAMES);
    const b64 = data.sharedKey || data.activeKey || data.pairKey;
    if (!b64) return null;
    return cpB64ToBuf(b64);
}

function cpB64ToBuf(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
}

// Decrypt AES-256-GCM (12-byte nonce, 128-bit tag appended). Returns an
// ArrayBuffer of plaintext, or null on tag failure (drop the message).
async function cpDecryptBytes(nonceB64, ciphertextB64) {
    try {
        const keyBuf = await cpGetSharedKeyRaw();
        if (!keyBuf) return null;
        const key = await crypto.subtle.importKey('raw', keyBuf, { name: 'AES-GCM' }, false, ['decrypt']);
        return await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: cpB64ToBuf(nonceB64), tagLength: 128 },
            key,
            cpB64ToBuf(ciphertextB64)
        );
    } catch (e) {
        console.warn('[CP] decrypt failed (tag mismatch?):', e);
        return null;
    }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // ---- text ----
    if (msg.type === 'write-clipboard' && typeof msg.text === 'string') {
        writeText(msg.text, sendResponse);
        return true;   // keep the channel open for the async response
    }
    // ---- image ----
    if (msg.type === 'write-clipboard-image' &&
        typeof msg.nonce === 'string' && typeof msg.ciphertext === 'string') {
        writeImage(msg, sendResponse);
        return true;
    }
    sendResponse({ ok: false, error: 'bad message' });
    return false;
});

// The offscreen document is never focused and there is no user gesture, so
// navigator.clipboard.writeText() can reject with NotAllowedError on some
// Chrome versions. Try it first (works when the clipboardWrite permission +
// the CLIPBOARD offscreen reason grant access); on failure fall back to a
// hidden <textarea> + document.execCommand('copy'), which uses a different
// code path and often succeeds where the async Clipboard API does not.
// Report exactly which path won (method) or the combined error so the
// background can surface it in the popup for diagnosis.
async function writeText(text, sendResponse) {
    navigator.clipboard.writeText(text).then(
        () => sendResponse({ ok: true, method: 'navigator.clipboard' }),
        (navErr) => {
            try {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.top = '0';
                ta.style.left = '0';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                const ok = document.execCommand('copy');
                document.body.removeChild(ta);
                if (ok) {
                    sendResponse({ ok: true, method: 'execCommand' });
                } else {
                    sendResponse({
                        ok: false,
                        error: 'navigator.clipboard: ' + String(navErr) + ' | execCommand returned false'
                    });
                }
            } catch (execErr) {
                sendResponse({
                    ok: false,
                    error: 'navigator.clipboard: ' + String(navErr) + ' | execCommand threw: ' + String(execErr)
                });
            }
        }
    );
}

// Decrypt the image bytes and write them as a real image (ClipboardItem),
// not text. navigator.clipboard.write usually needs a user gesture; the
// offscreen doc has none, so this often rejects - in that case return
// {needsPopup:true} so background.js routes the user to the popup's copy
// button (a genuine gesture there succeeds).
async function writeImage(msg, sendResponse) {
    const mime = msg.mime || 'image/png';
    const plainBuf = await cpDecryptBytes(msg.nonce, msg.ciphertext);
    if (!plainBuf) {
        sendResponse({ ok: false, error: 'image decrypt failed (bad tag or no key)' });
        return;
    }
    const blob = new Blob([plainBuf], { type: mime });
    try {
        await navigator.clipboard.write([new ClipboardItem({ [mime]: blob })]);
        sendResponse({ ok: true, method: 'navigator.clipboard.write(image)' });
    } catch (navErr) {
        sendResponse({
            ok: false,
            needsPopup: true,
            error: 'navigator.clipboard.write(image) rejected: ' + String(navErr)
        });
    }
}
