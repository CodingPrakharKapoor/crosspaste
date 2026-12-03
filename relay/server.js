// CrossPaste relay v0.5.0 — bidirectional encrypted routing (text + images)
//
// v0.5.0 changes (image sync, phone -> laptop):
//   - clip-encrypted now carries an optional {mime, w, h}. The relay forwards
//     these verbatim (it already forwards the raw message string, so no parse
//     change was needed) and stores them in the 60s catch-up buffer so a
//     rejoining extension gets the image replayed with its mime intact.
//   - FCM push is SKIPPED when mime is present: FCM's data payload is capped
//     at ~4 KB, far below a 2 MB image. Offline phones miss image clips (only
//     live WebSocket delivery works for images); text clips still push.
//     The relay never decrypts (and couldn't) - mime is just a routing hint.
//
// v0.4.1 changes (phone -> laptop support):
//   - Track ws.fcmToken on pair-register. A socket that registered an FCM
//     token IS a phone; one that didn't is the extension. clip-encrypted now
//     only FCM-pushes when the sender is the extension (sender has no
//     fcmToken). This does two things:
//       1. Stops the phone from receiving its OWN outgoing clip back via FCM
//          (which would echo-loop: phone sends -> relay FCMs phone -> phone
//          writes clipboard -> listener resends).
//       2. Is correct by construction: extensions have no push channel, so a
//          phone-originated clip can only reach the extension over WebSocket.
//   - Last-clip catch-up: the relay buffers the most recent encrypted blob
//     per room (encrypted, so the relay still can't read it). When an
//     extension (a socket with no fcmToken) joins a room, it is sent the
//     buffered blob if it is < 60s old. MV3 service workers are evicted
//     constantly, so the extension frequently reconnects and would otherwise
//     miss a phone clip sent while it was asleep. Phones don't get catch-up
//     (they have FCM for offline delivery).
//
// v0.4.0 changes:
//   - Pairing rooms: devices that complete pairing join a room keyed by a
//     6-char code. Encrypted clips route ONLY within a room, so user A's
//     clips never reach user B. The relay never sees an encryption key -
//     keys travel out-of-band (embedded in the QR the phone scans) or as
//     ECDH public keys, which the relay forwards verbatim but cannot use to
//     derive the shared secret.
//   - New message types:
//       pair-register   {code, pubKey?, via?, fcmToken?}
//                         join room; existing members get pair-peer-joined
//                         (with pubKey/via for the type-code ECDH path);
//                         joiner gets pair-joined ack with peerCount.
//       pair-handshake  {code, pubKey}
//                         forwarded to other room members (ECDH pub-key
//                         exchange, extension -> phone after it derives the
//                         shared secret).
//       clip-encrypted  {code, nonce, ciphertext, mime?, w?, h?}
//                         forwarded verbatim to other room members +
//                         FCM-pushed to the room's registered phone tokens
//                         (offline push, TEXT ONLY - images skip FCM).
//                         The relay cannot decrypt this.
//       pair-leave      {code}
//                         remove sender from room + clear room phone tokens
//                         (explicit unpair).
//   - Legacy {type:'clipboard', text} still broadcasts to all non-paired
//     clients + FCM to all global tokens (single-user backward compat, so
//     an un-upgraded phone still works until the user re-pairs).
//
// Crypto is end-to-end. The relay handles only opaque base64 blobs.
//
// Flow:
//   Chrome extension ──wss──> relay ──wss──> phone   (room-routed, encrypted)
//                          relay ──FCM──> phone      (push for offline phones, text only)
//
// v0.3.3: log + rate-limit by real client IP (x-forwarded-for).
// v0.3.2: per-IP connection rate limiting (5/10s, 30s cooldown).

const http = require('http');
const WebSocket = require('ws');
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 8080;
const VERSION = '0.5.0';

// ---- Firebase credentials --------------------------------------------------
let serviceAccount;
const envVarContents = process.env.FIREBASE_SERVICE_ACCOUNT;
if (envVarContents) {
    try {
        serviceAccount = JSON.parse(envVarContents);
        console.log('Loaded Firebase credentials from FIREBASE_SERVICE_ACCOUNT env var');
    } catch (e) {
        console.error('FIREBASE_SERVICE_ACCOUNT env var is set but not valid JSON.');
        process.exit(1);
    }
} else {
    const serviceAccountPath = path.join(__dirname, 'firebase-service-account.json');
    if (!fs.existsSync(serviceAccountPath)) {
        console.error('');
        console.error('ERROR: No Firebase credentials found.');
        console.error('  Local:  place the file at relay/firebase-service-account.json');
        console.error('  Cloud:  set FIREBASE_SERVICE_ACCOUNT env var to the JSON file contents');
        console.error('');
        console.error('See docs/cloud-deploy.md for the full walkthrough.');
        console.error('');
        process.exit(1);
    }
    serviceAccount = require(serviceAccountPath);
}

admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
});

// ---- State -----------------------------------------------------------------
const phoneTokens = new Set();              // legacy global FCM tokens (unpaired)
const rooms = new Map();                    // code -> Set<ws>  (transient)
const roomPhoneTokens = new Map();          // code -> Set<fcmToken>  (persists for offline push)
const roomLastClip = new Map();             // code -> {nonce, ciphertext, mime?, w?, h?, ts}  (encrypted catch-up, <60s)
const ipConnectLog = new Map();             // ip -> [connection timestamps in ms]
const ipCooldownUntil = new Map();          // ip -> ms timestamp; reject until then

const RATE_WINDOW_MS = 10_000;              // 10 sec sliding window
const RATE_MAX_CONNS = 5;                   // max 5 connections per 10s per IP
const RATE_COOLDOWN_MS = 30_000;            // 30 sec cooldown after exceeding
const CLIP_CATCHUP_TTL_MS = 60_000;         // replay last room clip to a rejoining extension within 60s

function checkRateLimit(ip) {
    const now = Date.now();
    const cooldownUntil = ipCooldownUntil.get(ip) || 0;
    if (now < cooldownUntil) {
        return { allowed: false, reason: 'cooldown' };
    }
    const log = ipConnectLog.get(ip) || [];
    const recent = log.filter(t => now - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX_CONNS) {
        ipCooldownUntil.set(ip, now + RATE_COOLDOWN_MS);
        ipConnectLog.set(ip, []);       // reset window after cooldown trigger
        console.log(`[!] Rate limit triggered for ${ip} - cooldown ${RATE_COOLDOWN_MS / 1000}s`);
        return { allowed: false, reason: 'rate_limited' };
    }
    recent.push(now);
    ipConnectLog.set(ip, recent);
    return { allowed: true };
}

// ---- HTTP server -----------------------------------------------------------
// Render proxies HTTPS → HTTP internally. WebSocket clients connect with
// wss:// and the platform terminates TLS for us.
const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true,
            service: 'crosspaste-relay',
            version: VERSION,
            registeredPhones: phoneTokens.size,
            activeConnections: getActiveConnectionCount(),
            activeRooms: rooms.size,
            uptimeSec: Math.floor(process.uptime())
        }));
        return;
    }
    res.writeHead(404);
    res.end('Not found');
});

const wss = new WebSocket.Server({ server });

function getActiveConnectionCount() {
    let count = 0;
    wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) count++; });
    return count;
}

// Lazily create a room (code -> Set<ws>).
function getRoom(code) {
    let room = rooms.get(code);
    if (!room) { room = new Set(); rooms.set(code, room); }
    return room;
}

// Send a JSON payload to every other OPEN member of the room. Returns count.
function sendToOthersInRoom(code, senderWs, payload) {
    const room = rooms.get(code);
    if (!room) return 0;
    const str = (typeof payload === 'string') ? payload : JSON.stringify(payload);
    let n = 0;
    room.forEach(client => {
        if (client !== senderWs && client.readyState === WebSocket.OPEN) {
            try { client.send(str); n++; } catch (e) {}
        }
    });
    return n;
}

// Remove a socket from its room; delete the room if it becomes empty.
function leaveRoom(ws, code) {
    const room = rooms.get(code);
    if (!room) return;
    room.delete(ws);
    if (room.size === 0) {
        rooms.delete(code);
        roomLastClip.delete(code);   // no peers left -> drop catch-up buffer
    }
}

wss.on('connection', (ws, req) => {
    // Real client IP (see v0.3.3 note): Render's proxy is ::1 otherwise.
    const xff = req.headers['x-forwarded-for'];
    const ip = (xff && String(xff).split(',')[0].trim()) || req.socket.remoteAddress;

    const rl = checkRateLimit(ip);
    if (!rl.allowed) {
        try { ws.close(1008, rl.reason); } catch (e) {}
        return;
    }

    console.log(`[+] New connection from ${ip} (active: ${getActiveConnectionCount()})`);
    ws.pairedCode = null;   // set when the client sends pair-register

    ws.on('message', async (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw.toString());
        } catch (e) {
            return;
        }

        // ---- Pairing: join a room -----------------------------------------
        if (msg.type === 'pair-register' && msg.code) {
            const code = msg.code;
            const room = getRoom(code);
            // Tell existing members a peer joined. Forward pubKey/via so the
            // extension can run ECDH when the phone typed the code (no QR).
            sendToOthersInRoom(code, ws, {
                type: 'pair-peer-joined',
                code,
                pubKey: msg.pubKey || null,
                via: msg.via || null
            });
            room.add(ws);
            ws.pairedCode = code;
            // Remember whether THIS socket is a phone (it registered an FCM
            // token) or the extension (no token). Used by clip-encrypted to
            // decide FCM push direction and catch-up eligibility.
            ws.fcmToken = msg.fcmToken || null;
            // Bind the phone's FCM token to this room so encrypted clips can be
            // pushed even when the phone's WebSocket is offline. Persists
            // across socket disconnects (cleared only on explicit pair-leave).
            if (msg.fcmToken) {
                if (!phoneTokens.has(msg.fcmToken)) {
                    phoneTokens.add(msg.fcmToken);
                    console.log(`[+] Phone registered (total: ${phoneTokens.size})`);
                }
                let tokens = roomPhoneTokens.get(code);
                if (!tokens) { tokens = new Set(); roomPhoneTokens.set(code, tokens); }
                tokens.add(msg.fcmToken);
            }
            const peerCount = room.size - 1;
            console.log(`[+] Paired join ${code} (peers: ${peerCount})${msg.fcmToken ? ' [phone]' : ' [ext]'}`);
            try { ws.send(JSON.stringify({ type: 'pair-joined', code, peerCount })); } catch (e) {}

            // Catch-up: if an extension (no fcmToken) just joined and there is
            // a recent encrypted clip buffered for this room, replay it. MV3
            // service workers are evicted often, so the extension frequently
            // reconnects and would otherwise miss a phone clip sent while it
            // was asleep. Phones have FCM for offline delivery, so they don't
            // need catch-up (and would otherwise get their own clip echoed).
            // v0.5.0: the buffer now carries mime/w/h so an image catch-up is
            // replayed with its kind intact (the extension writes it as an
            // image, not text).
            if (!msg.fcmToken) {
                const last = roomLastClip.get(code);
                if (last && (Date.now() - last.ts) < CLIP_CATCHUP_TTL_MS) {
                    try {
                        ws.send(JSON.stringify({
                            type: 'clip-encrypted', code,
                            nonce: last.nonce, ciphertext: last.ciphertext,
                            mime: last.mime || undefined,
                            w: last.w || undefined,
                            h: last.h || undefined
                        }));
                        console.log(`[~] Catch-up replay ${code} -> rejoining extension${last.mime ? ' (image)' : ''}`);
                    } catch (e) {}
                }
            }
            return;
        }

        // ---- Pairing: ECDH handshake response (extension -> phone) -------
        // The extension received the phone's public key via pair-peer-joined,
        // derived the shared secret, and now sends its own public key back so
        // the phone can derive the same secret. Forward to other room members.
        if (msg.type === 'pair-handshake' && msg.code && msg.pubKey) {
            const delivered = sendToOthersInRoom(msg.code, ws, {
                type: 'pair-handshake',
                code: msg.code,
                pubKey: msg.pubKey
            });
            console.log(`[~] Handshake ${msg.code} -> ${delivered} peer(s)`);
            return;
        }

        // ---- Unpair: leave room + wipe room phone tokens -----------------
        if (msg.type === 'pair-leave' && msg.code) {
            leaveRoom(ws, msg.code);
            roomPhoneTokens.delete(msg.code);
            roomLastClip.delete(msg.code);
            console.log(`[-] Unpaired ${msg.code}`);
            try { ws.send(JSON.stringify({ type: 'pair-left', code: msg.code, ok: true })); } catch (e) {}
            return;
        }

        // ---- Encrypted clipboard (room-routed) ---------------------------
        // Opaque blobs: {nonce, ciphertext} are base64, plus optional
        // {mime, w, h} for image clips. The relay forwards verbatim to other
        // room members and FCM-pushes to the room's phones. It never decrypts
        // (and couldn't: it has no key).
        //
        // Direction handling (phone -> laptop support, v0.4.1):
        //   - Buffer the blob as the room's last clip so a reconnecting
        //     extension gets it on catch-up.
        //   - Only FCM-push when the sender is the extension (ws.fcmToken is
        //     null). A phone-originated clip must NOT be FCM-pushed back to
        //     the room's phones - that would echo the sender's own clip back
        //     to itself and loop. Extensions have no push channel, so a phone
        //     clip reaches them only over WebSocket (+ the catch-up buffer).
        //
        // Image handling (v0.5.0):
        //   - When msg.mime is present the payload is an image. FCM is SKIPPED
        //     entirely (FCM data payloads cap at ~4 KB; images are up to 2 MB).
        //     The image still reaches a live extension over WebSocket and is
        //     held in the 60s catch-up buffer for a reconnecting extension.
        //     Offline phones simply miss image clips - acceptable for Phase 1.
        if (msg.type === 'clip-encrypted' && msg.code && msg.nonce && msg.ciphertext) {
            const wsDelivered = sendToOthersInRoom(msg.code, ws, raw.toString());
            // Buffer for catch-up (encrypted blob; relay can't read it). Carry
            // mime/w/h so an image catch-up replays with the right kind.
            roomLastClip.set(msg.code, {
                nonce: msg.nonce,
                ciphertext: msg.ciphertext,
                mime: msg.mime || null,
                w: msg.w || null,
                h: msg.h || null,
                ts: Date.now()
            });
            let pushSent = 0, pushFailed = 0;
            // Only push to phones when the sender is NOT a phone (i.e. the
            // extension is sending a clip to an offline phone) AND the payload
            // is text (images are too big for FCM's 4 KB data limit).
            if (!ws.fcmToken && !msg.mime) {
                const tokens = roomPhoneTokens.get(msg.code);
                if (tokens) {
                    for (const token of Array.from(tokens)) {
                        try {
                            await admin.messaging().send({
                                token,
                                data: {
                                    type: 'clip-encrypted',
                                    code: msg.code,
                                    nonce: msg.nonce,
                                    ciphertext: msg.ciphertext
                                }
                            });
                            pushSent++;
                        } catch (err) {
                            pushFailed++;
                            if (err.code === 'messaging/registration-token-not-registered' ||
                                err.code === 'messaging/invalid-registration-token') {
                                tokens.delete(token);
                                phoneTokens.delete(token);
                                console.log(`[-] Removed stale FCM token`);
                            } else {
                                console.error(`[!] FCM push error:`, err.message);
                            }
                        }
                    }
                }
            }
            const dir = ws.fcmToken ? 'phone->ext' : 'ext->phone';
            const kind = msg.mime ? `image ${msg.w}x${msg.h}` : 'text';
            const fcmNote = msg.mime ? ' [FCM skipped: image]' : '';
            console.log(`[>] Encrypted clip ${msg.code} (${dir} ${kind}) ct=${msg.ciphertext.length}b | WS:${wsDelivered} FCM-ok:${pushSent} FCM-fail:${pushFailed}${fcmNote}`);
            return;
        }

        // ---- Legacy: plain FCM token register (unpaired phones) ----------
        if (msg.type === 'register' && msg.fcmToken) {
            if (!phoneTokens.has(msg.fcmToken)) {
                phoneTokens.add(msg.fcmToken);
                console.log(`[+] Phone registered (total: ${phoneTokens.size})`);
            }
            try { ws.send(JSON.stringify({ type: 'register-ack', ok: true })); } catch (e) {}
            return;
        }

        // ---- Legacy: plain clipboard broadcast (single-user compat) ------
        // Routed only to non-paired clients so an encrypted room never leaks
        // plaintext in. FCM to all global tokens.
        if (msg.type === 'clipboard' && msg.text) {
            let wsDelivered = 0;
            wss.clients.forEach(client => {
                if (client.readyState === WebSocket.OPEN && client !== ws && !client.pairedCode) {
                    try { client.send(raw.toString()); wsDelivered++; } catch (e) {}
                }
            });
            const truncated = msg.text.length > 4000
                ? msg.text.substring(0, 4000)
                : msg.text;
            let pushSent = 0, pushFailed = 0;
            for (const token of Array.from(phoneTokens)) {
                try {
                    await admin.messaging().send({
                        token,
                        data: { type: 'clipboard', text: truncated }
                    });
                    pushSent++;
                } catch (err) {
                    pushFailed++;
                    if (err.code === 'messaging/registration-token-not-registered' ||
                        err.code === 'messaging/invalid-registration-token') {
                        phoneTokens.delete(token);
                        console.log(`[-] Removed stale FCM token`);
                    } else {
                        console.error(`[!] FCM push error:`, err.message);
                    }
                }
            }
            console.log(`[>] Clipboard ${msg.text.length} chars | WS:${wsDelivered} FCM-ok:${pushSent} FCM-fail:${pushFailed}`);
        }
    });

    ws.on('close', () => {
        if (ws.pairedCode) leaveRoom(ws, ws.pairedCode);
        const remaining = getActiveConnectionCount();
        if (remaining === 0) {
            console.log(`[-] Last connection closed (active: 0)`);
        }
    });
});

function getLocalIP() {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return '127.0.0.1';
}

server.listen(PORT, () => {
    console.log('');
    console.log(`CrossPaste relay v${VERSION}`);
    console.log('========================');

    if (process.env.RENDER_EXTERNAL_URL) {
        const url = process.env.RENDER_EXTERNAL_URL;
        console.log(`Health check: ${url}/health`);
        console.log(`WebSocket URL: ${url.replace('https://', 'wss://')}`);
        console.log(`(Phones + Chrome extension connect here from anywhere)`);
    } else {
        const localIP = getLocalIP();
        console.log(`WebSocket URL:  ws://${localIP}:${PORT}`);
        console.log(`                ws://localhost:${PORT}`);
        console.log(`Health check:   http://localhost:${PORT}/health`);
        console.log(`(Use the LAN IP for same-Wi-Fi devices)`);
    }
    console.log('');
    console.log(`Rate limit: ${RATE_MAX_CONNS} conns / ${RATE_WINDOW_MS / 1000}s per IP, ${RATE_COOLDOWN_MS / 1000}s cooldown`);
    console.log(`Pairing rooms: clip-encrypted routes by code (bidirectional); relay never decrypts`);
    console.log(`Catch-up: last room clip replayed to a rejoining extension within ${CLIP_CATCHUP_TTL_MS / 1000}s`);
    console.log(`Images: clip-encrypted may carry {mime,w,h}; FCM skipped for images (too large)`);
    console.log('');
    console.log('Listening for connections...');
});
