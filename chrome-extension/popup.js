// CrossPaste popup - Phase 2B.2
//
// Adds:
//   - Free-text textarea + "Send text" button (send anything, not just
//     webpage selections)
//   - "Stop connection" / "Start connection" toggle (fully disconnects)
//   - "Show QR code" button (renders the relay URL as a scannable QR)
//   - Status line that reflects the new shouldConnect / isConnecting /
//     backoff states coming from background.js

const relayInput = document.getElementById('relayUrl');
const saveBtn = document.getElementById('save');
const statusDiv = document.getElementById('status');
const toggleBtn = document.getElementById('toggleConn');
const freeText = document.getElementById('freeText');
const sendTextBtn = document.getElementById('sendText');
const sendClipboardBtn = document.getElementById('sendClipboard');
const qrBtn = document.getElementById('qrBtn');
const qrWrap = document.getElementById('qrWrap');
const qrImg = document.getElementById('qrImg');
const pairBtn = document.getElementById('pairBtn');
const unpairBtn = document.getElementById('unpairBtn');
const pairStatusDiv = document.getElementById('pairStatus');

function refresh() {
    chrome.runtime.sendMessage({ type: 'get-status' }, (resp) => {
        if (!resp) return;
        // Don't clobber the field while the user is typing in it.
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
        statusDiv.textContent = 'Disconnected — connection stopped by you. Click "Start connection" to resume.';
    } else if (resp.connected) {
        statusDiv.className = 'status ok';
        statusDiv.textContent = '✓ Connected to ' + resp.relayUrl;
    } else if (resp.isConnecting) {
        statusDiv.className = 'status warn';
        statusDiv.textContent = 'Connecting to ' + resp.relayUrl + '...';
    } else {
        statusDiv.className = 'status err';
        const secs = Math.max(1, Math.round(resp.backoffMs / 1000));
        statusDiv.textContent = '✗ Not connected — retrying in ' + secs + 's';
    }
}

function updatePairStatus(resp) {
    if (resp.paired) {
        pairStatusDiv.className = 'status ok';
        pairStatusDiv.textContent = '✓ Paired (code ' + resp.pairCode + '). Clips are end-to-end encrypted.';
    } else if (resp.pairingInProgress) {
        pairStatusDiv.className = 'status warn';
        pairStatusDiv.textContent = 'Pairing in progress — code ' + resp.pairCode + '. Open the pair window to show the QR.';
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
        el.textContent = 'Nothing received yet. (Copy text on the phone, tap "Send clipboard now", then reopen this popup.)';
        return;
    }
    const agoSec = Math.max(0, Math.round((Date.now() - lr.ts) / 1000));
    const agoStr = agoSec < 60 ? agoSec + 's ago' : Math.round(agoSec / 60) + 'min ago';
    if (lr.ok) {
        el.className = 'status ok';
        el.textContent = '✓ Received ' + lr.len + ' chars ' + agoStr + (lr.method ? ' (wrote via ' + lr.method + ')' : ' (wrote OK)');
    } else {
        el.className = 'status err';
        el.textContent = '✗ Received ' + agoStr + ' but WRITE FAILED: ' + (lr.error || 'unknown error');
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
    // Toggle based on the current shouldConnect state. We re-query rather
    // than trusting the button label so a stale UI can't get out of sync.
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
            statusDiv.textContent = '✓ Sent ' + text.length + ' chars';
            setTimeout(refresh, 1500);
        } else {
            statusDiv.className = 'status err';
            statusDiv.textContent = '✗ Not connected — cannot send. Click "Start connection" first.';
            setTimeout(refresh, 2000);
        }
    });
});

// "Send clipboard to phone" — reads the OS clipboard and sends it. This is the
// reliable path for multi-line code: copy with Ctrl+C from ANY source (a code
// editor like CodeChef/LeetCode's Monaco, a terminal, an IDE) and the full
// multi-line text lands on the clipboard intact, unlike the right-click "Send
// selection" path whose window.getSelection() collapses multi-line selections
// in code editors down to a single line. The popup is focused and this click
// is a user gesture, so navigator.clipboard.readText() works (clipboardRead
// permission is declared in the manifest).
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
                statusDiv.textContent = '✓ Sent clipboard (' + text.length + ' chars)';
                setTimeout(refresh, 1500);
            } else {
                statusDiv.className = 'status err';
                statusDiv.textContent = '✗ Not connected — click "Start connection" first.';
                setTimeout(refresh, 2000);
            }
        });
    } catch (e) {
        statusDiv.className = 'status err';
        statusDiv.textContent = '✗ Could not read clipboard: ' + String(e);
    } finally {
        sendClipboardBtn.disabled = false;
    }
});

qrBtn.addEventListener('click', () => {
    const url = relayInput.value.trim();
    if (!url) return;
    // Render the URL as a QR via api.qrserver.com (free, no key, no CC). The
    // URL itself is just the relay address - not sensitive. Loaded as a
    // plain <img> so no extra host_permissions are needed. Requires
    // internet, which the extension already needs to reach the relay.
    qrImg.src = 'https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=8&data=' + encodeURIComponent(url);
    qrWrap.style.display = qrWrap.style.display === 'block' ? 'none' : 'block';
});

// Open the full-page pairing UI (shows the QR + 6-char code). A dedicated
// tab/window is used because the popup is too small for a readable QR and
// closes when it loses focus.
pairBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('pair.html') });
});

unpairBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'unpair' }, () => refresh());
});

// Ctrl+Enter (or Cmd+Enter on Mac) sends the textarea contents.
freeText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        sendTextBtn.click();
    }
});

refresh();
setInterval(refresh, 1000);
