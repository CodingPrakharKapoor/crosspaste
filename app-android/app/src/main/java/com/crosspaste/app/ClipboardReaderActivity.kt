package com.crosspaste.app

import android.app.Activity
import android.content.ClipboardManager
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.Window
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Small foreground dialog launched by the "Send clipboard now" notification
 * action. Shows a "Send now" button; the clipboard is read inside the button's
 * onClick handler and forwarded to ClipboardForegroundService to encrypt + send.
 *
 * WHY THE READ IS IN A CLICK HANDLER (not in onResume / onWindowFocusChanged)
 * Stock Android 10+ lets a focused app read the clipboard automatically. But
 * heavily-skinned ROMs - ColorOS (Oppo/OnePlus/Realme), MIUI/HyperOS (Xiaomi),
 * EMUI/HarmonyOS (Huawei) - add an extra guard: they deny clipboard reads that
 * are NOT triggered by an in-app user gesture. An automatic read in a lifecycle
 * callback comes back null ("Clipboard empty") even though the activity is
 * foreground + focused. A read triggered from onClick (a real tap inside the
 * foreground app) IS allowed. So the read must happen in the click handler.
 *
 * This is why earlier versions (v2 translucent / v3 onWindowFocusChanged / v4
 * dialog, all automatic reads) returned empty on Oppo K3 / Android 16 (ColorOS).
 *
 * WHY ITS OWN TASK
 * FLAG_ACTIVITY_NEW_TASK (in the PendingIntent) + taskAffinity="" launch it in
 * a separate task so it never brings the app's MainActivity forward - the user
 * sees only this small dialog, not the app. noHistory + excludeFromRecents keep
 * it out of the back stack and recents.
 *
 * FALLBACK
 * If even the tap-triggered read is blocked (some ColorOS builds deny reads
 * from notification-launched activities entirely), the dialog shows an
 * "Open CrossPaste app" button -> MainActivity, which has its own in-app
 * "Send clipboard now" button. A launcher-launched app + a tap is the one path
 * every ROM allows.
 */
class ClipboardReaderActivity : Activity() {

    @Volatile private var finished = false
    private lateinit var statusText: TextView
    private lateinit var sendBtn: Button
    private lateinit var openAppBtn: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestWindowFeature(Window.FEATURE_NO_TITLE)

        val title = TextView(this).apply {
            text = "Send clipboard to laptop"
            textSize = 16f
            setPadding(0, 0, 0, dp(12))
            gravity = Gravity.START
        }
        val subtitle = TextView(this).apply {
            text = "Tap below to read what you copied and send it now."
            textSize = 13f
            setTextColor(0xFF666666.toInt())
            setPadding(0, 0, 0, dp(14))
        }
        statusText = TextView(this).apply {
            textSize = 13f
            setTextColor(0xFF444444.toInt())
            setPadding(0, dp(6), 0, dp(14))
            visibility = View.GONE
        }
        sendBtn = Button(this).apply {
            text = "Send now"
            setOnClickListener { onSendClicked() }
        }
        openAppBtn = Button(this).apply {
            text = "Open CrossPaste app"
            visibility = View.GONE
            setOnClickListener {
                startActivity(Intent(this@ClipboardReaderActivity, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP))
                finish()
            }
        }

        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(20), dp(24), dp(8))
            addView(title)
            addView(subtitle)
            addView(statusText)
            addView(sendBtn)
            addView(openAppBtn)
        })

        // Safety: always finish within 8s no matter what (dialog never sticks).
        Handler(Looper.getMainLooper()).postDelayed({
            if (!finished) finish()
        }, 8000)
    }

    /**
     * The actual clipboard read - triggered by the user tapping "Send now",
     * which is the in-app gesture ColorOS requires to permit the read.
     */
    private fun onSendClicked() {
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
                        // coerceToText handles plain text, HTML text, and URI
                        // text clips uniformly; .text alone can be null for some.
                        val item = clip.getItemAt(0)
                        text = item?.coerceToText(this)?.toString()
                            ?: item?.text?.toString()
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(ClipboardForegroundService.TAG, "ClipboardReader: read failed", e)
        }

        if (hasClip && !clipReadable) {
            // hasPrimaryClip() true but primaryClip null => the ROM is blocking
            // the read even on a tap. Guide the user to the in-app button.
            Log.w(ClipboardForegroundService.TAG, "ClipboardReader: read blocked by ROM (hasClip=$hasClip readable=$clipReadable)")
            statusText.visibility = View.VISIBLE
            statusText.text = "Couldn't read the clipboard from here. Open the CrossPaste app and tap \"Send clipboard\" there."
            sendBtn.visibility = View.GONE
            openAppBtn.visibility = View.VISIBLE
            return
        }

        // Read worked (or clipboard is genuinely empty). Forward and close.
        forwardAndFinish(text)
    }

    private fun forwardAndFinish(text: String?) {
        finished = true
        val len = text?.length ?: 0
        Log.i(ClipboardForegroundService.TAG, "ClipboardReader: read $len chars")
        val svc = Intent(this, ClipboardForegroundService::class.java).apply {
            action = ClipboardForegroundService.ACTION_SEND_CLIPBOARD_TEXT
            putExtra(ClipboardForegroundService.EXTRA_CLIP_TEXT, text ?: "")
        }
        startService(svc)
        // Show a brief confirmation, then close so the user returns to what
        // they were doing. The notification also shows the final status.
        statusText.visibility = View.VISIBLE
        statusText.text = if (len > 0) "Sent $len chars." else "Clipboard is empty."
        sendBtn.isEnabled = false
        Handler(Looper.getMainLooper()).postDelayed({ finish() }, 650)
    }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()
}
