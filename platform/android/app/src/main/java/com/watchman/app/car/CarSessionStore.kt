package com.watchman.app.car

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.EOFException
import java.io.FileOutputStream
import java.io.IOException
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The phone's Supabase session, handed to the car process. Never log any field of this class.
 */
data class CarSession(
    val accessToken: String,
    val refreshToken: String,
    /** Unix seconds; 0 when unknown. */
    val expiresAt: Long = 0L,
    val userId: String,
    val supabaseUrl: String,
    val anonKey: String,
    val email: String? = null,
    val userName: String? = null,
    val organizationId: String? = null,
) {
    fun displayLabel(): String = when {
        !userName.isNullOrBlank() -> userName.trim()
        !email.isNullOrBlank() -> email.trim()
        else -> ""
    }

    fun isPresent(): Boolean = accessToken.isNotBlank() && userId.isNotBlank()

    // Keep tokens out of any accidental toString() / log line.
    override fun toString(): String = "CarSession(userId=$userId)"
}

/** Tokens the car refreshed itself. Never log any field. */
data class NativeRefresh(
    val accessToken: String,
    val refreshToken: String,
    val expiresAt: Long,
    val userId: String,
) {
    override fun toString(): String = "NativeRefresh(userId=$userId)"
}

/** Authenticated-encryption seam: encrypt/decrypt with a fresh IV per write. */
internal interface SessionCipher {
    /** Returns IV || ciphertext (including the GCM tag). */
    fun encrypt(plaintext: ByteArray): ByteArray

    /** Inverse of [encrypt]; throws on any corruption or wrong key. */
    fun decrypt(blob: ByteArray): ByteArray
}

/** AES-256-GCM via [Cipher] with a fresh random 12-byte IV per encryption. */
internal class AesGcmCipher(
    private val key: SecretKey,
    private val random: SecureRandom = SecureRandom(),
) : SessionCipher {

    override fun encrypt(plaintext: ByteArray): ByteArray {
        val iv = ByteArray(IV_LENGTH_BYTES).also { random.nextBytes(it) }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(TAG_LENGTH_BITS, iv))
        return iv + cipher.doFinal(plaintext)
    }

    override fun decrypt(blob: ByteArray): ByteArray {
        require(blob.size >= IV_LENGTH_BYTES + TAG_LENGTH_BYTES) { "ciphertext too short" }
        val iv = blob.copyOfRange(0, IV_LENGTH_BYTES)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_LENGTH_BITS, iv))
        return cipher.doFinal(blob, IV_LENGTH_BYTES, blob.size - IV_LENGTH_BYTES)
    }

    companion object {
        const val IV_LENGTH_BYTES = 12
        const val TAG_LENGTH_BITS = 128
        private const val TAG_LENGTH_BYTES = TAG_LENGTH_BITS / 8
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}

/** Serialized session payload. [nativeRefreshedAt] is epoch ms; 0 = never car-refreshed. */
internal data class StoredSession(
    val accessToken: String = "",
    val refreshToken: String = "",
    val expiresAt: Long = 0L,
    val userId: String = "",
    val supabaseUrl: String = "",
    val anonKey: String = "",
    val email: String? = null,
    val userName: String? = null,
    val organizationId: String? = null,
    val nativeRefreshedAt: Long = 0L,
)

internal object StoredSessionCodec {
    private val MAGIC = byteArrayOf(0x57, 0x43, 0x53, 0x01) // "WCS" + version 1

    fun encode(session: StoredSession): ByteArray {
        val bytes = ByteArrayOutputStream()
        val out = DataOutputStream(bytes)
        out.write(MAGIC)
        writeString(out, session.accessToken)
        writeString(out, session.refreshToken)
        out.writeLong(session.expiresAt)
        writeString(out, session.userId)
        writeString(out, session.supabaseUrl)
        writeString(out, session.anonKey)
        writeNullableString(out, session.email)
        writeNullableString(out, session.userName)
        writeNullableString(out, session.organizationId)
        out.writeLong(session.nativeRefreshedAt)
        out.flush()
        return bytes.toByteArray()
    }

    fun decode(data: ByteArray): StoredSession {
        val input = DataInputStream(ByteArrayInputStream(data))
        val magic = ByteArray(MAGIC.size)
        input.readFully(magic)
        require(magic.contentEquals(MAGIC)) { "bad magic" }
        return StoredSession(
            accessToken = readString(input),
            refreshToken = readString(input),
            expiresAt = input.readLong(),
            userId = readString(input),
            supabaseUrl = readString(input),
            anonKey = readString(input),
            email = readNullableString(input),
            userName = readNullableString(input),
            organizationId = readNullableString(input),
            nativeRefreshedAt = input.readLong(),
        )
    }

    private fun writeString(out: DataOutputStream, value: String) {
        val bytes = value.toByteArray(Charsets.UTF_8)
        out.writeInt(bytes.size)
        out.write(bytes)
    }

    private fun writeNullableString(out: DataOutputStream, value: String?) {
        if (value == null) {
            out.writeInt(-1)
        } else {
            writeString(out, value)
        }
    }

    private fun readString(input: DataInputStream): String =
        String(readBytes(input), Charsets.UTF_8)

    private fun readNullableString(input: DataInputStream): String? {
        val length = input.readInt()
        if (length == -1) return null
        require(length >= 0) { "negative length" }
        val bytes = ByteArray(length)
        input.readFully(bytes)
        return String(bytes, Charsets.UTF_8)
    }

    private fun readBytes(input: DataInputStream): ByteArray {
        val length = input.readInt()
        require(length >= 0) { "negative length" }
        val bytes = ByteArray(length)
        input.readFully(bytes)
        return bytes
    }
}

/**
 * AES-256-GCM encrypted session file with atomic temp-file write + rename.
 *
 * Wipe-on-corruption: a genuine decrypt/parse failure (AEAD tag mismatch, bad format, or a
 * leftover file from the old format) deletes the encrypted file and the legacy
 * `EncryptedSharedPreferences` XML, drops the Keystore key via [onWipe], and reports
 * "no session" so callers fall back to signed-out. A transient Keystore/provider failure
 * deletes nothing, so the session survives to be read again. Nothing here throws on read.
 */
internal class EncryptedSessionFile(
    private val targetFile: File,
    private val cipherProvider: () -> SessionCipher,
    private val legacyCleanup: () -> Unit = {},
    private val onWipe: () -> Unit = {},
) {
    private val tmpFile: File get() = File(targetFile.parentFile, targetFile.name + TMP_SUFFIX)

    /** Decrypted session, or null when absent/unreadable (signed-out fallback). */
    fun load(): StoredSession? {
        legacyCleanup()
        if (!targetFile.exists()) return null
        return try {
            val blob = targetFile.readBytes()
            StoredSessionCodec.decode(cipherProvider().decrypt(blob))
        } catch (e: Exception) {
            // Only genuine corruption wipes the file/key. Transient Keystore or
            // provider failures (KeyStoreException, ProviderException, ...) must
            // not destroy a healthy session — a later read may succeed.
            if (isCorruption(e)) wipe()
            null
        }
    }

    private fun isCorruption(e: Exception): Boolean = when (e) {
        is AEADBadTagException -> true
        is IllegalArgumentException -> true // too-short/bad-magic/bad-length from decode/decrypt guards
        is EOFException -> true // truncated payload
        else -> false
    }

    /** Encrypts and atomically replaces the session file. Retries once after a wipe. */
    fun save(session: StoredSession) {
        legacyCleanup()
        try {
            writeAtomically(session)
        } catch (firstFailure: Exception) {
            // Mirrors the old EncryptedSharedPreferences path: wipe once and retry, so a
            // permanently invalidated key (or unreadable leftover) recovers with a fresh key.
            wipe()
            try {
                writeAtomically(session)
            } catch (retryFailure: Exception) {
                tmpFile.delete()
                throw retryFailure
            }
        }
    }

    /** Rewrites only the token fields; returns false when there is no signed-in user. */
    fun updateTokens(accessToken: String, refreshToken: String, expiresAt: Long, nowMs: Long): Boolean {
        val current = load() ?: return false
        if (current.userId.isBlank()) return false
        return try {
            save(
                current.copy(
                    accessToken = accessToken,
                    refreshToken = refreshToken,
                    expiresAt = expiresAt,
                    nativeRefreshedAt = nowMs,
                ),
            )
            true
        } catch (ignored: Exception) {
            false
        }
    }

    fun clear() {
        legacyCleanup()
        targetFile.delete()
        tmpFile.delete()
        if (targetFile.exists()) throw IOException("session store clear failed")
    }

    private fun wipe() {
        targetFile.delete()
        tmpFile.delete()
        legacyCleanup()
        onWipe()
    }

    private fun writeAtomically(session: StoredSession) {
        val blob = cipherProvider().encrypt(StoredSessionCodec.encode(session))
        targetFile.parentFile?.mkdirs()
        val stream = FileOutputStream(tmpFile)
        try {
            stream.write(blob)
            stream.flush()
            stream.fd.sync()
        } finally {
            stream.close()
        }
        if (!tmpFile.renameTo(targetFile)) {
            targetFile.delete()
            if (!tmpFile.renameTo(targetFile)) {
                tmpFile.delete()
                throw IOException("session store rename failed")
            }
        }
    }

    companion object {
        const val TMP_SUFFIX = ".tmp"
    }
}

/**
 * Encrypted hand-off store. The Capacitor plugin writes it; the Android Auto session reads it,
 * even when the WebView is not running. Every failure degrades to "no session"; nothing throws
 * except [save]/[clear], which preserve the previous contract.
 *
 * Storage is a single AES-256-GCM ([AesGcmCipher]) file under an Android Keystore key.
 * Replaces the deprecated Jetpack Security `EncryptedSharedPreferences`: on upgrade the old
 * `watchman_car_session` SharedPreferences XML cannot be read by this code, so it is deleted
 * on first use (cutover) and the car simply starts signed-out until the phone syncs again.
 */
object CarSessionStore {

    /** Legacy EncryptedSharedPreferences name; the XML is wiped on cutover/clear. */
    private const val LEGACY_PREFS_NAME = "watchman_car_session"

    private const val SESSION_FILE_NAME = "watchman_car_session.enc"
    private const val KEY_ALIAS = "watchman_car_session_v2"

    private val lock = Any()

    @JvmStatic
    fun save(context: Context, session: CarSession) {
        synchronized(lock) {
            try {
                store(context).save(
                    StoredSession(
                        accessToken = session.accessToken,
                        refreshToken = session.refreshToken,
                        expiresAt = session.expiresAt,
                        userId = session.userId,
                        supabaseUrl = session.supabaseUrl,
                        anonKey = session.anonKey,
                        email = session.email,
                        userName = session.userName,
                        organizationId = session.organizationId,
                        nativeRefreshedAt = 0L,
                    ),
                )
            } catch (ignored: Exception) {
                throw IllegalStateException("session store unavailable")
            }
        }
    }

    @JvmStatic
    fun read(context: Context): CarSession? = synchronized(lock) {
        try {
            val stored = store(context).load() ?: return@synchronized null
            val session = CarSession(
                accessToken = stored.accessToken,
                refreshToken = stored.refreshToken,
                expiresAt = stored.expiresAt,
                userId = stored.userId,
                supabaseUrl = stored.supabaseUrl,
                anonKey = stored.anonKey,
                email = stored.email,
                userName = stored.userName,
                organizationId = stored.organizationId,
            )
            if (session.isPresent() && session.supabaseUrl.isNotBlank() && session.anonKey.isNotBlank()) {
                session
            } else {
                null
            }
        } catch (ignored: Exception) {
            null
        }
    }

    /**
     * Rewrites only the three token keys after the car process refreshed the session, and stamps
     * the refresh time. Does nothing when the store has no signed-in user (so a sign-out
     * is never undone by a late refresh). Returns whether it wrote.
     */
    @JvmStatic
    fun updateTokens(context: Context, accessToken: String, refreshToken: String, expiresAt: Long): Boolean =
        synchronized(lock) {
            try {
                store(context).updateTokens(accessToken, refreshToken, expiresAt, System.currentTimeMillis())
            } catch (ignored: Exception) {
                false
            }
        }

    /** Tokens the car refreshed on its own, or null when the phone's own sync is still current. */
    @JvmStatic
    fun readNativeRefresh(context: Context): NativeRefresh? = synchronized(lock) {
        try {
            val stored = store(context).load() ?: return@synchronized null
            if (stored.nativeRefreshedAt <= 0L) return@synchronized null
            val refresh = NativeRefresh(
                accessToken = stored.accessToken,
                refreshToken = stored.refreshToken,
                expiresAt = stored.expiresAt,
                userId = stored.userId,
            )
            if (refresh.accessToken.isBlank() || refresh.refreshToken.isBlank() || refresh.userId.isBlank()) null else refresh
        } catch (ignored: Exception) {
            null
        }
    }

    @JvmStatic
    fun clear(context: Context) {
        synchronized(lock) {
            try {
                store(context).clear()
            } catch (ignored: Exception) {
                throw IllegalStateException("session store unavailable")
            }
        }
    }

    private fun store(context: Context): EncryptedSessionFile {
        val appContext = context.applicationContext ?: context
        return EncryptedSessionFile(
            targetFile = File(appContext.filesDir, SESSION_FILE_NAME),
            cipherProvider = { AesGcmCipher(androidKeyStoreKey()) },
            legacyCleanup = { deleteLegacyPrefs(appContext) },
            onWipe = { deleteKeyStoreKey() },
        )
    }

    /**
     * Deletes the old `EncryptedSharedPreferences` XML. Its contents are not migratable without
     * the removed Jetpack Security library, so cutover deliberately signs the car out; the phone
     * re-syncs the session on next use. Belt-and-braces: [Context.deleteSharedPreferences] plus
     * a direct file delete in case the prefs file is somehow still held open.
     */
    private fun deleteLegacyPrefs(context: Context) {
        try {
            context.deleteSharedPreferences(LEGACY_PREFS_NAME)
        } catch (ignored: Exception) {
            // Fall through to the direct delete below.
        }
        try {
            File(context.filesDir.parentFile, "shared_prefs/$LEGACY_PREFS_NAME.xml").delete()
        } catch (ignored: Exception) {
            // Best effort: a stale XML with no reader left is inert.
        }
    }

    private fun androidKeyStoreKey(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                // We supply a fresh random 12-byte IV per write in AesGcmCipher.encrypt();
                // randomized-encryption-required would make Keystore reject a caller-supplied IV.
                .setRandomizedEncryptionRequired(false)
                .build(),
        )
        return generator.generateKey()
    }

    private fun deleteKeyStoreKey() {
        try {
            KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(KEY_ALIAS)
        } catch (ignored: Exception) {
            // Best effort: the next cipher lookup will fail again and surface as signed-out.
        }
    }
}
