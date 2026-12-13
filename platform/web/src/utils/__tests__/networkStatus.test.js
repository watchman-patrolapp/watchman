import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isReconnectTransition,
  offlineBannerModel,
  queuedCountLabel,
  totalQueuedCount,
} from "../networkStatus.js";

test("banner is invisible during a normal online session", () => {
  assert.equal(offlineBannerModel({ isOnline: true }), null);
  assert.equal(offlineBannerModel({ isOnline: true, queuedCount: 3 }), null);
  assert.equal(offlineBannerModel({}), null);
});

test("offline copy mentions cached data and stays polite without a queue", () => {
  assert.deepEqual(offlineBannerModel({ isOnline: false }), {
    variant: "offline",
    text: "You're offline — showing cached data",
  });
});

test("offline copy includes the queued item count with correct pluralisation", () => {
  assert.equal(
    offlineBannerModel({ isOnline: false, queuedCount: 1 }).text,
    "You're offline — showing cached data · 1 item queued"
  );
  assert.equal(
    offlineBannerModel({ isOnline: false, queuedCount: 4 }).text,
    "You're offline — showing cached data · 4 items queued"
  );
});

test("reconnected flash shows only when justReconnected, offline takes precedence", () => {
  assert.deepEqual(offlineBannerModel({ isOnline: true, justReconnected: true }), {
    variant: "reconnected",
    text: "Back online",
  });
  assert.equal(
    offlineBannerModel({ isOnline: true, justReconnected: true, queuedCount: 2 }).text,
    "Back online · 2 items queued"
  );
  assert.equal(
    offlineBannerModel({ isOnline: false, justReconnected: true }).variant,
    "offline"
  );
});

test("queuedCountLabel handles zero, negative and fractional input", () => {
  assert.equal(queuedCountLabel(0), "");
  assert.equal(queuedCountLabel(-2), "");
  assert.equal(queuedCountLabel("nope"), "");
  assert.equal(queuedCountLabel(1), "1 item queued");
  assert.equal(queuedCountLabel(2.9), "2 items queued");
});

test("totalQueuedCount sums chat and equipment queues defensively", () => {
  assert.equal(totalQueuedCount(2, 3), 5);
  assert.equal(totalQueuedCount(undefined, null), 0);
  assert.equal(totalQueuedCount(-1, 2), 2);
});

test("isReconnectTransition only fires on an observed offline to online flip", () => {
  assert.equal(isReconnectTransition(false, true), true);
  assert.equal(isReconnectTransition(true, true), false);
  assert.equal(isReconnectTransition(true, false), false);
  assert.equal(isReconnectTransition(undefined, true), false);
});
