package com.watchman.app.car.map

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/** A decoded tile plus which source it came from (OSM tiles need the dark filter). */
data class CachedTile(val bitmap: Bitmap, val dark: Boolean)

/**
 * Two-tier slippy-tile cache + network fetch for the car map surface. Every method here does
 * disk or network I/O, so callers must stay on the renderer's background executor — never
 * the main thread.
 *
 * Tier 1: memory [LruCache] by "z/x/y", capped at ~10 MB of bitmaps.
 * Tier 2: disk under `cacheDir/car_map_tiles`, capped at 25 MB with a 7-day TTL (oldest
 *         files evicted first), so a reconnect shows the neighbourhood instantly.
 * Network: OSM standard tiles only, fetched with a descriptive User-Agent per the OSM tile
 * usage policy and drawn through a dark-mode [android.graphics.ColorMatrix] by the renderer
 * (stored as `dark = false` so it always takes that filter).
 */
class TileStore(context: Context) {

    private val diskDir = File(context.applicationContext.cacheDir, DISK_DIR_NAME).apply { mkdirs() }

    init {
        // One-time cleanup: tiles previously fetched as dark-variant (`d-*.png`) came from a
        // source that now returns watermarked images, so they must never be shown again.
        // No dark-variant files are written any more, so this is a no-op after the first run.
        diskDir.listFiles()?.forEach { file ->
            if (file.isFile && file.name.startsWith("d-")) file.delete()
        }
    }

    private val memory = object : LruCache<String, CachedTile>(MAX_MEMORY_KB) {
        override fun sizeOf(key: String, value: CachedTile): Int =
            (value.bitmap.byteCount / 1024).coerceAtLeast(1)
    }

    /** Memory-only lookup; safe to call from the draw thread. */
    fun peek(key: SlippyMap.TileKey): CachedTile? = memory.get(key.cacheKey())

    /**
     * Full load pipeline (disk then network), for the executor. Returns null when every
     * source fails (offline) — the renderer just leaves the dark grid showing there.
     */
    fun load(key: SlippyMap.TileKey): CachedTile? {
        peek(key)?.let { return it }
        readDisk(key, dark = false)?.let {
            memory.put(key.cacheKey(), it)
            return it
        }
        fetchBytes(TileUrls.osmStandard(key))?.let { bytes ->
            decode(bytes)?.let { bitmap ->
                val tile = CachedTile(bitmap, dark = false)
                memory.put(key.cacheKey(), tile)
                writeDisk(key, dark = false, bytes)
                return tile
            }
        }
        return null
    }

    fun evictMemory() {
        memory.evictAll()
    }

    // --- disk -------------------------------------------------------------------------------

    private fun readDisk(key: SlippyMap.TileKey, dark: Boolean): CachedTile? {
        val file = File(diskDir, key.diskName(dark))
        if (!file.isFile) return null
        if (System.currentTimeMillis() - file.lastModified() > TTL_MS) {
            file.delete()
            return null
        }
        val bitmap = try {
            BitmapFactory.decodeFile(file.absolutePath)
        } catch (failed: Exception) {
            null
        } ?: run {
            file.delete()
            return null
        }
        // Touch so frequently used tiles survive the size-cap eviction below.
        file.setLastModified(System.currentTimeMillis())
        return CachedTile(bitmap, dark)
    }

    private fun writeDisk(key: SlippyMap.TileKey, dark: Boolean, bytes: ByteArray) {
        try {
            val tmp = File(diskDir, key.diskName(dark) + ".tmp")
            tmp.writeBytes(bytes)
            val dest = File(diskDir, key.diskName(dark))
            if (!tmp.renameTo(dest)) {
                dest.writeBytes(bytes)
                tmp.delete()
            }
            evictDiskIfNeeded()
        } catch (ignored: Exception) {
            // A full/unwritable cache dir must never break the map; memory tier still serves.
        }
    }

    private fun evictDiskIfNeeded() {
        val files = diskDir.listFiles()?.filter { it.isFile && it.extension == "png" } ?: return
        var total = files.sumOf { it.length() }
        if (total <= MAX_DISK_BYTES) return
        for (file in files.sortedBy { it.lastModified() }) {
            if (total <= MAX_DISK_BYTES) break
            total -= file.length()
            file.delete()
        }
    }

    // --- network ------------------------------------------------------------------------------

    private fun fetchBytes(url: String): ByteArray? {
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                setRequestProperty("User-Agent", TileUrls.USER_AGENT)
                setRequestProperty("Accept", "image/png")
            }
            if (connection.responseCode != HttpURLConnection.HTTP_OK) {
                null
            } else {
                connection.inputStream.use { input ->
                    val out = java.io.ByteArrayOutputStream()
                    val buffer = ByteArray(16 * 1024)
                    var total = 0
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        total += read
                        if (total > MAX_TILE_BYTES) return null
                        out.write(buffer, 0, read)
                    }
                    out.toByteArray()
                }
            }
        } catch (failed: Exception) {
            null
        } finally {
            connection?.disconnect()
        }
    }

    private fun decode(bytes: ByteArray): Bitmap? = try {
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    } catch (failed: Exception) {
        null
    }

    private companion object {
        const val DISK_DIR_NAME = "car_map_tiles"
        const val MAX_MEMORY_KB = 10 * 1024
        const val MAX_DISK_BYTES = 25L * 1024 * 1024
        const val TTL_MS = 7L * 24 * 3600 * 1000
        const val CONNECT_TIMEOUT_MS = 8_000
        const val READ_TIMEOUT_MS = 8_000
        const val MAX_TILE_BYTES = 2 * 1024 * 1024
    }
}
