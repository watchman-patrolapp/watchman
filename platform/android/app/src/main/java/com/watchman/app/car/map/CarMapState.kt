package com.watchman.app.car.map

import com.watchman.app.car.Severity

/** One drawable pin on the car map: an incident, or an open SOS when [isSos]. */
data class MapMarker(
    val lat: Double,
    val lng: Double,
    val severity: Severity,
    val isSos: Boolean = false,
)

/** Immutable point-in-time view of everything the renderer draws. */
data class MapSnapshot(
    val anchorLat: Double? = null,
    val anchorLng: Double? = null,
    val markers: List<MapMarker> = emptyList(),
    val onPatrol: Boolean = false,
    val zoom: Double = SlippyMap.DEFAULT_ZOOM,
    val panX: Float = 0f,
    val panY: Float = 0f,
)

/**
 * Thread-safe holder shared by the car screens (writers, main thread) and the surface
 * renderer (reader, executor thread; gesture writes from the host callback thread).
 *
 * [PatrolMapScreen] pushes its already-loaded anchor/markers here; the renderer only reads
 * [snapshot]. Pan resets to zero when the first anchor arrives and on [resetView] (Refresh
 * tap / explicit recenter) — GPS updates every 15 s must not yank a panned map back.
 */
class CarMapState {

    private val lock = Any()

    @Volatile
    private var current = MapSnapshot()

    fun snapshot(): MapSnapshot = current

    /**
     * Replace anchor/markers/patrol flag. Returns true when the drawable content changed
     * (so the caller can poke a redraw); pan/zoom-only changes don't count.
     */
    fun update(anchorLat: Double?, anchorLng: Double?, markers: List<MapMarker>, onPatrol: Boolean): Boolean =
        synchronized(lock) {
            val prev = current
            val firstAnchor = prev.anchorLat == null && anchorLat != null
            val next = prev.copy(
                anchorLat = anchorLat,
                anchorLng = anchorLng,
                markers = markers,
                onPatrol = onPatrol,
                panX = if (firstAnchor) 0f else prev.panX,
                panY = if (firstAnchor) 0f else prev.panY,
            )
            val changed = prev.anchorLat != next.anchorLat || prev.anchorLng != next.anchorLng ||
                prev.markers != next.markers || prev.onPatrol != next.onPatrol
            current = next
            changed
        }

    /** Recenter: drop any pan offset and return to the default zoom (Refresh tap). */
    fun resetView() {
        synchronized(lock) {
            current = current.copy(panX = 0f, panY = 0f, zoom = SlippyMap.DEFAULT_ZOOM)
        }
    }

    fun applyScroll(distanceX: Float, distanceY: Float) {
        synchronized(lock) {
            current = current.copy(panX = current.panX + distanceX, panY = current.panY + distanceY)
        }
    }

    fun applyZoom(zoom: Double, panX: Float, panY: Float) {
        synchronized(lock) {
            current = current.copy(zoom = SlippyMap.clampZoom(zoom), panX = panX, panY = panY)
        }
    }

    /** Zoom buttons: exactly [delta] levels (clamped to MIN..MAX), pan untouched. */
    fun zoomBy(delta: Double) {
        synchronized(lock) {
            current = current.copy(zoom = SlippyMap.clampZoom(current.zoom + delta))
        }
    }

    fun zoomIn() = zoomBy(1.0)

    fun zoomOut() = zoomBy(-1.0)
}

/**
 * Session-scoped access point for the map state + renderer. The session owns the renderer
 * instance; screens only push state and poke redraws through here, so a screen never needs
 * to know whether a surface is registered yet.
 */
object CarMapRuntime {
    val state = CarMapState()

    @Volatile
    var renderer: CarMapRenderer? = null

    fun poke() {
        renderer?.requestRedraw()
    }

    fun resetView() {
        state.resetView()
        poke()
    }

    /** Zoom-in button: exactly one level (clamped in [CarMapState.zoomIn]). */
    fun zoomIn() {
        state.zoomIn()
        poke()
    }

    /** Zoom-out button: exactly one level (clamped in [CarMapState.zoomOut]). */
    fun zoomOut() {
        state.zoomOut()
        poke()
    }
}
