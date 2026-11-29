package com.crosspaste.app

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Receives FCM push notifications from the relay.
 *
 * When the phone is on mobile data (not the same Wi-Fi as the laptop, or the
 * app is backgrounded and the WebSocket is closed), the relay falls back to
 * FCM push to deliver the clip.
 *
 * Phase 2B.3: the relay pushes the ENCRYPTED blob {nonce, ciphertext} as a
 * data payload. We load the active key from SecureStore and decrypt here -
 * the plaintext never touches the relay or Google's FCM servers (FCM only
 * carries the opaque base64 ciphertext). A failed GCM tag means the message
 * is dropped.
 *
 * Legacy plaintext {type:'clipboard', text} is still honoured for unpaired
 * phones (backward compat with the single-user Phase 2B.2 setup).
 *
 * Note: FCM data payloads are capped at 4 KB, so the extension truncates
 * plaintext to ~2800 chars before encrypting (base64 ciphertext stays under
 * the limit).
 */
class CrossPasteFirebaseMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        Log.i(TAG, "FCM token rotated: ${token.take(20)}…")
        getSharedPreferences("crosspaste", MODE_PRIVATE)
            .edit()
            .putString("fcm_token", token)
            .apply()
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val type = message.data["type"]
        when (type) {
            "clip-encrypted" -> {
                val nonce = message.data["nonce"] ?: return
                val ciphertext = message.data["ciphertext"] ?: return
                val key = SecureStore.activeKey(this)
                if (key == null) {
                    Log.w(TAG, "Encrypted FCM push received but no active key - dropping")
                    return
                }
                val plain = CryptoHelper.decrypt(key, nonce, ciphertext)
                if (plain != null) {
                    writeClipboard(plain)
                    Log.i(TAG, "Decrypted ${plain.length} chars via FCM")
                } else {
                    Log.w(TAG, "Encrypted FCM push failed to decrypt - dropped")
                }
            }
            "clipboard" -> {
                // Legacy plaintext - only honour if unpaired.
                if (!SecureStore.isPaired(this)) {
                    val text = message.data["text"] ?: return
                    writeClipboard(text)
                    Log.i(TAG, "Wrote ${text.length} chars to clipboard via FCM (legacy)")
                } else {
                    Log.w(TAG, "Dropped legacy plaintext FCM push (we are paired)")
                }
            }
            else -> Log.w(TAG, "Unknown FCM message type: $type")
        }
    }

    private fun writeClipboard(text: String) {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("CrossPaste", text))
    }

    companion object {
        const val TAG = "CrossPasteFCM"
    }
}
