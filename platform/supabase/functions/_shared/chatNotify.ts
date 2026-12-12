/**
 * Pure classification helpers for notify-chat-message (unit-testable).
 *
 * F24: a chat row is critical/SOS only when the trusted DB column
 * `is_critical` is exactly boolean true. Client-controlled message text
 * (e.g. a resident message starting with "SOS") must never escalate.
 * Real SOS rows are created by post_sos_chat_message() (Batch 8), which
 * writes is_critical=true with visibility='patrol' tied to an active
 * sos_alerts row, so genuine SOS pushes are unaffected.
 */
export function isCriticalChatRecord(record: unknown): boolean {
  if (!record || typeof record !== "object") return false;
  return (record as Record<string, unknown>).is_critical === true;
}
