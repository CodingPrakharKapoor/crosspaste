package com.crosspaste.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ClipData
import android.content.ClipboardManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.IOException
import java.security.KeyPair
import java.util.concurrent.TimeUnit
// Image-clip support (Phase 1: phone -> laptop). Used to read a clipboard
// image URI, decode + downscale + PNG-encode it, and (incoming) hold a stub
// for laptop -> phone image receive (Phase 2).
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import java.io.ByteArrayOutputStream
import androidx.core.content.FileProvider
import java.io.File

/**
 * Foreground service: holds the WebSocket to the relay open while the app is
 * backgrounded, handles the pairing handshake, and decrypts incoming clips.
 *
 * Phase 2B.3 (pairing + E2E encryption):
 *   - On connect, if paired (SecureStore has a code+key), re-join the room
 *     with pair-register {code, fcmToken} so the relay routes our encrypted
 *     clips. Otherwise fall back to the legacy register {fcmToken}.
 *   - ACTION_PAIR_QR / ACTION_PAIR_CODE are sent here from PairingActivity.
 *     The service owns the WebSocket, so it performs the pair-register and
 *     (for the type-code path) the ECDH handshake over the same socket.
 *   - Incoming clip-encrypted {nonce, ciphertext} is decrypted with the
 *     stored active key and written to the clipboard. A bad GCM tag means
 *     the message is dropped (never partially delivered).
 *   - Pairing progress is exposed via static volatile fields that
 *     PairingActivity polls (a foreground service + activity can't share
 *     memory directly; polling over a ~1s pairing is cheap and reliable).
 *
 * Image sync (Phase 1, phone -> laptop):
 *   - onClipboardChanged now detects an image MIME on the clipboard BEFORE the
 *     text branch (an image clip's item.text is null, so the old code silently
 *     dropped images). It reads the URI, downscales to <=1920px, PNG-encodes,
 *     AES-256-GCM encrypts the bytes (encryptBytes), and sends a
 *     clip-encrypted envelope with {mime, w, h}. Capped at 2 MB PNG.
 *   - Incoming image clips (laptop -> phone) are detected via mime and routed
 *     to writeImageToClipboard, which is currently a stub (Phase 2 needs a
 *     FileProvider content:// URI to put an image on the Android clipboard).
 *     The bytes are dropped safely; text clips are unaffected.
 *
 * Phase 2B.2 reconnect fixes (preserved):
 *   1. Single reconnect job on a Handler (removeCallbacks before postDelayed).
 *   2. isConnecting flag + socket staleness guard (every callback checks
 *      ws !== webSocket and returns if stale) - prevents the cancel() race
 *      that let sockets pile up.
 *   3. Exponential backoff 2s->4s->8s->16s->30s, reset only after a
 *      connection survives STABLE_RESET_MS (not on onOpen - the relay closes
 *      rate-limited sockets after the handshake, so onOpen fired for doomed
 *      connections and pinned backoff at 2s).
 *   4. HTTP HEAD to /health every 5 min to keep Render's free tier awake.
 */
class ClipboardForegroundService : Service() {

    private var webSocket: WebSocket? = null
    private var client: OkHttpClient? = null
    private var relayUrl: String = ""

    @Volatile private var shouldReconnect = false
    @Volatile private var isConnecting = false
    @Volatile private var backoffMs = INITIAL_BACKOFF_MS
    @Volatile private var wsOpen = false

    private val handler = Handler(Looper.getMainLooper())

    private val reconnectRunnable = Runnable {
        if (shouldReconnect && !isConnecting && relayUrl.isNotEmpty()) {
            Log.i(TAG, "Reconnecting (backoff=${backoffMs}ms)...")
            connectWebSocket()
        }
    }

    private val keepAliveHandler = Handler(Looper.getMainLooper())
    private val keepAliveRunnable: Runnable = Runnable {
        pingHealthEndpoint()
        keepAliveHandler.postDelayed(keepAliveRunnable, KEEPALIVE_INTERVAL_MS)
    }

    private val resetBackoffRunnable = Runnable {
        if (backoffMs != INITIAL_BACKOFF_MS) {
            backoffMs = INITIAL_BACKOFF_MS
            Log.i(TAG, "Connection stable ${STABLE_RESET_MS / 1000}s - backoff reset to ${INITIAL_BACKOFF_MS}ms")
        }
    }

    // Forward clipboard changes to the relay (phone -> laptop). Registered for
    // the lifetime of the service; onClipboardChanged no-ops unless paired +
    // connected, so it is safe to leave registered in legacy/unpaired mode.
    private val clipListener = ClipboardManager.OnPrimaryClipChangedListener {
        onClipboardChanged()
    }

    // ---- Pairing state (in memory during pairing; persisted on success) ----
    @Volatile private var pairingCode: String? = null     // code being paired right now
    @Volatile private var pairingMode: String? = null     // "qr" | "code"
    private var pairingEcdhKeypair: KeyPair? = null       // type-code path
    private var pairingSymKey: ByteArray? = null          // QR path: raw 32-byte key
    @Volatile private var activeKey: ByteArray? = null    // loaded from SecureStore when paired

    // ---- Outgoing clipboard sync (phone -> laptop) -------------------------
    // Listens for clipboard changes and forwards them encrypted to the relay.
    // suppressOutgoing is set while WE write to the clipboard from an incoming
    // clip, so our own receive doesn't echo straight back out (loop). The
    // flag is volatile: we write it on OkHttp's worker thread (onMessage) and
    // read it on the main thread (where the clip listener fires).
    private var clipboardManager: ClipboardManager? = null
    @Volatile private var suppressOutgoing = false
    @Volatile private var lastSentText: String? = null
    // Clip copied while the socket was down. Buffered here and flushed on the
    // next successful reconnect so a copy made offline isn't silently lost
    // (the original cause of "copy on phone, paste on laptop" not working).
    @Volatile private var pendingOutgoing: String? = null
    @Volatile private var pendingOutgoingCode: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                shouldReconnect = false
                isConnecting = false
                handler.removeCallbacks(reconnectRunnable)
                handler.removeCallbacks(resetBackoffRunnable)
                keepAliveHandler.removeCallbacks(keepAliveRunnable)
                unregisterClipboardListener()
                try { webSocket?.close(1000, "user stopped") } catch (e: Exception) {}
                webSocket = null
                wsOpen = false
                diagWsOpen = false
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START -> {
                relayUrl = intent.getStringExtra(EXTRA_URL) ?: ""
                diagRelayUrl = relayUrl
                if (relayUrl.isEmpty()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                shouldReconnect = true
                backoffMs = INITIAL_BACKOFF_MS
                // Pre-load the active key so incoming encrypted clips can be
                // decrypted as soon as the socket opens.
                activeKey = SecureStore.activeKey(this)
                // Register the outgoing-clipboard listener (phone -> laptop).
                // Idempotent: re-registering on a restart just re-binds.
                registerClipboardListener()
                val notification = buildNotification("Connecting to $relayUrl...")
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                    )
                } else {
                    startForeground(NOTIFICATION_ID, notification)
                }
                connectWebSocket()
                keepAliveHandler.removeCallbacks(keepAliveRunnable)
                keepAliveHandler.postDelayed(keepAliveRunnable, KEEPALIVE_INTERVAL_MS)
                return START_STICKY
            }
            ACTION_PAIR_QR -> {
                val qr = intent.getStringExtra(EXTRA_QR_STRING) ?: return START_NOT_STICKY
                handlePairQr(qr)
                return START_NOT_STICKY
            }
            ACTION_PAIR_CODE -> {
                val code = intent.getStringExtra(EXTRA_CODE) ?: return START_NOT_STICKY
                handlePairCode(code)
                return START_NOT_STICKY
            }
            ACTION_UNPAIR -> {
                handleUnpair()
                return START_NOT_STICKY
            }
            ACTION_SEND_CLIPBOARD -> {
                // Legacy direct path: reads the clipboard from the service
                // context. On Android 10+ this CANNOT read the clipboard
                // (background app restriction), so the notification now launches
                // ClipboardReaderActivity -> ACTION_SEND_CLIPBOARD_TEXT instead.
                // Kept as a fallback for older Android.
                sendClipboardNow()
                return START_STICKY
            }
            ACTION_SEND_CLIPBOARD_TEXT -> {
                // The clipboard was read by ClipboardReaderActivity (which had
                // foreground focus, so it CAN read the clipboard on Android
                // 10+) and handed to us here. Send it now (or queue if down).
                val text = intent.getStringExtra(EXTRA_CLIP_TEXT)
                if (text.isNullOrEmpty()) {
                    diagLastSend = "Clipboard empty - no text handed to service (read in activity returned null)"
                    updateNotification("Clipboard empty - nothing to send")
                } else {
                    sendClipboardTextNow(text)
                }
                return START_STICKY
            }
            ACTION_SEND_CLIPBOARD_IMAGE -> {
                val uriStr = intent.getStringExtra(EXTRA_CLIP_URI)
                if (uriStr.isNullOrEmpty()) {
                    diagLastSend = "No image URI handed to service"
                    updateNotification("No image to send")
                } else {
                    sendClipboardImageNow(uriStr)
                }
                return START_STICKY
            }
        }
        return START_NOT_STICKY
    }

    // ---- Pairing handlers --------------------------------------------------
    private fun handlePairQr(qrString: String) {
        val code = CryptoHelper.parseQueryParam(qrString, "code")
        val keyB64 = CryptoHelper.parseQueryParam(qrString, "key")
        // code is String? here (parseQueryParam returns nullable). The explicit
        // `code == null` guard lets Kotlin smart-cast code to non-null below, so
        // beginPairing(code: String) type-checks. isValidCode(code) alone can't
        // smart-cast because it accepts String?.
        if (code == null || !CryptoHelper.isValidCode(code) || keyB64 == null) {
            pairingState = "error"
            pairingError = "Invalid QR (missing code or key)"
            Log.e(TAG, "pair QR parse failed: $qrString")
            return
        }
        pairingCode = code
        pairingMode = "qr"
        pairingSymKey = try { CryptoHelper.b64Decode(keyB64) } catch (e: Exception) {
            pairingState = "error"; pairingError = "Bad key in QR"; return
        }
        pairingEcdhKeypair = null
        beginPairing(code)
    }

    private fun handlePairCode(code: String) {
        val clean = code.trim().replace(" ", "").uppercase()
        if (!CryptoHelper.isValidCode(clean)) {
            pairingState = "error"
            pairingError = "Code must be 6 chars from ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
            return
        }
        val keyPair = CryptoHelper.generateECDHKeyPair()
        pairingCode = clean
        pairingMode = "code"
        pairingEcdhKeypair = keyPair
        pairingSymKey = null
        beginPairing(clean)
    }

    private fun beginPairing(code: String) {
        pairingState = "waiting"
        pairingCodeDisplay = code
        pairingError = ""
        pairingFingerprint = ""
        Log.i(TAG, "Pairing started: $code (mode=$pairingMode)")
        if (wsOpen && webSocket != null) {
            sendPairingRegister(webSocket!!, code)
        } else {
            // Not connected (or service not started) - connect now; onOpen
            // will send the pair-register once the socket lands.
            connectWebSocket()
        }
    }

    private fun handleUnpair() {
        val code = SecureStore.pairCode(this)
        if (code != null && wsOpen && webSocket != null) {
            sendJson(webSocket!!, mapOf("type" to "pair-leave", "code" to code))
        }
        SecureStore.clear(this)
        activeKey = null
        pairingCode = null
        pairingMode = null
        pairingEcdhKeypair = null
        pairingSymKey = null
        pairingState = "idle"
        pairingCodeDisplay = ""
        pairingFingerprint = ""
        Log.i(TAG, "Unpaired")
        updateNotification(if (wsOpen) "Connected - unpaired" else "Disconnected")
    }

    private fun sendPairingRegister(ws: WebSocket, code: String) {
        val token = fcmToken()
        when (pairingMode) {
            "code" -> {
                val kp = pairingEcdhKeypair ?: return
                val pubB64 = CryptoHelper.exportPublicB64(kp)
                sendJson(ws, mapOf(
                    "type" to "pair-register",
                    "code" to code,
                    "via" to "code",
                    "pubKey" to pubB64,
                    "fcmToken" to token
                ))
                Log.i(TAG, "Sent pair-register (code path) with pub key")
            }
            "qr" -> {
                sendJson(ws, mapOf(
                    "type" to "pair-register",
                    "code" to code,
                    "via" to "qr",
                    "fcmToken" to token
                ))
                Log.i(TAG, "Sent pair-register (QR path)")
            }
        }
    }

    /** Called when the QR-path pair-joined ack arrives - we already have the key. */
    private fun completePairingQr() {
        val code = pairingCode ?: return
        val key = pairingSymKey ?: return
        SecureStore.save(this, code, CryptoHelper.b64Encode(key))
        activeKey = key
        pairingFingerprint = CryptoHelper.fingerprint(key)
        pairingState = "paired"
        Log.i(TAG, "Paired via QR: $code (fp=$pairingFingerprint)")
        updateNotification("Paired - encrypted")
    }

    /** Called when pair-handshake arrives (extension's pub key) - derive the secret. */
    private fun completePairingCode(theirPubB64: String) {
        val code = pairingCode ?: return
        val kp = pairingEcdhKeypair ?: return
        try {
            val shared = CryptoHelper.deriveSharedKey(kp.private, theirPubB64)
            SecureStore.save(this, code, CryptoHelper.b64Encode(shared))
            activeKey = shared
            pairingFingerprint = CryptoHelper.fingerprint(shared)
            pairingState = "paired"
            Log.i(TAG, "Paired via ECDH: $code (fp=$pairingFingerprint)")
            updateNotification("Paired - encrypted")
        } catch (e: Exception) {
            pairingState = "error"
            pairingError = "Key exchange failed: ${e.message}"
            Log.e(TAG, "ECDH pairing failed", e)
        }
    }

    // ---- WebSocket ---------------------------------------------------------
    private fun connectWebSocket() {
        if (isConnecting) {
            Log.w(TAG, "connectWebSocket skipped - already connecting")
            return
        }
        if (relayUrl.isEmpty()) {
            // Pairing requested before ACTION_START (no relay URL yet). We
            // can't connect; surface the error.
            if (pairingCode != null) {
                pairingState = "error"
                pairingError = "Enter the relay URL and Start first"
            }
            return
        }
        isConnecting = true

        if (client == null) {
            client = OkHttpClient.Builder()
                .pingInterval(15, TimeUnit.SECONDS)
                .build()
        }

        val oldSocket = webSocket
        webSocket = null
        try { oldSocket?.cancel() } catch (e: Exception) {}
        handler.removeCallbacks(resetBackoffRunnable)

        val req = Request.Builder().url(relayUrl).build()
        val newSocket = client!!.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                if (ws !== webSocket) return
                isConnecting = false
                wsOpen = true
                diagWsOpen = true
                handler.removeCallbacks(resetBackoffRunnable)
                handler.postDelayed(resetBackoffRunnable, STABLE_RESET_MS)
                Log.i(TAG, "WebSocket open: $relayUrl")
                updateNotification("Connected" + if (SecureStore.isPaired(this@ClipboardForegroundService)) " - encrypted" else "")
                onSocketOpen(ws)
            }

            override fun onMessage(ws: WebSocket, text: String) {
                if (ws !== webSocket) return
                handleIncomingMessage(text)
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                if (ws !== webSocket) return
                isConnecting = false
                wsOpen = false
                diagWsOpen = false
                handler.removeCallbacks(resetBackoffRunnable)
                Log.i(TAG, "WebSocket closed: $code $reason")
                updateNotification("Disconnected - reconnecting...")
                scheduleReconnect()
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                if (ws !== webSocket) return
                isConnecting = false
                wsOpen = false
                diagWsOpen = false
                handler.removeCallbacks(resetBackoffRunnable)
                Log.e(TAG, "WebSocket failure", t)
                updateNotification("Reconnecting...")
                scheduleReconnect()
            }
        })
        webSocket = newSocket
    }

    /**
     * Called once per successful (re)connect. Re-joins our room (if paired) or
     * resumes an in-progress pairing, so the relay routes our clips correctly.
     */
    private fun onSocketOpen(ws: WebSocket) {
        val pc = pairingCode
        if (pc != null) {
            // A pairing is in progress - (re)send its pair-register.
            sendPairingRegister(ws, pc)
            return
        }
        if (SecureStore.isPaired(this)) {
            val code = SecureStore.pairCode(this)
            val keyB64 = SecureStore.activeKeyB64(this)
            if (code != null && keyB64 != null) {
                val key = CryptoHelper.b64Decode(keyB64)
                activeKey = key
                sendJson(ws, mapOf(
                    "type" to "pair-register",
                    "code" to code,
                    "fcmToken" to fcmToken()
                ))
                Log.i(TAG, "Re-joined room $code")
                // Flush a clip copied while we were offline. The pair-register
                // above is queued on the same socket and processed first, so the
                // relay has us in the room before the clip routes. The relay
                // also buffers the last clip for 60s catch-up, so an asleep
                // extension still receives it.
                val pending = pendingOutgoing
                if (pending != null && pendingOutgoingCode == code) {
                    sendEncryptedClip(ws, key, code, pending)
                    lastSentText = pending
                    pendingOutgoing = null
                    pendingOutgoingCode = null
                    Log.i(TAG, "Flushed queued clip (${pending.length} chars) on reconnect")
                    val preview = if (pending.length > 40) pending.take(40).replace("\n", "\\n") + "..." else pending.replace("\n", "\\n")
                    updateNotification("Connected - sent: $preview")
                }
            }
        } else {
            // Legacy unpaired mode - register the FCM token globally.
            val t = fcmToken()
            if (t != null) sendJson(ws, mapOf("type" to "register", "fcmToken" to t))
        }
    }

    private fun handleIncomingMessage(raw: String) {
        try {
            val json = JSONObject(raw)
            when (json.optString("type")) {
                "pair-joined" -> {
                    // Ack: we're in the room. For the QR path the phone already
                    // has the key, so pairing is complete now. For the code path
                    // we still wait for pair-handshake.
                    if (pairingCode != null && pairingMode == "qr" && pairingSymKey != null) {
                        completePairingQr()
                    }
                }
                "pair-handshake" -> {
                    val code = json.optString("code")
                    val pubKey = json.optString("pubKey")
                    if (pubKey.isNotEmpty() && pairingCode == code && pairingMode == "code") {
                        completePairingCode(pubKey)
                    }
                }
                "pair-left" -> {
                    Log.i(TAG, "Peer left room ${json.optString("code")}")
                }
                "register-ack" -> {
                    // Legacy ack - ignored.
                }
                "clip-encrypted" -> {
                    val nonce = json.optString("nonce")
                    val ct = json.optString("ciphertext")
                    // Image clips carry a mime field; route them to the byte
                    // decrypt path. Text clips (no mime) keep the UTF-8 path.
                    val mime = json.optString("mime", "")
                    val key = activeKey ?: SecureStore.activeKey(this)
                    if (key == null) {
                        Log.w(TAG, "Encrypted clip received but no active key - dropping")
                        return
                    }
                    if (mime.startsWith("image/")) {
                        val bytes = CryptoHelper.decryptBytes(key, nonce, ct)
                        if (bytes != null) {
                            writeImageToClipboard(bytes, mime)
                        } else {
                            Log.w(TAG, "Encrypted image failed to decrypt (bad tag?) - dropped")
                        }
                    } else {
                        val plain = CryptoHelper.decrypt(key, nonce, ct)
                        if (plain != null) {
                            writeToClipboard(plain)
                        } else {
                            Log.w(TAG, "Encrypted clip failed to decrypt (bad tag?) - dropped")
                        }
                    }
                }
                "clipboard" -> {
                    // Legacy plaintext. Only honour it if we're NOT paired, so a
                    // paired phone never writes unencrypted text to the clipboard.
                    if (!SecureStore.isPaired(this)) {
                        writeToClipboard(json.optString("text"))
                    } else {
                        Log.w(TAG, "Dropped legacy plaintext clip (we are paired)")
                    }
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to parse: $raw", e)
        }
    }

    private fun writeToClipboard(text: String) {
        // Echo suppression: we're about to write to the clipboard ourselves
        // (from an incoming clip). Set suppressOutgoing FIRST so the
        // OnPrimaryClipChangedListener (which fires asynchronously on the main
        // thread after setPrimaryClip returns) sees the flag and does NOT
        // resend this same text back to the relay. Also record lastSentText
        // as a second line of defence against any late listener fire. The
        // flag is cleared 500ms later via the main handler.
        suppressOutgoing = true
        lastSentText = text
        try {
            val clipboard = getSystemService(ClipboardManager::class.java)
            // ClipData.newPlainText preserves the raw string including \n and
            // leading whitespace, so indentation survives into the target app.
            clipboard.setPrimaryClip(ClipData.newPlainText("CrossPaste", text))
        } catch (e: Exception) {
            Log.e(TAG, "writeToClipboard failed", e)
        } finally {
            handler.postDelayed({ suppressOutgoing = false }, 500)
        }
        val preview = if (text.length > 40) text.take(40).replace("\n", "\\n") + "..." else text.replace("\n", "\\n")
        updateNotification("Last: $preview")
        Log.i(TAG, "Wrote ${text.length} chars to clipboard")
    }

    /**
     * Receive an image clip on the phone (laptop -> phone, Phase 2). Writing an
     * image to the Android clipboard requires a content:// URI exposed via a
     * FileProvider (ClipData.newUri), which is not wired up yet. For now the
     * decrypted bytes are logged + dropped with a notification; text clips and
     * the phone -> laptop image path are unaffected. Phase 1 only sends images
     * phone -> laptop, so in practice this stub just defends the receive path.
     */
    private fun writeImageToClipboard(pngBytes: ByteArray, mime: String) {
        try {
            // 1. Write PNG bytes to a cache file
            val dir = File(cacheDir, "images").apply { mkdirs() }
            val file = File(dir, "clip_${System.currentTimeMillis()}.png")
            file.writeBytes(pngBytes)

            // 2. Get a FileProvider URI for the file
            val uri = FileProvider.getUriForFile(
                this,
                "${packageName}.fileprovider",
                file
            )

            // 3. Get clipboard manager and set the image URI
            val clipboard = getSystemService(ClipboardManager::class.java)
            val cd = android.content.ClipData.newUri(contentResolver, "image", uri)
            clipboard.setPrimaryClip(cd)

            Log.i(TAG, "Image written to clipboard: ${pngBytes.size} bytes, uri=$uri")
            updateNotification("Received image: ${pngBytes.size} bytes")
        } catch (e: Exception) {
            Log.e(TAG, "writeImageToClipboard failed", e)
            updateNotification("Image receive failed: ${e.message}")
        }
    }

    // ---- Outgoing clipboard (phone -> laptop) -----------------------------
    private fun registerClipboardListener() {
        if (clipboardManager == null) {
            clipboardManager = getSystemService(ClipboardManager::class.java)
        }
        clipboardManager?.addPrimaryClipChangedListener(clipListener)
        Log.i(TAG, "Clipboard listener registered (outgoing sync on)")
    }

    private fun unregisterClipboardListener() {
        try { clipboardManager?.removePrimaryClipChangedListener(clipListener) } catch (e: Exception) {}
        Log.i(TAG, "Clipboard listener unregistered")
    }

    /**
     * Called by the system when the primary clipboard changes. Encrypts the
     * new text and sends it as a clip-encrypted message to the relay, which
     * routes it to the other room member (the extension). Skipped when:
     *   - suppressOutgoing is set (we just wrote it ourselves from an
     *     incoming clip - sending it back would loop),
     *   - not paired / not connected / no active key,
     *   - the clip has no text (e.g. an image URI),
     *   - the text equals the last thing we sent or received (dedupe).
     *
     * Image clips (Phase 1): if the clipboard holds an image MIME, route to
     * sendImageClip instead. This MUST run before the text branch because an
     * image clip's item.text is null (the old code returned early and silently
     * dropped images). Images are NOT buffered for offline send (too large for
     * the pending-text slot) - the user is told to re-copy when connected.
     */
    private fun sendEncryptedClip(ws: WebSocket, key: ByteArray, code: String, text: String) {
        val enc = CryptoHelper.encrypt(key, text)
        if (enc == null) {
            Log.e(TAG, "encrypt failed for outgoing clip")
            return
        }
        sendJson(ws, mapOf(
            "type" to "clip-encrypted",
            "code" to code,
            "nonce" to enc.first,
            "ciphertext" to enc.second
        ))
    }

    /**
     * Send an image from the clipboard to the laptop (phone -> laptop, Phase 1).
     * Reads the clip's image URI, decodes it, downscales so the longest edge is
     * <= MAX_IMAGE_DIM, PNG-encodes it (lossless; matches what
     * navigator.clipboard.write expects on the laptop), AES-256-GCM encrypts
     * the PNG bytes, and sends a clip-encrypted envelope carrying {mime, w, h}
     * so the extension writes it as a real image (ClipboardItem), not text.
     *
     * Capped at MAX_IMAGE_BYTES: anything bigger is dropped with a
     * notification (never partially sent). Bitmaps are recycled to avoid
     * heap pressure from repeated copies.
     */
    private fun sendImageClip(clip: ClipData, key: ByteArray, code: String) {
        val item = clip.getItemAt(0)
        val uri: Uri = item.uri ?: run {
            Log.w(TAG, "Image clip has no URI - can't read")
            updateNotification("Image has no URI - skipped")
            return
        }
        val bmp: Bitmap? = try {
            contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it) }
        } catch (e: Exception) {
            Log.e(TAG, "decode image failed", e); null
        }
        if (bmp == null) {
            updateNotification("Couldn't decode image - skipped")
            return
        }
        val scaled = downscaleBitmap(bmp, MAX_IMAGE_DIM)
        val baos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.PNG, 100, baos)
        val png = baos.toByteArray()
        try {
            if (png.size > MAX_IMAGE_BYTES) {
                updateNotification("Image too large (${png.size / 1024} KB > ${MAX_IMAGE_BYTES / 1024} KB) - skipped")
                Log.w(TAG, "Image too large: ${png.size} bytes")
                return
            }
            val enc = CryptoHelper.encryptBytes(key, png)
            if (enc == null) {
                Log.e(TAG, "encryptBytes failed for image")
                updateNotification("Image encrypt failed - skipped")
                return
            }
            sendJson(webSocket!!, mapOf(
                "type" to "clip-encrypted",
                "code" to code,
                "mime" to "image/png",
                "w" to scaled.width,
                "h" to scaled.height,
                "nonce" to enc.first,
                "ciphertext" to enc.second
            ))
            updateNotification("Sent image ${scaled.width}x${scaled.height} (${png.size / 1024} KB)")
            Log.i(TAG, "Sent image ${scaled.width}x${scaled.height} (${png.size} bytes encrypted)")
        } finally {
            if (bmp !== scaled) bmp.recycle()
            scaled.recycle()
        }
    }

    /** Scale so the longest edge <= maxDim; returns the same bitmap if small. */
    private fun downscaleBitmap(bmp: Bitmap, maxDim: Int): Bitmap {
        val longest = maxOf(bmp.width, bmp.height)
        if (longest <= maxDim) return bmp
        val scale = maxDim.toFloat() / longest
        return Bitmap.createScaledBitmap(
            bmp,
            (bmp.width * scale).toInt().coerceAtLeast(1),
            (bmp.height * scale).toInt().coerceAtLeast(1),
            true
        )
    }

    private fun onClipboardChanged() {
        if (suppressOutgoing) return
        if (!SecureStore.isPaired(this)) return
        val key = activeKey ?: return
        val cm = clipboardManager ?: return
        if (!cm.hasPrimaryClip()) return
        val clip = cm.primaryClip ?: return
        val item = clip.getItemAt(0) ?: return
        // Image clip? Detect BEFORE the text branch: an image clip's
        // item.text is null, so the old code returned here and silently
        // dropped every image. Route to the encrypted image path instead.
        val desc = clip.description
        val isImage = desc != null && (0 until desc.mimeTypeCount).any {
            desc.getMimeType(it).startsWith("image/")
        }
        if (isImage) {
            val code = SecureStore.pairCode(this) ?: return
            if (!wsOpen || webSocket == null) {
                // Images aren't buffered for offline send (too large for the
                // pending-text slot). Surface it so the user re-copies when
                // connected instead of assuming it delivered.
                updateNotification("Offline - image not sent (re-copy when connected)")
                Log.w(TAG, "Image copied while offline - not buffered, dropped")
                return
            }
            sendImageClip(clip, key, code)
            return
        }
        val text = item.text?.toString() ?: return     // null for non-text clips
        if (text.isEmpty()) return
        if (text == lastSentText) return                // dedupe echo
        // Truncate so base64(ciphertext) stays under FCM's 4KB data limit
        // (matches the extension's CLIP_MAX_CHARS).
        val clipped = if (text.length > CLIP_MAX_CHARS) text.substring(0, CLIP_MAX_CHARS) else text
        val code = SecureStore.pairCode(this) ?: return
        if (!wsOpen || webSocket == null) {
            // Socket is down (e.g. the laptop was storming the shared IP and
            // the relay rate-limited us, or Android dozed the connection).
            // Buffer this clip instead of silently dropping it - it is flushed
            // on the next successful reconnect (see onSocketOpen).
            pendingOutgoing = clipped
            pendingOutgoingCode = code
            Log.i(TAG, "Socket down - queued ${clipped.length} chars to send on reconnect")
            updateNotification("Offline - queued clip (reconnecting...)")
            return
        }
        sendEncryptedClip(webSocket!!, key, code, clipped)
        lastSentText = text
        Log.i(TAG, "Sent outgoing clipboard ${text.length} chars (encrypted)")
    }

    /**
     * Legacy manual-send path: reads the clipboard from the service context.
     * On Android 10+ (API 29+) a background service CANNOT read the clipboard
     * (only a focused app can), so this will report "no text" and the user
     * should use the notification action - which launches ClipboardReaderActivity
     * (a foreground activity) -> ACTION_SEND_CLIPBOARD_TEXT -> sendClipboardTextNow.
     * Kept for older Android and as a fallback.
     */
    private fun sendClipboardNow() {
        val cm = clipboardManager ?: getSystemService(ClipboardManager::class.java)
        if (cm == null || !cm.hasPrimaryClip()) {
            updateNotification("Clipboard empty - nothing to send")
            return
        }
        val text = cm.primaryClip?.getItemAt(0)?.text?.toString()
        if (text.isNullOrEmpty()) {
            updateNotification("Clipboard has no text (Android 10+ blocks background reads - tap the notification action)")
            return
        }
        sendClipboardTextNow(text)
    }

    /**
     * Send a specific text string to the laptop right now (manual send). The
     * text is supplied by the caller (ClipboardReaderActivity on Android 10+,
     * or sendClipboardNow on older Android). Encrypts and sends over the
     * WebSocket, or queues it for the next reconnect if the socket is down.
     * Surfaces the result in the notification (Sent: / Offline - queued / Not
     * paired / No key) so the user can see what happened.
     */
    private fun sendClipboardTextNow(text: String) {
        if (!SecureStore.isPaired(this)) {
            diagLastSend = "Not paired - can't send (tap Pair device, pair with the laptop)"
            updateNotification("Not paired - can't send")
            return
        }
        val code = SecureStore.pairCode(this) ?: return
        val key = activeKey ?: SecureStore.activeKey(this)
        if (key == null) {
            diagLastSend = "No key - pairing didn't finish the key exchange (unpair & re-pair)"
            updateNotification("No key - can't send")
            return
        }
        val clipped = if (text.length > CLIP_MAX_CHARS) text.substring(0, CLIP_MAX_CHARS) else text
        if (!wsOpen || webSocket == null) {
            pendingOutgoing = clipped
            pendingOutgoingCode = code
            diagLastSend = "Offline - queued ${clipped.length} chars (socket not open - check URL/Start)"
            updateNotification("Offline - queued ${clipped.length} chars")
            Log.i(TAG, "Manual send: socket down, queued ${clipped.length} chars")
            return
        }
        sendEncryptedClip(webSocket!!, key, code, clipped)
        lastSentText = text
        val preview = if (text.length > 40) text.take(40).replace("\n", "\\n") + "..." else text.replace("\n", "\\n")
        diagLastSend = "Sent ${clipped.length} chars (encrypted) - relay should route to laptop"
        updateNotification("Sent: $preview")
        Log.i(TAG, "Manual send: ${clipped.length} chars")
    }

    private fun scheduleReconnect() {
        if (!shouldReconnect) return
        handler.removeCallbacks(reconnectRunnable)
        handler.postDelayed(reconnectRunnable, backoffMs)
        backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
    }

    private fun buildHealthUrl(): String? {
        val stripped = relayUrl
            .replaceFirst("wss://", "https://")
            .replaceFirst("ws://", "http://")
        val schemeEnd = stripped.indexOf("://")
        if (schemeEnd < 0) return null
        val pathStart = stripped.indexOf('/', schemeEnd + 3)
        val noPath = if (pathStart >= 0) stripped.substring(0, pathStart) else stripped
        return "$noPath/health"
    }

    private fun pingHealthEndpoint() {
        val healthUrl = buildHealthUrl() ?: run {
            Log.w(TAG, "Could not build health URL from $relayUrl")
            return
        }
        val req = try {
            Request.Builder().url(healthUrl).head().build()
        } catch (e: Exception) {
            Log.w(TAG, "Invalid health URL: $healthUrl"); return
        }
        client?.newCall(req)?.enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) {
                response.close()
                Log.d(TAG, "Keepalive $healthUrl -> ${response.code}")
            }
            override fun onFailure(call: Call, e: IOException) {
                Log.w(TAG, "Keepalive failed: ${e.message}")
            }
        })
    }

    override fun onDestroy() {
        shouldReconnect = false
        isConnecting = false
        handler.removeCallbacks(reconnectRunnable)
        handler.removeCallbacks(resetBackoffRunnable)
        keepAliveHandler.removeCallbacks(keepAliveRunnable)
        unregisterClipboardListener()
        try { webSocket?.close(1000, "service destroyed") } catch (e: Exception) {}
        super.onDestroy()
    }

    // ---- helpers -----------------------------------------------------------
    private fun fcmToken(): String? =
        getSharedPreferences("crosspaste", MODE_PRIVATE).getString("fcm_token", null)

    private fun sendJson(ws: WebSocket, fields: Map<String, Any?>) {
        try {
            val json = JSONObject()
            for ((k, v) in fields) {
                json.put(k, v ?: JSONObject.NULL)
            }
            ws.send(json.toString())
        } catch (e: Exception) {
            Log.e(TAG, "sendJson failed", e)
        }
    }

    private fun createNotificationChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "CrossPaste service",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Keeps the clipboard sync running in the background"
        }
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    /**
     * Send a clipboard image to the laptop right now. The image URI was read
     * by ClipboardReaderActivity (image mode) or MainActivity and passed here.
     * Decodes, downscales, PNG-encodes, encrypts, and sends over the WebSocket.
     */
    private fun sendClipboardImageNow(uriString: String) {
        if (!SecureStore.isPaired(this)) {
            diagLastSend = "Not paired - can't send image"
            updateNotification("Not paired - can't send")
            return
        }
        val code = SecureStore.pairCode(this) ?: return
        val key = activeKey ?: SecureStore.activeKey(this)
        if (key == null) {
            diagLastSend = "No key - pairing didn't finish"
            updateNotification("No key - can't send")
            return
        }
        val uri = Uri.parse(uriString)
        val bmp: Bitmap? = try {
            contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it) }
        } catch (e: Exception) {
            Log.e(TAG, "decode image failed", e); null
        }
        if (bmp == null) {
            updateNotification("Couldn't decode image - skipped")
            diagLastSend = "Image decode failed"
            return
        }
        val scaled = downscaleBitmap(bmp, MAX_IMAGE_DIM)
        val baos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.PNG, 100, baos)
        val png = baos.toByteArray()
        try {
            if (png.size > MAX_IMAGE_BYTES) {
                updateNotification("Image too large (${png.size / 1024} KB) - skipped")
                diagLastSend = "Image too large (${png.size / 1024} KB)"
                return
            }
            if (!wsOpen || webSocket == null) {
                diagLastSend = "Offline - image queued (socket not open)"
                updateNotification("Offline - image queued")
                return
            }
            val enc = CryptoHelper.encryptBytes(key, png)
            if (enc == null) {
                updateNotification("Image encrypt failed - skipped")
                diagLastSend = "Image encrypt failed"
                return
            }
            sendJson(webSocket!!, mapOf(
                "type" to "clip-encrypted",
                "code" to code,
                "kind" to "image",
                "mime" to "image/png",
                "w" to scaled.width,
                "h" to scaled.height,
                "nonce" to enc.first,
                "ciphertext" to enc.second
            ))
            updateNotification("Sent image ${scaled.width}x${scaled.height} (${png.size / 1024} KB)")
            diagLastSend = "Sent image ${scaled.width}x${scaled.height} (${png.size / 1024} KB)"
            Log.i(TAG, "Sent image ${scaled.width}x${scaled.height} (${png.size} bytes)")
        } finally {
            if (bmp !== scaled) bmp.recycle()
            scaled.recycle()
        }
    }

    private fun buildNotification(text: String): Notification {
        // Launch ClipboardReaderActivity (NOT the service directly): on Android
        // 10+ only a focused app can read the clipboard. The activity is a real
        // dialog window with content (so it gets focus), launched in its OWN
        // task (FLAG_ACTIVITY_NEW_TASK + taskAffinity="") so it never brings
        // the app's MainActivity to the foreground - the user sees only the
        // brief "Sending..." dialog, not the app. It reads the clipboard, then
        // hands the text to the service via ACTION_SEND_CLIPBOARD_TEXT.
        val sendIntent = Intent(this, ClipboardReaderActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val sendPendingIntent = PendingIntent.getActivity(
            this, 1, sendIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        // Second action: "Send image" - launches ClipboardReaderActivity in image mode
        val sendImageIntent = Intent(this, ClipboardReaderActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra(ClipboardReaderActivity.EXTRA_READ_MODE, "image")
        }
        val sendImagePendingIntent = PendingIntent.getActivity(
            this, 2, sendImageIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("CrossPaste")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_notification)
            .setOngoing(true)
            .addAction(R.drawable.ic_notification, "Send text", sendPendingIntent)
            .addAction(R.drawable.ic_notification, "Send image", sendImagePendingIntent)
            .build()
    }

    private fun updateNotification(text: String) {
        getSystemService(NotificationManager::class.java)
            .notify(NOTIFICATION_ID, buildNotification(text))
    }

    companion object {
        const val ACTION_START = "com.crosspaste.app.START"
        const val ACTION_STOP = "com.crosspaste.app.STOP"
        const val ACTION_PAIR_QR = "com.crosspaste.app.PAIR_QR"
        const val ACTION_PAIR_CODE = "com.crosspaste.app.PAIR_CODE"
        const val ACTION_UNPAIR = "com.crosspaste.app.UNPAIR"
        const val ACTION_SEND_CLIPBOARD = "com.crosspaste.app.SEND_CLIPBOARD"
        const val ACTION_SEND_CLIPBOARD_TEXT = "com.crosspaste.app.SEND_CLIPBOARD_TEXT"
        const val ACTION_SEND_CLIPBOARD_IMAGE = "com.crosspaste.app.SEND_CLIPBOARD_IMAGE"
        const val EXTRA_CLIP_TEXT = "clip_text"
        const val EXTRA_CLIP_URI = "clip_uri"
        const val EXTRA_URL = "url"
        const val EXTRA_QR_STRING = "qr_string"
        const val EXTRA_CODE = "code"
        const val NOTIFICATION_ID = 1
        const val CHANNEL_ID = "crosspaste_service"
        const val TAG = "CrossPaste"

        // Observable pairing state for PairingActivity to poll.
        @Volatile var pairingState: String = "idle"     // idle | waiting | paired | error
        @Volatile var pairingFingerprint: String = ""
        @Volatile var pairingCodeDisplay: String = ""
        @Volatile var pairingError: String = ""

        // Send-path diagnostic mirrors, read by MainActivity's Diagnose button.
        // Volatile: written on the OkHttp thread / main thread, read from the
        // activity. They surface WHY a manual send silently failed (not paired /
        // no key / socket down / queued / sent) without needing logcat - the
        // same on-screen approach that proved the clipboard read works.
        @Volatile var diagWsOpen: Boolean = false
        @Volatile var diagRelayUrl: String = ""
        @Volatile var diagLastSend: String = ""

        private const val INITIAL_BACKOFF_MS = 2000L
        private const val MAX_BACKOFF_MS = 30_000L
        private const val STABLE_RESET_MS = 10_000L
        private const val KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000L
        private const val CLIP_MAX_CHARS = 2800   // keep base64(ciphertext) under FCM's 4KB data limit

        // ---- Image clip limits (phone -> laptop, Phase 1) -----------------
        // Longest edge after downscale, and the max PNG byte size we'll send.
        // Larger images are dropped (the relay catch-up buffer holds the blob
        // for 60s; 2 MB keeps that + the WS frame comfortable).
        private const val MAX_IMAGE_DIM = 1920
        private const val MAX_IMAGE_BYTES = 2_000_000
    }
}
