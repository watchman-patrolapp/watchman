/**
 * Pure step/state logic for the resident "Get started" checklist card.
 * Kept free of React and Supabase so it can be unit-tested in plain Node.
 * Navigation targets are data here; the card component acts on them.
 */

export const RESIDENT_CHECKLIST_TOTAL = 4;

export const CONTACTS_CHECKED_PREFIX = "nw_resident_checklist_contacts_v1_";

export function contactsCheckedKey(userId) {
  if (userId == null || String(userId).trim() === "") return null;
  return `${CONTACTS_CHECKED_PREFIX}${userId}`;
}

function defaultStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Safe read: false on missing id, missing storage, or any storage error. */
export function readContactsChecked(userId, storage) {
  const key = contactsCheckedKey(userId);
  if (!key) return false;
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  try {
    return store.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** Safe write: returns true only when the value was stored. */
export function markContactsChecked(userId, storage) {
  const key = contactsCheckedKey(userId);
  if (!key) return false;
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  try {
    store.setItem(key, "1");
    return true;
  } catch {
    return false;
  }
}

function pinPresent(user) {
  const lat = Number(user?.homeLat ?? user?.home_lat ?? user?.lat);
  const lng = Number(user?.homeLng ?? user?.home_lng ?? user?.lng);
  return Number.isFinite(lat) && Number.isFinite(lng);
}

/**
 * @param {object} args
 * @param {object} [args.user] signed-in user (organizationId / activeOrganizationId / home pin fields)
 * @param {string} [args.verification] "verified" | "pending" | "unknown"
 * @param {boolean} [args.contactsChecked]
 * @param {boolean} [args.hasPin] caller-computed pin state (e.g. hasHomePin(user)); computed from user when omitted
 */
export function getResidentChecklistSteps({ user, verification, contactsChecked, hasPin } = {}) {
  const joined = Boolean(user?.organizationId || user?.activeOrganizationId);
  const pinned = typeof hasPin === "boolean" ? hasPin : pinPresent(user);
  const verified = verification === "verified";
  return [
    {
      id: "joined",
      title: "Joined your neighbourhood watch",
      subtitle: joined
        ? "You're in a neighbourhood watch."
        : "Find or request the watch for your suburb.",
      complete: joined,
      target: "/profile",
    },
    {
      id: "home-pin",
      title: "Pin your home on the map",
      subtitle: "Used for My sector — tap your roof on Profile",
      complete: pinned,
      target: "/profile#home-pin",
    },
    {
      id: "verified",
      title: "Get verified (staff or 2 neighbours)",
      subtitle: verified
        ? "You're verified — thank you."
        : "Patrol still receives your SOS while pending. Ask 2 neighbours who know you to vouch.",
      complete: verified,
      target: "/resident/neighbours",
    },
    {
      id: "contacts",
      title: "Check alerts & emergency contacts",
      subtitle: contactsChecked
        ? "Checked — police, fire and other emergency numbers."
        : "Tap to check police, fire and other emergency numbers.",
      complete: Boolean(contactsChecked),
      target: "/resident/contacts",
    },
  ];
}

export function countCompleteSteps(steps) {
  if (!Array.isArray(steps)) return 0;
  return steps.filter((step) => Boolean(step?.complete)).length;
}

export function isChecklistComplete(steps) {
  return countCompleteSteps(steps) >= RESIDENT_CHECKLIST_TOTAL;
}

/**
 * The card shows only for resident (household, non-preview, non-watch-household)
 * accounts and auto-hides once every step is complete.
 */
export function shouldShowResidentChecklist({
  householdUser,
  staffPreview,
  watchHousehold,
  steps,
} = {}) {
  if (!householdUser || staffPreview || watchHousehold) return false;
  return !isChecklistComplete(steps);
}
