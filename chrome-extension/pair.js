// CrossPaste pair page (pair.html) - drives the pairing UI.
//
// Flow:
//   1. On load, ask the background SW to start pairing -> get {code, qrString}.
//   2. Render the QR (vendor/qrcode.js) + the 6-char code.
//   3. Poll the SW for paired status every second (reliable across SW
//      evictions) AND listen for a push 'pair-page-update' (faster).
//   4. When paired, show the success card and auto-close.

let pollTimer = null;

document.addEventListener('DOMContentLoaded', init);

async function init() {
    document.getElementById('cancel').addEventListener('click', onCancel);

    // Push path: background notifies us the moment pairing completes.
    chrome.runtime.onMessage.addListener((msg) => {
        if (msg.type === 'pair-page-update') handleUpdate(msg);
    });

    // Kick off pairing in the background SW.
    chrome.runtime.sendMessage({ type: 'start-pairing' }, (resp) => {
        if (chrome.runtime.lastError) {
            setStatus('Cannot reach background service. Reload this page.');
            return;
        }
        if (resp && resp.ok && resp.code && resp.qrString) {
            renderQR(resp.code, resp.qrString);
        } else {
            setStatus('Failed to start pairing: ' + (resp && resp.error ? resp.error : 'unknown error'));
        }
    });

    // Reliable poll path (the SW may be evicted between push messages).
    pollTimer = setInterval(poll, 1000);
}

function renderQR(code, qrString) {
    setStatus('Scan with your phone, or type the code');
    const formatted = code.slice(0, 3) + ' ' + code.slice(3);
    document.getElementById('code-display').textContent = formatted;
    const el = document.getElementById('qrcode');
    el.innerHTML = '';
    // davidshimjs QRCode renders a canvas + img into the element.
    new QRCode(el, {
        text: qrString,
        width: 220,
        height: 220,
        correctLevel: QRCode.CorrectLevel.M
    });
}

function poll() {
    chrome.runtime.sendMessage({ type: 'get-pair-state' }, (resp) => {
        if (chrome.runtime.lastError || !resp) return;
        if (resp.paired) {
            handleUpdate({ status: 'paired', code: resp.pairCode });
        } else if (resp.connected === false) {
            // Connection dropped mid-pairing - show a hint but keep waiting.
            setStatus('Connecting to relay… (the phone can join once connected)');
        }
    });
}

function handleUpdate(msg) {
    if (msg.status === 'paired') {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        document.getElementById('content').style.display = 'none';
        document.getElementById('success').style.display = 'block';
        setTimeout(() => window.close(), 2200);
    } else if (msg.status === 'error') {
        setStatus('Error: ' + (msg.message || 'unknown'));
    }
}

function setStatus(text) {
    document.getElementById('status').textContent = text;
}

function onCancel() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    chrome.runtime.sendMessage({ type: 'cancel-pairing' }, () => window.close());
}
