package com.watchman.app.car

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Build
import android.os.Looper
import androidx.core.content.ContextCompat

/**
 * Phone-local positions for the car map: last-known reads for sorting, plus live updates
 * while the map screen is visible. Live updates are delivered on-device only (GPS/fused
 * provider via [LocationManager] — this app has no play-services-location dependency),
 * never over the network, high accuracy, ~1s interval, no batching delay.
 */
object CarLocation {
    private const val FRESH_MS = 2 * 60_000L
    private const val SNAPSHOT_FRESH_MS = 5 * 60_000L
    const val LIVE_INTERVAL_MS = 1_000L
    const val LIVE_MIN_INTERVAL_MS = 500L

    fun hasPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    fun lastKnown(context: Context, nowMs: Long = System.currentTimeMillis()): LatLngAcc? {
        val system = systemFix(context)
        if (system != null && nowMs - system.time <= FRESH_MS) {
            return LatLngAcc(system.latitude, system.longitude, if (system.hasAccuracy()) system.accuracy.toDouble() else null)
        }
        val snapshot = CarPatrolStateStore.read(context)
        if (snapshot != null && snapshot.lat != null && snapshot.lng != null &&
            snapshot.recordedAtMs > 0 && nowMs - snapshot.recordedAtMs <= SNAPSHOT_FRESH_MS
        ) {
            return LatLngAcc(snapshot.lat, snapshot.lng, snapshot.accuracy)
        }
        // A stale system fix is still better than nothing for sorting by distance.
        return system?.let {
            LatLngAcc(it.latitude, it.longitude, if (it.hasAccuracy()) it.accuracy.toDouble() else null)
        }
    }

    /**
     * Start live on-device fixes on the main looper: GPS provider preferred (high
     * accuracy), network provider only if GPS is disabled. API 31+ uses a
     * [LocationRequest] with a 500ms minimum interval and zero max update delay (no
     * batching); older APIs get the 1s minimum-time form. Returns false when permission
     * is missing or no provider is available. Caller must [stopLiveUpdates].
     */
    @SuppressLint("MissingPermission") // hasPermission() is checked first; revoked mid-call throws and is caught below.
    fun startLiveUpdates(context: Context, listener: LocationListener): Boolean {
        if (!hasPermission(context)) return false
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return false
        val provider = when {
            manager.isProviderEnabled(LocationManager.GPS_PROVIDER) -> LocationManager.GPS_PROVIDER
            manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER) -> LocationManager.NETWORK_PROVIDER
            else -> LocationManager.GPS_PROVIDER
        }
        return try {
            if (Build.VERSION.SDK_INT >= 31) {
                val request = LocationRequest.Builder(LIVE_INTERVAL_MS)
                    .setQuality(LocationRequest.QUALITY_HIGH_ACCURACY)
                    .setMinUpdateIntervalMillis(LIVE_MIN_INTERVAL_MS)
                    .setMaxUpdateDelayMillis(0)
                    .build()
                manager.requestLocationUpdates(provider, request, ContextCompat.getMainExecutor(context), listener)
            } else if (Build.VERSION.SDK_INT >= 26) {
                @Suppress("DEPRECATION")
                manager.requestLocationUpdates(provider, LIVE_INTERVAL_MS, 0f, listener, Looper.getMainLooper())
            } else {
                @Suppress("DEPRECATION")
                manager.requestLocationUpdates(provider, LIVE_INTERVAL_MS, 0f, listener)
            }
            true
        } catch (ignored: Exception) {
            false
        }
    }

    /** Stop a listener started by [startLiveUpdates]; safe to call more than once. */
    fun stopLiveUpdates(context: Context, listener: LocationListener) {
        try {
            val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
            manager.removeUpdates(listener)
        } catch (ignored: Exception) {
            // Already unregistered or service gone — nothing to release.
        }
    }

    private fun systemFix(context: Context): Location? {
        if (!hasPermission(context)) return null
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
        val providers = mutableListOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
        if (Build.VERSION.SDK_INT >= 31) providers.add(LocationManager.FUSED_PROVIDER)
        var best: Location? = null
        for (provider in providers) {
            try {
                val fix = manager.getLastKnownLocation(provider) ?: continue
                if (best == null || fix.time > best.time) best = fix
            } catch (ignored: SecurityException) {
                // Permission was revoked between the check and the call.
            } catch (ignored: Exception) {
                // Provider not available on this device.
            }
        }
        return best
    }
}
