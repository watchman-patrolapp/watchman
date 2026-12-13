export const CHAT_QUEUE_STORAGE_KEY = "chat_message_queue";
export const CHAT_QUEUE_CHANGED_EVENT = "watchman:chat-queue-changed";
export const CHAT_DEAD_LETTER_STORAGE_KEY = "chat_message_dead_letter";
export const MAX_CHAT_QUEUE_ATTEMPTS = 5;
export const MAX_DEAD_LETTER_ITEMS = 50;

export const SOS_PENDING_SENT_KEY = "sos_pending_sent_v1";
export const SOS_PENDING_SENT_STORAGE_KEY = SOS_PENDING_SENT_KEY;

const QUEUE_BACKOFF_BASE_MS = 8000;
const QUEUE_BACKOFF_MAX_MS = 120000;

let kick = null;
let currentOwnerId = null;

/** Runner registers this so a new item is tried without waiting for the interval. */
export function setChatQueueKick(fn) {
  kick = typeof fn === "function" ? fn : null;
}

/**
 * The signed-in user who owns items this session may flush. Set by
 * AuthProvider on sign-in and cleared on sign-out. Null = nobody, so
 * nothing flushes (safe default after an account switch).
 */
export function setChatQueueOwnerId(userId) {
  currentOwnerId = userId ? String(userId) : null;
}

export function getChatQueueOwnerId() {
  return currentOwnerId;
}

function normalizeOwnerId(value) {
  if (value === undefined || value === null || value === "") return null;
  return String(value);
}

/** Owner stamped on an item, falling back to sender fields for older shapes. */
export function queueItemOwnerId(item) {
  if (!item || typeof item !== "object") return null;
  return normalizeOwnerId(item.ownerId ?? item.sender_id ?? item.sos?.user?.id ?? null);
}

/**
 * True only when the item carries an owner matching `ownerId`.
 * Legacy items without any owner are foreign to everyone: they must never
 * be flushed under a newly signed-in account.
 */
export function isQueueItemOwnedBy(item, ownerId) {
  const expected = normalizeOwnerId(ownerId ?? currentOwnerId);
  if (!expected) return false;
  const owner = queueItemOwnerId(item);
  return owner !== null && owner === expected;
}

export function readChatQueue() {
  if (typeof localStorage === "undefined") return [];
  try {
    const stored = localStorage.getItem(CHAT_QUEUE_STORAGE_KEY);
    const parsed = stored ? JSON.parse(stored) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeChatQueue(queue) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(CHAT_QUEUE_STORAGE_KEY, JSON.stringify(queue));
  } catch (error) {
    console.warn("[chat] queue persist failed", error);
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CHAT_QUEUE_CHANGED_EVENT));
  }
}

export function enqueueChatQueueItem(message, options = {}) {
  if (!message?.localId) return { ok: false, error: "missing localId" };
  const queue = readChatQueue();
  if (queue.some((row) => row.localId === message.localId)) {
    return { ok: true, duplicate: true };
  }
  const ownerId =
    normalizeOwnerId(options.ownerId) ||
    queueItemOwnerId(message) ||
    normalizeOwnerId(currentOwnerId);
  const next = [
    ...queue,
    {
      ...message,
      ownerId,
      attempts: Number.isFinite(message.attempts) ? message.attempts : 0,
      lastAttemptAt: message.lastAttemptAt ?? null,
      queuedAt: message.queuedAt || Date.now(),
    },
  ];
  writeChatQueue(next);
  const stored = readChatQueue();
  if (!stored.some((row) => row.localId === message.localId)) {
    return { ok: false, error: "Could not save the SOS for retry." };
  }
  kick?.();
  return { ok: true };
}

export function removeChatQueueItem(localId) {
  if (!localId) return;
  writeChatQueue(readChatQueue().filter((row) => row.localId !== localId));
}

/**
 * Next flushable item for `ownerId`: owned items only, emergency first,
 * then oldest. Items waiting out a retry backoff are skipped (not blocking)
 * so a failing item cannot head-of-line block later messages.
 */
export function pickNextQueueItem(queue, ownerId, now = Date.now()) {
  const expected = normalizeOwnerId(ownerId ?? currentOwnerId);
  if (!expected || !Array.isArray(queue)) return null;
  const eligible = queue.filter((row) => {
    if (!row?.localId || !isQueueItemOwnedBy(row, expected)) return false;
    if ((row.attempts || 0) >= MAX_CHAT_QUEUE_ATTEMPTS) return false;
    return !row.nextAttemptAt || row.nextAttemptAt <= now;
  });
  eligible.sort((a, b) => {
    if (a.is_emergency && !b.is_emergency) return -1;
    if (!a.is_emergency && b.is_emergency) return 1;
    return (a.queuedAt || 0) - (b.queuedAt || 0);
  });
  return eligible[0] || null;
}

export function queueBackoffMs(attempts) {
  const exponent = Math.max(0, (attempts || 1) - 1);
  return Math.min(QUEUE_BACKOFF_BASE_MS * 2 ** exponent, QUEUE_BACKOFF_MAX_MS);
}

function errorStatus(error) {
  const candidates = [error, error?.cause, error?.error];
  for (const candidate of candidates) {
    const status = candidate?.status ?? candidate?.statusCode ?? candidate?.httpStatus;
    if (status !== undefined && status !== null && status !== "") return Number(status) || null;
    const code = candidate?.code;
    // Numeric-string HTTP statuses arrive as `code` from some clients.
    if (typeof code === "string" && /^\d{3}$/.test(code)) return Number(code);
  }
  return null;
}

function errorText(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  const parts = [error.message, error.code, error.details, error.hint, error.error_description];
  const nested = error.cause || error.error;
  if (nested && nested !== error) parts.push(errorText(nested));
  return parts.filter(Boolean).join(" ");
}

/**
 * Permanent failures (auth/RLS, invalid payload, unknown queue type) will
 * never succeed on retry under this account, so they dead-letter at once
 * instead of looping every retry interval forever.
 */
export function isPermanentQueueError(error) {
  if (!error) return false;
  if (error.permanent === true || error.retryable === false) return true;
  const status = errorStatus(error);
  if (status === 401 || status === 403 || status === 400 || status === 422) return true;
  const text = `${errorText(error)}`.toLowerCase();
  if (!text) return false;
  return (
    text.includes("42501") ||
    /row[-\s]+level security/.test(text) ||
    text.includes("permission denied") ||
    text.includes("unauthorized") ||
    text.includes("forbidden") ||
    text.includes("invalid payload") ||
    text.includes("unknown queue type") ||
    text.includes("queued image data missing") ||
    text.includes("queued voice data missing") ||
    text.includes("no image file for queued message") ||
    text.includes("no voice blob for queued message")
  );
}

export function serializeQueueError(error) {
  if (!error) return "Unknown error";
  if (typeof error === "string") return error.slice(0, 500);
  const status = errorStatus(error);
  const code = error.code ?? error.cause?.code ?? null;
  const message = String(error.message || error.error_description || errorText(error) || "Unknown error");
  return (status ? `[${status}] ` : "") + (code && String(code) !== String(status) ? `[${code}] ` : "") + message.slice(0, 500);
}

export function readDeadLetterQueue() {
  if (typeof localStorage === "undefined") return [];
  try {
    const stored = localStorage.getItem(CHAT_DEAD_LETTER_STORAGE_KEY);
    const parsed = stored ? JSON.parse(stored) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeDeadLetterQueue(queue) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      CHAT_DEAD_LETTER_STORAGE_KEY,
      JSON.stringify((Array.isArray(queue) ? queue : []).slice(-MAX_DEAD_LETTER_ITEMS)),
    );
  } catch (error) {
    console.warn("[chat] dead-letter persist failed", error);
  }
}

/** Move an item out of the live queue into capped dead-letter storage. */
export function moveToDeadLetter(item, { reason = "max_attempts", error = null, now = Date.now() } = {}) {
  if (!item?.localId) return null;
  const entry = {
    ...item,
    ownerId: queueItemOwnerId(item),
    deadLetteredAt: now,
    deadLetterReason: reason,
    lastError: item.lastError || serializeQueueError(error),
  };
  writeDeadLetterQueue([...readDeadLetterQueue(), entry]);
  return entry;
}

/**
 * Record one failed flush attempt. At the attempt cap, or immediately on a
 * permanent error, the item dead-letters and leaves the live queue so the
 * next item can flush. Otherwise it stays queued with a backoff timestamp.
 */
export function recordQueueFailure(localId, error, { now = Date.now() } = {}) {
  const queue = readChatQueue();
  const item = queue.find((row) => row.localId === localId);
  if (!item) return { ok: false, missing: true };
  const attempts = (Number.isFinite(item.attempts) ? item.attempts : 0) + 1;
  const permanent = isPermanentQueueError(error);
  const updated = {
    ...item,
    ownerId: queueItemOwnerId(item),
    attempts,
    lastAttemptAt: now,
    lastError: serializeQueueError(error),
  };
  if (permanent || attempts >= MAX_CHAT_QUEUE_ATTEMPTS) {
    moveToDeadLetter(updated, {
      reason: permanent ? "permanent_error" : "max_attempts",
      error,
      now,
    });
    writeChatQueue(queue.filter((row) => row.localId !== localId));
    return { ok: false, deadLettered: true, permanent, attempts, item: updated };
  }
  updated.nextAttemptAt = now + queueBackoffMs(attempts);
  writeChatQueue(queue.map((row) => (row.localId === localId ? updated : row)));
  return { ok: false, deadLettered: false, permanent, attempts, nextAttemptAt: updated.nextAttemptAt, item: updated };
}

function readSentMap() {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(SOS_PENDING_SENT_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSentMap(map) {
  try {
    localStorage.setItem(SOS_PENDING_SENT_KEY, JSON.stringify(map));
  } catch {
    /* the queue row is the source of retry; the marker only blocks a duplicate send */
  }
}

export function markSosPendingSent(localId, detail = {}) {
  if (!localId || typeof localStorage === "undefined") return;
  const map = readSentMap();
  map[localId] = {
    at: Date.now(),
    chatOk: detail.chatOk !== false,
    chatLocalId: detail.chatLocalId || null,
    ownerId: normalizeOwnerId(detail.ownerId ?? detail.userId) || normalizeOwnerId(currentOwnerId),
  };
  const entries = Object.entries(map).slice(-40);
  writeSentMap(Object.fromEntries(entries));
}

export function readSosPendingSent(localId, ownerId) {
  if (!localId) return null;
  const entry = readSentMap()[localId] || null;
  if (!entry) return null;
  const expected = normalizeOwnerId(ownerId ?? currentOwnerId);
  if (expected && normalizeOwnerId(entry.ownerId) !== expected) return null;
  return entry;
}

/**
 * Sign-out cleanup for the chat/SOS stores.
 * With a userId: drop only that user's entries (plus legacy unattributable
 * entries, which no account may flush), preserving any other user's items
 * left behind by an account switch without prior cleanup.
 * Without a userId (full wipe): clear everything, since ownership cannot
 * be distinguished and retaining another session's queue would leak it.
 */
export function clearChatQueueForUser(userId) {
  const owner = normalizeOwnerId(userId);
  if (!owner) {
    writeChatQueue([]);
    return;
  }
  writeChatQueue(
    readChatQueue().filter((row) => {
      const rowOwner = queueItemOwnerId(row);
      return rowOwner !== null && rowOwner !== owner;
    }),
  );
}

export function clearDeadLetterForUser(userId) {
  const owner = normalizeOwnerId(userId);
  if (!owner) {
    writeDeadLetterQueue([]);
    return;
  }
  writeDeadLetterQueue(
    readDeadLetterQueue().filter((row) => {
      const rowOwner = queueItemOwnerId(row);
      return rowOwner !== null && rowOwner !== owner;
    }),
  );
}

export function clearSosPendingSentForUser(userId) {
  if (typeof localStorage === "undefined") return;
  const owner = normalizeOwnerId(userId);
  if (!owner) {
    try {
      localStorage.removeItem(SOS_PENDING_SENT_KEY);
    } catch {
      /* ignore */
    }
    return;
  }
  const kept = Object.entries(readSentMap()).filter(([, entry]) => {
    const rowOwner = normalizeOwnerId(entry?.ownerId);
    return rowOwner !== null && rowOwner !== owner;
  });
  writeSentMap(Object.fromEntries(kept));
}

/** All owner-scoped chat/SOS stores for a sign-out. See clearChatQueueForUser. */
export function clearOwnerScopedChatStorage(userId) {
  clearChatQueueForUser(userId);
  clearDeadLetterForUser(userId);
  clearSosPendingSentForUser(userId);
}
