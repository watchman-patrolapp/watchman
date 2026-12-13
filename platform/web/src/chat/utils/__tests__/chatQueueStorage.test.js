import test from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_DEAD_LETTER_STORAGE_KEY,
  MAX_CHAT_QUEUE_ATTEMPTS,
  MAX_DEAD_LETTER_ITEMS,
  clearDeadLetterForUser,
  clearOwnerScopedChatStorage,
  enqueueChatQueueItem,
  isPermanentQueueError,
  isQueueItemOwnedBy,
  markSosPendingSent,
  moveToDeadLetter,
  pickNextQueueItem,
  queueItemOwnerId,
  readChatQueue,
  readDeadLetterQueue,
  readSosPendingSent,
  recordQueueFailure,
  setChatQueueOwnerId,
  writeChatQueue,
  writeDeadLetterQueue,
} from "../chatQueueStorage.js";

function installLocalStorage() {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (key) => (mem.has(key) ? mem.get(key) : null),
    setItem: (key, value) => mem.set(key, String(value)),
    removeItem: (key) => mem.delete(key),
    clear: () => mem.clear(),
    _mem: mem,
  };
  return globalThis.localStorage;
}

function reset() {
  installLocalStorage();
  setChatQueueOwnerId(null);
}

const USER_A = "user-a";
const USER_B = "user-b";

test("enqueue stamps ownerId from sender_id, explicit owner, and current user", () => {
  reset();
  assert.equal(enqueueChatQueueItem({ localId: "m1", type: "text", sender_id: USER_A }).ok, true);
  assert.equal(enqueueChatQueueItem({ localId: "m2", type: "sos_pending", sos: { user: { id: USER_A } } }).ok, true);
  assert.equal(enqueueChatQueueItem({ localId: "m3", type: "text" }, { ownerId: USER_B }).ok, true);
  setChatQueueOwnerId(USER_A);
  assert.equal(enqueueChatQueueItem({ localId: "m4", type: "text" }).ok, true);

  const queue = readChatQueue();
  const byId = Object.fromEntries(queue.map((row) => [row.localId, row]));
  assert.equal(byId.m1.ownerId, USER_A);
  assert.equal(byId.m2.ownerId, USER_A);
  assert.equal(byId.m3.ownerId, USER_B);
  assert.equal(byId.m4.ownerId, USER_A);
  for (const row of queue) {
    assert.equal(row.attempts, 0);
    assert.equal(row.lastAttemptAt, null);
  }
  // Duplicate localId does not create a second row.
  assert.equal(enqueueChatQueueItem({ localId: "m1", sender_id: USER_B }).duplicate, true);
  assert.equal(readChatQueue().length, 4);
});

test("foreign-owner item is skipped by pickNext and does not block the current user's items", () => {
  reset();
  writeChatQueue([
    // Foreign emergency item would sort first if filtering were absent.
    { localId: "foreign-1", ownerId: USER_B, sender_id: USER_B, type: "text", is_emergency: true, queuedAt: 1 },
    { localId: "mine-1", ownerId: USER_A, sender_id: USER_A, type: "text", queuedAt: 2 },
    { localId: "mine-2", ownerId: USER_A, sender_id: USER_A, type: "text", queuedAt: 3 },
  ]);
  const picked = pickNextQueueItem(readChatQueue(), USER_A, 1000);
  assert.equal(picked.localId, "mine-1");
  assert.equal(isQueueItemOwnedBy(readChatQueue()[0], USER_A), false);
  // No signed-in owner => nothing is flushable.
  assert.equal(pickNextQueueItem(readChatQueue(), null, 1000), null);
});

test("legacy item without ownerId is foreign to every signed-in user", () => {
  reset();
  writeChatQueue([
    { localId: "legacy-1", type: "text", text: "old", queuedAt: 1 },
    { localId: "mine-1", ownerId: USER_A, type: "text", queuedAt: 2 },
  ]);
  assert.equal(queueItemOwnerId(readChatQueue()[0]), null);
  assert.equal(isQueueItemOwnedBy(readChatQueue()[0], USER_A), false);
  assert.equal(isQueueItemOwnedBy(readChatQueue()[0], USER_B), false);
  assert.equal(pickNextQueueItem(readChatQueue(), USER_A, 1000).localId, "mine-1");
  assert.equal(pickNextQueueItem(readChatQueue(), USER_B, 1000), null);
});

test("emergency items for the current owner still sort first", () => {
  reset();
  writeChatQueue([
    { localId: "n1", ownerId: USER_A, type: "text", queuedAt: 1 },
    { localId: "e1", ownerId: USER_A, type: "text", is_emergency: true, queuedAt: 9 },
  ]);
  assert.equal(pickNextQueueItem(readChatQueue(), USER_A, 1000).localId, "e1");
});

test("clearOwnerScopedChatStorage removes only the signed-out user's queue, dead-letter, and SOS markers", () => {
  reset();
  writeChatQueue([
    { localId: "a1", ownerId: USER_A, type: "text" },
    { localId: "b1", ownerId: USER_B, type: "text" },
    { localId: "legacy", type: "text" },
  ]);
  writeDeadLetterQueue([
    { localId: "a-dead", ownerId: USER_A },
    { localId: "b-dead", ownerId: USER_B },
  ]);
  markSosPendingSent("sos-a", { ownerId: USER_A, chatLocalId: "c-a" });
  markSosPendingSent("sos-b", { ownerId: USER_B, chatLocalId: "c-b" });
  // Legacy marker with no owner (written before scoping).
  const raw = JSON.parse(globalThis.localStorage.getItem("sos_pending_sent_v1"));
  raw["sos-legacy"] = { at: 1, chatOk: true, chatLocalId: null };
  globalThis.localStorage.setItem("sos_pending_sent_v1", JSON.stringify(raw));

  clearOwnerScopedChatStorage(USER_A);

  assert.deepEqual(readChatQueue().map((r) => r.localId), ["b1"]);
  assert.deepEqual(readDeadLetterQueue().map((r) => r.localId), ["b-dead"]);
  // Other user's marker survives; signed-out user's and legacy markers are gone.
  setChatQueueOwnerId(USER_B);
  assert.equal(readSosPendingSent("sos-b", USER_B)?.chatLocalId, "c-b");
  assert.equal(readSosPendingSent("sos-a", USER_B), null);
  assert.equal(readSosPendingSent("sos-legacy", USER_B), null);
  setChatQueueOwnerId(null);
});

test("clearOwnerScopedChatStorage with no userId wipes all three stores safely", () => {
  reset();
  writeChatQueue([{ localId: "b1", ownerId: USER_B, type: "text" }]);
  writeDeadLetterQueue([{ localId: "b-dead", ownerId: USER_B }]);
  markSosPendingSent("sos-b", { ownerId: USER_B });

  clearOwnerScopedChatStorage(null);

  assert.deepEqual(readChatQueue(), []);
  assert.deepEqual(readDeadLetterQueue(), []);
  assert.equal(globalThis.localStorage.getItem("sos_pending_sent_v1"), null);
});

test("SOS pending-sent markers are owner-scoped on read", () => {
  reset();
  markSosPendingSent("sos-1", { ownerId: USER_A, chatLocalId: "chat-1" });
  assert.equal(readSosPendingSent("sos-1", USER_A)?.chatLocalId, "chat-1");
  assert.equal(readSosPendingSent("sos-1", USER_B), null);
  // A marker written under the registered current owner is stamped with it.
  setChatQueueOwnerId(USER_B);
  markSosPendingSent("sos-2", { chatLocalId: "chat-2" });
  assert.equal(readSosPendingSent("sos-2", USER_B)?.chatLocalId, "chat-2");
  assert.equal(readSosPendingSent("sos-2", USER_A), null);
  setChatQueueOwnerId(null);
});

test("transient failures increment attempts, set lastAttemptAt/backoff, and stay queued", () => {
  reset();
  writeChatQueue([{ localId: "m1", ownerId: USER_A, type: "text", attempts: 0 }]);
  const outcome = recordQueueFailure("m1", new Error("network down"), { now: 1000 });
  assert.equal(outcome.deadLettered, false);
  assert.equal(outcome.attempts, 1);
  const row = readChatQueue()[0];
  assert.equal(row.attempts, 1);
  assert.equal(row.lastAttemptAt, 1000);
  assert.match(row.lastError, /network down/);
  assert.ok(row.nextAttemptAt > 1000);
  // Backoff item does not block pickNext; once due it is pickable again.
  assert.equal(pickNextQueueItem(readChatQueue(), USER_A, 1000), null);
  assert.equal(pickNextQueueItem(readChatQueue(), USER_A, row.nextAttemptAt).localId, "m1");
});

test("poison item dead-letters after max attempts and subsequent items can flush", () => {
  reset();
  writeChatQueue([
    { localId: "poison", ownerId: USER_A, type: "text", attempts: MAX_CHAT_QUEUE_ATTEMPTS - 1 },
    { localId: "next", ownerId: USER_A, type: "text", attempts: 0 },
  ]);
  const outcome = recordQueueFailure("poison", new Error("network down"), { now: 5000 });
  assert.equal(outcome.deadLettered, true);
  assert.equal(outcome.attempts, MAX_CHAT_QUEUE_ATTEMPTS);
  assert.deepEqual(readChatQueue().map((r) => r.localId), ["next"]);
  const dead = readDeadLetterQueue();
  assert.equal(dead.length, 1);
  assert.equal(dead[0].localId, "poison");
  assert.equal(dead[0].ownerId, USER_A);
  assert.equal(dead[0].deadLetterReason, "max_attempts");
  assert.equal(dead[0].attempts, MAX_CHAT_QUEUE_ATTEMPTS);
  // The queue immediately advances: the next item is now pickable.
  assert.equal(pickNextQueueItem(readChatQueue(), USER_A, 5000).localId, "next");
});

test("permanent errors dead-letter immediately regardless of attempts", () => {
  reset();
  const cases = [
    { localId: "p401", error: Object.assign(new Error("jwt expired"), { status: 401 }) },
    { localId: "p403", error: Object.assign(new Error("Forbidden"), { status: 403 }) },
    { localId: "p42501", error: Object.assign(new Error("permission denied for table"), { code: "42501" }) },
    { localId: "prls", error: new Error("new row violates row-level security policy") },
    { localId: "pbad", error: Object.assign(new Error("invalid payload"), { status: 422 }) },
    { localId: "punk", error: new Error("Unknown queue type: wat") },
  ];
  for (const { localId, error } of cases) {
    assert.equal(isPermanentQueueError(error), true, localId);
    writeChatQueue([{ localId, ownerId: USER_A, type: "text", attempts: 0 }]);
    const outcome = recordQueueFailure(localId, error, { now: 7000 });
    assert.equal(outcome.deadLettered, true, localId);
    assert.equal(outcome.permanent, true, localId);
    assert.deepEqual(readChatQueue(), [], localId);
  }
  const dead = readDeadLetterQueue();
  assert.deepEqual(dead.map((r) => r.localId), cases.map((c) => c.localId));
  assert.ok(dead.every((r) => r.deadLetterReason === "permanent_error"));
  // Transient errors are not permanent.
  assert.equal(isPermanentQueueError(new Error("fetch failed")), false);
  assert.equal(isPermanentQueueError(Object.assign(new Error("boom"), { status: 500 })), false);
});

test("dead-letter storage is capped", () => {
  reset();
  for (let i = 0; i < MAX_DEAD_LETTER_ITEMS + 10; i += 1) {
    moveToDeadLetter({ localId: `d${i}`, ownerId: USER_A, attempts: MAX_CHAT_QUEUE_ATTEMPTS }, { now: i });
  }
  const dead = readDeadLetterQueue();
  assert.equal(dead.length, MAX_DEAD_LETTER_ITEMS);
  assert.equal(dead[0].localId, "d10");
  assert.equal(dead.at(-1).localId, `d${MAX_DEAD_LETTER_ITEMS + 9}`);
  assert.ok(globalThis.localStorage.getItem(CHAT_DEAD_LETTER_STORAGE_KEY));
  clearDeadLetterForUser(USER_A);
  assert.deepEqual(readDeadLetterQueue(), []);
});
