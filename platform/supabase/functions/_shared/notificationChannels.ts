/**
 * Android notification channel routing for FCM HTTP v1 pushes.
 *
 * Mirrors the channels created natively in
 * `platform/android/app/src/main/java/com/watchman/app/NotificationChannels.kt`:
 *
 *   watchman_sos      SOS & Emergency Alerts (IMPORTANCE_HIGH, bypasses DND)
 *   watchman_chat     Patrol & Neighbourhood Chat (IMPORTANCE_HIGH)
 *   watchman_general  Updates & General Notices (IMPORTANCE_DEFAULT)
 *
 * Every sender sets this as `android.notification.channel_id`. The car SOS channel
 * (`watchman_car_sos`) is native-only (Android Auto) and is never sent from here.
 *
 * Pure helpers only (no Deno / network APIs) so they can be unit-tested directly.
 */

export const SOS_CHANNEL_ID = "watchman_sos" as const;
export const CHAT_CHANNEL_ID = "watchman_chat" as const;
export const GENERAL_CHANNEL_ID = "watchman_general" as const;

export type FcmChannelId =
  | typeof SOS_CHANNEL_ID
  | typeof CHAT_CHANNEL_ID
  | typeof GENERAL_CHANNEL_ID;

/**
 * Channel for a chat push. Only the trusted `is_critical` column (see chatNotify.ts,
 * F24) escalates a chat row to the SOS channel — message text never does. Urgent
 * (non-critical) chat still routes to SOS when the sender explicitly marks it urgent.
 */
export function channelIdForChatMessage(args: {
  isCritical?: boolean;
  urgent?: boolean;
}): FcmChannelId {
  return args.isCritical === true || args.urgent === true
    ? SOS_CHANNEL_ID
    : CHAT_CHANNEL_ID;
}

const URGENT_KIND_PATTERN = /(^|[_-])(sos|emergency|panic|urgent)([_-]|$)/;

/**
 * Channel for a generic notification kind / tag / type value.
 *
 * Explicitly urgent kinds (`sos`, `emergency`, `panic`, `urgent`, e.g. `sos_street`)
 * route to the SOS channel; `chat` routes to the chat channel; everything else
 * (incident status, vouches, needs, non-emergency broadcasts, app updates, account
 * notices) routes to the general channel.
 */
export function channelIdForNotificationKind(kind: unknown): FcmChannelId {
  const normalized = String(kind ?? "")
    .trim()
    .toLowerCase();
  if (!normalized) return GENERAL_CHANNEL_ID;
  if (URGENT_KIND_PATTERN.test(normalized)) return SOS_CHANNEL_ID;
  if (normalized === "chat" || normalized.endsWith("_chat") || normalized.endsWith("-chat")) {
    return CHAT_CHANNEL_ID;
  }
  return GENERAL_CHANNEL_ID;
}
