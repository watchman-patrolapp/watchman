package com.watchman.app.widget

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import com.watchman.app.car.CarSession
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest

/**
 * Small circular avatar bitmaps on disk. Runs on the refresh worker only. Short timeouts, https
 * only, never throws. A failed download leaves the placeholder.
 *
 * The `avatars` bucket is private: refs that resolve to an avatars object (legacy
 * `.../storage/v1/object/public/avatars/<path>` URLs, `avatars/<path>` refs, or bare
 * object paths — new `<user_id>/<file>` and legacy flat `<userId>-<ts>.<ext>`) are
 * fetched from the Storage authenticated endpoint with the signed-in user's JWT
 * (`Authorization: Bearer <jwt>` + `apikey`), which works for the bucket both before
 * and after it flips private (subject to the avatars SELECT RLS) and needs no signed
 * URL expiry handling. External non-Supabase HTTPS avatars keep the plain fetch.
 */
object AvatarCache {
    const val MAX_AVATARS = 3
    private const val SIZE_PX = 96
    private const val MAX_BYTES = 256 * 1024
    private const val TIMEOUT_MS = 4_000
    private const val MAX_AGE_MS = 6L * 60 * 60 * 1000

    /**
     * Returns one file name per id (up to [MAX_AVATARS]); "" means use the placeholder.
     * [session] is the signed-in user's Supabase session, needed to read avatars from
     * the private bucket; without it, avatars-bucket refs are skipped but external
     * HTTPS avatars still load.
     */
    fun sync(
        context: Context,
        userIds: List<String>,
        urlByUser: Map<String, String>,
        session: CarSession? = null,
    ): List<String> {
        val dir = File((context.applicationContext ?: context).filesDir, WidgetStateStore.AVATAR_DIR)
        dir.mkdirs()
        val names = ArrayList<String>()
        for (id in userIds.take(MAX_AVATARS)) {
            val url = urlByUser[id]?.trim().orEmpty()
            val objectPath = avatarObjectPath(url)
            val isExternalHttps = objectPath == null && url.startsWith("https://")
            if (url.isEmpty() || (objectPath == null && !isExternalHttps) || (objectPath != null && session == null)) {
                names.add("")
                continue
            }
            val name = fileName(id)
            val file = File(dir, name)
            val fresh = file.isFile && System.currentTimeMillis() - file.lastModified() < MAX_AGE_MS
            if (!fresh) download(url, objectPath, session, file)
            names.add(if (file.isFile) name else "")
        }
        dir.listFiles()?.forEach { if (it.name !in names) it.delete() }
        return names
    }

    fun load(context: Context, name: String): Bitmap? {
        if (name.isEmpty()) return null
        return try {
            val file = File(File((context.applicationContext ?: context).filesDir, WidgetStateStore.AVATAR_DIR), name)
            if (file.isFile) BitmapFactory.decodeFile(file.path) else null
        } catch (ignored: Exception) {
            null
        }
    }

    private fun fileName(userId: String): String {
        val digest = MessageDigest.getInstance("SHA-1").digest(userId.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }.take(24) + ".png"
    }

    /**
     * Object path inside the avatars bucket for a stored ref, or null when [ref] is not
     * an avatars object (external URL, empty, or unsafe). Handles legacy full Storage
     * URLs (`.../object/public/avatars/<path>`, signed variants too), `avatars/<path>`
     * refs, and bare object paths (`<user_id>/<file>` or legacy flat names). Query/hash
     * are stripped, percent-encoding is decoded once, and any `..`, backslash, or
     * leading-slash shape is rejected so traversal can never escape the bucket path.
     */
    fun avatarObjectPath(ref: String?): String? {
        if (ref.isNullOrBlank()) return null
        val trimmed = ref.trim()
        if (trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return null
        val noQuery = trimmed.split('#', '?', limit = 2)[0]
        val marker = "/avatars/"
        val markerAt = noQuery.lastIndexOf(marker)
        val raw = when {
            markerAt != -1 -> noQuery.substring(markerAt + marker.length)
            noQuery.startsWith("avatars/") -> noQuery.substring("avatars/".length)
            noQuery.startsWith("https://") || noQuery.startsWith("http://") -> return null
            else -> noQuery.trimStart('/')
        }
        if (raw.isEmpty()) return null
        val decoded = try {
            URLDecoder.decode(raw.replace("+", "%2B"), "UTF-8")
        } catch (ignored: Exception) {
            return null
        }
        if (decoded.isEmpty() || decoded.startsWith("/") || decoded.contains("..") ||
            decoded.contains('\\') || decoded.contains('\u0000')
        ) {
            return null
        }
        return decoded
    }

    /** Authenticated Storage URL for [path], each segment percent-encoded. */
    fun authenticatedAvatarUrl(supabaseUrl: String, path: String): String {
        val encoded = path.split('/').joinToString("/") { segment ->
            URLEncoder.encode(segment, "UTF-8").replace("+", "%20")
        }
        return "${supabaseUrl.trimEnd('/')}/storage/v1/object/authenticated/avatars/$encoded"
    }

    private fun download(url: String, objectPath: String?, session: CarSession?, target: File) {
        try {
            val fetchUrl = if (objectPath != null && session != null) {
                authenticatedAvatarUrl(session.supabaseUrl, objectPath)
            } else {
                url
            }
            val connection = URL(fetchUrl).openConnection() as HttpURLConnection
            try {
                connection.connectTimeout = TIMEOUT_MS
                connection.readTimeout = TIMEOUT_MS
                connection.instanceFollowRedirects = false
                if (objectPath != null && session != null) {
                    connection.setRequestProperty("Authorization", "Bearer ${session.accessToken}")
                    connection.setRequestProperty("apikey", session.anonKey)
                }
                if (connection.responseCode !in 200..299) return
                val bytes = connection.inputStream.use { input ->
                    val out = java.io.ByteArrayOutputStream()
                    val buffer = ByteArray(4096)
                    var total = 0
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        total += read
                        if (total > MAX_BYTES) return
                        out.write(buffer, 0, read)
                    }
                    out.toByteArray()
                }
                val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return
                val circle = circular(decoded)
                target.outputStream().use { circle.compress(Bitmap.CompressFormat.PNG, 100, it) }
            } finally {
                connection.disconnect()
            }
        } catch (ignored: Exception) {
            // Placeholder instead.
        }
    }

    private fun circular(source: Bitmap): Bitmap {
        val side = minOf(source.width, source.height)
        val left = (source.width - side) / 2
        val top = (source.height - side) / 2
        val out = Bitmap.createBitmap(SIZE_PX, SIZE_PX, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        canvas.drawCircle(SIZE_PX / 2f, SIZE_PX / 2f, SIZE_PX / 2f, paint)
        paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
        canvas.drawBitmap(source, Rect(left, top, left + side, top + side), Rect(0, 0, SIZE_PX, SIZE_PX), paint)
        return out
    }
}
