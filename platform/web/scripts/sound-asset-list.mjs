/**
 * Single source of truth for chat/app sound files under public/sounds/.
 * Used by generate-placeholder-sounds.mjs and check-sound-assets.mjs.
 *
 * MP3 (not WAV): Android WebView and iOS Safari both play MP3, so no WAV
 * fallback is shipped.
 */
export const SOUND_FILES = [
  'notification.mp3',
  'message-sent.mp3',
  'patrol-start.mp3',
  'patrol-end.mp3',
  'patrol-warning.mp3',
  'patrol-autoend.mp3',
  'incident-new.mp3',
  'patrolsigninNotification.mp3',
  'voice-note.mp3',
];
