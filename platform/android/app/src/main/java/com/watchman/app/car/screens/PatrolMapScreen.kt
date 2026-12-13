package com.watchman.app.car.screens

import android.location.Location
import android.location.LocationListener
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.Header
import androidx.car.app.model.ItemList
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.car.app.navigation.model.MapController
import androidx.car.app.navigation.model.MapWithContentTemplate
import androidx.car.app.navigation.model.PanModeListener
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import com.watchman.app.R
import com.watchman.app.car.CarLocation
import com.watchman.app.car.CarLogic
import com.watchman.app.car.CarMessages
import com.watchman.app.car.CarPatrolStateStore
import com.watchman.app.car.CarRepository
import com.watchman.app.car.CarResult
import com.watchman.app.car.CarSessionStore
import com.watchman.app.car.CarSosNotifier
import com.watchman.app.car.CarTheme
import com.watchman.app.car.Dashboard
import com.watchman.app.car.FailKind
import com.watchman.app.car.LatLngAcc
import com.watchman.app.car.PatrolSnapshot
import com.watchman.app.car.Severity
import com.watchman.app.car.map.CarMapRuntime
import com.watchman.app.car.map.MapMarker
import kotlin.math.max
import kotlin.math.min

/**
 * The root screen: a map with a stats row, open SOS, nearby incidents and other patrollers.
 *
 * Layout (Android Auto v2): a [MapWithContentTemplate] whose content is a [ListTemplate] (the
 * same rows this screen always showed), with the three driving actions — SOS, patrol
 * sign-in/out, quick report — as icon-only buttons in the map action strip
 * ([MapController.setMapActionStrip]), which the host draws as the vertical Maps-style column
 * on the right edge of the map. There is deliberately no horizontal ActionStrip as well: the
 * map strip is the only strip, so nothing is duplicated. The fourth map slot is Refresh
 * (recenter + re-fetch). No PAN action: this host hides the pan button, and its touchscreen
 * delivers pan/pinch directly (as it did before PAN was added); the pan-mode strip below
 * remains for hosts that enter pan mode another way.
 * Requires Car API 7 (see AndroidManifest `minCarApiLevel`).
 *
 * Template quota: a list update is only free when the title, the number of rows and every row
 * title stay the same. So the title is constant, the live stats live in the TEXT of the fixed
 * first row, and a timer refresh only rewrites texts. When rows would change it keeps the
 * current ones and says "New updates · tap refresh"; the change lands on a user refresh, on
 * coming back from another screen, or on the first load (all free).
 */
class PatrolMapScreen(carContext: CarContext) : Screen(carContext) {

    private val repository = CarRepository.get(carContext)
    private val handler = Handler(Looper.getMainLooper())

    private var shown: Dashboard? = null
    private var shownKeys: List<String> = emptyList()
    private var incoming: Dashboard? = null
    private var pendingUpdates = false
    private var offline = false
    private var lastOkMs = 0L
    private var failure: FailKind? = null
    private var snapshot: PatrolSnapshot? = null
    private var lastFix: LatLngAcc? = null
    private var lastFetchMs = 0L
    private var inFlight = false
    private var forceCommit = true
    private var refreshRequested = false
    private var lastRenderKey = ""
    private var lastMinute = -1L
    private var panMode = false
    private var hasLiveFix = false
    private var lastLiveFixTimeMs = 0L

    /**
     * Live phone GPS while this screen is started: delivered on-device only (see
     * [CarLocation.startLiveUpdates]), ~1s cadence, and republishes the map anchor
     * immediately — the 15s network dashboard fetch never gates the dot's position.
     */
    private val liveLocationListener = object : LocationListener {
        override fun onLocationChanged(location: Location) = onLiveFix(location)

        @Suppress("DEPRECATION")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit

        override fun onProviderEnabled(provider: String) = Unit

        override fun onProviderDisabled(provider: String) = Unit
    }

    private val tick = object : Runnable {
        override fun run() {
            val now = System.currentTimeMillis()
            if (CarLogic.shouldAutoRefresh(lastFetchMs, now)) fetch()
            val minute = now / 60_000L
            if (minute != lastMinute) {
                lastMinute = minute
                renderIfChanged()
            }
            handler.postDelayed(this, AUTO_REFRESH_MS)
        }
    }

    init {
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) = begin()
            override fun onStop(owner: LifecycleOwner) {
                handler.removeCallbacksAndMessages(null)
                // Battery: no live GPS (and no anchor pokes) while the screen is stopped.
                CarLocation.stopLiveUpdates(carContext, liveLocationListener)
            }
            override fun onDestroy(owner: LifecycleOwner) {
                handler.removeCallbacksAndMessages(null)
                CarLocation.stopLiveUpdates(carContext, liveLocationListener)
            }
        })
    }

    private fun begin() {
        // Coming back from another screen may change content freely.
        forceCommit = true
        if (CarSessionStore.read(carContext) == null) {
            failure = FailKind.SIGNED_OUT
            return
        }
        if (failure == FailKind.SIGNED_OUT) failure = null
        snapshot = CarPatrolStateStore.read(carContext)
        lastMinute = System.currentTimeMillis() / 60_000L
        CarLocation.startLiveUpdates(carContext, liveLocationListener)
        fetch()
        handler.removeCallbacks(tick)
        handler.postDelayed(tick, AUTO_REFRESH_MS)
    }

    /** One live fix: keep it as the anchor source and repaint the surface immediately. */
    private fun onLiveFix(location: Location) {
        if (location.time <= lastLiveFixTimeMs) return // out-of-order delivery
        lastLiveFixTimeMs = location.time
        hasLiveFix = true
        lastFix = LatLngAcc(
            location.latitude,
            location.longitude,
            if (location.hasAccuracy()) location.accuracy.toDouble() else null,
        )
        val onPatrol = shown?.me?.onPatrol ?: (snapshot?.active == true)
        publishMapState(shown, onPatrol)
    }

    private fun fetch() {
        if (inFlight) return
        // A live fix already on screen is fresher than any last-known read; don't regress.
        if (!hasLiveFix) {
            val fix = CarLocation.lastKnown(carContext)
            if (fix != null) lastFix = fix
        }
        snapshot = CarPatrolStateStore.read(carContext)
        inFlight = true
        lastFetchMs = System.currentTimeMillis()
        val fix = lastFix
        repository.dashboard(fix?.lat, fix?.lng) { result ->
            inFlight = false
            if (lifecycle.currentState == Lifecycle.State.DESTROYED) return@dashboard
            onResult(result)
        }
    }

    private fun onResult(result: CarResult<Dashboard>) {
        when (result) {
            is CarResult.Ok -> {
                failure = null
                offline = false
                lastOkMs = System.currentTimeMillis()
                incoming = result.value
                CarDashboardCache.latest = result.value
                applyIncoming(free = forceCommit || refreshRequested)
                forceCommit = false
                result.value.sos.forEach { CarSosNotifier.notifyIfNew(carContext, it) }
            }
            is CarResult.Fail -> when (result.kind) {
                FailKind.OFFLINE, FailKind.UNKNOWN -> {
                    if (shown == null) failure = result.kind else offline = true
                }
                else -> failure = result.kind
            }
        }
        if (refreshRequested) {
            refreshRequested = false
            safeInvalidate()
        } else {
            renderIfChanged()
        }
    }

    private fun applyIncoming(free: Boolean) {
        val data = incoming ?: return
        val candidate = candidateKeys(data)
        val current = shown
        if (current == null || free || current.me.onPatrol != data.me.onPatrol) {
            // The on-patrol flip changes the first row's title: one counted update, and rare.
            shown = data
            shownKeys = candidate
            pendingUpdates = false
            return
        }
        if (candidate.toSet() == shownKeys.toSet()) {
            // Same rows, maybe reordered by distance: keep the order on screen.
            val sameTitles = shownKeys.all { titleFor(it, data) == titleFor(it, current) }
            if (sameTitles) {
                shown = data
                pendingUpdates = false
            } else {
                pendingUpdates = true
            }
        } else {
            pendingUpdates = true
        }
    }

    private fun onContentRefresh() {
        forceCommit = true
        refreshRequested = true
        if (inFlight) return
        if (System.currentTimeMillis() - lastFetchMs >= MIN_USER_REFRESH_MS) {
            fetch()
        } else {
            applyIncoming(free = true)
            forceCommit = false
            refreshRequested = false
            safeInvalidate()
        }
    }

    private fun renderIfChanged() {
        if (buildModel().key != lastRenderKey) safeInvalidate()
    }

    private fun safeInvalidate() {
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) invalidate()
    }

    // --- model ------------------------------------------------------------------------------

    private class Model(val template: Template, val key: String)

    override fun onGetTemplate(): Template {
        val model = buildModel()
        lastRenderKey = model.key
        return model.template
    }

    private fun buildModel(): Model {
        failure?.let {
            publishMapState(null, onPatrol = false)
            return failureModel(it)
        }

        val data = shown
        val onPatrol = data?.me?.onPatrol ?: (snapshot?.active == true)
        publishMapState(data, onPatrol)
        // Constant title + APP_ICON header on every render (free refresh). The vertical map
        // strip carries SOS / patrol / report / Refresh (or the pan-mode zoom strip
        // if the host enters pan mode; Refresh and recenter call onContentRefresh()).
        val content = ListTemplate.Builder()
            .setHeader(
                Header.Builder()
                    .setTitle(carContext.getString(R.string.app_name))
                    .setStartHeaderAction(Action.APP_ICON)
                    .build(),
            )
        val mapTemplate = MapWithContentTemplate.Builder()
            .setMapController(
                MapController.Builder()
                    // Pan mode (PAN button / host gesture): swap the strip to the
                    // zoom controls; exiting pan mode restores the default strip.
                    .setPanModeListener(PanModeListener { isInPanMode ->
                        panMode = isInPanMode
                        safeInvalidate()
                    })
                    .setMapActionStrip(if (panMode) panActionStrip() else mapActionStrip(onPatrol))
                    .build(),
            )

        val snap = snapshot
        if (data == null && (snap == null || !snap.active)) {
            val loading = mapTemplate.setContentTemplate(content.setLoading(true).build()).build()
            return Model(loading, "loading|$onPatrol|${if (panMode) "PAN" else "DEF"}")
        }

        val now = System.currentTimeMillis()
        val items = ItemList.Builder()
        val signature = StringBuilder()

        val stats = statsRow(data, snap, now)
        items.addItem(stats.first)
        signature.append(stats.second).append('\n')
        val online = onlineRow(data, onPatrol)
        items.addItem(online.first)
        signature.append(online.second).append('\n')

        if (data != null) {
            for (key in shownKeys) {
                val built = rowFor(key, data, now) ?: continue
                items.addItem(built.first)
                signature.append(built.second).append('\n')
            }
        }
        signature.append(if (onPatrol) "P" else "I")
        signature.append(if (panMode) "PAN" else "DEF")
        val template = mapTemplate
            .setContentTemplate(content.setSingleList(items.build()).build())
            .build()
        return Model(template, signature.toString())
    }

    private fun failureModel(kind: FailKind): Model {
        val message = carContext.getString(CarMessages.forFail(kind))
        val template = CarUi.message(
            carContext,
            message,
            CarTheme.logo(carContext),
            Action.APP_ICON,
            CarUi.action(carContext, R.string.car_try_again, R.drawable.ic_car_refresh, CarTheme.primary, primary = true) {
                failure = null
                begin()
                safeInvalidate()
            },
        )
        return Model(template, "fail|$kind|$message")
    }

    /**
     * Push the anchor + pins the surface renderer draws, from the data already loaded here.
     * The anchor is the same point the old host-map version centred (live fix, then server
     * fix, then phone snapshot, then org centre). No-op poke when nothing drawable changed.
     */
    private fun publishMapState(data: Dashboard?, onPatrol: Boolean) {
        val snap = snapshot
        val snapPoint = if (snap?.lat != null && snap.lng != null) LatLngAcc(snap.lat, snap.lng, snap.accuracy) else null
        val anchor = CarLogic.pickMapAnchor(lastFix, data?.me?.lastFix, snapPoint, data?.orgCenter)
        val markers = mutableListOf<MapMarker>()
        if (data != null) {
            for (pin in data.sos) {
                val lat = pin.lat
                val lng = pin.lng
                if (lat != null && lng != null) {
                    markers.add(MapMarker(lat, lng, Severity.CRITICAL, isSos = true))
                }
            }
            for (pin in data.incidents) {
                markers.add(MapMarker(pin.lat, pin.lng, CarLogic.severityFor(pin.type)))
            }
        }
        if (CarMapRuntime.state.update(anchor?.lat, anchor?.lng, markers, onPatrol)) {
            CarMapRuntime.poke()
        }
    }

    /**
     * The vertical map-overlay strip (top-right of the map, Maps-style), icon-only, max 4:
     * SOS, patrol sign-in/out, quick report, and Refresh (recenter + re-fetch, as before
     * #148). No PAN action in this strip: the target host hides the pan button and
     * delivers touchscreen pan/pinch directly without it (see [panActionStrip] for the
     * strip used if a host enters pan mode another way).
     * SOS still opens the two-tap [SosConfirmScreen] — never a one-tap send while
     * driving. The patrol button is state-aware: sign-in icon + green tint off duty,
     * exit icon + red tint on patrol, both opening the existing confirm flows. It is
     * tint-only: the map strip allows at most one primary action (`ACTIONS_CONSTRAINTS_MAP`)
     * and SOS holds that slot with its red background, so this button changes colour via
     * its icon tint instead of a background.
     */
    private fun mapActionStrip(onPatrol: Boolean): ActionStrip {
        val patrol = if (onPatrol) {
            CarUi.mapAction(carContext, R.drawable.ic_car_end_patrol, CarTheme.sosRed) {
                screenManager.push(EndPatrolConfirmScreen(carContext))
            }
        } else {
            CarUi.mapAction(carContext, R.drawable.ic_car_check_in, CarTheme.goGreen) {
                screenManager.push(CheckInScreen(carContext, null))
            }
        }
        val strip = ActionStrip.Builder()
            // SOS is red: standard-red background + primary flag, untinted icon so the host
            // draws its default (light) glyph on the red button (see CarUi.mapAction).
            .addAction(
                CarUi.mapAction(carContext, R.drawable.ic_car_sos, null, CarTheme.sosRed, primary = true) {
                    screenManager.push(SosConfirmScreen(carContext))
                },
            )
            .addAction(patrol)
            .addAction(
                CarUi.mapAction(carContext, R.drawable.ic_car_report, CarTheme.warning) {
                    screenManager.push(QuickReportScreen(carContext))
                },
            )
            .addAction(
                CarUi.mapAction(carContext, R.drawable.ic_car_refresh, CarTheme.muted) {
                    // Refresh also recenters the surface map (pan/zoom reset).
                    CarMapRuntime.resetView()
                    onContentRefresh()
                },
            )
        return strip.build()
    }

    /** Standard pan-mode toggle (host default pan icon when none is set on the action). */
    private fun panAction(): Action =
        Action.Builder(Action.PAN)
            .setIcon(CarTheme.icon(carContext, R.drawable.ic_car_pan, CarTheme.accent))
            .build()

    /**
     * Strip shown while the host is in pan mode (entered via [panAction]): the primary
     * zoom control — zoom in / zoom out by exactly one level per tap (clamped to
     * MIN..MAX in [CarMapRuntime.zoomIn]/[CarMapRuntime.zoomOut]) — plus recenter
     * (pan/zoom reset) and PAN again to exit pan mode and restore the default strip.
     * Pinch stays available throughout, strongly damped (see SlippyMap.pinchZoomDelta).
     */
    private fun panActionStrip(): ActionStrip =
        ActionStrip.Builder()
            .addAction(
                CarUi.mapAction(carContext, R.drawable.ic_car_zoom_in, CarTheme.primary) {
                    CarMapRuntime.zoomIn()
                },
            )
            .addAction(
                CarUi.mapAction(carContext, R.drawable.ic_car_zoom_out, CarTheme.primary) {
                    CarMapRuntime.zoomOut()
                },
            )
            .addAction(
                CarUi.mapAction(carContext, R.drawable.ic_car_navigate, CarTheme.accent) {
                    // Recenter (pan/zoom reset) plus the content refresh the old strip
                    // Refresh button used to combine with it.
                    CarMapRuntime.resetView()
                    onContentRefresh()
                },
            )
            .addAction(panAction())
            .build()

    /** Row 1: always first, always browsable, title is the patrol state, one stats line in the TEXT. */
    private fun statsRow(data: Dashboard?, snap: PatrolSnapshot?, now: Long): Pair<Row, String> {
        val me = data?.me
        val activeSnap = snap?.takeIf { it.active }
        val onPatrol = me?.onPatrol ?: (activeSnap != null)
        val startMs = if (me != null) me.startMs else activeSnap?.startTimeMs?.takeIf { it > 0 }
        val km = if (me != null) {
            if (me.onPatrol) {
                CarLogic.displayKm(me.distanceKm, activeSnap?.sessionDistanceKm, activeSnap?.startTimeMs ?: 0L, me.startMs ?: 0L)
            } else {
                null
            }
        } else {
            activeSnap?.sessionDistanceKm
        }
        val stats = CarLogic.formatPatrolStats(onPatrol, startMs, now, km)
        val system = when {
            offline -> carContext.getString(R.string.car_offline_updated, CarLogic.formatClock(lastOkMs))
            pendingUpdates -> carContext.getString(R.string.car_new_updates)
            else -> null
        }
        val title = carContext.getString(if (onPatrol) R.string.car_row_on_patrol else R.string.car_row_not_on_patrol)
        val builder = Row.Builder()
            .setTitle(title)
            .setImage(CarTheme.logo(carContext), Row.IMAGE_TYPE_SMALL)
            .setBrowsable(true)
            .setOnClickListener { screenManager.push(PatrolStatusScreen(carContext)) }
        stats?.let { builder.addText(it) }
        system?.let { builder.addText(it) }
        return Pair(builder.build(), "$title|${stats.orEmpty()}|${system.orEmpty()}")
    }

    /** Row 2: constant title, the count lives in the text. */
    private fun onlineRow(data: Dashboard?, onPatrol: Boolean): Pair<Row, String> {
        val title = carContext.getString(R.string.car_online_title)
        val count = data?.onlinePatrollers?.size ?: if (onPatrol) 1 else 0
        val text = if (count > 0) carContext.getString(R.string.car_online_count, count) else carContext.getString(R.string.car_online_none)
        val row = CarUi.imageRow(carContext, title, listOf(text), R.drawable.ic_car_pin_patroller, CarTheme.accent) {
            screenManager.push(OnlinePatrollersScreen(carContext, (shown ?: CarDashboardCache.latest)?.onlinePatrollers.orEmpty()))
        }
        return Pair(row, "$title|$text")
    }

    /** Only rows with something to say: open SOS, recent chat, nearby incidents (in that order). */
    private fun candidateKeys(data: Dashboard): List<String> {
        val slots = max(0, CarUi.placeListLimit(carContext) - FIXED_ROWS)
        val sos = data.sos.take(min(3, slots))
        var remaining = slots - sos.size
        val messages = data.recentMessages
            .filterNot { m ->
                m.preview.trimStart().startsWith("SOS", ignoreCase = true) ||
                    (m.isCritical && data.sos.any { it.senderName == m.senderName })
            }
            .take(min(2, remaining))
        remaining -= messages.size
        val incidents = data.incidents.take(max(0, remaining))
        return sos.map { "sos:${it.id}" } + messages.map { "msg:${it.id}" } + incidents.map { "inc:${it.id}" }
    }

    private fun titleFor(key: String, data: Dashboard): String = when {
        key.startsWith("sos:") -> {
            val pin = data.sos.firstOrNull { it.id == key.removePrefix("sos:") }
            carContext.getString(R.string.car_sos_row_title, pin?.senderName.orEmpty())
        }
        key.startsWith("msg:") -> {
            val msg = data.recentMessages.firstOrNull { it.id == key.removePrefix("msg:") }
            carContext.getString(R.string.car_message_row_title, msg?.senderName.orEmpty())
        }
        else -> {
            val pin = data.incidents.firstOrNull { it.id == key.removePrefix("inc:") }
            pin?.title?.ifBlank { pin.type }?.ifBlank { carContext.getString(R.string.car_label_incident) }.orEmpty()
        }
    }

    /** A row plus the plain text it shows (for the render signature). */
    private fun rowFor(key: String, data: Dashboard, now: Long): Pair<Row, String>? {
        val title = titleFor(key, data)
        when {
            key.startsWith("sos:") -> {
                val pin = data.sos.firstOrNull { it.id == key.removePrefix("sos:") } ?: return null
                val parts = mutableListOf<Pair<String, androidx.car.app.model.CarColor?>>()
                pin.createdMs?.let { parts.add(Pair(CarLogic.timeAgo(it, now), null)) }
                if (pin.acknowledged) parts.add(Pair(carContext.getString(R.string.car_acknowledged), CarTheme.success))
                val text = CarUi.detailText(pin.distanceKm, parts)
                val open = { screenManager.push(SosAlertScreen(carContext, pin.id, pin)); Unit }
                val row = if (pin.lat != null && pin.lng != null) {
                    CarUi.placeRow(carContext, title, text, pin.lat, pin.lng, R.drawable.ic_car_sos, CarTheme.danger, open)
                } else {
                    CarUi.imageRow(carContext, title, listOf(text), R.drawable.ic_car_sos, CarTheme.danger, open)
                }
                return Pair(row, "$title|$text")
            }
            key.startsWith("msg:") -> {
                val msg = data.recentMessages.firstOrNull { it.id == key.removePrefix("msg:") } ?: return null
                // Glance only: time-ago, never the message body.
                val text = msg.atMs?.let { CarLogic.timeAgo(it, now) }.orEmpty()
                val color = if (msg.isCritical) CarTheme.danger else CarTheme.info
                val row = CarUi.imageRow(carContext, title, if (text.isEmpty()) emptyList() else listOf(text), R.drawable.ic_car_report, color) {
                    screenManager.push(PatrolMessageScreen(carContext, msg))
                }
                return Pair(row, "$title|$text")
            }
            else -> {
                val pin = data.incidents.firstOrNull { it.id == key.removePrefix("inc:") } ?: return null
                val severity = CarLogic.severityFor(pin.type)
                val parts = mutableListOf<Pair<String, androidx.car.app.model.CarColor?>>()
                pin.atMs?.let { parts.add(Pair(CarLogic.timeAgo(it, now), null)) }
                if (pin.ackedByMe) parts.add(Pair(carContext.getString(R.string.car_acknowledged), CarTheme.success))
                val text = CarUi.detailText(pin.distanceKm, parts)
                val row = CarUi.placeRow(
                    carContext,
                    title,
                    text,
                    pin.lat,
                    pin.lng,
                    CarTheme.severityIcon(severity),
                    CarTheme.severityColor(severity),
                ) { screenManager.push(IncidentDetailScreen(carContext, DetailData.fromIncident(pin))) }
                return Pair(row, "$title|$text")
            }
        }
    }

    private companion object {
        const val AUTO_REFRESH_MS = 15_000L
        const val MIN_USER_REFRESH_MS = 10_000L
        const val FIXED_ROWS = 2
    }
}
