package com.watchman.app.car

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import androidx.car.app.CarAppService
import androidx.car.app.Screen
import androidx.car.app.ScreenManager
import androidx.car.app.Session
import androidx.car.app.validation.HostValidator
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.watchman.app.car.map.CarMapRenderer
import com.watchman.app.car.map.CarMapRuntime
import com.watchman.app.car.screens.PatrolMapScreen
import com.watchman.app.car.screens.SosAlertScreen

class WatchmanCarAppService : CarAppService() {

    override fun onCreate() {
        super.onCreate()
        // So home widgets refresh after an Android Auto write even when the WebView never loaded.
        CarEvents.bindAppContext(this)
    }

    override fun createHostValidator(): HostValidator {
        val debuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        return if (debuggable) {
            HostValidator.ALLOW_ALL_HOSTS_VALIDATOR
        } else {
            HostValidator.Builder(applicationContext)
                .addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample)
                .build()
        }
    }

    override fun onCreateSession(): Session = WatchmanCarSession()
}

class WatchmanCarSession : Session() {

    private var mapRenderer: CarMapRenderer? = null

    init {
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) {
                val renderer = mapRenderer
                mapRenderer = null
                if (renderer != null) {
                    renderer.unregister(carContext)
                    renderer.shutdown()
                    if (CarMapRuntime.renderer === renderer) CarMapRuntime.renderer = null
                }
            }
        })
    }

    /**
     * Register the OSM surface renderer once per session. Registration can be refused by
     * hosts without surface support — the screens keep working list-only either way.
     */
    private fun registerMapRenderer() {
        if (mapRenderer != null) return
        val renderer = CarMapRenderer(carContext, CarMapRuntime.state, isDarkModeProvider = { carContext.isDarkMode })
        if (renderer.register(carContext)) {
            mapRenderer = renderer
            CarMapRuntime.renderer = renderer
            CarMapRuntime.poke()
        }
    }

    override fun onCreateScreen(intent: Intent): Screen {
        registerMapRenderer()
        // Cold start from the "SOS nearby" notification: the screen returned here ends up on top,
        // so push the map first and return the alert.
        val sosId = CarSosNotifier.sosIdFrom(intent.data)
        if (sosId != null) {
            carContext.getCarService(ScreenManager::class.java).push(PatrolMapScreen(carContext))
            return SosAlertScreen(carContext, sosId, null)
        }
        return PatrolMapScreen(carContext)
    }

    /** Day/night flip (headlights/time): poke the map so it redraws in the new mode. */
    override fun onCarConfigurationChanged(newConfiguration: Configuration) {
        super.onCarConfigurationChanged(newConfiguration)
        CarMapRuntime.poke()
    }

    override fun onNewIntent(intent: Intent) {
        val sosId = CarSosNotifier.sosIdFrom(intent.data) ?: return
        val screenManager = carContext.getCarService(ScreenManager::class.java)
        val top = screenManager.top
        if (top is SosAlertScreen && top.sosId == sosId) return
        screenManager.push(SosAlertScreen(carContext, sosId, null))
    }
}
