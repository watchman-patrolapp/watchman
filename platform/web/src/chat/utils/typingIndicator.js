export function typingChannelTopic(organizationId) {
  const orgId = String(organizationId || "").trim();
  return orgId ? `emergency-chat-typing-${orgId}` : null;
}

export function safeTypingDisplayName(user) {
  const raw = String(user?.fullName || user?.name || "").trim();
  if (!raw || raw.includes("@")) return "Member";
  const first = raw.split(/\s+/)[0].replace(/[^\p{L}\p{N} '-]/gu, "").trim();
  return first ? first.slice(0, 40) : "Member";
}

export function parseTypingPayload(payload, { selfId, organizationId } = {}) {
  if (!organizationId || !payload || typeof payload !== "object") return null;
  if (String(payload.organizationId || "") !== String(organizationId)) return null;
  const userId = payload.userId;
  if (typeof userId !== "string" || !userId || userId === selfId) return null;
  const rawName = typeof payload.userName === "string" ? payload.userName.trim() : "";
  const userName = !rawName || rawName.includes("@") ? "Someone" : rawName.slice(0, 80);
  return { userId, user_name: userName, active: payload.active === true };
}
