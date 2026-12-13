// Pure GPS watch-option helpers used by useGPSTracking's globalGPS singleton.
// Kept import-free (and extension-addressable) so node --test can cover the
// re-entrant start() / stop() behaviour without loading the React hook module,
// whose extensionless Vite imports Node cannot resolve.

/**
 * Apply a start() call's options onto the watch state. Runs on every start(),
 * including re-entrant calls while a watch is already active, so the stored
 * options and the live history limit always reflect the latest call.
 */
export function applyWatchOptions(gps, options = {}) {
  const {
    patrolId,
    userId,
    enableHighAccuracy = true,
    timeout = 10000,
    maximumAge = 0,
    historyLimit = 50,
  } = options;

  if (userId != null && userId !== '') {
    gps.userId = userId;
  }
  if (patrolId != null && patrolId !== '') {
    gps.currentPatrolId = patrolId;
  } else {
    gps.currentPatrolId = null;
  }

  gps.lastWatchOptions = {
    patrolId: gps.currentPatrolId,
    userId: gps.userId,
    enableHighAccuracy,
    timeout,
    maximumAge,
    historyLimit,
  };
  gps._historyLimit = historyLimit;
  return gps.lastWatchOptions;
}

/** History limit for the next accepted fix: the live ref wins over any stale closure value. */
export function effectiveHistoryLimit(gps, fallback) {
  if (Number.isFinite(gps?._historyLimit)) return gps._historyLimit;
  if (Number.isFinite(fallback)) return fallback;
  return 50;
}

/** Append a fix, keeping at most `historyLimit` points. */
export function trimHistoryForFix(history, newLocation, historyLimit) {
  const limit = Number.isFinite(historyLimit) && historyLimit > 0 ? historyLimit : 50;
  return [...(history || []).slice(-(limit - 1)), newLocation];
}

/** Schedule a delayed restart, replacing any pending one. Returns the timer id. */
export function scheduleRestart(gps, options, delayMs = 100) {
  cancelPendingRestart(gps);
  gps._restartTimeout = setTimeout(() => {
    gps._restartTimeout = null;
    gps.start(options);
  }, delayMs);
  return gps._restartTimeout;
}

/** Cancel a pending restart, if any. Called by stop() so a stale restart cannot revive tracking. */
export function cancelPendingRestart(gps) {
  if (gps?._restartTimeout != null) {
    clearTimeout(gps._restartTimeout);
    gps._restartTimeout = null;
  }
}
