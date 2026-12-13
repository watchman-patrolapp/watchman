/** Pure helpers for the global offline / reconnecting banner. */

export const RECONNECTED_BANNER_MS = 3000;

function nonNegativeCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Total items waiting in local offline queues (chat + equipment gear actions). */
export function totalQueuedCount(chatCount, equipmentCount) {
  return nonNegativeCount(chatCount) + nonNegativeCount(equipmentCount);
}

export function queuedCountLabel(count) {
  const n = nonNegativeCount(count);
  if (n === 0) return "";
  return n === 1 ? "1 item queued" : `${n} items queued`;
}

/** True only for an observed offline → online transition, never on first load. */
export function isReconnectTransition(previousOnline, nextOnline) {
  return previousOnline === false && nextOnline === true;
}

/**
 * Banner view-model, or null when nothing should show (normal online session).
 * Offline wins over the reconnect flash; the flash only appears after being offline.
 */
export function offlineBannerModel({ isOnline, justReconnected = false, queuedCount = 0 } = {}) {
  const queued = queuedCountLabel(queuedCount);
  if (isOnline === false) {
    return {
      variant: "offline",
      text: queued ? `You're offline — showing cached data · ${queued}` : "You're offline — showing cached data",
    };
  }
  if (justReconnected) {
    return {
      variant: "reconnected",
      text: queued ? `Back online · ${queued}` : "Back online",
    };
  }
  return null;
}
