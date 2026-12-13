import test from "node:test";
import assert from "node:assert/strict";
import { formatDatePattern, formatDistanceToNow } from "../dateFormat.js";

// Local-component dates keep pattern assertions timezone-independent.
const DATE = new Date(2026, 9, 31, 18, 31, 5); // 31 Oct 2026, 18:31:05 local

test("formatDatePattern: tokens used by the app", () => {
  assert.equal(formatDatePattern(DATE, "MMM dd, yyyy HH:mm"), "Oct 31, 2026 18:31");
  assert.equal(formatDatePattern(DATE, "MMM dd, yyyy"), "Oct 31, 2026");
  assert.equal(formatDatePattern(DATE, "yyyy-MM-dd HH:mm:ss"), "2026-10-31 18:31:05");
  assert.equal(formatDatePattern(DATE, "MMMM d, yyyy"), "October 31, 2026");
  assert.equal(formatDatePattern(DATE, "M/d/yy h:mm a"), "10/31/26 6:31 PM");
  assert.equal(formatDatePattern(new Date(2026, 0, 5, 0, 5, 0), "HH:mm h a"), "00:05 12 AM");
  assert.equal(formatDatePattern(new Date(2026, 0, 5, 12, 30, 0), "hh:mm a"), "12:30 PM");
});

test("formatDatePattern: quoted literals and escaped quotes", () => {
  assert.equal(formatDatePattern(DATE, "yyyy 'year' MM"), "2026 year 10");
  assert.equal(formatDatePattern(DATE, "HH 'o''clock'"), "18 o'clock");
});

test("formatDatePattern: invalid date throws", () => {
  assert.throws(() => formatDatePattern(new Date("not a date"), "yyyy"), RangeError);
  assert.throws(() => formatDatePattern(DATE, "yyyy 'unterminated"), RangeError);
});

const NOW = new Date(2026, 5, 15, 12, 0, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(NOW.getTime() - ms);

test("formatDistanceToNow: buckets match date-fns v4 phrasing", () => {
  assert.equal(formatDistanceToNow(ago(10 * SECOND), { now: NOW }), "less than a minute ago");
  assert.equal(formatDistanceToNow(ago(40 * SECOND), { now: NOW }), "1 minute ago");
  assert.equal(formatDistanceToNow(ago(5 * MINUTE), { now: NOW }), "5 minutes ago");
  assert.equal(formatDistanceToNow(ago(44 * MINUTE), { now: NOW }), "44 minutes ago");
  assert.equal(formatDistanceToNow(ago(50 * MINUTE), { now: NOW }), "about 1 hour ago");
  assert.equal(formatDistanceToNow(ago(5 * HOUR), { now: NOW }), "about 5 hours ago");
  assert.equal(formatDistanceToNow(ago(30 * HOUR), { now: NOW }), "1 day ago");
  assert.equal(formatDistanceToNow(ago(5 * DAY), { now: NOW }), "5 days ago");
  assert.equal(formatDistanceToNow(ago(40 * DAY), { now: NOW }), "about 1 month ago");
  assert.equal(formatDistanceToNow(ago(50 * DAY), { now: NOW }), "about 2 months ago");
  assert.equal(formatDistanceToNow(ago(90 * DAY), { now: NOW }), "3 months ago");
  assert.equal(formatDistanceToNow(ago(400 * DAY), { now: NOW }), "about 1 year ago");
  assert.equal(formatDistanceToNow(ago(800 * DAY), { now: NOW }), "about 2 years ago");
});

test("formatDistanceToNow: future dates and addSuffix=false", () => {
  assert.equal(formatDistanceToNow(new Date(NOW.getTime() + 5 * MINUTE), { now: NOW }), "in 5 minutes");
  assert.equal(formatDistanceToNow(ago(5 * MINUTE), { now: NOW, addSuffix: false }), "5 minutes");
  assert.throws(() => formatDistanceToNow(new Date("nope"), { now: NOW }), RangeError);
});
