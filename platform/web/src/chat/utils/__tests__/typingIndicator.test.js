import test from "node:test";
import assert from "node:assert/strict";
import { parseTypingPayload, safeTypingDisplayName, typingChannelTopic } from "../typingIndicator.js";

const org = "11111111-1111-1111-1111-111111111111";

test("typing topic is org-scoped and absent without an org", () => {
  assert.equal(typingChannelTopic(org), `emergency-chat-typing-${org}`);
  assert.equal(typingChannelTopic(null), null);
  assert.equal(typingChannelTopic(""), null);
});

test("safe display name never falls back to a raw email", () => {
  assert.equal(safeTypingDisplayName({ fullName: "Jane Doe" }), "Jane");
  assert.equal(safeTypingDisplayName({ email: "jane@example.com" }), "Member");
  assert.equal(safeTypingDisplayName({ fullName: "jane@example.com" }), "Member");
  assert.equal(safeTypingDisplayName({}), "Member");
});

test("payload validation rejects cross-org, self, and email names", () => {
  assert.deepEqual(
    parseTypingPayload({ userId: "u2", userName: "Bob", organizationId: org, active: true }, { selfId: "u1", organizationId: org }),
    { userId: "u2", user_name: "Bob", active: true }
  );
  assert.equal(
    parseTypingPayload({ userId: "u2", userName: "Bob", organizationId: "other", active: true }, { selfId: "u1", organizationId: org }),
    null
  );
  assert.equal(
    parseTypingPayload({ userId: "u1", userName: "Me", organizationId: org, active: true }, { selfId: "u1", organizationId: org }),
    null
  );
  const parsed = parseTypingPayload(
    { userId: "u2", userName: "bob@example.com", organizationId: org, active: true },
    { selfId: "u1", organizationId: org }
  );
  assert.equal(parsed.user_name, "Someone");
});
