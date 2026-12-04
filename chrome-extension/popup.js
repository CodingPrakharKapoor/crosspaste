// CrossPaste popup - v0.8.0
//
// Adds:
//   - "Send clipboard image" button: reads image from clipboard, encrypts, sends
//   - Responsive layout (works in popup + side panel)
//   - Free-text textarea + "Send text" button
//   - "Stop/Start connection" toggle
//   - "Show QR code" button
//   - Status line reflecting shouldConnect/isConnecting/backoff

const relayInput = document.getElementById('relayUrl');
const saveBtn = document.getElementById('save');
const statusDiv = document.getElementById('status');
const toggleBtn = document.getElementById('toggleConn');
const freeText = document.getElementById('freeText');
const sendTextBtn = document.getElementById('sendText');
const sendClipboardBtn = document.getElementById('sendClipboard');
const sendClipboardImageBtn = document.getElementById('sendClipboardImage');
const qrBtn = document.getElementById('qrBtn');
const qrWrap = document.getElementById('qrWrap');
const qrImg = document.getElementById('qrImg');
const pairBtn = document.getElementById('pairBtn');
const unpairBtn = document.getElementById('unpairBtn');
const pairStatusDiv = document.getElementById('pairStatus');

function refresh() {
    chrome.runtime.sendMessage({ type: 'get-status' }, (resp) => {
        if (!resp) return;
        if (document.activeElement !== relayInput) {
            relayInput.value = resp.relayUrl || '';
        }
        updateStatus(resp);
        updateToggleButton(resp.shouldConnect);
        updatePairStatus(resp);
        updateRecvStatus(resp);
    });
}

function updateStatus(resp) {
    if (!resp.shouldConnect) {
        statusDiv.className = 'status warn';
        statusDiv.textContent = 'Disconnected - connection stopped by you. Click "Start connection" to resume.';
    } else if (resp.connected) {
        statusDiv.className = 'status ok';
        statusDiv.textContent = 'Connected to ' + resp.relayUrl;
    } else if (resp.isConnecting) {
        statusDiv.className = 'status warn';
        statusDiv.textContent = 'Connecting to ' + resp.relayUrl + '...';
    } else {
        statusDiv.className = 'status err';
        const secs = Math.max(1, Math.round(resp.backoffMs / 1000));
        statusDiv.textContent = 'Not connected - retrying in ' + secs + 's';
    }
}

function updatePairStatus(resp) {
    if (resp.paired) {
        pairStatusDiv.className = 'status ok';
        pairStatusDiv.textContent = 'Paired (code ' + resp.pairCode + '). Clips are end-to-end encrypted.';
    } else if (resp.pairingInProgress) {
        pairStatusDiv.className = 'status warn';
        pairStatusDiv.textContent = 'Pairing in progress - code ' + resp.pairCode + '. Open the pair window to show the QR.';
    } else {
        pairStatusDiv.className = 'status';
        pairStatusDiv.textContent = 'Not paired. Click "Pair device" to set up encrypted sync with your phone.';
    }
}

function updateRecvStatus(resp) {
    const el = document.getElementById('recvStatus');
    if (!el) return;
    const lr = resp.lastReceive;
    if (!lr || !lr.ts) {
        el.className = 'status';
        el.textContent = 'Nothing received yet.';
        return;
    }
    const agoSec = Math.max(0, Math.round((Date.now() - lr.ts) / 1000));
    const agoStr = agoSec < 60 ? agoSec + 's ago' : Math.round(agoSec / 60) + 'min ago';
    if (lr.ok) {
        el.className = 'status ok';
        const unit = lr.len > 100000 ? 'KB' : 'chars';
        const val = lr.len > 100000 ? Math.round(lr.len / 1024) : lr.len;
        el.textContent = 'Received ' + val + ' ' + unit + ' ' + agoStr + (lr.method ? ' (' + lr.method + ')' : '');
    } else {
        el.className = 'status err';
        el.textContent = 'Received ' + agoStr + ' but WRITE FAILED: ' + (lr.error || 'unknown error');
    }
}

function updateToggleButton(shouldConnect) {
    if (shouldConnect) {
        toggleBtn.textContent = 'Stop connection';
        toggleBtn.className = 'danger';
    } else {
        toggleBtn.textContent = 'Start connection';
        toggleBtn.className = 'success';
    }
}

saveBtn.addEventListener('click', () => {
    const url = relayInput.value.trim();
    if (!url) return;
    chrome.runtime.sendMessage({ type: 'set-relay', url }, () => refresh());
});

toggleBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'get-status' }, (resp) => {
        const next = resp && resp.shouldConnect ? 'stop-connection' : 'start-connection';
        chrome.runtime.sendMessage({ type: next }, () => refresh());
    });
});

sendTextBtn.addEventListener('click', () => {
    const text = freeText.value;
    if (!text) return;
    chrome.runtime.sendMessage({ type: 'send-text', text }, (resp) => {
        if (resp && resp.ok) {
            freeText.value = '';
            statusDiv.className = 'status ok';
            statusDiv.textContent = 'Sent ' + text.length + ' chars';
            setTimeout(refresh, 1500);
        } else {
            statusDiv.className = 'status err';
            statusDiv.textContent = 'Not connected - cannot send. Click "Start connection" first.';
            setTimeout(refresh, 2000);
        }
    });
});

// "Send clipboard text" - reads the OS clipboard text and sends it.
sendClipboardBtn.addEventListener('click', async () => {
    sendClipboardBtn.disabled = true;
    try {
        const text = await navigator.clipboard.readText();
        if (!text) {
            statusDiv.className = 'status warn';
            statusDiv.textContent = 'Clipboard is empty.';
            return;
        }
        chrome.runtime.sendMessage({ type: 'send-text', text }, (resp) => {
            if (resp && resp.ok) {
                statusDiv.className = 'status ok';
                statusDiv.textContent = 'Sent clipboard (' + text.length + ' chars)';
                setTimeout(refresh, 1500);
            } else {
                statusDiv.className = 'status err';
                statusDiv.textContent = 'Not connected - click "Start connection" first.';
                setTimeout(refresh, 2000);
            }
        });
    } catch (e) {
        statusDiv.className = 'status err';
        statusDiv.textContent = 'Could not read clipboard: ' + String(e);
    } finally {
        sendClipboardBtn.disabled = false;
    }
});

// "Send clipboard image" - reads an image from the OS clipboard (if any),
// converts to PNG, encrypts with AES-GCM, and sends as a clip-encrypted
// envelope with kind:'image'. Uses navigator.clipboard.read() which returns
// ClipboardItems; we look for an image/png (or image/*) MIME type.
sendClipboardImageBtn.addEventListener('click', async () => {
    sendClipboardImageBtn.disabled = true;
    statusDiv.className = 'status warn';
    statusDiv.textContent = 'Reading clipboard image...';

    try {
        // navigator.clipboard.read() requires clipboardRead permission +
        // the popup to be focused (it is, since the user just clicked).
        const items = await navigator.clipboard.read();

        // Find the first image-type item.
        let imageBlob = null;
        let imageMime = '';
        for (const item of items) {
            for (const type of item.types) {
                if (type.startsWith('image/')) {
                    imageBlob = await item.getType(type);
                    imageMime = type;
                    break;
                }
            }
            if (imageBlob) break;
        }

        if (!imageBlob) {
            statusDiv.className = 'status warn';
            statusDiv.textContent = 'No image on the clipboard. Copy an image first (screenshot or Ctrl+C on an image).';
            return;
        }

        statusDiv.textContent = 'Processing image (' + Math.round(imageBlob.size / 1024) + ' KB)...';

        // Convert blob -> Image -> canvas -> PNG bytes (downscale if needed)
        const dataUrl = await blobToDataUrl(imageBlob);
        const img = await loadImage(dataUrl);
        const pngBytes = await downscaleToPng(img, 2_000_000);

        statusDiv.textContent = 'Encrypting ' + pngBytes.length + ' bytes...';

        // Encrypt with the paired AES key
        const { nonceB64, ciphertextB64 } = await encryptBytes(pngBytes);

        statusDiv.textContent = 'Sending to phone...';

        // Send via the background SW's send-image handler
        chrome.runtime.sendMessage({
            type: 'send-image',
            mime: 'image/png',
            w: img.naturalWidth,
            h: img.naturalHeight,
            nonceB64,
            ciphertextB64
        }, (resp) => {
            if (resp && resp.ok) {
                statusDiv.className = 'status ok';
                statusDiv.textContent = 'Sent image ' + img.naturalWidth + 'x' + img.naturalHeight + ' to phone. Paste in any image-aware app.';
            } else {
                statusDiv.className = 'status err';
                statusDiv.textContent = 'Send failed: ' + ((resp && resp.error) || 'unknown error');
            }
            setTimeout(refresh, 4000);
        });
    } catch (e) {
        statusDiv.className = 'status err';
        let msg = String(e);
        if (msg.includes('NotAllowed') || msg.includes('denied')) {
            msg = 'Clipboard read denied. Copy the image first, then click the button.';
        }
        statusDiv.textContent = 'Image send failed: ' + msg;
    } finally {
        sendClipboardImageBtn.disabled = false;
    }
});

// --- Helper functions for image processing ---

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(blob);
    });
}

function loadImage(src) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('image decode failed'));
        img.src = src;
    });
}

async function downscaleToPng(img, maxBytes) {
    let scale = 1;
    for (let attempt = 0; attempt < 6; attempt++) {
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const buf = new Uint8Array(await blob.arrayBuffer());
        if (buf.length <= maxBytes || scale <= 0.125) {
            return buf;
        }
        scale *= 0.7;
    }
    throw new Error('could not fit image in ' + maxBytes + ' bytes');
}

async function encryptBytes(bytes) {
    const { activeKeyB64 } = await chrome.storage.local.get('activeKeyB64');
    if (!activeKeyB64) throw new Error('not paired - no encryption key');
    const raw = base64ToBytes(activeKeyB64);
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, bytes);
    return {
        nonceB64: base64FromBytes(nonce),
        ciphertextB64: base64FromBytes(new Uint8Array(ct))
    };
}

function base64FromBytes(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}

function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

qrBtn.addEventListener('click', () => {
    const url = relayInput.value.trim();
    if (!url) return;
    qrImg.src = 'https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=8&data=' + encodeURIComponent(url);
    qrWrap.style.display = qrWrap.style.display === 'block' ? 'none' : 'block';
});

pairBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('pair.html') });
});

unpairBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'unpair' }, () => refresh());
});

freeText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        sendTextBtn.click();
    }
});

refresh();
setInterval(refresh, 1000);
