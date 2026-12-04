package com.crosspaste.app

import android.app.Activity
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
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
 * Small foreground dialog launched by the notification "Send clipboard" actions.
 *
 * Two modes:
 *   - TEXT (default): reads clipboard text, forwards via ACTION_SEND_CLIPBOARD_TEXT
 *   - IMAGE: reads clipboard image URI, forwards via ACTION_SEND_CLIPBOARD_IMAGE
 *
 * The mode is set via the intent extra EXTRA_READ_MODE ("text" or "image").
 *
 * WHY THE READ IS IN A CLICK HANDLER:
 * Stock Android 10+ lets a focused app read the clipboard automatically. But
 * heavily-skinned ROMs (ColorOS, MIUI, EMUI) deny clipboard reads that are NOT
 * triggered by an in-app user gesture. So the read must happen in onClick.
 */
class ClipboardReaderActivity : Activity() {

    @Volatile private var finished = false
    private lateinit var statusText: TextView
    private lateinit var sendBtn: Button
    private lateinit var openAppBtn: Button
    private var readMode: String = "text"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestWindowFeature(Window.FEATURE_NO_TITLE)

        readMode = intent?.getStringExtra(EXTRA_READ_MODE) ?: "text"

        val title = TextView(this).apply {
            text = if (readMode == "image") "Send clipboard image to laptop" else "Send clipboard to laptop"
            textSize = 16f
            setPadding(0, 0, 0, dp(12))
            gravity = Gravity.START
        }
        val subtitle = TextView(this).apply {
            text = if (readMode == "image") {
                "Tap below to read the image on your clipboard and send it now."
            } else {
                "Tap below to read what you copied and send it now."
            }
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
            text = if (readMode == "image") "Send image now" else "Send now"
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

        Handler(Looper.getMainLooper()).postDelayed({
            if (!finished) finish()
        }, 8000)
    }

    private fun onSendClicked() {
        if (readMode == "image") {
            onSendImageClicked()
        } else {
            onSendTextClicked()
        }
    }

    private fun onSendTextClicked() {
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
                        text = item?.coerceToText(this)?.toString()
                            ?: item?.text?.toString()
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(ClipboardForegroundService.TAG, "ClipboardReader: text read failed", e)
        }

        if (hasClip && !clipReadable) {
            Log.w(ClipboardForegroundService.TAG, "ClipboardReader: read blocked by ROM")
            statusText.visibility = View.VISIBLE
            statusText.text = "Couldn't read the clipboard from here. Open the CrossPaste app and tap \"Send clipboard\" there."
            sendBtn.visibility = View.GONE
            openAppBtn.visibility = View.VISIBLE
            return
        }

        forwardTextAndFinish(text)
    }

    private fun onSendImageClicked() {
        var imageUri: Uri? = null
        var hasClip = false
        var clipReadable = false
        try {
            val cm = getSystemService(ClipboardManager::class.java)
            if (cm != null) {
                hasClip = cm.hasPrimaryClip()
                if (hasClip) {
                    val clip = cm.primaryClip
                    clipReadable = (clip != null)
                    if (clip != null && clip.itemCount > 0) {
                        val item = clip.getItemAt(0)
                        imageUri = item?.uri
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(ClipboardForegroundService.TAG, "ClipboardReader: image read failed", e)
        }

        if (hasClip && !clipReadable) {
            statusText.visibility = View.VISIBLE
            statusText.text = "Couldn't read the clipboard from here. Open the CrossPaste app and tap \"Send image\" there."
            sendBtn.visibility = View.GONE
            openAppBtn.visibility = View.VISIBLE
            return
        }

        if (imageUri == null) {
            statusText.visibility = View.VISIBLE
            statusText.text = "No image on the clipboard. Copy an image first (screenshot or long-press an image -> Copy)."
            return
        }

        forwardImageAndFinish(imageUri)
    }

    private fun forwardTextAndFinish(text: String?) {
        finished = true
        val len = text?.length ?: 0
        Log.i(ClipboardForegroundService.TAG, "ClipboardReader: read $len chars")
        val svc = Intent(this, ClipboardForegroundService::class.java).apply {
            action = ClipboardForegroundService.ACTION_SEND_CLIPBOARD_TEXT
            putExtra(ClipboardForegroundService.EXTRA_CLIP_TEXT, text ?: "")
        }
        startService(svc)
        statusText.visibility = View.VISIBLE
        statusText.text = if (len > 0) "Sent $len chars." else "Clipboard is empty."
        sendBtn.isEnabled = false
        Handler(Looper.getMainLooper()).postDelayed({ finish() }, 650)
    }

    private fun forwardImageAndFinish(uri: Uri) {
        finished = true
        Log.i(ClipboardForegroundService.TAG, "ClipboardReader: read image uri=$uri")
        val svc = Intent(this, ClipboardForegroundService::class.java).apply {
            action = ClipboardForegroundService.ACTION_SEND_CLIPBOARD_IMAGE
            putExtra(ClipboardForegroundService.EXTRA_CLIP_URI, uri.toString())
        }
        startService(svc)
        statusText.visibility = View.VISIBLE
        statusText.text = "Sending image..."
        sendBtn.isEnabled = false
        Handler(Looper.getMainLooper()).postDelayed({ finish() }, 650)
    }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()

    companion object {
        const val EXTRA_READ_MODE = "read_mode"
    }
}
