package com.crosspaste.app

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

/**
 * Phone-side pairing UI.
 *
 * Two ways in, both ending at the same place:
 *   1. Scan QR - launches ZXing, reads the crosspaste://pair?code=XXX&key=KEY
 *      string from the computer's screen. The QR carries the code AND the
 *      symmetric key, so after the relay acks the room join the phone is
 *      paired with no further round-trip.
 *   2. Type the 6-char code - the phone generates an ECDH keypair and sends
 *      its public key to the relay; the computer replies with its public key
 *      and both sides derive the shared secret.
 *
 * Pairing is performed by the foreground service (it owns the WebSocket).
 * This activity sends an ACTION_PAIR_QR / ACTION_PAIR_CODE intent to the
 * service, then polls the service's static pairing state until it resolves
 * to "paired" or "error". A 4-hex-char fingerprint is shown for visual
 * MITM verification (compare with the value the extension can display).
 *
 * Prerequisite: the relay URL must be set + the service started. This
 * activity will start the service with the persisted URL if it isn't
 * running yet.
 */
class PairingActivity : AppCompatActivity() {

    private lateinit var scanBtn: Button
    private lateinit var codeInput: EditText
    private lateinit var pairCodeBtn: Button
    private lateinit var statusText: TextView
    private lateinit var doneBtn: Button

    private val handler = Handler(Looper.getMainLooper())
    private var polling = false

    // ScanContract is zxing-android-embedded 4.x's replacement for the removed
    // IntentIntegrator. It launches the bundled CaptureActivity and returns a
    // ScanIntentResult whose .contents is the scanned string (or null if the
    // user backed out). Assigning to a local val first so Kotlin smart-casts
    // the non-null case for onQrScanned(text: String).
    private val scanLauncher = registerForActivityResult(ScanContract()) { result ->
        val text = result.contents
        if (text != null) {
            onQrScanned(text)
        } else {
            setStatus("Scan cancelled.")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_pairing)

        scanBtn = findViewById(R.id.scanQrBtn)
        codeInput = findViewById(R.id.codeInput)
        pairCodeBtn = findViewById(R.id.pairCodeBtn)
        statusText = findViewById(R.id.statusText)
        doneBtn = findViewById(R.id.doneBtn)

        scanBtn.setOnClickListener {
            ensureServiceStarted()
            val options = ScanOptions().apply {
                setDesiredBarcodeFormats(setOf("QR_CODE"))
                setPrompt("Scan the QR shown on your computer")
                setBeepEnabled(true)
                setOrientationLocked(false)
            }
            scanLauncher.launch(options)
        }

        pairCodeBtn.setOnClickListener {
            val code = codeInput.text?.toString()?.trim().orEmpty()
            if (code.isEmpty()) {
                codeInput.error = "Enter the 6-character code"
                return@setOnClickListener
            }
            ensureServiceStarted()
            sendPairCode(code)
            startPolling()
        }

        doneBtn.setOnClickListener { finish() }

        // If already paired from a previous session, reflect it immediately.
        if (SecureStore.isPaired(this)) {
            val code = SecureStore.pairCode(this)
            val key = SecureStore.activeKey(this)
            val fp = if (key != null) CryptoHelper.fingerprint(key) else ""
            setStatus("Already paired (code $code).\nVerify fingerprint: $fp")
            doneBtn.visibility = android.view.View.VISIBLE
        }
    }

    private fun onQrScanned(content: String) {
        if (!content.startsWith("crosspaste://pair?")) {
            setStatus("That QR is not a CrossPaste pairing code.\nGot: ${content.take(60)}")
            return
        }
        val intent = Intent(this, ClipboardForegroundService::class.java).apply {
            action = ClipboardForegroundService.ACTION_PAIR_QR
            putExtra(ClipboardForegroundService.EXTRA_QR_STRING, content)
        }
        startServiceCompat(intent)
        setStatus("Scanned. Pairing with your computer…")
        startPolling()
    }

    private fun sendPairCode(code: String) {
        val intent = Intent(this, ClipboardForegroundService::class.java).apply {
            action = ClipboardForegroundService.ACTION_PAIR_CODE
            putExtra(ClipboardForegroundService.EXTRA_CODE, code)
        }
        startServiceCompat(intent)
        setStatus("Pairing with code ${code.uppercase()}…")
    }

    /**
     * Start the foreground service with the persisted relay URL if it isn't
     * running yet, so the WebSocket is connecting before we send the pair
     * action. If no URL was ever saved, surface that as a pairing error.
     */
    private fun ensureServiceStarted() {
        val url = getSharedPreferences("crosspaste", MODE_PRIVATE)
            .getString("relay_url", null)
        if (url == null) {
            setStatus("No relay URL saved. Go back, enter the relay URL, and tap Start first.")
            return
        }
        val startIntent = Intent(this, ClipboardForegroundService::class.java).apply {
            action = ClipboardForegroundService.ACTION_START
            putExtra(ClipboardForegroundService.EXTRA_URL, url)
        }
        startServiceCompat(startIntent)
    }

    private fun startServiceCompat(intent: Intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    private fun startPolling() {
        if (polling) return
        polling = true
        doneBtn.visibility = android.view.View.GONE
        handler.post(pollRunnable)
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!polling) return
            val state = ClipboardForegroundService.pairingState
            when (state) {
                "paired" -> {
                    polling = false
                    val fp = ClipboardForegroundService.pairingFingerprint
                    val code = ClipboardForegroundService.pairingCodeDisplay
                    setStatus("Paired with code $code.\nVerify fingerprint on both devices: $fp")
                    doneBtn.visibility = android.view.View.VISIBLE
                    return
                }
                "error" -> {
                    polling = false
                    setStatus("Pairing failed: ${ClipboardForegroundService.pairingError}")
                    return
                }
                "waiting" -> {
                    // keep waiting
                }
            }
            handler.postDelayed(this, 400)
        }
    }

    private fun setStatus(text: String) {
        statusText.text = text
    }

    override fun onDestroy() {
        polling = false
        handler.removeCallbacks(pollRunnable)
        super.onDestroy()
    }
}
