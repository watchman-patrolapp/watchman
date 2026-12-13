/** Chat-queue item type for an SOS that could not be inserted while offline. */
export const SOS_PENDING_QUEUE_TYPE = "sos_pending";

/** Same patrol-chat audience as the live SOS broadcast. */
export const SOS_CHAT_VISIBILITY = "patrol";

export function shapeBroadcastResult(error) {
  if (!error) return { ok: true };
  const message =
    typeof error === "string"
      ? error.trim()
      : String(error.message || error.error_description || "").trim();
  return {
    ok: false,
    error: message || "Patrol chat did not get the SOS.",
  };
}

/**
 * @returns {"success" | "chat_failed" | "failed"}
 * `failed` wins when the SOS row was not recorded, even if a chat send was attempted.
 */
export function classifySosDelivery({ recorded = false, chatOk = false } = {}) {
  if (!recorded) return "failed";
  if (!chatOk) return "chat_failed";
  return "success";
}

export function initialSosSendState() {
  return {
    phase: "idle",
  };
}

/**
 * Hold confirmation lives on SosHoldButton (10 seconds). Arming here starts the send
 * immediately — there is no separate tap-to-confirm window.
 */
export function reduceSosSend(state, action) {
  const current = state || initialSosSendState();
  switch (action?.type) {
    case "arm": {
      if (current.phase === "sending") return current;
      return { phase: "sending" };
    }
    case "cancel":
      return current.phase === "sending" ? current : initialSosSendState();
    case "success":
      return { ...current, phase: "success" };
    case "chat_failed":
      return { ...current, phase: "chat_failed" };
    case "failed":
      return { ...current, phase: "failed" };
    case "offline_queued":
      return { ...current, phase: "offline_queued" };
    case "reset":
      return initialSosSendState();
    default:
      return current;
  }
}

export function isNavigatorOffline(nav) {
  const target = nav === undefined ? (typeof navigator !== "undefined" ? navigator : undefined) : nav;
  return target?.onLine === false;
}

/** True when localStorage can take a queued SOS. A thrown write means it cannot. */
export function canUseOfflineSosQueue(storage) {
  const target = storage === undefined ? globalThis.localStorage : storage;
  if (!target) return false;
  const key = "__watchman_sos_probe__";
  try {
    target.setItem(key, "1");
    target.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function buildSosChatText({ senderName, homeAddress, phone, description } = {}) {
  const name = String(senderName || "Resident").trim() || "Resident";
  const addressLine = homeAddress ? `Home: ${homeAddress}.` : "";
  const phoneLine = phone ? `Phone: ${phone}.` : "";
  const detail = String(description || "").trim();
  return `SOS — ${name} needs help now. ${addressLine} ${phoneLine} ${detail}`
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSosChatQueueItem({
  localId,
  user,
  card,
  text,
  coords,
  homeAddress,
  incidentId,
  organizationId,
  now = Date.now(),
} = {}) {
  if (!localId) {
    throw new Error("SOS chat queue item needs a localId.");
  }
  const item = {
    localId,
    ownerId: user?.id || null,
    attempts: 0,
    lastAttemptAt: null,
    sender_id: user?.id || null,
    sender_name: card?.fullName || user?.fullName || user?.email || "Resident",
    sender_avatar: card?.avatarUrl || user?.avatarUrl || null,
    text: String(text || ""),
    is_critical: true,
    is_emergency: true,
    visibility: SOS_CHAT_VISIBILITY,
    type: coords ? "location" : "text",
    incident_id: incidentId || null,
    organization_id: organizationId || user?.organizationId || null,
    queuedAt: now,
  };
  if (coords) {
    item.location_lat = coords.latitude;
    item.location_lng = coords.longitude;
    item.location_address = homeAddress || "Current GPS location";
  }
  return item;
}

export function buildPendingSosQueueItem({
  localId,
  clientId,
  user,
  organizationId,
  notes,
  triggerType,
  coords,
  now = Date.now(),
} = {}) {
  if (!localId) {
    throw new Error("Queued SOS needs a localId.");
  }
  return {
    localId,
    ownerId: user?.id || null,
    attempts: 0,
    lastAttemptAt: null,
    type: SOS_PENDING_QUEUE_TYPE,
    is_emergency: true,
    is_critical: true,
    visibility: SOS_CHAT_VISIBILITY,
    queuedAt: now,
    sos: {
      user: {
        id: user?.id || null,
        fullName: user?.fullName || "",
        email: user?.email || "",
        phone: user?.phone || "",
        address: user?.address || "",
        avatarUrl: user?.avatarUrl || null,
        organizationId: user?.organizationId || organizationId || null,
      },
      organizationId: organizationId || null,
      // Preserved across reconnect replays so resident_send_sos dedupes on
      // (resident_id, client_id) and a retry never creates a second SOS.
      clientId: clientId || localId,
      notes: String(notes || ""),
      triggerType: triggerType || "hold",
      coords: coords || null,
    },
  };
}

export function newSosLocalId(now = Date.now(), rand = Math.random()) {
  return `sos-${now}-${Math.floor(rand * 1e9).toString(16)}`;
}

/**
 * Normalise a `resident_send_sos` RPC result. Both `sent` and `already_sent`
 * (dedupe hit) mean the SOS is recorded with its patrol chat row, so both
 * classify as a successful delivery; anything else is not recorded.
 */
export function shapeSosRpcResult(data, clientId) {
  const status = typeof data?.status === "string" ? data.status : "";
  const alertId = data?.alert_id || data?.sos_id || null;
  const incidentId = data?.incident_id || null;
  const recorded = (status === "sent" || status === "already_sent") && Boolean(alertId);
  return {
    ok: recorded,
    alreadySent: status === "already_sent",
    status: status || null,
    alertId,
    incidentId,
    chatMessageId: data?.chat_message_id || null,
    chatOk: recorded && data?.chat !== false,
    clientId: clientId || data?.client_id || null,
  };
}

/** Alt text for a nearby-threat photo. Uses the risk (type) and sighting (description). */
export function threatPhotoAlt(profile) {
  const name = String(profile?.primary_name || "Person").trim() || "Person";
  const risk = String(profile?.risk_level || "").trim().toLowerCase();
  const riskLabel = risk === "critical" ? "critical threat" : "high-risk threat";
  const detail = String(profile?._threatMatch?.label || profile?.last_seen_location || "").trim();
  if (detail) return `${name}, ${riskLabel}: ${detail}`;
  return `${name}, ${riskLabel}`;
}
