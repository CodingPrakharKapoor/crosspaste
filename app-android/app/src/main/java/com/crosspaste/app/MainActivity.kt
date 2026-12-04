package com.crosspaste.app

import android.Manifest
import android.app.AppOpsManager
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessaging

class MainActivity : AppCompatActivity() {

    private val requestNotificationPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ -> }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        val urlInput = findViewById<EditText>(R.id.ipInput)
        val startBtn = findViewById<Button>(R.id.startBtn)
        val stopBtn = findViewById<Button>(R.id.stopBtn)
        val sendClipBtn = findViewById<Button>(R.id.sendClipBtn)
        val sendClipImageBtn = findViewById<Button>(R.id.sendClipImageBtn)
        val diagBtn = findViewById<Button>(R.id.diagBtn)
        val copyDiagBtn = findViewById<Button>(R.id.copyDiagBtn)
        val tokenText = findViewById<TextView>(R.id.tokenText)
        val pairBtn = findViewById<Button>(R.id.pairBtn)
        val pairStatusText = findViewById<TextView>(R.id.pairStatusText)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                requestNotificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        // Fetch the FCM token on launch. The token is persisted to SharedPreferences
        // so the foreground service can send it to the relay on WebSocket connect.
        FirebaseMessaging.getInstance().token
            .addOnCompleteListener { task ->
                if (task.isSuccessful) {
                    val token = task.result
                    getSharedPreferences("crosspaste", MODE_PRIVATE)
                        .edit()
                        .putString("fcm_token", token)
                        .apply()
                    tokenText.text = "FCM token: ${token?.take(20)}…"
                } else {
                    tokenText.text = "FCM token: not available yet"
                }
            }

        startBtn.setOnClickListener {
            val raw = urlInput.text?.toString()?.trim().orEmpty()
            if (raw.isEmpty()) {
                urlInput.error = "Enter the relay URL or IP"
                return@setOnClickListener
            }
            val url = normalizeRelayUrl(raw)
            // Persist so PairingActivity can start the service without the
            // user re-entering the URL.
            getSharedPreferences("crosspaste", MODE_PRIVATE)
                .edit()
                .putString("relay_url", url)
                .apply()
            val intent = Intent(this, ClipboardForegroundService::class.java).apply {
                action = ClipboardForegroundService.ACTION_START
                putExtra(ClipboardForegroundService.EXTRA_URL, url)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
        }

        stopBtn.setOnClickListener {
            val intent = Intent(this, ClipboardForegroundService::class.java).apply {
                action = ClipboardForegroundService.ACTION_STOP
            }
            startService(intent)
        }

        // In-app "Send clipboard now" button. This is the guaranteed-working
        // path on restrictive ROMs (ColorOS/MIUI/EMUI): the app is foreground
        // (launched from the launcher) AND the read happens inside a real user
        // tap, so the ROM permits it. The notification action's dialog tries
        // the same tap-based read; if that is blocked, it sends the user here.
        sendClipBtn.setOnClickListener {
            var text: String? = null
            var hasClip = false
            var clipReadable = false
            try {
                val cm = getSystemService(ClipboardManager::class.java)
                if (cm != null) {
                    hasClip = cm.hasPrimaryClip()
                    if (hasClip) {
                        val clip = cm.primaryClip
                        clipReadable = (clip != null)
                        if (clip != null) {
                            val item = clip.getItemAt(0)
                            // coerceToText covers plain text, HTML text and URI
                            // text clips; .text can be null for some clip types.
                            text = item?.coerceToText(this)?.toString()
                                ?: item?.text?.toString()
                        }
                    }
                }
            } catch (e: Exception) {
                Log.w(ClipboardForegroundService.TAG, "MainActivity: clipboard read failed", e)
            }
            if (hasClip && !clipReadable) {
                Toast.makeText(this, "Couldn't read the clipboard - copy the text again, then retry.", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            val len = text?.length ?: 0
            if (len == 0) {
                Toast.makeText(this, "Clipboard is empty - copy some text first.", Toast.LENGTH_SHORT).show()
            } else {
                val intent = Intent(this, ClipboardForegroundService::class.java).apply {
                    action = ClipboardForegroundService.ACTION_SEND_CLIPBOARD_TEXT
                    putExtra(ClipboardForegroundService.EXTRA_CLIP_TEXT, text)
                }
                startService(intent)
                Toast.makeText(this, "Sent $len chars to laptop.", Toast.LENGTH_SHORT).show()
                // Refresh the diagnostic box ~900ms later so it shows the
                // service's send result (Sent / Queued / Not paired / No key)
                // via diagLastSend, plus the live send-path state. The service
                // processes ACTION_SEND_CLIPBOARD_TEXT on the main thread almost
                // immediately, so 900ms is a safe margin.
                Handler(Looper.getMainLooper()).postDelayed({ showDiagnostic() }, 900)
            }
        }

        // In-app "Send clipboard image" button. Reads the clipboard image URI
        // (the app is foreground, so the read works on all ROMs) and sends it
        // to the service via ACTION_SEND_CLIPBOARD_IMAGE.
        sendClipImageBtn.setOnClickListener {
            var imageUri: android.net.Uri? = null
            var hasClip = false
            try {
                val cm = getSystemService(android.content.ClipboardManager::class.java)
                if (cm != null && cm.hasPrimaryClip()) {
                    val clip = cm.primaryClip
                    if (clip != null && clip.itemCount > 0) {
                        imageUri = clip.getItemAt(0)?.uri
                    }
                }
            } catch (e: Exception) {
                Log.w(ClipboardForegroundService.TAG, "MainActivity: image clipboard read failed", e)
            }
            if (imageUri == null) {
                Toast.makeText(this, "No image on clipboard. Copy an image first (screenshot or long-press an image).", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            val intent = Intent(this, ClipboardForegroundService::class.java).apply {
                action = ClipboardForegroundService.ACTION_SEND_CLIPBOARD_IMAGE
                putExtra(ClipboardForegroundService.EXTRA_CLIP_URI, imageUri.toString())
            }
            startService(intent)
            Toast.makeText(this, "Sending image to laptop...", Toast.LENGTH_SHORT).show()
            Handler(Looper.getMainLooper()).postDelayed({ showDiagnostic() }, 1200)
        }

        // Diagnostic: prints the real clipboard state + the AppOps read-clipboard
        // verdict on screen so we can see exactly where ColorOS intercepts. The
        // read happens inside this tap (a real user gesture), matching how the
        // "Send clipboard now" button reads.
        diagBtn.setOnClickListener {
            showDiagnostic()
        }

        // "Copy diagnostic" copies the diagnostic box text to the clipboard so
        // it can be pasted into a chat (e.g. to send to support) without
        // manually selecting a long scroll of text on a phone.
        copyDiagBtn.setOnClickListener {
            val diag = findViewById<TextView>(R.id.diagText).text.toString()
            if (diag.isBlank()) {
                Toast.makeText(this, "Nothing to copy - tap Diagnose first", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            val cm = getSystemService(ClipboardManager::class.java)
            cm.setPrimaryClip(android.content.ClipData.newPlainText("crosspaste-diag", diag))
            Toast.makeText(this, "Diagnostic copied (${diag.length} chars)", Toast.LENGTH_SHORT).show()
        }

        pairBtn.setOnClickListener {
            startActivity(Intent(this, PairingActivity::class.java))
        }

        // Pre-fill the relay URL field from the persisted value (so re-opening
        // the app doesn't blank it) and refresh the pair status banner.
        val savedUrl = getSharedPreferences("crosspaste", MODE_PRIVATE)
            .getString("relay_url", null)
        if (savedUrl != null) urlInput.setText(savedUrl)
    }

    override fun onResume() {
        super.onResume()
        refreshPairStatus()
    }

    private fun refreshPairStatus() {
        val pairStatusText = findViewById<TextView>(R.id.pairStatusText)
        if (SecureStore.isPaired(this)) {
            val code = SecureStore.pairCode(this)
            pairStatusText.text = "Paired (code $code). Clips are end-to-end encrypted."
        } else {
            pairStatusText.text = "Not paired. Tap \"Pair device\" to set up encrypted sync."
        }
    }

    /**
     * Print the full clipboard state + the AppOps read-clipboard verdict into
     * the on-screen diagText box. Triggered by a tap (Diagnose clipboard button)
     * so the read is a real user gesture - the same condition the Send button
     * uses. This lets us see exactly where ColorOS intercepts the read.
     */
    private fun showDiagnostic() {
        findViewById<TextView>(R.id.diagText).text = buildClipboardDiagnostic()
    }

    private fun buildClipboardDiagnostic(): String {
        val sb = StringBuilder()
        // SEND PATH FIRST: this is the question that actually matters now -
        // the clipboard read is proven to work, so "why didn't the laptop
        // receive?" lives in the send path. Putting it at the very top means it
        // is visible in the diagnostic box WITHOUT scrolling (the box used to be
        // a nested ScrollView whose bottom sections were unreachable, so the
        // user only ever saw Device + Clipboard).
        val paired = SecureStore.isPaired(this)
        val pcode = SecureStore.pairCode(this)
        val akey = SecureStore.activeKey(this)
        val wsOpen = ClipboardForegroundService.diagWsOpen
        val relayUrl = ClipboardForegroundService.diagRelayUrl
        val lastSend = ClipboardForegroundService.diagLastSend
        sb.appendLine("=== SEND PATH (phone -> laptop) ===")
        sb.appendLine("paired: $paired")
        sb.appendLine("pairCode: ${pcode ?: "(none)"}")
        sb.appendLine("activeKey: ${if (akey != null) "present (${akey.size} bytes)" else "MISSING"}")
        sb.appendLine("socket open: $wsOpen")
        sb.appendLine("relayUrl: ${relayUrl.ifEmpty { "(service not started)" }}")
        sb.appendLine("lastSend: ${lastSend.ifEmpty { "(no send yet)" }}")
        sb.appendLine(">>> " + when {
            !paired -> "NOT PAIRED. Tap 'Pair device' and pair with the laptop."
            akey == null -> "Paired but NO KEY. Unpair & re-pair."
            !wsOpen -> "Socket NOT OPEN. Check the relay URL + that Start was tapped; relay may be down or network blocks wss."
            lastSend.contains("queued", ignoreCase = true) -> "Socket was DOWN at send time - clip QUEUED, sends on next reconnect."
            lastSend.contains("Sent", ignoreCase = true) -> "Phone SENT it OK. If laptop got nothing, the relay routing or laptop extension is the issue - NOT the phone."
            lastSend.isEmpty() -> "No send attempted yet. Tap 'Send clipboard now', then re-tap Diagnose."
            else -> "See lastSend above for the exact result."
        })
        sb.appendLine()
        sb.appendLine("=== Device ===")
        sb.appendLine("mfr: ${Build.MANUFACTURER}  model: ${Build.MODEL}")
        sb.appendLine("brand: ${Build.BRAND}  sdk: ${Build.VERSION.SDK_INT} (Android ${Build.VERSION.RELEASE})")
        sb.appendLine("pkg: $packageName")
        sb.appendLine()
        sb.appendLine("=== Clipboard ===")
        val cm = getSystemService(ClipboardManager::class.java)
        if (cm == null) {
            sb.appendLine("ClipboardManager: null")
            return sb.toString()
        }
        val hasClip: Boolean = cm.hasPrimaryClip()
        sb.appendLine("hasPrimaryClip(): $hasClip")
        var clip: android.content.ClipData? = null
        var readErr: String? = null
        try {
            clip = cm.primaryClip
        } catch (e: Exception) {
            readErr = "${e.javaClass.simpleName}: ${e.message}"
        }
        if (readErr != null) {
            sb.appendLine("primaryClip threw: $readErr")
        } else {
            sb.appendLine("primaryClip: ${if (clip != null) "non-null" else "null"}")
        }
        if (clip != null) {
            val desc = clip.description
            sb.appendLine("desc.label: ${desc?.label}")
            val mt = desc?.mimeTypeCount ?: 0
            sb.appendLine("MIME: ${(0 until mt).joinToString(",") { desc!!.getMimeType(it) }}")
            sb.appendLine("itemCount: ${clip.itemCount}")
            for (i in 0 until clip.itemCount) {
                val item = clip.getItemAt(i)
                val t = item?.text
                val coerced = try { item?.coerceToText(this)?.toString() } catch (e: Exception) { "<err>" }
                val tStr = if (t == null) "null" else "len=${t.length} \"${t.toString().take(60).replace("\n", "\\n")}\""
                val cStr = if (coerced.isNullOrEmpty()) "null/empty" else "len=${coerced.length}"
                sb.appendLine("item[$i].text: $tStr")
                sb.appendLine("item[$i].coerceToText: $cStr")
                sb.appendLine("item[$i].uri: ${item?.uri}")
            }
        }
        sb.appendLine()
        sb.appendLine("=== AppOps read-clipboard ===")
        val appOps = getSystemService(AppOpsManager::class.java)
        // OPSTR_READ_CLIPBOARD is a hidden/system-API constant in some
        // compileSdk versions, so use its literal value "android:read_clipboard"
        // directly. This is the AppOps op string Android uses to gate clipboard
        // reads - exactly what we need to see whether ColorOS allows the read.
        val opRes: Int? = appOps?.let {
            val opReadClip = "android:read_clipboard"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                it.unsafeCheckOpNoThrow(opReadClip, android.os.Process.myUid(), packageName)
            } else {
                @Suppress("DEPRECATION")
                it.checkOpNoThrow(opReadClip, android.os.Process.myUid(), packageName)
            }
        }
        val verdict = when (opRes) {
            AppOpsManager.MODE_ALLOWED -> "ALLOWED"
            AppOpsManager.MODE_IGNORED -> "IGNORED (reads silently return null)"
            AppOpsManager.MODE_ERRORED -> "ERRORED (throws)"
            AppOpsManager.MODE_DEFAULT -> "DEFAULT"
            null -> "appOps null"
            else -> "unknown($opRes)"
        }
        sb.appendLine("OPSTR_READ_CLIPBOARD: $verdict")
        sb.appendLine()
        sb.appendLine("=== Verdict (read) ===")
        val item0Text = clip?.getItemAt(0)?.text
        val item0Coerced = try { clip?.getItemAt(0)?.coerceToText(this)?.toString() } catch (e: Exception) { null }
        val textLen = item0Coerced?.length ?: item0Text?.length ?: 0
        sb.appendLine(when {
            textLen > 0 -> "READ WORKS (got $textLen chars)."
            hasClip && clip == null && opRes == AppOpsManager.MODE_ALLOWED -> "hasClip but clip null despite AppOps ALLOWED -> ColorOS deep-intercept."
            hasClip && clip == null -> "Read RESTRICTED by AppOps ($verdict)."
            !hasClip -> "Clipboard genuinely EMPTY."
            else -> "Clip present but no text (non-text clip)."
        })
        return sb.toString()
    }

    /**
     * Accept several forms of input and return a valid ws:// or wss:// URL:
     *   "wss://crosspaste-relay.onrender.com"  -> as-is
     *   "crosspaste-relay.onrender.com"        -> "wss://crosspaste-relay.onrender.com"
     *   "192.168.1.10"                         -> "ws://192.168.1.10:8080"
     *   "192.168.1.10:8080"                    -> "ws://192.168.1.10:8080"
     *   "localhost:8080"                       -> "ws://localhost:8080"
     */
    private fun normalizeRelayUrl(input: String): String {
        val trimmed = input.trim()
        return when {
            trimmed.startsWith("ws://") || trimmed.startsWith("wss://") -> trimmed
            trimmed.contains("onrender.com") ||
            trimmed.endsWith(".com") ||
            trimmed.endsWith(".io") ||
            trimmed.endsWith(".app") ||
            trimmed.endsWith(".dev") -> "wss://$trimmed"
            trimmed.contains(":") -> "ws://$trimmed"           // already has a port
            else -> "ws://$trimmed:8080"                       // bare IP / hostname
        }
    }
}
