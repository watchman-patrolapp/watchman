package com.watchman.app.car.map

import kotlin.math.PI
import kotlin.math.atan
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.ln
import kotlin.math.log2
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sinh
import kotlin.math.tan

/**
 * Pure Web Mercator / slippy-map maths for the Android Auto surface renderer.
 *
 * No `android.*` types in here on purpose: JUnit can run this on the JVM, and the renderer
 * converts to `Rect`/`Canvas` coordinates at the edge. All world-pixel values are in the
 * standard slippy space where the whole world is `TILE_SIZE * 2^zoom` pixels (so fractional
 * zooms from pinch/pan gestures work directly).
 */
object SlippyMap {

    const val TILE_SIZE = 256.0
    const val MIN_ZOOM = 11.0
    const val MAX_ZOOM = 19.0
    const val DEFAULT_ZOOM = 16.0

    /**
     * Tiles are drawn this much larger than their native 256px (screen-space only): the
     * renderer projects at [displayZoom] but still fetches at [tileZoomFor] of the logical
     * zoom, so labels render bigger without fetching a higher tile zoom.
     */
    const val TILE_DRAW_SCALE = 1.4

    /** versionCode 24 was the first full car release; label shows versionCode - 23. */
    const val LABEL_BASE_VERSION_CODE = 23L

    /** Map-label version number for a Play [versionCode]: counts up from v1 at the base. */
    fun displayVersionCode(versionCode: Long): Long =
        (versionCode - LABEL_BASE_VERSION_CODE).takeIf { it >= 1 } ?: versionCode

    /** Web Mercator diverges at the poles; slippy maps clamp to this latitude. */
    private const val MAX_LATITUDE = 85.05112878

    fun clampZoom(zoom: Double): Double = zoom.coerceIn(MIN_ZOOM, MAX_ZOOM)

    fun worldSizePx(zoom: Double): Double = TILE_SIZE * 2.0.pow(zoom)

    data class WorldPx(val x: Double, val y: Double)

    /** Lat/lng → world pixels at [zoom] (fractional zoom allowed). Latitude is clamped. */
    fun latLngToWorldPx(lat: Double, lng: Double, zoom: Double): WorldPx {
        val size = worldSizePx(zoom)
        val clampedLat = lat.coerceIn(-MAX_LATITUDE, MAX_LATITUDE)
        val phi = Math.toRadians(clampedLat)
        val x = (lng + 180.0) / 360.0 * size
        val y = (1.0 - ln(tan(phi) + 1.0 / cos(phi)) / PI) / 2.0 * size
        return WorldPx(x, y)
    }

    /** Inverse of [latLngToWorldPx]. Longitude wraps into -180..180 by construction of x. */
    fun worldPxToLatLng(px: Double, py: Double, zoom: Double): Pair<Double, Double> {
        val size = worldSizePx(zoom)
        val lng = px / size * 360.0 - 180.0
        val latRad = atan(sinh(PI * (1.0 - 2.0 * py / size)))
        return Pair(Math.toDegrees(latRad), lng)
    }

    /** A slippy tile coordinate. [cacheKey] is the canonical "z/x/y" identity used everywhere. */
    data class TileKey(val z: Int, val x: Int, val y: Int) {
        fun cacheKey(): String = "$z/$x/$y"
        fun diskName(dark: Boolean): String = "${if (dark) "d" else "o"}-$z-$x-$y.png"
    }

    fun maxTileIndex(z: Int): Int = (1 shl z) - 1

    /** The tile containing world pixel (px, py) measured at integer tile zoom [tileZ]. */
    fun tileKeyForWorldPx(px: Double, py: Double, tileZ: Int): TileKey {
        val max = maxTileIndex(tileZ)
        return TileKey(
            tileZ,
            floor(px / TILE_SIZE).toInt().coerceIn(0, max),
            floor(py / TILE_SIZE).toInt().coerceIn(0, max),
        )
    }

    /**
     * Inclusive tile range needed to cover a [surfaceW]x[surfaceH] viewport whose anchor
     * (map centre lat/lng) sits at screen ([anchorScreenX], [anchorScreenY]).
     * [centerWorld] is the anchor in world pixels at [zoom]; [tileZ] is the integer tile zoom
     * being fetched (usually `round(zoom)`), whose tiles are `TILE_SIZE * 2^(zoom-tileZ)`
     * screen pixels across. Ranges are clamped to the valid tile grid.
     */
    data class TileRange(val x0: Int, val x1: Int, val y0: Int, val y1: Int)

    fun tileRange(
        centerWorld: WorldPx,
        zoom: Double,
        tileZ: Int,
        anchorScreenX: Double,
        anchorScreenY: Double,
        surfaceW: Int,
        surfaceH: Int,
    ): TileRange {
        // World pixel (at tile zoom) of the viewport's top-left corner.
        val worldPerScreenPx = 2.0.pow(tileZ - zoom)
        val centreTilePx = WorldPx(centerWorld.x * worldPerScreenPx, centerWorld.y * worldPerScreenPx)
        val topLeftTilePxX = centreTilePx.x - anchorScreenX * worldPerScreenPx
        val topLeftTilePxY = centreTilePx.y - anchorScreenY * worldPerScreenPx
        val max = maxTileIndex(tileZ)
        val x0 = floor(topLeftTilePxX / TILE_SIZE).toInt().coerceIn(0, max)
        val y0 = floor(topLeftTilePxY / TILE_SIZE).toInt().coerceIn(0, max)
        val x1 = floor((topLeftTilePxX + surfaceW * worldPerScreenPx) / TILE_SIZE).toInt().coerceIn(0, max)
        val y1 = floor((topLeftTilePxY + surfaceH * worldPerScreenPx) / TILE_SIZE).toInt().coerceIn(0, max)
        return TileRange(x0, maxOf(x0, x1), y0, maxOf(y0, y1))
    }

    /** Screen position of a tile's top-left corner, for drawing its bitmap. */
    fun tileTopLeftScreen(
        tile: TileKey,
        zoom: Double,
        centerWorld: WorldPx,
        anchorScreenX: Double,
        anchorScreenY: Double,
    ): Pair<Double, Double> {
        // Tile's top-left in world pixels at [zoom] space (what centre/anchor use).
        val tileWorldX = tile.x * TILE_SIZE * 2.0.pow(zoom - tile.z)
        val tileWorldY = tile.y * TILE_SIZE * 2.0.pow(zoom - tile.z)
        return Pair(
            anchorScreenX + (tileWorldX - centerWorld.x),
            anchorScreenY + (tileWorldY - centerWorld.y),
        )
    }

    /** Screen position of [lat]/[lng] given the anchor projection. */
    fun screenPosOf(
        lat: Double,
        lng: Double,
        centerWorld: WorldPx,
        zoom: Double,
        anchorScreenX: Double,
        anchorScreenY: Double,
    ): Pair<Double, Double> {
        val w = latLngToWorldPx(lat, lng, zoom)
        return Pair(anchorScreenX + (w.x - centerWorld.x), anchorScreenY + (w.y - centerWorld.y))
    }

    /** Fraction of a pinch's raw zoom-level delta that is applied (damped fingers). */
    const val PINCH_DAMPING = 0.6

    /** Largest zoom change a single scale event may apply (levels). */
    const val PINCH_MAX_DELTA = 0.25

    /** |log2(scaleFactor)| at/above this in ONE event is a discrete tap (button/double-tap). */
    const val PINCH_DISCRETE_THRESHOLD = 0.9

    /**
     * Zoom-level delta for one host scale event. Pinch factors convert with log2 (never by
     * multiplying the zoom level itself), are damped by [PINCH_DAMPING] and clamped to
     * ±[PINCH_MAX_DELTA] so jitter can't jump levels. A single event with
     * |log2(scaleFactor)| >= [PINCH_DISCRETE_THRESHOLD] (a host zoom button or double-tap
     * reporting one fixed large factor, not finger travel) is exactly ±1 level. Invalid
     * factors (<= 0 or non-finite) are jitter and return 0.
     */
    fun pinchZoomDelta(scaleFactor: Double): Double {
        if (!scaleFactor.isFinite() || scaleFactor <= 0.0) return 0.0
        val rawLevels = log2(scaleFactor)
        if (rawLevels >= PINCH_DISCRETE_THRESHOLD) return 1.0
        if (rawLevels <= -PINCH_DISCRETE_THRESHOLD) return -1.0
        return (rawLevels * PINCH_DAMPING).coerceIn(-PINCH_MAX_DELTA, PINCH_MAX_DELTA)
    }

    /** Logical zoom after one scale event, clamped to MIN..MAX. */
    fun zoomForScaleFactor(zoom: Double, scaleFactor: Double): Double =
        clampZoom(zoom + pinchZoomDelta(scaleFactor))

    /**
     * Pinch zoom around a focus point by an explicit [zoomDelta] (see [pinchZoomDelta]):
     * returns (newZoom, newPanX, newPanY) such that the world point under the focus stays
     * under the focus. Pan is added to the anchor screen position by the renderer, so
     * keeping the focus point fixed means the centre drifts the other way by exactly the
     * world-space delta below.
     */
    fun zoomAroundFocus(
        zoom: Double,
        panX: Float,
        panY: Float,
        focusX: Double,
        focusY: Double,
        anchorScreenX: Double,
        anchorScreenY: Double,
        centerLat: Double,
        centerLng: Double,
        zoomDelta: Double,
    ): Triple<Double, Float, Float> {
        val newZoom = clampZoom(zoom + zoomDelta)
        if (newZoom == zoom || !zoomDelta.isFinite()) return Triple(zoom, panX, panY)
        val centreOld = latLngToWorldPx(centerLat, centerLng, zoom)
        // World point under the focus at the old zoom.
        val focusWorldOld = WorldPx(
            centreOld.x + (focusX - anchorScreenX - panX),
            centreOld.y + (focusY - anchorScreenY - panY),
        )
        val (focusLat, focusLng) = worldPxToLatLng(focusWorldOld.x, focusWorldOld.y, zoom)
        val centreNew = latLngToWorldPx(centerLat, centerLng, newZoom)
        val focusWorldNew = latLngToWorldPx(focusLat, focusLng, newZoom)
        // pan' = pan + oldOffset - newOffset keeps the focus point fixed on screen.
        val adjX = (focusWorldNew.x - centreNew.x) - (focusWorldOld.x - centreOld.x)
        val adjY = (focusWorldNew.y - centreNew.y) - (focusWorldOld.y - centreOld.y)
        return Triple(newZoom, (panX - adjX).toFloat(), (panY - adjY).toFloat())
    }

    fun tileZoomFor(zoom: Double): Int = clampZoom(zoom).roundToInt().coerceIn(MIN_ZOOM.toInt(), MAX_ZOOM.toInt())

    /**
     * Screen-space zoom the renderer projects at: the logical [zoom] (the space
     * MIN/MAX/DEFAULT and pinch clamping live in) shifted by log2([TILE_DRAW_SCALE]), so a
     * fetched tile is drawn at TILE_SIZE * TILE_DRAW_SCALE px when zoom is integral.
     * Pan is in screen pixels and pinch adjustments depend only on screen offsets and the
     * zoom ratio, so both are unchanged by this constant offset.
     */
    fun displayZoom(zoom: Double): Double = zoom + log2(TILE_DRAW_SCALE)

    /** On-screen size (px) one fetched tile is drawn at for logical [zoom]. */
    fun drawnTileSizePx(zoom: Double): Double = TILE_SIZE * 2.0.pow(displayZoom(zoom) - tileZoomFor(zoom))

    /**
     * Linear interpolation between two fixes for the smoothly gliding dot/follow centre.
     * [fraction] is clamped to 0..1 (never overshoots the target fix) and longitude takes
     * the short way across the antimeridian; the result is normalised to (-180, 180].
     */
    fun interpolateLatLng(
        fromLat: Double,
        fromLng: Double,
        toLat: Double,
        toLng: Double,
        fraction: Double,
    ): Pair<Double, Double> {
        val f = if (fraction.isFinite()) fraction.coerceIn(0.0, 1.0) else 0.0
        var dLng = toLng - fromLng
        while (dLng > 180.0) dLng -= 360.0
        while (dLng < -180.0) dLng += 360.0
        var lng = fromLng + dLng * f
        while (lng > 180.0) lng -= 360.0
        while (lng <= -180.0) lng += 360.0
        return Pair(fromLat + (toLat - fromLat) * f, lng)
    }

    /** How a cached tile bitmap should be painted for the current day/night mode. */
    enum class TileDrawStyle { PLAIN, DARK_FILTER, SKIP }

    /**
     * Raw OSM tiles (the only kind [TileStore] writes) are drawn plain in day mode and
     * through the dark filter at night; a legacy pre-darkened bitmap is only correct at
     * night, so it is skipped by day rather than shown dark-on-light.
     */
    fun tileDrawStyle(isDarkMode: Boolean, cachedDark: Boolean): TileDrawStyle = when {
        cachedDark && isDarkMode -> TileDrawStyle.PLAIN
        cachedDark -> TileDrawStyle.SKIP
        isDarkMode -> TileDrawStyle.DARK_FILTER
        else -> TileDrawStyle.PLAIN
    }

    /** ARGB colours behind/around the tiles (background, grid, attribution text). */
    data class MapPalette(val background: Int, val grid: Int, val attribution: Int)

    /** Light backdrop with dark attribution by day; the existing dark palette at night. */
    fun mapPalette(isDarkMode: Boolean): MapPalette = if (isDarkMode) {
        MapPalette(0xFF14181F.toInt(), 0x12FFFFFF.toInt(), 0xBEFFFFFF.toInt())
    } else {
        MapPalette(0xFFF5F1E8.toInt(), 0x18000000.toInt(), 0xC81F2937.toInt())
    }
}

/** Pixel rect in surface coordinates. Pure-JVM stand-in for `android.graphics.Rect`. */
data class ViewRect(val left: Float, val top: Float, val right: Float, val bottom: Float) {
    val isEmpty: Boolean get() = right <= left || bottom <= top
    val centerX: Float get() = (left + right) / 2f
    val centerY: Float get() = (top + bottom) / 2f
    val width: Float get() = right - left
    val height: Float get() = bottom - top

    companion object {
        val EMPTY = ViewRect(0f, 0f, 0f, 0f)
    }
}

/**
 * Which rect the anchor must be centred in: the stable area (the part of the map the host
 * guarantees stays uncovered by the floating content card), else the visible area, else the
 * whole surface. This is what keeps the user dot beside the card instead of behind it.
 */
fun pickViewport(stable: ViewRect?, visible: ViewRect?, surfaceW: Int, surfaceH: Int): ViewRect = when {
    stable != null && !stable.isEmpty -> stable
    visible != null && !visible.isEmpty -> visible
    else -> ViewRect(0f, 0f, surfaceW.toFloat(), surfaceH.toFloat())
}

/** Free tile sources. Builders are pure so tests can pin the exact URLs/User-Agent. */
object TileUrls {
    const val USER_AGENT = "WatchmanPatrolApp/1.0 (https://watchman-eight.vercel.app)"

    fun osmStandard(tile: SlippyMap.TileKey): String =
        "https://tile.openstreetmap.org/${tile.z}/${tile.x}/${tile.y}.png"
}
