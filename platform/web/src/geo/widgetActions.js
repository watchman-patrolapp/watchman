/**
 * One-shot hand-off from the widget deep-link host to the Dashboard. A widget "Start patrol" tap
 * runs handleCheckIn once (vehicle picker still appears); a widget "End patrol" tap only arms a
 * confirmation (see createWidgetEndPatrolGate) and checkout runs solely on explicit confirm.
 * The action is cleared on take, so a later resume can never start or end a patrol again.
 */

const VALID = new Set(['start-patrol', 'end-patrol']);
const MAX_AGE_MS = 2 * 60 * 1000;

let pending = null;
const listeners = new Set();

function notify() {
  listeners.forEach((fn) => fn());
}

/** For useSyncExternalStore: lets a mounted Dashboard react to a new widget action. */
export function subscribeWidgetAction(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setPendingWidgetAction(action, now = Date.now()) {
  pending = VALID.has(action) ? { action, at: now } : null;
  notify();
}

/** Returns the pending action without clearing it, or null (also null once it is stale). */
export function peekWidgetAction(now = Date.now()) {
  if (!pending) return null;
  if (now - pending.at > MAX_AGE_MS) {
    pending = null;
    return null;
  }
  return pending.action;
}

/** Returns and clears the pending action. */
export function takeWidgetAction(now = Date.now()) {
  const action = peekWidgetAction(now);
  pending = null;
  if (action) notify();
  return action;
}

/**
 * Decides what a widget patrol action may do, given the current patrol state.
 * `end-patrol` never resolves to a checkout directly: it resolves to
 * `confirm-end-patrol`, so a deep link (which may come from an untrusted
 * caller) cannot end a patrol without explicit in-app confirmation.
 * Returns 'start-patrol' | 'confirm-end-patrol' | 'ignore'.
 */
export function resolveWidgetPatrolAction(action, { activePatrol = false, canDoPatrolOps = false } = {}) {
  if (!canDoPatrolOps) return 'ignore';
  if (action === 'start-patrol') return activePatrol ? 'ignore' : 'start-patrol';
  if (action === 'end-patrol') return activePatrol ? 'confirm-end-patrol' : 'ignore';
  return 'ignore';
}

/**
 * Confirmation gate for widget-initiated `end-patrol`. `request()` only arms
 * the gate (checkout is NOT called); `confirm()` invokes the checkout exactly
 * once and disarms; `cancel()` disarms without touching the patrol, so the
 * active patrol (and live tracking) stays running.
 */
export function createWidgetEndPatrolGate(onCheckOut) {
  let pendingConfirmation = false;
  return {
    request(action, context) {
      const effect = resolveWidgetPatrolAction(action, context);
      pendingConfirmation = effect === 'confirm-end-patrol';
      return effect;
    },
    confirm() {
      if (!pendingConfirmation) return false;
      pendingConfirmation = false;
      if (typeof onCheckOut === 'function') onCheckOut();
      return true;
    },
    cancel() {
      const wasPending = pendingConfirmation;
      pendingConfirmation = false;
      return wasPending;
    },
    isPending() {
      return pendingConfirmation;
    },
  };
}

/**
 * Removes any widget-action query param / hash route from a URL string so a
 * reload or resume cannot re-fire the action. Other params are preserved.
 */
export function stripWidgetActionParams(href) {
  try {
    const url = new URL(href);
    for (const key of ['widgetAction', 'widgetaction', 'action']) {
      const value = url.searchParams.get(key);
      if (value === 'start-patrol' || value === 'end-patrol') url.searchParams.delete(key);
    }
    if (/^#\/?(start-patrol|end-patrol)(\?|&|$)/.test(url.hash)) url.hash = '';
    return url.toString();
  } catch {
    return href;
  }
}
