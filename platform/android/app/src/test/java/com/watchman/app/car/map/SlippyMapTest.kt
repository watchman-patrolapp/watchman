package com.watchman.app.car.map

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.pow

class SlippyMapTest {

    // Johannesburg, same reference point the car tests use.
    private val joburgLat = -26.2041
    private val joburgLng = 28.0473

    @Test
    fun latLngToWorldPx_originIsWorldCentre() {
        val zoom = 15.0
        val px = SlippyMap.latLngToWorldPx(0.0, 0.0, zoom)
        val half = SlippyMap.worldSizePx(zoom) / 2.0
        assertEquals(half, px.x, 1e-6)
        assertEquals(half, px.y, 1e-6)
    }

    @Test
    fun latLngToWorldPx_roundTrips() {
        for (zoom in listOf(11.0, 15.0, 19.0)) {
            val px = SlippyMap.latLngToWorldPx(joburgLat, joburgLng, zoom)
            val (lat, lng) = SlippyMap.worldPxToLatLng(px.x, px.y, zoom)
            assertEquals(joburgLat, lat, 1e-9)
            assertEquals(joburgLng, lng, 1e-9)
        }
    }

    @Test
    fun latLngToWorldPx_longitudeEdgesAreWorldEdges() {
        val zoom = 15.0
        val size = SlippyMap.worldSizePx(zoom)
        assertEquals(0.0, SlippyMap.latLngToWorldPx(0.0, -180.0, zoom).x, 1e-6)
        assertEquals(size, SlippyMap.latLngToWorldPx(0.0, 180.0, zoom).x, 1e-6)
    }

    @Test
    fun latLngToWorldPx_latitudeClampsAtMercatorLimit() {
        val zoom = 15.0
        val north = SlippyMap.latLngToWorldPx(90.0, 0.0, zoom).y
        val south = SlippyMap.latLngToWorldPx(-90.0, 0.0, zoom).y
        assertEquals(0.0, north, 0.01)
        assertEquals(SlippyMap.worldSizePx(zoom), south, 0.01)
    }

    @Test
    fun clampZoom_boundsAre11To19() {
        assertEquals(11.0, SlippyMap.clampZoom(3.0), 0.0)
        assertEquals(19.0, SlippyMap.clampZoom(30.0), 0.0)
        assertEquals(19.0, SlippyMap.clampZoom(19.0), 0.0)
        assertEquals(15.0, SlippyMap.clampZoom(15.0), 0.0)
        assertEquals(15.5, SlippyMap.clampZoom(15.5), 0.0)
    }

    @Test
    fun tileKeyForWorldPx_atOriginZoom15() {
        val zoom = 15
        val half = SlippyMap.worldSizePx(zoom.toDouble()) / 2.0
        val key = SlippyMap.tileKeyForWorldPx(half, half, zoom)
        assertEquals(SlippyMap.TileKey(15, 16384, 16384), key)
    }

    @Test
    fun tileKeyForWorldPx_clampsToValidGrid() {
        assertEquals(0, SlippyMap.tileKeyForWorldPx(-500.0, -500.0, 15).x)
        assertEquals(32767, SlippyMap.tileKeyForWorldPx(1e12, 1e12, 15).x)
        assertEquals(32767, SlippyMap.tileKeyForWorldPx(1e12, 1e12, 15).y)
    }

    @Test
    fun tileKey_cacheKeyFormat() {
        assertEquals("15/17181/21748", SlippyMap.TileKey(15, 17181, 21748).cacheKey())
        assertEquals("11/0/2047", SlippyMap.TileKey(11, 0, 2047).cacheKey())
    }

    @Test
    fun tileKey_diskNamesSeparateDarkAndFallback() {
        val key = SlippyMap.TileKey(15, 1, 2)
        assertEquals("d-15-1-2.png", key.diskName(dark = true))
        assertEquals("o-15-1-2.png", key.diskName(dark = false))
    }

    @Test
    fun tileUrls_osmStandardAndUserAgent() {
        assertEquals(
            "https://tile.openstreetmap.org/15/17181/21748.png",
            TileUrls.osmStandard(SlippyMap.TileKey(15, 17181, 21748)),
        )
        assertEquals(
            "WatchmanPatrolApp/1.0 (https://watchman-eight.vercel.app)",
            TileUrls.USER_AGENT,
        )
    }

    @Test
    fun pickViewport_prefersStableArea() {
        val stable = ViewRect(900f, 0f, 1920f, 1080f)
        val visible = ViewRect(0f, 0f, 1920f, 1080f)
        assertEquals(stable, pickViewport(stable, visible, 1920, 1080))
    }

    @Test
    fun pickViewport_emptyStableFallsBackToVisibleThenSurface() {
        val visible = ViewRect(0f, 0f, 1920f, 1080f)
        assertEquals(visible, pickViewport(ViewRect.EMPTY, visible, 1920, 1080))
        assertEquals(visible, pickViewport(null, visible, 1920, 1080))
        assertEquals(
            ViewRect(0f, 0f, 1920f, 1080f),
            pickViewport(null, null, 1920, 1080),
        )
    }

    @Test
    fun pickViewport_stableCentreIsOffsetFromSurfaceCentre() {
        // Content card covers the left of the surface; the anchor must centre right of middle
        // so it lands in the open map area, not behind the card.
        val stable = ViewRect(900f, 100f, 1900f, 1000f)
        val viewport = pickViewport(stable, null, 1920, 1080)
        assertEquals(1400f, viewport.centerX, 0.001f)
        assertTrue(viewport.centerX > 960f)
    }

    @Test
    fun tileRange_coversViewportAndContainsCentreTile() {
        val zoom = 15.0
        val centre = SlippyMap.latLngToWorldPx(joburgLat, joburgLng, zoom)
        val range = SlippyMap.tileRange(centre, zoom, 15, 1400.0, 540.0, 1920, 1080)
        val centreTile = SlippyMap.tileKeyForWorldPx(centre.x, centre.y, 15)
        assertTrue(centreTile.x in range.x0..range.x1)
        assertTrue(centreTile.y in range.y0..range.y1)
        // A 1920px-wide surface at this anchor offset spans roughly 8 tiles of 256px.
        assertTrue((range.x1 - range.x0 + 1) in 7..9)
        assertTrue((range.y1 - range.y0 + 1) in 4..6)
    }

    @Test
    fun tileRange_clampsAtWorldEdge() {
        val zoom = 15.0
        val centre = SlippyMap.latLngToWorldPx(85.05112878, -179.99, zoom)
        val range = SlippyMap.tileRange(centre, zoom, 15, 960.0, 540.0, 1920, 1080)
        assertEquals(0, range.x0)
        assertEquals(0, range.y0)
        assertTrue(range.x1 <= SlippyMap.maxTileIndex(15))
        assertTrue(range.y1 <= SlippyMap.maxTileIndex(15))
    }

    @Test
    fun screenPosOf_anchorIsAtAnchorScreenPoint() {
        val zoom = 15.0
        val centre = SlippyMap.latLngToWorldPx(joburgLat, joburgLng, zoom)
        val (x, y) = SlippyMap.screenPosOf(joburgLat, joburgLng, centre, zoom, 1400.0, 540.0)
        assertEquals(1400.0, x, 1e-9)
        assertEquals(540.0, y, 1e-9)
        // 0.01° east is to the right, same latitude stays level.
        val (eastX, eastY) = SlippyMap.screenPosOf(joburgLat, joburgLng + 0.01, centre, zoom, 1400.0, 540.0)
        assertTrue(eastX > x)
        assertEquals(y, eastY, 1e-9)
    }

    @Test
    fun tileTopLeftScreen_centreTileTopLeftIsAnchorMinusHalfTile() {
        val zoom = 15.0
        val centre = SlippyMap.latLngToWorldPx(joburgLat, joburgLng, zoom)
        val tile = SlippyMap.tileKeyForWorldPx(centre.x, centre.y, 15)
        val (left, top) = SlippyMap.tileTopLeftScreen(tile, zoom, centre, 1400.0, 540.0)
        // The tile containing the centre, drawn at zoom == tileZ, is 256px across and its
        // centre must be within half a tile of the anchor screen point.
        val tileCentreX = left + 128.0
        val tileCentreY = top + 128.0
        assertTrue(kotlin.math.abs(tileCentreX - 1400.0) <= 128.0)
        assertTrue(kotlin.math.abs(tileCentreY - 540.0) <= 128.0)
    }

    @Test
    fun zoomAroundFocus_zeroDeltaIsNoOp() {
        val (zoom, panX, panY) = SlippyMap.zoomAroundFocus(
            zoom = 15.0, panX = 10f, panY = -4f,
            focusX = 1200.0, focusY = 500.0,
            anchorScreenX = 1400.0, anchorScreenY = 540.0,
            centerLat = joburgLat, centerLng = joburgLng,
            zoomDelta = 0.0,
        )
        assertEquals(15.0, zoom, 0.0)
        assertEquals(10f, panX, 0.0f)
        assertEquals(-4f, panY, 0.0f)
    }

    @Test
    fun zoomAroundFocus_deltaClampsAtMax() {
        val (zoom, _, _) = SlippyMap.zoomAroundFocus(
            zoom = 15.0, panX = 0f, panY = 0f,
            focusX = 1400.0, focusY = 540.0,
            anchorScreenX = 1400.0, anchorScreenY = 540.0,
            centerLat = joburgLat, centerLng = joburgLng,
            zoomDelta = 10.0,
        )
        assertEquals(SlippyMap.MAX_ZOOM, zoom, 1e-9) // 15 + 10 clamps to 19
        assertEquals(SlippyMap.MAX_ZOOM, SlippyMap.zoomAroundFocus(
            zoom = 17.5, panX = 0f, panY = 0f,
            focusX = 1400.0, focusY = 540.0,
            anchorScreenX = 1400.0, anchorScreenY = 540.0,
            centerLat = joburgLat, centerLng = joburgLng,
            zoomDelta = 10.0,
        ).first, 0.0)
    }

    @Test
    fun zoomAroundFocus_focusPointStaysFixedWhenZoomingAboutIt() {
        // Zoom about a focus away from centre: the geographic point that was under the
        // focus must still project to the focus at the new zoom/pan.
        val zoom = 15.0
        val anchorX = 1400.0
        val anchorY = 540.0
        val focusX = 1700.0
        val focusY = 300.0
        val centre = SlippyMap.latLngToWorldPx(joburgLat, joburgLng, zoom)
        val (focusLat, focusLng) = SlippyMap.worldPxToLatLng(
            centre.x + (focusX - anchorX), centre.y + (focusY - anchorY), zoom,
        )
        val (newZoom, newPanX, newPanY) = SlippyMap.zoomAroundFocus(
            zoom = zoom, panX = 0f, panY = 0f,
            focusX = focusX, focusY = focusY,
            anchorScreenX = anchorX, anchorScreenY = anchorY,
            centerLat = joburgLat, centerLng = joburgLng,
            zoomDelta = 1.0,
        )
        assertEquals(16.0, newZoom, 1e-9)
        val newCentre = SlippyMap.latLngToWorldPx(joburgLat, joburgLng, newZoom)
        val (x, y) = SlippyMap.screenPosOf(focusLat, focusLng, newCentre, newZoom, anchorX + newPanX, anchorY + newPanY)
        assertEquals(focusX, x, 1e-6)
        assertEquals(focusY, y, 1e-6)
    }

    @Test
    fun displayZoom_drawsTilesLargerWithoutFetchingHigherZoom() {
        // At the default logical zoom 16 tiles are fetched at z16, drawn at 256 * 1.4 px.
        assertEquals(16.0, SlippyMap.DEFAULT_ZOOM, 0.0)
        assertEquals(19.0, SlippyMap.MAX_ZOOM, 0.0)
        assertEquals(16, SlippyMap.tileZoomFor(SlippyMap.DEFAULT_ZOOM))
        assertEquals(256.0 * SlippyMap.TILE_DRAW_SCALE, SlippyMap.drawnTileSizePx(SlippyMap.DEFAULT_ZOOM), 0.5)
        assertEquals(16.0 + kotlin.math.log2(SlippyMap.TILE_DRAW_SCALE), SlippyMap.displayZoom(16.0), 1e-9)
    }

    @Test
    fun tileDrawStyle_dayPlainNightDarkFilterAndDarkCachedSkippedByDay() {
        // CachedTile as TileStore writes it (raw OSM): plain by day, dark filter at night.
        assertEquals(SlippyMap.TileDrawStyle.PLAIN, SlippyMap.tileDrawStyle(isDarkMode = false, cachedDark = false))
        assertEquals(SlippyMap.TileDrawStyle.DARK_FILTER, SlippyMap.tileDrawStyle(isDarkMode = true, cachedDark = false))
        // A legacy pre-darkened bitmap is only correct at night.
        assertEquals(SlippyMap.TileDrawStyle.PLAIN, SlippyMap.tileDrawStyle(isDarkMode = true, cachedDark = true))
        assertEquals(SlippyMap.TileDrawStyle.SKIP, SlippyMap.tileDrawStyle(isDarkMode = false, cachedDark = true))
    }

    @Test
    fun mapPalette_dayIsLightWithDarkAttributionNightIsDarkWithLightAttribution() {
        val day = SlippyMap.mapPalette(isDarkMode = false)
        val night = SlippyMap.mapPalette(isDarkMode = true)
        fun luminance(argb: Int): Double =
            0.299 * ((argb shr 16) and 0xFF) + 0.587 * ((argb shr 8) and 0xFF) + 0.114 * (argb and 0xFF)
        assertTrue(luminance(day.background) > 200.0)
        assertTrue(luminance(day.attribution) < 80.0)
        assertTrue(luminance(night.background) < 80.0)
        assertTrue(luminance(night.attribution) > 200.0)
    }

    @Test
    fun pinchZoomDelta_dampsLog2ClampsPerEventAndStepsExactlyOneLevelForDiscreteFactors() {
        assertEquals(0.0, SlippyMap.pinchZoomDelta(1.0), 1e-12)
        // Small pinch: log2(1.1) levels, damped by 0.6, under the 0.25/event cap.
        assertEquals(kotlin.math.log2(1.1) * 0.6, SlippyMap.pinchZoomDelta(1.1), 1e-9)
        assertEquals(-kotlin.math.log2(1.1) * 0.6, SlippyMap.pinchZoomDelta(1.0 / 1.1), 1e-9)
        // Fast pinch: |log2| >= 0.9 in one event is a discrete tap — exactly one level.
        assertEquals(1.0, SlippyMap.pinchZoomDelta(2.0), 0.0)
        assertEquals(-1.0, SlippyMap.pinchZoomDelta(0.5), 0.0)
        // Just below the discrete threshold the per-event cap still applies.
        assertEquals(0.25, SlippyMap.pinchZoomDelta(2.0.pow(0.8)), 1e-9)
        assertEquals(-0.25, SlippyMap.pinchZoomDelta(2.0.pow(-0.8)), 1e-9)
        // Jitter/invalid factors change nothing.
        assertEquals(0.0, SlippyMap.pinchZoomDelta(0.0), 0.0)
        assertEquals(0.0, SlippyMap.pinchZoomDelta(-2.0), 0.0)
        assertEquals(0.0, SlippyMap.pinchZoomDelta(Double.NaN), 0.0)
        assertEquals(0.0, SlippyMap.pinchZoomDelta(Double.POSITIVE_INFINITY), 0.0)
    }

    @Test
    fun zoomForScaleFactor_clampsToMinMax() {
        assertEquals(19.0, SlippyMap.zoomForScaleFactor(18.5, 2.0), 0.0)
        assertEquals(11.0, SlippyMap.zoomForScaleFactor(11.5, 0.5), 0.0)
        assertEquals(17.0, SlippyMap.zoomForScaleFactor(17.0, 1.0), 0.0)
    }

    @Test
    fun interpolateLatLng_clampsFractionAndNeverOvershoots() {
        val mid = SlippyMap.interpolateLatLng(joburgLat, joburgLng, joburgLat + 1.0, joburgLng + 2.0, 0.5)
        assertEquals(joburgLat + 0.5, mid.first, 1e-12)
        assertEquals(joburgLng + 1.0, mid.second, 1e-12)
        // Past the end (and before the start) it pins to the endpoints, never beyond.
        val pastEnd = SlippyMap.interpolateLatLng(joburgLat, joburgLng, joburgLat + 1.0, joburgLng + 2.0, 1.5)
        assertEquals(joburgLat + 1.0, pastEnd.first, 1e-12)
        assertEquals(joburgLng + 2.0, pastEnd.second, 1e-12)
        val beforeStart = SlippyMap.interpolateLatLng(joburgLat, joburgLng, joburgLat + 1.0, joburgLng + 2.0, -1.0)
        assertEquals(joburgLat, beforeStart.first, 1e-12)
        assertEquals(joburgLng, beforeStart.second, 1e-12)
    }

    @Test
    fun interpolateLatLng_takesShortWayAcrossAntimeridian() {
        val mid = SlippyMap.interpolateLatLng(0.0, 179.0, 0.0, -179.0, 0.5)
        assertEquals(0.0, mid.first, 1e-12)
        assertEquals(180.0, kotlin.math.abs(mid.second), 1e-12)
    }

    @Test
    fun displayVersionCode_countsFromV1AtBaseAndFallsBackToRawCodeBelowIt() {
        assertEquals(1L, SlippyMap.displayVersionCode(24L))
        assertEquals(2L, SlippyMap.displayVersionCode(25L))
        assertEquals(23L, SlippyMap.displayVersionCode(23L)) // 23 - 23 = 0 < 1: raw code
        assertEquals(1L, SlippyMap.displayVersionCode(1L))
    }

    @Test
    fun tileZoomFor_roundsAndClamps() {
        assertEquals(15, SlippyMap.tileZoomFor(15.0))
        assertEquals(15, SlippyMap.tileZoomFor(15.4))
        assertEquals(16, SlippyMap.tileZoomFor(15.6))
        assertEquals(11, SlippyMap.tileZoomFor(11.0))
        assertEquals(18, SlippyMap.tileZoomFor(18.0))
        assertEquals(19, SlippyMap.tileZoomFor(19.0))
        assertEquals(19, SlippyMap.tileZoomFor(30.0)) // never fetches beyond z19
    }
}
