package com.crosspaste.app

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Encrypted-at-rest storage for the pairing code + active AES key.
 *
 * The active key is the single secret that lets someone decrypt a user's
 * clips, so it is stored with EncryptedSharedPreferences (key wrapped by a
 * master key in the Android Keystore) rather than plain SharedPreferences.
 * On a non-rooted device this means the key is not readable from a filesystem
 * dump. The pair code itself is not sensitive (it only routes messages) but
 * rides along for convenience.
 *
 * The Chrome extension stores the equivalent state in chrome.storage.local
 * (extension-scoped, not encrypted at rest - a documented asymmetry; the
 * extension's threat model is the relay, not the local disk).
 */
object SecureStore {
    private const val TAG = "CrossPasteSecure"
    private const val FILE = "crosspaste-secure"
    private const val KEY_PAIRED = "paired"
    private const val KEY_CODE = "pair_code"
    private const val KEY_ACTIVE = "active_key_b64"

    private fun prefs(context: Context): SharedPreferences {
        return try {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                FILE,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        } catch (e: Exception) {
            // If EncryptedSharedPreferences can't be initialised (e.g. a
            // keystore reset after an app reinstall on some OEM ROMs), fall
            // back to plain prefs so the app still works - degraded security
            // is better than a hard crash. Logged loudly so it's visible.
            Log.e(TAG, "EncryptedSharedPreferences init failed - falling back to plain prefs", e)
            context.getSharedPreferences("${FILE}_plain", Context.MODE_PRIVATE)
        }
    }

    fun isPaired(context: Context): Boolean =
        prefs(context).getBoolean(KEY_PAIRED, false)

    fun pairCode(context: Context): String? =
        prefs(context).getString(KEY_CODE, null)

    fun activeKeyB64(context: Context): String? =
        prefs(context).getString(KEY_ACTIVE, null)

    /** Load the raw 32-byte active key, or null if not paired. */
    fun activeKey(context: Context): ByteArray? {
        val b64 = activeKeyB64(context) ?: return null
        return try {
            CryptoHelper.b64Decode(b64)
        } catch (e: Exception) {
            Log.e(TAG, "active key decode failed", e)
            null
        }
    }

    fun save(context: Context, code: String, keyB64: String) {
        prefs(context).edit()
            .putBoolean(KEY_PAIRED, true)
            .putString(KEY_CODE, code)
            .putString(KEY_ACTIVE, keyB64)
            .apply()
        Log.i(TAG, "Saved pairing: code=$code")
    }

    fun clear(context: Context) {
        prefs(context).edit().clear().apply()
        Log.i(TAG, "Cleared pairing")
    }
}
