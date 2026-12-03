package com.crosspaste.app

import android.util.Base64
import android.util.Log
import java.net.URLDecoder
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
/**
 * Cross-platform crypto for CrossPaste Phase 2B.3.
 *
 * Every primitive here is chosen to match the Chrome extension's Web Crypto
 * API output byte-for-byte, so an encrypted clip from the extension decrypts
 * on the phone and vice versa:
 *
 *   - Symmetric: AES-256-GCM with a 12-byte nonce and a 128-bit (16-byte)
 *     auth tag. Both Web Crypto (crypto.subtle.encrypt AES-GCM) and javax
 *     (Cipher AES/GCM/NoPadding) append the tag to the ciphertext, so the
 *     wire payload {nonce, ciphertext} is identical.
 *
 *   - Key agreement: ECDH on P-256 (secp256r1). Public keys are exchanged as
 *     X.509 SubjectPublicKeyInfo (SPKI); private keys as PKCS8 - exactly the
 *     formats Web Crypto's exportKey('spki'/'pkcs8') produces, so keys
 *     round-trip between platforms.
 *
 *   - The 32-byte raw ECDH shared secret is used directly as the AES-256 key.
 *     Both platforms agree on the same 32 bytes (the X coordinate of the
 *     ECDH result). A stricter design would HKDF it; that is deferred.
 *
 *   - base64 is standard (A-Za-z0-9+/ with = padding, no line breaks) to
 *     match the extension's btoa/atob.
 *
 *   - Byte overloads (encryptBytes / decryptBytes) are used for image clips,
 *     where the plaintext is raw PNG bytes (not UTF-8 text). Same AES-256-GCM
 *     path, same nonce/tag layout - only the input/return type differs, so a
 *     phone-originated image decrypts in the extension's crypto.subtle and
 *     vice versa.
 */
object CryptoHelper {
    private const val TAG = "CrossPasteCrypto"
    private const val GCM_TAG_BITS = 128
    private const val NONCE_BYTES = 12

    // ---- base64 (standard, no wrap - matches btoa/atob) --------------------
    fun b64Encode(bytes: ByteArray): String =
        Base64.encodeToString(bytes, Base64.NO_WRAP)

    fun b64Decode(s: String): ByteArray =
        Base64.decode(s, Base64.NO_WRAP)

    // ---- AES-256-GCM -------------------------------------------------------
    /**
     * Decrypt a clip payload: nonce and ciphertext||tag are both base64.
     * Returns the UTF-8 plaintext, or null on any failure (bad key, tampered
     * ciphertext, etc.). A null return means the GCM tag did not verify -
     * the message must be dropped, never partially delivered.
     */
    fun decrypt(key: ByteArray, nonceB64: String, ciphertextB64: String): String? {
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE,
                SecretKeySpec(key, "AES"),
                GCMParameterSpec(GCM_TAG_BITS, b64Decode(nonceB64))
            )
            val plain = cipher.doFinal(b64Decode(ciphertextB64))
            String(plain, Charsets.UTF_8)
        } catch (e: Exception) {
            Log.e(TAG, "decrypt failed (tag mismatch or bad key)", e)
            null
        }
    }

    /**
     * Decrypt raw bytes (image payloads). Counterpart to encryptBytes().
     * Returns the plaintext ByteArray (e.g. PNG bytes), or null on GCM tag
     * failure - the message must be dropped, never partially delivered.
     */
    fun decryptBytes(key: ByteArray, nonceB64: String, ciphertextB64: String): ByteArray? {
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE,
                SecretKeySpec(key, "AES"),
                GCMParameterSpec(GCM_TAG_BITS, b64Decode(nonceB64))
            )
            cipher.doFinal(b64Decode(ciphertextB64))
        } catch (e: Exception) {
            Log.e(TAG, "decryptBytes failed (tag mismatch or bad key)", e)
            null
        }
    }

    /**
     * Encrypt a clip for outgoing delivery. Mirrors the extension's
     * encryptClip exactly: AES-256-GCM, 12-byte random nonce, 128-bit tag
     * appended to the ciphertext, both nonce and ciphertext base64 (NO_WRAP).
     * UTF-8 encodes the plaintext so newlines and indentation survive
     * end-to-end (they live inside the opaque ciphertext the relay forwards).
     * Returns {nonceB64, ciphertextB64} or null on failure.
     */
    fun encrypt(key: ByteArray, plaintext: String): Pair<String, String>? {
        return try {
            val nonce = ByteArray(NONCE_BYTES)
            SecureRandom().nextBytes(nonce)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.ENCRYPT_MODE,
                SecretKeySpec(key, "AES"),
                GCMParameterSpec(GCM_TAG_BITS, nonce)
            )
            val ct = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
            Pair(b64Encode(nonce), b64Encode(ct))
        } catch (e: Exception) {
            Log.e(TAG, "encrypt failed", e)
            null
        }
    }

    /**
     * Encrypt raw bytes (image payloads). Same AES-256-GCM path as encrypt(),
     * but takes a ByteArray (PNG/JPEG bytes) instead of a UTF-8 String. Used
     * for image clips where the plaintext is binary. The extension decrypts
     * with crypto.subtle.decrypt AES-GCM into an ArrayBuffer and wraps it in
     * a Blob for navigator.clipboard.write. Returns {nonceB64, ciphertextB64}.
     */
    fun encryptBytes(key: ByteArray, plaintext: ByteArray): Pair<String, String>? {
        return try {
            val nonce = ByteArray(NONCE_BYTES)
            SecureRandom().nextBytes(nonce)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.ENCRYPT_MODE,
                SecretKeySpec(key, "AES"),
                GCMParameterSpec(GCM_TAG_BITS, nonce)
            )
            val ct = cipher.doFinal(plaintext)
            Pair(b64Encode(nonce), b64Encode(ct))
        } catch (e: Exception) {
            Log.e(TAG, "encryptBytes failed", e)
            null
        }
    }

    // ---- ECDH P-256 --------------------------------------------------------
    fun generateECDHKeyPair(): KeyPair {
        val gen = KeyPairGenerator.getInstance("EC")
        gen.initialize(ECGenParameterSpec("secp256r1"))
        return gen.generateKeyPair()
    }

    /** Public key as X.509 SPKI base64 (matches Web Crypto exportKey 'spki'). */
    fun exportPublicB64(keyPair: KeyPair): String = b64Encode(keyPair.public.encoded)

    /** Private key as PKCS8 base64 (matches Web Crypto exportKey 'pkcs8'). */
    fun exportPrivateB64(keyPair: KeyPair): String = b64Encode(keyPair.private.encoded)

    /** Import a public key from X.509 SPKI base64. */
    fun importPublic(b64: String): java.security.PublicKey {
        val kf = KeyFactory.getInstance("EC")
        return kf.generatePublic(X509EncodedKeySpec(b64Decode(b64)))
    }

    /**
     * Derive the 32-byte shared secret from our private key + their public key
     * (base64 SPKI). Used directly as the AES-256 key - matches the extension,
     * which feeds the raw 32-byte deriveBits output into importKey('raw').
     */
    fun deriveSharedKey(myPrivate: PrivateKey, theirPublicB64: String): ByteArray {
        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(myPrivate)
        ka.doPhase(importPublic(theirPublicB64), true)
        return ka.generateSecret()
    }

    /** 4-hex-char fingerprint of a key, for visual MITM verification. */
    fun fingerprint(key: ByteArray): String {
        val h = MessageDigest.getInstance("SHA-256").digest(key)
        return "%02X%02X".format(h[0], h[1])
    }

    /**
     * Parse a query parameter from a crosspaste://pair?code=XXX&key=KEY URL.
     * URL-decodes the value (the key base64 can contain + and = which must be
     * preserved).
     */
    fun parseQueryParam(url: String, key: String): String? {
        val q = url.indexOf('?')
        if (q < 0) return null
        val params = url.substring(q + 1).split('&')
        for (p in params) {
            val eq = p.indexOf('=')
            if (eq > 0 && p.substring(0, eq) == key) {
                return URLDecoder.decode(p.substring(eq + 1), "UTF-8")
            }
        }
        return null
    }

    /** Validate a 6-char pairing code against the safe alphabet. */
    private val CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    fun isValidCode(code: String?): Boolean {
        if (code == null || code.length != 6) return false
        return code.all { it in CODE_ALPHABET }
    }
}
