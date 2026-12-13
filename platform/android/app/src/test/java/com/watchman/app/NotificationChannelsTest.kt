package com.watchman.app

import android.app.Notification
import android.app.NotificationManager
import android.graphics.Color
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationChannelsTest {

    private fun spec(id: String) = NotificationChannels.specFor(id)!!

    @Test
    fun exactlyThreeChannelsWithDistinctIdsMatchingEdgeFunctionConstants() {
        assertEquals(3, NotificationChannels.SPECS.size)
        assertEquals(
            setOf("watchman_sos", "watchman_chat", "watchman_general"),
            NotificationChannels.SPECS.map { it.id }.toSet(),
        )
        assertEquals("watchman_sos", NotificationChannels.SOS_CHANNEL_ID)
        assertEquals("watchman_chat", NotificationChannels.CHAT_CHANNEL_ID)
        assertEquals("watchman_general", NotificationChannels.GENERAL_CHANNEL_ID)
        // The manifest default channel (default_notification_channel_id) must be a real spec.
        assertEquals(NotificationChannels.GENERAL_CHANNEL_ID, NotificationChannels.DEFAULT_CHANNEL_ID)
        assertEquals("Updates & General Notices", spec(NotificationChannels.DEFAULT_CHANNEL_ID).name)
    }

    @Test
    fun carSosChannelIsNotOwnedHere() {
        // watchman_car_sos belongs to CarSosNotifier and must stay untouched.
        assertTrue(NotificationChannels.SPECS.none { it.id == "watchman_car_sos" })
        assertEquals("watchman_car_sos", com.watchman.app.car.CarSosNotifier.CHANNEL_ID)
    }

    @Test
    fun sosChannelIsUrgentAlarmThatBypassesDnd() {
        val sos = spec(NotificationChannels.SOS_CHANNEL_ID)
        assertEquals("SOS & Emergency Alerts", sos.name)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, sos.importance)
        assertEquals(Notification.VISIBILITY_PUBLIC, sos.visibility)
        assertEquals(NotificationChannels.SoundKind.ALARM, sos.sound)
        assertTrue(sos.bypassDnd)
        assertTrue(sos.vibrationEnabled)
        assertArrayEquals(longArrayOf(0, 400, 200, 400, 200, 600), sos.vibrationPattern)
        assertEquals(Color.RED, sos.lightColor)
    }

    @Test
    fun chatChannelIsHighImportancePrivateWithVibration() {
        val chat = spec(NotificationChannels.CHAT_CHANNEL_ID)
        assertEquals("Patrol & Neighbourhood Chat", chat.name)
        assertEquals(NotificationManager.IMPORTANCE_HIGH, chat.importance)
        assertEquals(Notification.VISIBILITY_PRIVATE, chat.visibility)
        assertEquals(NotificationChannels.SoundKind.DEFAULT_NOTIFICATION, chat.sound)
        assertFalse(chat.bypassDnd)
        assertTrue(chat.vibrationEnabled)
        assertTrue(chat.vibrationPattern.isNotEmpty())
        assertNull(chat.lightColor)
    }

    @Test
    fun generalChannelIsDefaultImportanceWithDefaultSound() {
        val general = spec(NotificationChannels.GENERAL_CHANNEL_ID)
        assertEquals("Updates & General Notices", general.name)
        assertEquals(NotificationManager.IMPORTANCE_DEFAULT, general.importance)
        assertEquals(NotificationChannels.SoundKind.DEFAULT_NOTIFICATION, general.sound)
        assertFalse(general.bypassDnd)
        assertFalse(general.vibrationEnabled)
    }

    @Test
    fun onlySosBypassesDnd() {
        for (value in NotificationChannels.SPECS) {
            assertEquals(value.id == NotificationChannels.SOS_CHANNEL_ID, value.bypassDnd)
        }
        assertNotEquals(
            spec(NotificationChannels.SOS_CHANNEL_ID).vibrationPattern.contentHashCode(),
            spec(NotificationChannels.CHAT_CHANNEL_ID).vibrationPattern.contentHashCode(),
        )
    }

    @Test
    fun alarmSoundFallsBackToNotificationSoundWhenAlarmUnavailable() {
        assertEquals(
            NotificationChannels.SoundKind.ALARM,
            NotificationChannels.resolveSoundKind(NotificationChannels.SoundKind.ALARM, alarmSoundAvailable = true),
        )
        assertEquals(
            NotificationChannels.SoundKind.DEFAULT_NOTIFICATION,
            NotificationChannels.resolveSoundKind(NotificationChannels.SoundKind.ALARM, alarmSoundAvailable = false),
        )
        assertEquals(
            NotificationChannels.SoundKind.DEFAULT_NOTIFICATION,
            NotificationChannels.resolveSoundKind(
                NotificationChannels.SoundKind.DEFAULT_NOTIFICATION,
                alarmSoundAvailable = true,
            ),
        )
    }

    @Test
    fun unknownChannelHasNoSpec() {
        assertNull(NotificationChannels.specFor("nope"))
        assertNull(NotificationChannels.specFor(""))
    }
}
