// CrossPaste popup image-copy fallback (phone -> laptop image receive).
//
// Loaded by popup.html via an extra <script src="popup_image.js"></script> tag
// (see IMAGE_SYNC_INTEGRATION.md). When the offscreen doc couldn't write an
// incoming image to the clipboard (no user gesture there, so
// navigator.clipboard.write usually rejects), background.js stashes the raw
// encrypted fields in storage. This script decrypts them, shows a thumbnail,
// and offers a "Copy image" button whose click IS a real user gesture - so
// navigator.clipboard.write([ClipboardItem]) succeeds there.
//
// Self-contained: defines its own copy of the key-read + AES-256-GCM decrypt
// helpers (same as offscreen.js). If you add a shared crypto-shared.js later,
// load it once and delete the duplicates here.

(async function () {
    const STALE_MS = 5 * 60 * 1000;   // ignore an image older than 5 min

    // ---- crypto helpers (mirror offscreen.js + CryptoHelper.kt) ----------
    const KEY_STORAGE_NAMES = ['sharedKey', 'activeKey', 'pairKey'];

    async function cpGetSharedKeyRaw() {
        const d = await chrome.storage.local.get(KEY_STORAGE_NAMES);
        const b64 = d.sharedKey || d.activeKey || d.pairKey;
        if (!b64) return null;
        return cpB64ToBuf(b64);
    }

    function cpB64ToBuf(b64) {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes.buffer;
    }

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
            console.warn('[CP] popup decrypt failed:', e);
            return null;
        }
    }

    // ---- render ----------------------------------------------------------
    const data = await chrome.storage.local.get([
        'lastImageNonce', 'lastImageCiphertext', 'lastImageMime',
        'lastImageW', 'lastImageH', 'lastImageTs'
    ]);
    if (!data.lastImageCiphertext || !data.lastImageNonce) return;   // no pending image
    if (Date.now() - (data.lastImageTs || 0) > STALE_MS) {
        chrome.storage.local.remove([
            'lastImageNonce', 'lastImageCiphertext', 'lastImageMime',
            'lastImageW', 'lastImageH', 'lastImageTs'
        ]);
        return;
    }

    const slot = document.getElementById('cp-image-slot');
    if (!slot) {
        console.warn('[CP] #cp-image-slot not found in popup.html - add <div id="cp-image-slot"></div>');
        return;
    }

    const mime = data.lastImageMime || 'image/png';
    const plainBuf = await cpDecryptBytes(data.lastImageNonce, data.lastImageCiphertext);
    if (!plainBuf) {
        slot.textContent = 'Image decrypt failed (bad tag or no key).';
        return;
    }
    const blob = new Blob([plainBuf], { type: mime });
    const url = URL.createObjectURL(blob);

    slot.innerHTML = '';
    const img = document.createElement('img');
    img.src = url;
    img.style.maxWidth = '100%';
    img.style.borderRadius = '6px';
    img.style.border = '1px solid #ddd';
    const info = document.createElement('div');
    info.textContent = `Image ${data.lastImageW}x${data.lastImageH} - click below to copy`;
    info.style.fontSize = '12px';
    info.style.margin = '6px 0';
    info.style.color = '#444';
    const btn = document.createElement('button');
    btn.textContent = 'Copy image to clipboard';
    btn.style.width = '100%';
    btn.style.padding = '8px';
    btn.style.cursor = 'pointer';
    btn.style.border = '1px solid #888';
    btn.style.borderRadius = '6px';
    btn.style.background = '#1a73e8';
    btn.style.color = '#fff';
    btn.addEventListener('click', async () => {
        try {
            await navigator.clipboard.write([new ClipboardItem({ [mime]: blob })]);
            btn.textContent = 'Copied';
            chrome.storage.local.remove([
                'lastImageNonce', 'lastImageCiphertext', 'lastImageMime',
                'lastImageW', 'lastImageH', 'lastImageTs'
            ]);
            setTimeout(() => window.close(), 500);
        } catch (e) {
            btn.textContent = 'Failed: ' + e.message;
            btn.style.background = '#c0392b';
        }
    });
    slot.appendChild(img);
    slot.appendChild(info);
    slot.appendChild(btn);
})();
