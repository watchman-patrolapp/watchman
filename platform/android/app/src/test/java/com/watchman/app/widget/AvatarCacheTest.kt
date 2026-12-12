package com.watchman.app.widget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AvatarCacheTest {

    private val userId = "a0000000-0000-4000-8000-000000000001"

    @Test
    fun legacyPublicUrlResolvesToObjectPath() {
        assertEquals(
            "$userId-1700000000000.jpg",
            AvatarCache.avatarObjectPath(
                "https://example.supabase.co/storage/v1/object/public/avatars/$userId-1700000000000.jpg?token=x"
            ),
        )
    }

    @Test
    fun bareNewAndPrefixedPathsResolve() {
        assertEquals("$userId/avatar.jpg", AvatarCache.avatarObjectPath("$userId/avatar.jpg"))
        assertEquals("$userId/avatar.jpg", AvatarCache.avatarObjectPath("avatars/$userId/avatar.jpg"))
        assertEquals(
            "$userId/avatar.jpg",
            AvatarCache.avatarObjectPath(
                "https://example.supabase.co/storage/v1/object/sign/avatars/$userId/avatar.jpg?token=x"
            ),
        )
    }

    @Test
    fun externalAndLocalRefsAreNotAvatarObjects() {
        assertNull(AvatarCache.avatarObjectPath("https://lh3.googleusercontent.com/a.jpg"))
        assertNull(AvatarCache.avatarObjectPath("blob:http://localhost/preview"))
        assertNull(AvatarCache.avatarObjectPath("data:image/jpeg;base64,AAAA"))
        assertNull(AvatarCache.avatarObjectPath(""))
        assertNull(AvatarCache.avatarObjectPath(null))
    }

    @Test
    fun traversalIsRejected() {
        assertNull(AvatarCache.avatarObjectPath("$userId/../evil.jpg"))
        assertNull(AvatarCache.avatarObjectPath("../evil.jpg"))
        assertNull(AvatarCache.avatarObjectPath("$userId/%2e%2e/evil.jpg"))
    }

    @Test
    fun authenticatedUrlEncodesSegments() {
        val url = AvatarCache.authenticatedAvatarUrl(
            "https://example.supabase.co/",
            "$userId/my avatar.jpg",
        )
        assertTrue(
            url.startsWith(
                "https://example.supabase.co/storage/v1/object/authenticated/avatars/$userId/"
            )
        )
        assertTrue(url.endsWith("my%20avatar.jpg"))
    }
}
