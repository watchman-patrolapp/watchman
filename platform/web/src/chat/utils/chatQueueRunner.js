import { APP_CONFIG } from "./constants";
import { flushChatQueueItem } from "../services/chatQueueFlush";
import { SOS_PENDING_QUEUE_TYPE } from "../../utils/sosDelivery";
import {
  MAX_CHAT_QUEUE_ATTEMPTS,
  getChatQueueOwnerId,
  isQueueItemOwnedBy,
  markSosPendingSent,
  moveToDeadLetter,
  pickNextQueueItem,
  readChatQueue,
  readSosPendingSent,
  recordQueueFailure,
  removeChatQueueItem,
  setChatQueueKick,
  setChatQueueOwnerId,
} from "./chatQueueStorage";

let started = false;
let flushing = false;
let onlineOverride = null;

export { pickNextQueueItem };

export function setChatQueueOnline(isOnline) {
  onlineOverride = typeof isOnline === "boolean" ? isOnline : null;
}

/** Tell the runner who is signed in; foreign/legacy items are never flushed. */
export function setChatQueueRunnerOwner(userId) {
  setChatQueueOwnerId(userId || null);
}

function resolveOwnerId(options = {}) {
  if (options && Object.prototype.hasOwnProperty.call(options, "ownerId")) {
    return options.ownerId ? String(options.ownerId) : null;
  }
  return getChatQueueOwnerId();
}

function canFlush() {
  if (onlineOverride === false) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  return true;
}

async function flushSosPending(item, ownerId) {
  if (readSosPendingSent(item.localId, ownerId)) {
    return { ok: true, duplicate: true };
  }
  const { triggerResidentSos } = await import("../../utils/residentSos");
  try {
    // Preserve the gesture's client_id across replays so resident_send_sos
    // dedupes instead of creating a second SOS (legacy items fall back to
    // their queue localId, which was the id generated for that gesture).
    const result = await triggerResidentSos({
      ...(item.sos || {}),
      clientId: item.sos?.clientId || item.localId,
    });
    const chatOk = result?.chat?.ok !== false;
    markSosPendingSent(item.localId, {
      chatOk,
      chatLocalId: result?.chat?.localId || null,
      ownerId,
    });
    return { ok: true, chatOk, chatLocalId: result?.chat?.localId || null };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function flushQueuedChatItem(itemOrId, options = {}) {
  const localId = typeof itemOrId === "string" ? itemOrId : itemOrId?.localId;
  if (!localId) return { ok: false, error: new Error("missing localId") };
  if (flushing) return { ok: false, skipped: true };
  const ownerId = resolveOwnerId(options);
  const item = readChatQueue().find((row) => row.localId === localId);
  if (!item) return { ok: true, missing: true };
  if (!isQueueItemOwnedBy(item, ownerId)) {
    return { ok: false, skippedForeign: true, foreign: true };
  }
  if ((item.attempts || 0) >= MAX_CHAT_QUEUE_ATTEMPTS) {
    moveToDeadLetter(item, { reason: "max_attempts" });
    removeChatQueueItem(item.localId);
    queueMicrotask(() => {
      void flushNextQueuedChatItem({ ownerId });
    });
    return { ok: false, deadLettered: true, attempts: item.attempts || 0 };
  }

  flushing = true;
  let result = { ok: false };
  try {
    if (item.type === SOS_PENDING_QUEUE_TYPE) {
      result = await flushSosPending(item, ownerId);
    } else {
      result = await flushChatQueueItem(item, ownerId);
    }
    if (result.ok) {
      removeChatQueueItem(item.localId);
    } else {
      const outcome = recordQueueFailure(item.localId, result.error, {});
      result = {
        ...result,
        attempts: outcome.attempts,
        deadLettered: outcome.deadLettered === true,
        permanent: outcome.permanent === true,
      };
    }
  } catch (error) {
    const outcome = recordQueueFailure(item.localId, error, {});
    result = {
      ok: false,
      error,
      attempts: outcome.attempts,
      deadLettered: outcome.deadLettered === true,
      permanent: outcome.permanent === true,
    };
  } finally {
    flushing = false;
  }

  if (result.ok || result.deadLettered) {
    queueMicrotask(() => {
      void flushNextQueuedChatItem({ ownerId });
    });
  }
  return result;
}

export async function flushNextQueuedChatItem(options = {}) {
  if (!canFlush()) return { ok: false, offline: true };
  if (flushing) return { ok: false, skipped: true };
  const ownerId = resolveOwnerId(options);
  const item = pickNextQueueItem(readChatQueue(), ownerId);
  if (!item) return { ok: true, empty: true };
  return flushQueuedChatItem(item, { ownerId });
}

export async function retryQueuedItem(localId, options = {}) {
  const item = readChatQueue().find((row) => row.localId === localId);
  if (!item) return { ok: true, missing: true };
  let result = await flushQueuedChatItem(item, options);
  if (result.skipped) {
    await new Promise((resolve) => {
      setTimeout(resolve, 400);
    });
    const again = readChatQueue().find((row) => row.localId === localId);
    if (!again) return { ok: true, missing: true };
    result = await flushQueuedChatItem(again, options);
  }
  return result;
}

export function installChatQueueRunner() {
  if (started || typeof window === "undefined") return;
  started = true;
  const tick = () => {
    void flushNextQueuedChatItem();
  };
  setChatQueueKick(tick);
  window.addEventListener("online", tick);
  window.setInterval(tick, APP_CONFIG.OFFLINE_RETRY_INTERVAL_MS);
}
