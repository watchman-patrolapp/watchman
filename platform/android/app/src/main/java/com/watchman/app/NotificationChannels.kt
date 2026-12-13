package com.watchman.app

import android.annotation.TargetApi
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build

/**
 * Dedicated Watchman notification channels for FCM pushes.
 *
 * Mirrors the channel ids the Supabase Edge Functions send as
 * `android.notification.channel_id` (see `platform/supabase/functions/_shared/notificationChannels.ts`):
 * SOS/panic pushes land in [SOS_CHANNEL_ID], regular chat in [CHAT_CHANNEL_ID], and everything
 * else (incident status, resident events, app updates, account notices) in [GENERAL_CHANNEL_ID].
 *
 * The car SOS channel (`watchman_car_sos`, owned by CarSosNotifier) is deliberately not listed
 * here and its behaviour is untouched.
 *
 * [SPECS] is pure data (no Android framework calls) so the channel mapping can be unit-tested
 * on the JVM; only [createAll] touches framework APIs.
 */
object NotificationChannels {

    const val SOS_CHANNEL_ID = "watchman_sos"
    const val CHAT_CHANNEL_ID = "watchman_chat"
    const val GENERAL_CHANNEL_ID = "watchman_general"

    /** Fallback channel named by `com.google.firebase.messaging.default_notification_channel_id`. */
    const val DEFAULT_CHANNEL_ID = GENERAL_CHANNEL_ID

    /** Strong SOS vibration: five bursts, longest last. */
    val SOS_VIBRATION_PATTERN: LongArray = longArrayOf(0, 400, 200, 400, 200, 600)

    /** Short double-buzz for patrol/neighbourhood chat. */
    val CHAT_VIBRATION_PATTERN: LongArray = longArrayOf(0, 200, 100, 200)

    enum class SoundKind {
        /** Urgent alarm sound ([RingtoneManager.TYPE_ALARM]), falling back to the notification sound. */
        ALARM,

        /** Platform default notification sound ([RingtoneManager.TYPE_NOTIFICATION]). */
        DEFAULT_NOTIFICATION,
    }

    class ChannelSpec(
        val id: String,
        val name: String,
        val description: String,
        val importance: Int,
        val visibility: Int,
        val sound: SoundKind,
        val bypassDnd: Boolean,
        val vibrationEnabled: Boolean,
        val vibrationPattern: LongArray,
        val lightColor: Int?,
    )

    val SPECS: List<ChannelSpec> = listOf(
        ChannelSpec(
            id = SOS_CHANNEL_ID,
            name = "SOS & Emergency Alerts",
            description = "SOS, panic and emergency alerts. Always plays an alarm sound and bypasses Do Not Disturb.",
            importance = NotificationManager.IMPORTANCE_HIGH,
            visibility = Notification.VISIBILITY_PUBLIC,
            sound = SoundKind.ALARM,
            bypassDnd = true,
            vibrationEnabled = true,
            vibrationPattern = SOS_VIBRATION_PATTERN,
            lightColor = android.graphics.Color.RED,
        ),
        ChannelSpec(
            id = CHAT_CHANNEL_ID,
            name = "Patrol & Neighbourhood Chat",
            description = "Patrol and neighbourhood chat messages.",
            importance = NotificationManager.IMPORTANCE_HIGH,
            visibility = Notification.VISIBILITY_PRIVATE,
            sound = SoundKind.DEFAULT_NOTIFICATION,
            bypassDnd = false,
            vibrationEnabled = true,
            vibrationPattern = CHAT_VIBRATION_PATTERN,
            lightColor = null,
        ),
        ChannelSpec(
            id = GENERAL_CHANNEL_ID,
            name = "Updates & General Notices",
            description = "Report updates, neighbourhood notices, app updates and account notices.",
            importance = NotificationManager.IMPORTANCE_DEFAULT,
            visibility = Notification.VISIBILITY_PRIVATE,
            sound = SoundKind.DEFAULT_NOTIFICATION,
            bypassDnd = false,
            vibrationEnabled = false,
            vibrationPattern = LongArray(0),
            lightColor = null,
        ),
    )

    /**
     * Sound actually used for a spec: the requested kind when available, otherwise the
     * notification sound. Kept pure so the alarm -> notification fallback is unit-testable.
     */
    fun resolveSoundKind(requested: SoundKind, alarmSoundAvailable: Boolean): SoundKind =
        if (requested == SoundKind.ALARM && alarmSoundAvailable) SoundKind.ALARM
        else SoundKind.DEFAULT_NOTIFICATION

    fun specFor(channelId: String): ChannelSpec? = SPECS.firstOrNull { it.id == channelId }

    /**
     * Creates every channel in [SPECS]. Idempotent (Android ignores re-creating an existing
     * channel id, preserving any user adjustments) and a no-op below Android O, where
     * notification channels do not exist. Safe to call on every app start and on every push.
     */
    @JvmStatic
    fun createAll(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        for (spec in SPECS) {
            manager.createNotificationChannel(buildChannel(context, spec))
        }
    }

    // Only called from createAll after its SDK_INT >= O guard.
    @TargetApi(Build.VERSION_CODES.O)
    private fun buildChannel(context: Context, spec: ChannelSpec): NotificationChannel {
        val channel = NotificationChannel(spec.id, spec.name, spec.importance).apply {
            description = spec.description
            lockscreenVisibility = spec.visibility
            enableVibration(spec.vibrationEnabled)
            if (spec.vibrationEnabled && spec.vibrationPattern.isNotEmpty()) {
                vibrationPattern = spec.vibrationPattern
            }
            val light = spec.lightColor
            if (light != null) {
                enableLights(true)
                lightColor = light
            }
            setSound(soundUriFor(context, spec.sound), audioAttributesFor(spec.sound))
            // setBypassDnd exists from API 28; on API 26-27 the channel is still IMPORTANCE_HIGH
            // with the alarm sound, it just cannot request a DND bypass.
            if (spec.bypassDnd && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                setBypassDnd(true)
            }
        }
        return channel
    }

    private fun soundUriFor(context: Context, requested: SoundKind): Uri? =
        when (resolveSoundKind(requested, alarmUri(context) != null)) {
            SoundKind.ALARM -> alarmUri(context)
            SoundKind.DEFAULT_NOTIFICATION -> RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        }

    private fun alarmUri(context: Context): Uri? =
        RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
            ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)

    private fun audioAttributesFor(kind: SoundKind): AudioAttributes =
        AudioAttributes.Builder()
            .setUsage(
                if (kind == SoundKind.ALARM) AudioAttributes.USAGE_ALARM
                else AudioAttributes.USAGE_NOTIFICATION,
            )
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
}
