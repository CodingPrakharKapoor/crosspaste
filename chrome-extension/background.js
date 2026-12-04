// CrossPaste background service worker (MV3) - Phase 2B.3
//
// Pairing + end-to-end encryption on top of the Phase 2B.2 reconnect logic.
//
// Pairing model (extension generates, phone scans/types):
//   1. User opens pair.html. SW generates:
//        - 6-char code (alphabet without 0/O/1/I/L)
//        - 32-byte symmetric AES key (for the QR path)
//        - P-256 ECDH keypair (for the type-code path)
//   2. SW joins relay room `code` via pair-register, then waits.
//   3. Phone either:
//      a) Scans the QR (carries code + symmetric key) -> SW sees
//         pair-peer-joined {via:'qr'} and adopts the symmetric key.
//      b) Types the code -> phone sends its ECDH pub key; SW derives the
//         shared secret and replies with its own pub key (pair-handshake).
//   4. Both sides now share an AES-256 key. Clips go out as
//      {type:'clip-encrypted', code, nonce, ciphertext} and the relay
//      forwards the opaque blob within the room. The relay cannot decrypt.
//
// Crypto: Web Crypto API only (no vendored crypto lib). P-256 ECDH for key
// agreement, AES-256-GCM for symmetric encryption (12-byte nonce, 16-byte
// tag appended - identical wire format to Android's javax.crypto AES/GCM).
//
// Persistence: chrome.storage.local holds {paired, pairCode, activeKeyB64}
// so a service-worker eviction + reload re-joins the room and resumes
// encrypted sync without re-pairing. Pairing-in-progress state (including
// the ECDH private key) is also persisted so an eviction mid-handshake can
// resume rather than silently dropping the pairing.

const DEFAULT_RELAY = 'ws://localhost:8080';
const ALARM_NAME = 'crosspaste-keepalive';
const INITIAL_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 30000;
const STABLE_RESET_MS = 10000;   // reset backoff only after a connection stays open this long (see onopen)
const CLIP_MAX_CHARS = 2800;   // keep base64(ciphertext) under FCM's 4KB limit

// Pairing code alphabet: no 0/O/1/I/L to avoid read-back confusion.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let ws = null;
let relayUrl = DEFAULT_RELAY;
let shouldConnect = true;
let isConnecting = false;
let backoffMs = INITIAL_BACKOFF_MS;
let reconnectTimer = null;
let stableResetTimer = null;   // clears backoff to INITIAL once a connection survives STABLE_RESET_MS

// Pairing / crypto state (in memory; reloaded from storage on SW wake).
let pairCode = null;            // current 6-char code
let paired = false;             // true once a peer joined and activeKey is set
let activeKey = null;           // CryptoKey (AES-GCM-256) used to encrypt clips
let ecdhKeyPair = null;         // {privateKey, publicKey} for the type-code handshake
let symmetricKey = null;        // CryptoKey embedded in the QR (QR path)
let pairingQrString = null;     // cached QR payload for the pair page

// ---- base64 helpers --------------------------------------------------------
function bytesToBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
}
function base64ToBytes(b64) {
    const s = atob(b64);
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes;
}

// ---- crypto primitives (Web Crypto API) ------------------------------------
function generatePairCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return code;
}

function generateSymmetricKey() {
    return crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
    );
}

function generateECDHKeypair() {
    return crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']
    );
}

async function exportKeyRawB64(key) {
    const raw = await crypto.subtle.exportKey('raw', key);
    return bytesToBase64(new Uint8Array(raw));
}

function importSymmetricKeyFromB64(b64) {
    return crypto.subtle.importKey(
        'raw', base64ToBytes(b64), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
}

async function exportECDHPublicB64(keypair) {
    const spki = await crypto.subtle.exportKey('spki', keypair.publicKey);
    return bytesToBase64(new Uint8Array(spki));
}

async function exportECDHPrivateB64(keypair) {
    // PKCS8 - matches Android PKCS8EncodedKeySpec on import.
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', keypair.privateKey);
    return bytesToBase64(new Uint8Array(pkcs8));
}

function importECDHPrivateFromB64(b64) {
    return crypto.subtle.importKey(
        'pkcs8', base64ToBytes(b64), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']
    );
}

function importECDHPublicFromB64(b64) {
    return crypto.subtle.importKey(
        'spki', base64ToBytes(b64), { name: 'ECDH', namedCurve: 'P-256' }, false, []
    );
}

// Derive the AES-256 key from our private key + their public key (ECDH P-256).
// The raw 32-byte ECDH output is used directly as the AES key (acceptable for
// a personal tool; a stricter design would HKDF it first).
async function deriveSharedKey(theirPubB64) {
    const theirPub = await importECDHPublicFromB64(theirPubB64);
    const bits = await crypto.subtle.deriveBits(
        { name: 'ECDH', public: theirPub }, ecdhKeyPair.privateKey, 256
    );
    return crypto.subtle.importKey(
        'raw', bits, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
}

// Encrypt plaintext with activeKey. Returns {nonce, ciphertext} as base64.
// AES-GCM appends a 16-byte tag to the ciphertext - same layout Android's
// javax.crypto AES/GCM produces, so the phone decrypts verbatim.
async function encryptClip(plaintext) {
    const pt = new TextEncoder().encode(plaintext);
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, activeKey, pt);
    return { nonce: bytesToBase64(nonce), ciphertext: bytesToBase64(new Uint8Array(ct)) };
}

// Decrypt an incoming {nonce, ciphertext} from the phone. Returns the UTF-8
// plaintext, or null on a bad GCM tag / wrong key (the message is then
// dropped). TextDecoder preserves \n and leading whitespace, so code with
// indentation arrives byte-for-byte as the phone encrypted it.
async function decryptClip(nonceB64, ciphertextB64) {
    try {
        const pt = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: base64ToBytes(nonceB64) },
            activeKey,
            base64ToBytes(ciphertextB64)
        );
        return new TextDecoder().decode(pt);
    } catch (e) {
        console.error('CrossPaste: decrypt failed (bad tag or key)', e);
        return null;
    }
}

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
}

// ---- storage load (runs on every SW wake) ----------------------------------
chrome.storage.local.get(
    ['relayUrl', 'shouldConnect', 'paired', 'pairCode', 'activeKeyB64',
     'pairingInProgress', 'pairingCode', 'pairingSymKeyB64',
     'pairingEcdhPrivB64', 'pairingEcdhPubB64', 'backoffMs'],
    async (result) => {
        if (result.relayUrl) relayUrl = result.relayUrl;
        if (typeof result.shouldConnect === 'boolean') shouldConnect = result.shouldConnect;
        // Preserve backoff across SW evictions so a flapping relay doesn't
        // restart at 2s on every wake and re-trigger the rate-limit storm.
        // Backoff resets to 2s only after a connection proves stable.
        if (typeof result.backoffMs === 'number' && result.backoffMs >= INITIAL_BACKOFF_MS) {
            backoffMs = Math.min(result.backoffMs, MAX_BACKOFF_MS);
        }
        chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });

        // Resume an already-paired session: reload the AES key + code so
        // reconnects re-join the room and clips stay encrypted.
        if (result.paired && result.pairCode && result.activeKeyB64) {
            try {
                activeKey = await importSymmetricKeyFromB64(result.activeKeyB64);
                pairCode = result.pairCode;
                paired = true;
                console.log('CrossPaste: resumed paired session', pairCode);
            } catch (e) {
                console.error('CrossPaste: failed to reload active key', e);
            }
        }

        // Resume a pairing interrupted by SW eviction: reload the symmetric
        // key (QR path) + ECDH keypair (type-code path) so the handshake can
        // still complete if the phone joins later.
        if (result.pairingInProgress && result.pairingCode) {
            try {
                pairCode = result.pairingCode;
                if (result.pairingSymKeyB64) {
                    symmetricKey = await importSymmetricKeyFromB64(result.pairingSymKeyB64);
                    pairingQrString = `crosspaste://pair?code=${pairCode}&key=${result.pairingSymKeyB64}`;
                }
                if (result.pairingEcdhPrivB64 && result.pairingEcdhPubB64) {
                    const privateKey = await importECDHPrivateFromB64(result.pairingEcdhPrivB64);
                    const publicKey = await importECDHPublicFromB64(result.pairingEcdhPubB64);
                    ecdhKeyPair = { privateKey, publicKey };
                }
                console.log('CrossPaste: resumed in-progress pairing', pairCode);
            } catch (e) {
                console.error('CrossPaste: failed to resume pairing', e);
            }
        }

        if (shouldConnect) connectRelay();
        updateBadge();
    }
);

chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== ALARM_NAME) return;
    if (shouldConnect && wsConnected()) {
        // Keep the WebSocket from going idle. Render's proxy (and the MV3
        // service worker itself) will drop an idle connection, which seeds a
        // reconnect -> rate-limit storm. A no-op ping every 30s keeps data
        // flowing; the relay silently ignores unknown message types.
        try { ws.send(JSON.stringify({ type: 'ping' })); } catch (e) {}
    } else if (shouldConnect && !wsConnected() && !isConnecting) {
        console.log('CrossPaste: keepalive check - reconnecting');
        connectRelay();
    }
    updateBadge();
});

function wsConnected() {
    return !!(ws && ws.readyState === WebSocket.OPEN);
}

// ---- badge -----------------------------------------------------------------
function updateBadge() {
    let text, color;
    if (!shouldConnect) {
        text = '\u2715'; color = '#ef4444';        // red X - stopped
    } else if (paired && wsConnected()) {
        text = '\u2713'; color = '#22c55e';        // green check - paired + connected
    } else {
        text = '\u21bb'; color = '#f59e0b';        // amber arrow - connecting / not paired yet
    }
    try {
        chrome.action.setBadgeText({ text });
        chrome.action.setBadgeBackgroundColor({ color });
    } catch (e) {}
}

function connectRelay() {
    if (!shouldConnect) { updateBadge(); return; }
    if (isConnecting) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (stableResetTimer) { clearTimeout(stableResetTimer); stableResetTimer = null; }
    if (ws) {
        try { ws.onclose = null; ws.onerror = null; ws.onopen = null; ws.onmessage = null; ws.close(); } catch (e) {}
        ws = null;
    }
    isConnecting = true;
    updateBadge();
    try {
        ws = new WebSocket(relayUrl);
        ws.onopen = () => {
            isConnecting = false;
            // Do NOT reset backoff here. A connection whose onOpen fires can
            // still be doomed - the relay closes rate-limited sockets right
            // after the handshake, so resetting on open pinned backoff at 2s
            // and caused a connect/disconnect storm. Backoff is reset only
            // after the connection survives STABLE_RESET_MS (matches the
            // Android service's proven approach).
            console.log('CrossPaste: connected to', relayUrl);
            updateBadge();
            // On every (re)connect, re-join our room so the relay routes our
            // encrypted clips correctly. If pairing is in progress, that room
            // is the pairing code; if paired, it's the stored code.
            if (pairCode) sendPairRegister();
            if (stableResetTimer) clearTimeout(stableResetTimer);
            stableResetTimer = setTimeout(() => {
                stableResetTimer = null;
                if (wsConnected()) {
                    backoffMs = INITIAL_BACKOFF_MS;
                    persistBackoff();
                    console.log('CrossPaste: connection stable - backoff reset');
                }
            }, STABLE_RESET_MS);
        };
        ws.onmessage = (ev) => handleRelayMessage(ev.data);
        ws.onclose = () => {
            if (stableResetTimer) { clearTimeout(stableResetTimer); stableResetTimer = null; }
            isConnecting = false;
            updateBadge();
            if (!shouldConnect) return;
            console.log(`CrossPaste: disconnected, retrying in ${backoffMs / 1000}s`);
            scheduleReconnect();
        };
        ws.onerror = (err) => console.error('CrossPaste: WS error', err);
    } catch (e) {
        isConnecting = false;
        console.error('CrossPaste: failed to connect', e);
        updateBadge();
        if (shouldConnect) scheduleReconnect();
    }
}

function persistBackoff() {
    try { chrome.storage.local.set({ backoffMs }); } catch (e) {}
}

function scheduleReconnect() {
    if (!shouldConnect) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectRelay();
    }, backoffMs);
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    persistBackoff();   // survive SW eviction so the next wake doesn't restart at 2s
}

function sendRaw(obj) {
    if (!wsConnected()) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
}

// Join (or re-join) the room for pairCode. No pubKey here - this is a plain
// room join (either we're waiting for a peer, or resuming a paired session).
function sendPairRegister() {
    sendRaw({ type: 'pair-register', code: pairCode });
}

// ---- relay message dispatch ------------------------------------------------
async function handleRelayMessage(data) {
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }

    switch (msg.type) {
        case 'pair-joined':
            // Ack from relay: we're in the room.
            console.log('CrossPaste: joined room', msg.code, 'peers:', msg.peerCount);
            break;

        case 'pair-peer-joined': {
            // A phone joined our room. Two cases:
            //   via:'qr'   -> phone scanned the QR and already has the symmetric
            //                 key. Adopt symmetricKey as activeKey.
            //   via:'code' -> phone typed the code and sent its ECDH pub key.
            //                 Derive the shared secret, adopt it, and reply with
            //                 our pub key so the phone can derive too.
            if (msg.code !== pairCode) return;
            try {
                if (msg.via === 'code' && msg.pubKey) {
                    activeKey = await deriveSharedKey(msg.pubKey);
                    const ourPub = await exportECDHPublicB64(ecdhKeyPair);
                    sendRaw({ type: 'pair-handshake', code: pairCode, pubKey: ourPub });
                    console.log('CrossPaste: ECDH done (type-code path), sent handshake');
                } else {
                    activeKey = symmetricKey;
                    console.log('CrossPaste: adopted symmetric key (QR path)');
                }
                paired = true;
                const keyB64 = await exportKeyRawB64(activeKey);
                chrome.storage.local.set({
                    paired: true,
                    pairCode,
                    activeKeyB64: keyB64,
                    pairingInProgress: false
                });
                updateBadge();
                notifyPairPage({ status: 'paired', code: pairCode });
            } catch (e) {
                console.error('CrossPaste: pair-peer-joined handling failed', e);
                notifyPairPage({ status: 'error', message: String(e) });
            }
            break;
        }

        case 'pair-handshake':
            // We only SEND pair-handshake (extension -> phone). Ignore incoming.
            break;

        case 'pair-left':
            console.log('CrossPaste: peer left', msg.code);
            break;

        case 'register-ack':
            break;

        case 'clip-encrypted': {
            // Incoming clip from the phone (or a catch-up replay from the
            // relay on reconnect). Decrypt and write to the OS clipboard.
            if (msg.code !== pairCode) return;
            if (!paired || !activeKey) {
                console.log('CrossPaste: incoming clip but not paired/keyless - dropped');
                lastReceive = { ts: Date.now(), len: 0, ok: false, method: '', error: 'dropped: not paired or no key' };
                persistLastReceive();
                return;
            }
            try {
                // NEW: image branch - decrypt bytes, write image to clipboard.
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
                if (plain == null) {
                    lastReceive = { ts: Date.now(), len: 0, ok: false, method: '', error: 'decrypt failed (bad auth tag - key mismatch?)' };
                    persistLastReceive();
                    return;
                }
                const wr = await writeToSystemClipboard(plain);
                lastReceive = { ts: Date.now(), len: plain.length, ok: wr.ok, method: wr.method, error: wr.error };
                persistLastReceive();
                console.log('CrossPaste: received + wrote clip', plain.length, 'chars (ok=' + wr.ok + (wr.method ? ' via ' + wr.method : '') + (wr.error ? ' err=' + wr.error : '') + ')');
                updateBadge();
            } catch (e) {
                console.error('CrossPaste: receive/decrypt failed', e);
                lastReceive = { ts: Date.now(), len: 0, ok: false, method: '', error: 'exception: ' + String(e) };
                persistLastReceive();
            }
            return;
        }

        default:
            break;
    }
}

// ---- pairing lifecycle (driven by pair.html via messages) ------------------
async function startPairing() {
    pairCode = generatePairCode();
    symmetricKey = await generateSymmetricKey();
    ecdhKeyPair = await generateECDHKeypair();
    paired = false;
    activeKey = null;

    const symKeyB64 = await exportKeyRawB64(symmetricKey);
    const ecdhPrivB64 = await exportECDHPrivateB64(ecdhKeyPair);
    const ecdhPubB64 = await exportECDHPublicB64(ecdhKeyPair);
    pairingQrString = `crosspaste://pair?code=${pairCode}&key=${symKeyB64}`;

    // Persist pairing-in-progress state so an SW eviction can resume it.
    await chrome.storage.local.set({
        pairingInProgress: true,
        pairingCode: pairCode,
        pairingSymKeyB64: symKeyB64,
        pairingEcdhPrivB64: ecdhPrivB64,
        pairingEcdhPubB64: ecdhPubB64,
        paired: false,
        pairCode: null,
        activeKeyB64: null
    });

    // Make sure we're connected, then join the room.
    shouldConnect = true;
    chrome.storage.local.set({ shouldConnect: true });
    if (!wsConnected()) connectRelay();
    else sendPairRegister();

    console.log('CrossPaste: pairing started', pairCode);
    updateBadge();
    return { code: pairCode, qrString: pairingQrString };
}

async function cancelPairing() {
    pairCode = null;
    symmetricKey = null;
    ecdhKeyPair = null;
    paired = false;
    activeKey = null;
    pairingQrString = null;
    await chrome.storage.local.set({
        pairingInProgress: false,
        pairingCode: null,
        pairingSymKeyB64: null,
        pairingEcdhPrivB64: null,
        pairingEcdhPubB64: null
    });
    updateBadge();
    console.log('CrossPaste: pairing cancelled');
}

async function unpair() {
    if (pairCode) sendRaw({ type: 'pair-leave', code: pairCode });
    pairCode = null;
    paired = false;
    activeKey = null;
    symmetricKey = null;
    ecdhKeyPair = null;
    pairingQrString = null;
    await chrome.storage.local.set({
        paired: false,
        pairCode: null,
        activeKeyB64: null,
        pairingInProgress: false,
        pairingCode: null,
        pairingSymKeyB64: null,
        pairingEcdhPrivB64: null,
        pairingEcdhPubB64: null
    });
    updateBadge();
    console.log('CrossPaste: unpaired');
}

// Best-effort push to the pair page (if open). The pair page also polls
// get-pair-state, which is the reliable path across SW evictions.
function notifyPairPage(payload) {
    chrome.runtime.sendMessage({ type: 'pair-page-update', ...payload }).catch(() => {});
}

// ---- sending clips ---------------------------------------------------------
async function sendToPhone(text) {
    if (paired && activeKey) {
        // Truncate so the base64 ciphertext stays under FCM's 4KB data limit.
        const clipped = text.length > CLIP_MAX_CHARS ? text.substring(0, CLIP_MAX_CHARS) : text;
        try {
            const { nonce, ciphertext } = await encryptClip(clipped);
            const ok = sendRaw({
                type: 'clip-encrypted',
                code: pairCode,
                nonce,
                ciphertext
            });
            console.log('CrossPaste: sent encrypted', clipped.length, 'chars');
            return ok;
        } catch (e) {
            console.error('CrossPaste: encrypt failed, falling back to plaintext', e);
        }
    }
    // Legacy plaintext path (unpaired). Backward compatible with old phones.
    const ok = sendRaw({ type: 'clipboard', text });
    console.log('CrossPaste: sent plaintext', text.length, 'chars');
    return ok;
}

// ---- receiving clips: write to the OS clipboard ----------------------------
// MV3 service workers have no document, so navigator.clipboard.writeText is
// not available there. We use an offscreen document (chrome.offscreen) which
// DOES have a document and can write the clipboard. navigator.clipboard
// .writeText preserves \n and leading whitespace, so code indentation from
// the phone arrives intact. The offscreen doc is created lazily and reused.
let offscreenReady = false;
// Last phone->laptop receive result. Surfaced in the popup so we can confirm
// the offscreen clipboard write actually reached the OS clipboard - that write
// is the ONE step the working laptop->phone direction never exercises, so it
// has to be observable on its own. Persisted to storage so it survives SW
// eviction (a fresh SW otherwise shows "(none)" right after receiving).
let lastReceive = { ts: 0, len: 0, ok: false, method: '', error: '' };
function persistLastReceive() {
    try { chrome.storage.local.set({ lastReceive }); } catch (e) {}
}
async function ensureOffscreen() {
    if (offscreenReady) return true;
    // hasDocument() is the supported way to check; older Chrome lacks it, so
    // fall through to createDocument (which rejects harmlessly if it exists).
    try {
        if (chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) {
            offscreenReady = true;
            return true;
        }
    } catch (e) { /* hasDocument not available - try create below */ }
    try {
        await chrome.offscreen.createDocument({
            url: 'offscreen.html',
            reasons: [chrome.offscreen.Reason.CLIPBOARD],
            justification: 'Write decrypted clipboard text received from the paired phone.'
        });
        offscreenReady = true;
        return true;
    } catch (e) {
        // "Only a single offscreen document may be created" means a previous SW
        // lifetime already created it (offscreen docs persist across evictions)
        // - treat as ready. Any OTHER error means the doc really didn't get
        // created; do NOT mark ready, so the next write retries instead of
        // silently no-op'ing forever (the old bug).
        const s = String((e && e.message) || e);
        if (/single offscreen|already exists/i.test(s)) {
            offscreenReady = true;
            return true;
        }
        console.error('CrossPaste: offscreen createDocument failed:', s);
        return false;
    }
}

async function writeToSystemClipboard(text) {
    try {
        const ready = await ensureOffscreen();
        if (!ready) {
            return { ok: false, method: '', error: 'offscreen document not created' };
        }
        const resp = await chrome.runtime.sendMessage({ type: 'write-clipboard', text });
        if (resp && resp.ok) {
            return { ok: true, method: resp.method || 'unknown', error: '' };
        }
        return { ok: false, method: '', error: (resp && resp.error) || 'write-clipboard: no response (offscreen listener missing?)' };
    } catch (e) {
        console.error('CrossPaste: clipboard write failed', e);
        return { ok: false, method: '', error: String(e) };
    }
}

// Right-click -> "Send selection to phone"
chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({
        id: 'send-selection',
        title: 'Send selection to phone',
        contexts: ['selection']
    });
});

// Extracts the active selection from the page, including from code editors
// (Monaco/CodeMirror/Ace) whose selection lives in an internal model and is
// invisible to window.getSelection(). MUST run in the page's main world
// (world: 'MAIN') - the editor APIs are on window.monaco / window.ace etc.,
// which the extension's isolated content-script world cannot see.
function extractEditorSelection() {
    // Monaco (CodeChef IDE, LeetCode, GitHub code editor, vscode.dev).
    try {
        if (window.monaco && window.monaco.editor) {
            const editors = window.monaco.editor.getEditors();
            const ed = (editors.find(function(e) { return e.hasTextFocus && e.hasTextFocus(); })) || editors[0];
            if (ed) {
                const model = ed.getModel();
                const sels = ed.getSelections();
                if (model && sels && sels.length) {
                    let t = '';
                    for (const s of sels) t += model.getValueInRange(s);
                    if (t) return t;
                }
            }
        }
    } catch (e) {}
    // CodeMirror 6.
    try {
        const el = document.querySelector('.cm-editor');
        if (el) {
            const view = el.CodeMirror6 || (el.cmView && el.cmView.view);
            if (view && view.state && view.state.selection) {
                let t = '';
                for (const r of view.state.selection.ranges) {
                    t += view.state.doc.sliceString(r.from, r.to);
                }
                if (t) return t;
            }
        }
    } catch (e) {}
    // CodeMirror 5.
    try {
        if (window.CodeMirror) {
            const els = document.querySelectorAll('.CodeMirror');
            for (const el of els) {
                const cm = el.CodeMirror;
                if (cm) { const t = cm.getSelection(); if (t) return t; }
            }
        }
    } catch (e) {}
    // Ace.
    try {
        if (window.ace && window.ace.edit) {
            const els = document.querySelectorAll('.ace_editor');
            for (const el of els) {
                const ed = window.ace.edit(el);
                if (ed) {
                    const t = ed.getSession().getTextRange(ed.getSelection().getRange());
                    if (t) return t;
                }
            }
        }
    } catch (e) {}
    // Fallback: focused textarea/input selection, then DOM selection (preserves
    // \n for plain <pre>/text where getSelection works).
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT')
        && typeof ae.selectionStart === 'number'
        && typeof ae.selectionEnd === 'number'
        && ae.selectionEnd > ae.selectionStart) {
        const sel = ae.value.substring(ae.selectionStart, ae.selectionEnd);
        if (sel) return sel;
    }
    const s = window.getSelection();
    return s ? s.toString() : '';
}

chrome.contextMenus.onClicked.addListener(async (info) => {
    if (info.menuItemId !== 'send-selection') return;
    // info.selectionText can flatten newlines / miss code-editor selections, so
    // inject into the page's MAIN world and ask the editor's own API for the
    // real selection. allFrames covers editors in iframes. activeTab (granted
    // on the context-menu click) authorizes the injection.
    let text = info.selectionText || '';
    if (info.tabId != null) {
        try {
            const results = await chrome.scripting.executeScript({
                target: { tabId: info.tabId, allFrames: true },
                world: 'MAIN',
                func: extractEditorSelection
            });
            if (Array.isArray(results)) {
                for (const r of results) {
                    if (r && typeof r.result === 'string' && r.result.length > 0) {
                        text = r.result;
                        break;
                    }
                }
            }
        } catch (e) { /* restricted page (chrome://, web store) - use selectionText */ }
    }
    if (text) sendToPhone(text);
});

// ---- popup / pair-page messages --------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'get-status') {
        (async () => {
            // lastReceive is persisted so it survives SW eviction (otherwise a
            // freshly-restarted SW reports "(none)" even right after a
            // receive). Prefer the in-memory value; fall back to storage.
            let lr = lastReceive;
            if (!lr || !lr.ts) {
                try {
                    const r = await chrome.storage.local.get('lastReceive');
                    if (r && r.lastReceive) lr = r.lastReceive;
                } catch (e) {}
            }
            sendResponse({
                connected: wsConnected(),
                isConnecting,
                shouldConnect,
                relayUrl,
                backoffMs,
                paired,
                pairCode,
                pairingInProgress: !paired && !!pairCode,
                lastReceive: lr || { ts: 0, len: 0, ok: false, method: '', error: '' }
            });
        })();
        return true;   // async
    }
    if (msg.type === 'set-relay' && msg.url) {
        relayUrl = msg.url;
        chrome.storage.local.set({ relayUrl });
        if (shouldConnect) connectRelay();
        sendResponse({ ok: true });
        return true;
    }
    if (msg.type === 'send-text' && typeof msg.text === 'string') {
        (async () => {
            if (!wsConnected() && shouldConnect) {
                connectRelay();
                await new Promise(r => setTimeout(r, 500));
            }
            const ok = await sendToPhone(msg.text);
            sendResponse({ ok });
        })();
        return true;   // async
    }
    if (msg.type === 'stop-connection') {
        shouldConnect = false;
        chrome.storage.local.set({ shouldConnect: false });
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        if (ws) {
            try { ws.onclose = null; ws.onerror = null; ws.onopen = null; ws.onmessage = null; ws.close(); } catch (e) {}
            ws = null;
        }
        isConnecting = false;
        updateBadge();
        sendResponse({ ok: true });
        return true;
    }
    if (msg.type === 'start-connection') {
        shouldConnect = true;
        chrome.storage.local.set({ shouldConnect: true });
        backoffMs = INITIAL_BACKOFF_MS;
        connectRelay();
        sendResponse({ ok: true });
        return true;
    }
    if (msg.type === 'start-pairing') {
        (async () => {
            try {
                const result = await startPairing();
                sendResponse({ ok: true, ...result });
            } catch (e) {
                sendResponse({ ok: false, error: String(e) });
            }
        })();
        return true;
    }
    if (msg.type === 'get-pair-state') {
        sendResponse({
            pairingInProgress: !paired && !!pairCode,
            paired,
            pairCode,
            qrString: pairingQrString,
            connected: wsConnected()
        });
        return true;
    }
    if (msg.type === 'cancel-pairing') {
        (async () => { await cancelPairing(); sendResponse({ ok: true }); })();
        return true;
    }
    if (msg.type === 'unpair') {
        (async () => { await unpair(); sendResponse({ ok: true }); })();
        return true;
    }
});


// NEW (auto-start): reconnect the WebSocket the moment Chrome launches.
chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.get(["room"], (r) => {
    if (r.room) {
      roomCode = r.room;
      connect();
      console.log("[crosspaste] onStartup: reconnected to room " + roomCode);
    }
  });
});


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
