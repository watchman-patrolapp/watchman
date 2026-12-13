package com.watchman.app.car

import java.io.File
import java.nio.file.Files
import javax.crypto.spec.SecretKeySpec
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test

/**
 * JVM tests for the Keystore/GCM session file, using a plain AES key behind the same
 * [SessionCipher] seam the AndroidKeyStore cipher uses in production.
 */
class CarSessionStoreTest {

    private lateinit var dir: File
    private lateinit var target: File
    private var legacyCleanupCalls = 0
    private var wipeCalls = 0
    private lateinit var cipher: AesGcmCipher

    private val session = StoredSession(
        accessToken = "access-token",
        refreshToken = "refresh-token",
        expiresAt = 1_900_000_000L,
        userId = "user-1",
        supabaseUrl = "https://example.supabase.co",
        anonKey = "anon-key",
        email = "patrol@example.co",
        userName = null,
        organizationId = "org-9",
        nativeRefreshedAt = 0L,
    )

    private fun store() = EncryptedSessionFile(
        targetFile = target,
        cipherProvider = { cipher },
        legacyCleanup = { legacyCleanupCalls++ },
        onWipe = { wipeCalls++ },
    )

    @Before
    fun setUp() {
        dir = Files.createTempDirectory("car-session-store-test").toFile()
        target = File(dir, "watchman_car_session.enc")
        legacyCleanupCalls = 0
        wipeCalls = 0
        cipher = AesGcmCipher(SecretKeySpec(ByteArray(32) { it.toByte() }, "AES"))
    }

    @Test
    fun roundTrip_saveThenLoadRestoresSession() {
        store().save(session)

        assertEquals(session, store().load())
        assertTrue(target.isFile)
        // No temp file is left behind after the atomic rename.
        assertFalse(File(dir, target.name + EncryptedSessionFile.TMP_SUFFIX).exists())
        assertTrue(legacyCleanupCalls > 0)
    }

    @Test
    fun roundTrip_ciphertextDoesNotContainPlaintextToken() {
        store().save(session)

        val blob = target.readBytes()
        assertFalse(String(blob, Charsets.ISO_8859_1).contains(session.accessToken))
        assertFalse(String(blob, Charsets.ISO_8859_1).contains(session.refreshToken))
    }

    @Test
    fun encrypt_freshIvPerWriteProducesDifferentCiphertext() {
        val plaintext = StoredSessionCodec.encode(session)

        val first = cipher.encrypt(plaintext)
        val second = cipher.encrypt(plaintext)

        assertNotEquals(first.toList(), second.toList())
        assertEquals(plaintext.toList(), cipher.decrypt(first).toList())
        assertEquals(plaintext.toList(), cipher.decrypt(second).toList())
    }

    @Test
    fun cipher_wrongKeyFailsAuthentication() {
        val blob = cipher.encrypt(StoredSessionCodec.encode(session))
        val otherCipher = AesGcmCipher(SecretKeySpec(ByteArray(32) { (it * 7 + 1).toByte() }, "AES"))

        try {
            otherCipher.decrypt(blob)
            fail("wrong key must not decrypt")
        } catch (expected: Exception) {
            // GCM tag verification failure.
        }
    }

    @Test
    fun corruptedCiphertext_wipesFileAndFallsBackToSignedOut() {
        store().save(session)
        val corrupted = target.readBytes()
        corrupted[corrupted.lastIndex] = (corrupted[corrupted.lastIndex] + 1).toByte()
        target.writeBytes(corrupted)

        assertNull(store().load())
        assertFalse("corrupt file must be wiped", target.exists())
        assertEquals(1, wipeCalls)
        assertTrue(legacyCleanupCalls > 0)
        // A later write still works (fresh session after wipe).
        store().save(session)
        assertEquals(session, store().load())
    }

    @Test
    fun transientProviderFailure_loadsNullWithoutWiping() {
        store().save(session)
        val failingStore = EncryptedSessionFile(
            targetFile = target,
            cipherProvider = { throw java.security.ProviderException("transient provider failure") },
            legacyCleanup = { legacyCleanupCalls++ },
            onWipe = { wipeCalls++ },
        )

        assertNull(failingStore.load())
        assertTrue("transient failure must not delete the session file", target.exists())
        assertEquals(0, wipeCalls)
        // The healthy session is still readable afterwards.
        assertEquals(session, store().load())
    }

    @Test
    fun truncatedFile_wipesAndReturnsNull() {
        target.writeBytes(byteArrayOf(1, 2, 3))

        assertNull(store().load())
        assertFalse(target.exists())
    }

    @Test
    fun missingFile_loadsNullWithoutWipe() {
        assertNull(store().load())
        assertEquals(0, wipeCalls)
    }

    @Test
    fun clear_removesEncryptedFileAndRunsLegacyCleanup() {
        store().save(session)
        assertTrue(target.exists())

        store().clear()

        assertFalse(target.exists())
        assertNull(store().load())
        assertTrue(legacyCleanupCalls > 0)
    }

    @Test
    fun updateTokens_rewritesOnlyTokenFieldsAndStampsRefresh() {
        store().save(session)

        assertTrue(store().updateTokens("new-access", "new-refresh", 2_000_000_000L, nowMs = 123_456L))

        val loaded = store().load()
        assertEquals(session.copy(accessToken = "new-access", refreshToken = "new-refresh", expiresAt = 2_000_000_000L, nativeRefreshedAt = 123_456L), loaded)
    }

    @Test
    fun updateTokens_withoutSignedInUserIsNoOp() {
        assertFalse(store().updateTokens("a", "r", 1L, nowMs = 1L))
        assertNull(store().load())

        store().save(session.copy(userId = ""))
        assertFalse(store().updateTokens("a", "r", 1L, nowMs = 1L))
    }

    @Test
    fun save_overwritesPreviousSessionAtomically() {
        store().save(session)
        val updated = session.copy(accessToken = "rotated")
        store().save(updated)

        assertEquals(updated, store().load())
    }

    @Test
    fun codec_roundTripsNullsAndSpecialCharacters() {
        val tricky = StoredSession(
            accessToken = "a=b\nline2\t☃",
            refreshToken = "",
            expiresAt = -5L,
            userId = "u",
            supabaseUrl = "https://x",
            anonKey = "k",
            email = null,
            userName = "",
            organizationId = "org",
            nativeRefreshedAt = 42L,
        )

        assertEquals(tricky, StoredSessionCodec.decode(StoredSessionCodec.encode(tricky)))
    }
}
