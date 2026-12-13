package com.watchman.app.car.map

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Choreographer
import android.view.Surface
import androidx.core.content.pm.PackageInfoCompat
import androidx.car.app.AppManager
import androidx.car.app.SurfaceCallback
import androidx.car.app.SurfaceContainer
import com.watchman.app.car.Severity
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Pure-Kotlin slippy-map renderer for the Android Auto [Surface] behind
 * `MapWithContentTemplate` — no maps SDK, no native code, no EGL. Tiles are OpenStreetMap
 * standard tiles drawn through a dark [ColorMatrix]; see [TileStore].
 *
 * Threading: host callbacks arrive on the main thread and only update [state]/rects, then
 * schedule a coalesced redraw. All tile I/O and all canvas drawing run on a small bounded
 * executor; [drawLock] serialises `lockCanvas`/`unlockCanvasAndPost` so a slow frame can
 * never race a surface resize or destruction.
 */
class CarMapRenderer(
    context: Context,
    private val state: CarMapState,
    // Re-read on every draw (e.g. `{ carContext.isDarkMode }`): the renderer keeps only
    // this provider, never the CarContext itself.
    private val isDarkModeProvider: () -> Boolean = { true },
) : SurfaceCallback {

    private val appContext = context.applicationContext ?: context
    private val tileStore = TileStore(appContext)

    // Attribution plus display version ("· v1"), read once at construction. The label
    // counts from versionCode 24 (see SlippyMap.LABEL_BASE_VERSION_CODE); Play versionCode
    // itself keeps increasing. BuildConfig is not generated for this module (no
    // buildFeatures.buildConfig), so go via PackageManager; falls back to the plain
    // attribution if the lookup fails.
    private val attributionLabel: String = try {
        val info = appContext.packageManager.getPackageInfo(appContext.packageName, 0)
        val code = PackageInfoCompat.getLongVersionCode(info)
        "$ATTRIBUTION · v${SlippyMap.displayVersionCode(code)}"
    } catch (ignored: Exception) {
        ATTRIBUTION
    }

    // One dedicated render thread: every frame is drawn by it alone, so lockCanvas can
    // never race between gesture/location/tile callbacks (they only request redraws).
    private val renderExecutor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "car-map-render").apply { isDaemon = true }
    }
    private val tileExecutor = Executors.newFixedThreadPool(THREADS) { runnable ->
        Thread(runnable, "car-map-tiles").apply { isDaemon = true }
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    private val drawLock = Any()
    private val inFlightLock = Any()
    private val inFlight = HashSet<String>()
    private val frameScheduled = AtomicBoolean(false)

    // Anchor-glide animation state (render thread only, under drawLock; the tick flags
    // are atomic/volatile because the main-thread tick reads them).
    private var displayedLat: Double? = null
    private var displayedLng: Double? = null
    private var animFromLat = 0.0
    private var animFromLng = 0.0
    private var animTargetLat = 0.0
    private var animTargetLng = 0.0
    private var animStartMs = 0L

    @Volatile
    private var animating = false
    private val animScheduled = AtomicBoolean(false)
    private val animTick = Runnable {
        animScheduled.set(false)
        if (!shutDown && animating) requestRedraw()
    }
    private val frameCallback = Choreographer.FrameCallback {
        frameScheduled.set(false)
        if (!shutDown) executeDraw()
    }

    @Volatile
    private var surface: Surface? = null

    @Volatile
    private var surfaceW = 0

    @Volatile
    private var surfaceH = 0

    @Volatile
    private var surfaceDpi = 160

    @Volatile
    private var visibleArea: Rect? = null

    @Volatile
    private var stableArea: Rect? = null

    @Volatile
    private var shutDown = false

    // Reused paints (draw thread only, under drawLock).
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { textAlign = Paint.Align.CENTER }
    private val bitmapPaint = Paint(Paint.FILTER_BITMAP_FLAG)
    private val darkFallbackPaint = Paint(Paint.FILTER_BITMAP_FLAG).apply {
        // Light OSM tile → dark car tile: stronger inversion (-0.30 coefficients, lifted
        // 245/245/255 offsets) with a slight blue cast, so land goes charcoal while dark
        // label ink maps up near white and stays readable; the higher blue offset keeps
        // the cast slight rather than clipping light land/roads to pure black.
        colorFilter = ColorMatrixColorFilter(
            ColorMatrix(
                floatArrayOf(
                    -0.30f, -0.30f, -0.30f, 0f, 245f,
                    -0.30f, -0.30f, -0.30f, 0f, 245f,
                    -0.30f, -0.30f, -0.30f, 0f, 255f,
                    0f, 0f, 0f, 1f, 0f,
                ),
            ),
        )
    }

    // --- SurfaceCallback ---------------------------------------------------------------------

    override fun onSurfaceAvailable(surfaceContainer: SurfaceContainer) {
        synchronized(drawLock) {
            surface = surfaceContainer.surface
            surfaceW = surfaceContainer.width
            surfaceH = surfaceContainer.height
            surfaceDpi = surfaceContainer.dpi.takeIf { it > 0 } ?: 160
        }
        requestRedraw()
    }

    override fun onVisibleAreaChanged(visibleArea: Rect) {
        this.visibleArea = Rect(visibleArea)
        requestRedraw()
    }

    override fun onStableAreaChanged(stableArea: Rect) {
        this.stableArea = Rect(stableArea)
        requestRedraw()
    }

    override fun onSurfaceDestroyed(surfaceContainer: SurfaceContainer) {
        // The host owns the Surface; just drop our reference so no draw touches a dead
        // surface. The executors stay alive — the host may hand us a new surface.
        synchronized(drawLock) {
            surface = null
            surfaceW = 0
            surfaceH = 0
            // Next surface snaps to the current anchor instead of gliding from a stale one.
            displayedLat = null
            displayedLng = null
            animating = false
        }
        mainHandler.removeCallbacks(animTick)
        animScheduled.set(false)
        mainHandler.post {
            try {
                Choreographer.getInstance().removeFrameCallback(frameCallback)
            } catch (ignored: Exception) {
                // No choreographer on this thread any more; the flag reset below is enough.
            }
            frameScheduled.set(false)
        }
    }

    override fun onScroll(distanceX: Float, distanceY: Float) {
        state.applyScroll(distanceX, distanceY)
        requestRedraw()
    }

    override fun onScale(focusX: Float, focusY: Float, scaleFactor: Float) {
        // Damped log2 delta (see SlippyMap.pinchZoomDelta): never multiply the zoom level
        // by the factor. Zero delta = jitter/invalid event — ignore it entirely.
        val delta = SlippyMap.pinchZoomDelta(scaleFactor.toDouble())
        if (delta == 0.0) return
        val snap = state.snapshot()
        val anchorLat = snap.anchorLat
        val anchorLng = snap.anchorLng
        if (anchorLat == null || anchorLng == null) {
            state.applyZoom(SlippyMap.zoomForScaleFactor(snap.zoom, scaleFactor.toDouble()), snap.panX, snap.panY)
            requestRedraw()
            return
        }
        val viewport = viewport(snap)
        val anchorX = viewport.centerX + snap.panX
        val anchorY = viewport.centerY + snap.panY
        val (newZoom, newPanX, newPanY) = SlippyMap.zoomAroundFocus(
            zoom = snap.zoom,
            panX = snap.panX,
            panY = snap.panY,
            focusX = focusX.toDouble(),
            focusY = focusY.toDouble(),
            anchorScreenX = anchorX.toDouble(),
            anchorScreenY = anchorY.toDouble(),
            centerLat = anchorLat,
            centerLng = anchorLng,
            zoomDelta = delta,
        )
        state.applyZoom(newZoom, newPanX, newPanY)
        requestRedraw()
    }

    /** Stop all work. Called when the car session is destroyed; safe to call more than once. */
    fun shutdown() {
        shutDown = true
        synchronized(drawLock) {
            surface = null
        }
        mainHandler.removeCallbacksAndMessages(null)
        mainHandler.post {
            try {
                Choreographer.getInstance().removeFrameCallback(frameCallback)
            } catch (ignored: Exception) {
                // Nothing pending to cancel.
            }
            frameScheduled.set(false)
        }
        synchronized(inFlightLock) { inFlight.clear() }
        renderExecutor.shutdownNow()
        tileExecutor.shutdownNow()
        tileStore.evictMemory()
    }

    // --- drawing -----------------------------------------------------------------------------

    /**
     * Coalesced redraw: at most one frame is ever pending, gated by the next vsync
     * (Choreographer on the main thread), however many location/tile/gesture pokes
     * arrive. The frame itself always runs on the single render thread.
     */
    fun requestRedraw() {
        if (shutDown || !frameScheduled.compareAndSet(false, true)) return
        mainHandler.post {
            if (shutDown) {
                frameScheduled.set(false)
                return@post
            }
            try {
                Choreographer.getInstance().postFrameCallback(frameCallback)
            } catch (ignored: Exception) {
                frameScheduled.set(false)
                executeDraw()
            }
        }
    }

    private fun executeDraw() {
        try {
            renderExecutor.execute { draw() }
        } catch (rejected: RejectedExecutionException) {
            // Renderer is shutting down; the pending frame is simply dropped.
        }
    }

    /** Queue the next animation tick (~30fps) while a glide is in progress. */
    private fun scheduleAnimTick() {
        if (shutDown || !animScheduled.compareAndSet(false, true)) return
        mainHandler.postDelayed(animTick, ANIM_FRAME_MS)
    }

    /**
     * The anchor actually drawn this frame: the snapshot target gliding from the
     * previously displayed position over [ANIM_DURATION_MS] (fraction clamped by
     * [SlippyMap.interpolateLatLng], so it never overshoots the newest fix). Render
     * thread only (called from [render] under [drawLock]).
     */
    private fun displayedAnchor(targetLat: Double, targetLng: Double): Pair<Double, Double> {
        val now = SystemClock.elapsedRealtime()
        val dLat = displayedLat
        val dLng = displayedLng
        if (dLat == null || dLng == null) {
            displayedLat = targetLat
            displayedLng = targetLng
            animTargetLat = targetLat
            animTargetLng = targetLng
            animating = false
            return Pair(targetLat, targetLng)
        }
        if (animTargetLat != targetLat || animTargetLng != targetLng) {
            animFromLat = dLat
            animFromLng = dLng
            animTargetLat = targetLat
            animTargetLng = targetLng
            animStartMs = now
        }
        val fraction = ((now - animStartMs).toDouble() / ANIM_DURATION_MS.toDouble()).coerceIn(0.0, 1.0)
        if (fraction >= 1.0) {
            displayedLat = targetLat
            displayedLng = targetLng
            animating = false
            return Pair(targetLat, targetLng)
        }
        val point = SlippyMap.interpolateLatLng(animFromLat, animFromLng, targetLat, targetLng, fraction)
        displayedLat = point.first
        displayedLng = point.second
        animating = true
        scheduleAnimTick()
        return point
    }

    private fun draw() {
        synchronized(drawLock) {
            val target = surface ?: return
            if (!target.isValid) return
            var canvas: Canvas? = null
            try {
                // Full-frame lock every post (never a partial dirty rect): the background
                // clear and all tiles land in the same buffer swap, so a posted frame is
                // always complete and never spliced with the previous frame's pixels.
                canvas = target.lockCanvas(null)
                if (canvas != null) {
                    // Trust the locked canvas size over the cached surface size: a resize
                    // may have landed between the availability callback and this frame.
                    val cw = canvas.width
                    val ch = canvas.height
                    if (cw > 0 && ch > 0) {
                        surfaceW = cw
                        surfaceH = ch
                        render(canvas, cw, ch)
                    }
                }
            } catch (ignored: Exception) {
                // A lost surface mid-draw is not fatal; the host will re-avail or destroy it.
            } finally {
                if (canvas != null) {
                    try {
                        target.unlockCanvasAndPost(canvas)
                    } catch (ignored: Exception) {
                        // Surface went away between lock and post; nothing to salvage.
                    }
                }
            }
        }
    }

    private fun viewport(snap: MapSnapshot): ViewRect {
        val stable = stableArea?.let { ViewRect(it.left.toFloat(), it.top.toFloat(), it.right.toFloat(), it.bottom.toFloat()) }
        val visible = visibleArea?.let { ViewRect(it.left.toFloat(), it.top.toFloat(), it.right.toFloat(), it.bottom.toFloat()) }
        return pickViewport(stable, visible, surfaceW, surfaceH)
    }

    private fun render(canvas: Canvas, w: Int, h: Int) {
        val snap = state.snapshot()
        val density = (surfaceDpi / 160f).coerceAtLeast(0.5f)
        val isDarkMode = isDarkModeProvider()
        val palette = SlippyMap.mapPalette(isDarkMode)

        // 1. Background (also what shows while tiles load or when offline).
        fillPaint.style = Paint.Style.FILL
        fillPaint.color = palette.background
        canvas.drawRect(0f, 0f, w.toFloat(), h.toFloat(), fillPaint)
        drawGrid(canvas, w, h, density, palette.grid)

        val targetLat = snap.anchorLat
        val targetLng = snap.anchorLng
        if (targetLat == null || targetLng == null) {
            drawAttribution(canvas, density, palette.attribution)
            return
        }
        // Centre and user dot share this anchor, so the glide animates both together.
        val (anchorLat, anchorLng) = displayedAnchor(targetLat, targetLng)

        val viewport = viewport(snap)
        val anchorScreenX = (viewport.centerX + snap.panX).toDouble()
        val anchorScreenY = (viewport.centerY + snap.panY).toDouble()
        val zoom = snap.zoom
        // Fetch at the logical zoom's tile zoom, but project/draw at displayZoom so each
        // tile is drawn TILE_DRAW_SCALE× larger (bigger labels, same fetched tiles).
        val displayZoom = SlippyMap.displayZoom(zoom)
        val centerWorld = SlippyMap.latLngToWorldPx(anchorLat, anchorLng, displayZoom)
        val tileZ = SlippyMap.tileZoomFor(zoom)

        // 2. Tiles covering the whole surface (the stable area only decides centring).
        val range = SlippyMap.tileRange(centerWorld, displayZoom, tileZ, anchorScreenX, anchorScreenY, w, h)
        val tileScreenPx = SlippyMap.drawnTileSizePx(zoom)
        for (ty in range.y0..range.y1) {
            for (tx in range.x0..range.x1) {
                val key = SlippyMap.TileKey(tileZ, tx, ty)
                val cached = tileStore.peek(key)
                var bitmap = cached?.bitmap
                var bitmapDark = cached?.dark == true
                var srcRect: Rect? = null
                if (cached == null) {
                    requestTile(key)
                    // Placeholder instead of a blank hole while the tile loads: the parent
                    // tile (already covering this quadrant) scaled up. Request it too so
                    // the placeholder is there next frame (deduped while in flight).
                    val parentZ = tileZ - 1
                    if (parentZ >= SlippyMap.MIN_ZOOM.toInt()) {
                        val parentKey = SlippyMap.TileKey(parentZ, tx / 2, ty / 2)
                        requestTile(parentKey)
                        val parent = tileStore.peek(parentKey)
                        if (parent != null) {
                            val half = (SlippyMap.TILE_SIZE / 2).toInt()
                            val srcX = (tx % 2) * half
                            val srcY = (ty % 2) * half
                            bitmap = parent.bitmap
                            bitmapDark = parent.dark
                            srcRect = Rect(srcX, srcY, srcX + half, srcY + half)
                        }
                    }
                }
                val bmp = bitmap ?: continue
                val (left, top) = SlippyMap.tileTopLeftScreen(key, displayZoom, centerWorld, anchorScreenX, anchorScreenY)
                val dst = RectF(
                    left.toFloat(), top.toFloat(),
                    (left + tileScreenPx).toFloat(), (top + tileScreenPx).toFloat(),
                )
                val paint = when (SlippyMap.tileDrawStyle(isDarkMode, bitmapDark)) {
                    SlippyMap.TileDrawStyle.PLAIN -> bitmapPaint
                    SlippyMap.TileDrawStyle.DARK_FILTER -> darkFallbackPaint
                    SlippyMap.TileDrawStyle.SKIP -> null
                } ?: continue
                canvas.drawBitmap(bmp, srcRect, dst, paint)
            }
        }

        // 3. Incident / SOS pins.
        for (marker in snap.markers) {
            val (x, y) = SlippyMap.screenPosOf(marker.lat, marker.lng, centerWorld, displayZoom, anchorScreenX, anchorScreenY)
            if (x < -32 * density || y < -32 * density || x > w + 32 * density || y > h + 32 * density) continue
            drawPin(canvas, x.toFloat(), y.toFloat(), density, marker.severity, marker.isSos)
        }

        // 4. User / anchor marker, centred in the stable area.
        drawUserMarker(canvas, anchorScreenX.toFloat(), anchorScreenY.toFloat(), density, snap.onPatrol)

        // 5. Attribution, bottom-right of the stable area so the card can't clip it.
        drawAttribution(canvas, density, palette.attribution, viewport)
    }

    private fun drawGrid(canvas: Canvas, w: Int, h: Int, density: Float, gridColor: Int) {
        strokePaint.strokeWidth = 1f
        strokePaint.color = gridColor
        val step = 64f * density
        val path = Path()
        var x = step
        while (x < w) {
            path.moveTo(x, 0f)
            path.lineTo(x, h.toFloat())
            x += step
        }
        var y = step
        while (y < h) {
            path.moveTo(0f, y)
            path.lineTo(w.toFloat(), y)
            y += step
        }
        canvas.drawPath(path, strokePaint)
    }

    private fun drawPin(canvas: Canvas, cx: Float, cy: Float, density: Float, severity: Severity, isSos: Boolean) {
        val radius = 13f * density
        val color = when {
            isSos || severity == Severity.CRITICAL -> PIN_CRITICAL
            severity == Severity.HIGH -> PIN_HIGH
            else -> PIN_LOW
        }
        fillPaint.color = color
        canvas.drawCircle(cx, cy, radius, fillPaint)
        strokePaint.strokeWidth = 2f * density
        strokePaint.color = Color.WHITE
        canvas.drawCircle(cx, cy, radius, strokePaint)
        textPaint.color = Color.WHITE
        textPaint.typeface = android.graphics.Typeface.DEFAULT_BOLD
        textPaint.textSize = radius * 1.25f
        val baseline = cy - (textPaint.descent() + textPaint.ascent()) / 2f
        canvas.drawText("!", cx, baseline, textPaint)
    }

    private fun drawUserMarker(canvas: Canvas, cx: Float, cy: Float, density: Float, onPatrol: Boolean) {
        // Soft halo (alpha blue), then the crisp dot with a white ring. On patrol the dot
        // turns green so the state reads at a glance without the list.
        fillPaint.color = if (onPatrol) HALO_ON_PATROL else HALO_OFF_DUTY
        canvas.drawCircle(cx, cy, 26f * density, fillPaint)
        fillPaint.color = if (onPatrol) DOT_ON_PATROL else DOT_OFF_DUTY
        canvas.drawCircle(cx, cy, 10f * density, fillPaint)
        strokePaint.strokeWidth = 2.5f * density
        strokePaint.color = Color.WHITE
        canvas.drawCircle(cx, cy, 10f * density, strokePaint)
    }

    private fun drawAttribution(canvas: Canvas, density: Float, attributionColor: Int, area: ViewRect = pickViewport(null, null, surfaceW, surfaceH)) {
        textPaint.color = attributionColor
        textPaint.typeface = android.graphics.Typeface.DEFAULT
        textPaint.textSize = 11f * density
        textPaint.textAlign = Paint.Align.RIGHT
        val pad = 8f * density
        canvas.drawText(attributionLabel, area.right - pad, area.bottom - pad, textPaint)
        textPaint.textAlign = Paint.Align.CENTER
    }

    // --- tile fetching -------------------------------------------------------------------------

    private fun requestTile(key: SlippyMap.TileKey) {
        val cacheKey = key.cacheKey()
        synchronized(inFlightLock) {
            if (!inFlight.add(cacheKey)) return // already fetching this tile
        }
        try {
            tileExecutor.execute {
                try {
                    tileStore.load(key)
                } finally {
                    synchronized(inFlightLock) { inFlight.remove(cacheKey) }
                    requestRedraw()
                }
            }
        } catch (rejected: RejectedExecutionException) {
            synchronized(inFlightLock) { inFlight.remove(cacheKey) }
        }
    }

    /**
     * Registers this renderer with the host for the current session. Returns false (already
     * registered, or the host refused) — callers treat refusal as "list-only map", never a
     * crash: the screen must keep working on hosts without surface support.
     */
    fun register(carContext: androidx.car.app.CarContext): Boolean = try {
        carContext.getCarService(AppManager::class.java).setSurfaceCallback(this)
        true
    } catch (failed: Exception) {
        false
    }

    fun unregister(carContext: androidx.car.app.CarContext) {
        try {
            carContext.getCarService(AppManager::class.java).setSurfaceCallback(null)
        } catch (ignored: Exception) {
            // Session is going away anyway.
        }
    }

    private companion object {
        const val THREADS = 3
        const val ANIM_DURATION_MS = 900L
        const val ANIM_FRAME_MS = 33L
        const val ATTRIBUTION = "© OpenStreetMap contributors"

        val PIN_CRITICAL = Color.parseColor("#DC2626")
        val PIN_HIGH = Color.parseColor("#F59E0B")
        val PIN_LOW = Color.parseColor("#FBBF24")
        val HALO_ON_PATROL = Color.argb(70, 52, 211, 153)
        val HALO_OFF_DUTY = Color.argb(70, 96, 165, 250)
        val DOT_ON_PATROL = Color.parseColor("#34D399")
        val DOT_OFF_DUTY = Color.parseColor("#60A5FA")
    }
}
