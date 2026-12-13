import { test } from "node:test";
import assert from "node:assert/strict";
import {
  summarizePlayIntegrityChecks,
  filterPlayIntegrityChecks,
  truncateUserId,
  deviceVerdictsLabel,
  appVersionLabel,
  formatPlayIntegrityTimestamp,
  playIntegrityWindowStart,
} from "../playIntegrityPanel.js";

const row = (over = {}) => ({
  id: "1",
  user_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  action: "session",
  mode: "log_only",
  passed: true,
  reason: "ok",
  app_verdict: "PLAY_RECOGNIZED",
  device_verdicts: ["MEETS_DEVICE_INTEGRITY"],
  account_verdict: null,
  package_name: "co.za.example.watchman",
  created_at: "2026-12-13T10:30:00.000Z",
  ...over,
});

test("summary: totals, pass rate, mode breakdown, clean readiness", () => {
  const s = summarizePlayIntegrityChecks([
    row(),
    row({ passed: true, mode: "enforce" }),
    row({ passed: true }),
  ]);
  assert.equal(s.total, 3);
  assert.equal(s.passed, 3);
  assert.equal(s.failed, 0);
  assert.equal(s.passRate, 100);
  assert.deepEqual(s.byMode, { log_only: 2, enforce: 1, other: 0 });
  assert.equal(s.readiness, "clean");
});

test("summary: failures flip readiness and pass rate rounds to 1dp", () => {
  const s = summarizePlayIntegrityChecks([
    row(),
    row({ passed: false, reason: "app_verdict_failed" }),
    row({ passed: false, mode: "enforce", reason: "device_verdict_failed" }),
  ]);
  assert.equal(s.failed, 2);
  assert.equal(s.passRate, 33.3);
  assert.equal(s.readiness, "issues");
});

test("summary: empty / non-array is no_data with null pass rate", () => {
  for (const input of [[], null, undefined]) {
    const s = summarizePlayIntegrityChecks(input);
    assert.equal(s.total, 0);
    assert.equal(s.passRate, null);
    assert.equal(s.readiness, "no_data");
  }
});

test("filter: all / passed / failed, unknown filter falls back to all", () => {
  const rows = [row(), row({ passed: false }), row({ passed: true })];
  assert.equal(filterPlayIntegrityChecks(rows, "all").length, 3);
  assert.equal(filterPlayIntegrityChecks(rows, "passed").length, 2);
  assert.equal(filterPlayIntegrityChecks(rows, "failed").length, 1);
  assert.equal(filterPlayIntegrityChecks(rows, "bogus").length, 3);
  assert.deepEqual(filterPlayIntegrityChecks(null, "passed"), []);
});

test("truncateUserId keeps it short and handles blanks", () => {
  assert.equal(truncateUserId("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), "aaaaaaaa…eeee");
  assert.equal(truncateUserId("short-id"), "short-id");
  assert.equal(truncateUserId(""), "—");
  assert.equal(truncateUserId(null), "—");
});

test("device verdicts and app version labels degrade cleanly", () => {
  assert.equal(deviceVerdictsLabel(row()), "MEETS_DEVICE_INTEGRITY");
  assert.equal(
    deviceVerdictsLabel(row({ device_verdicts: ["MEETS_DEVICE_INTEGRITY", "MEETS_BASIC_INTEGRITY"] })),
    "MEETS_DEVICE_INTEGRITY, MEETS_BASIC_INTEGRITY"
  );
  assert.equal(deviceVerdictsLabel(row({ device_verdicts: null })), "—");
  assert.equal(appVersionLabel(row()), "co.za.example.watchman");
  assert.equal(appVersionLabel(row({ version_name: "1.0.15", version_code: 17 })), "1.0.15 (17)");
  assert.equal(appVersionLabel({}), "—");
});

test("timestamps format locally and invalid input is a dash", () => {
  assert.match(formatPlayIntegrityTimestamp("2026-12-13T10:30:00.000Z"), /13 Dec 2026/);
  assert.equal(formatPlayIntegrityTimestamp("not-a-date"), "—");
  assert.equal(formatPlayIntegrityTimestamp(null), "—");
});

test("window start is 7 days before now by default", () => {
  const now = Date.parse("2026-12-13T12:00:00.000Z");
  assert.equal(playIntegrityWindowStart(now), "2026-12-06T12:00:00.000Z");
});
