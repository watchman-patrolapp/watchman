import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  ACTIVITY_TILES,
  ACTIVITY_TYPES,
  buildResidentReportPayload,
  countOptionalDetails,
  gpsFailureMessage,
  resolveGpsLocationText,
  validateAttachments,
  validateResidentReport,
} from "../residentActivityReportModel.js";

const here = dirname(fileURLToPath(import.meta.url));
const pageSource = readFileSync(join(here, "..", "ResidentActivityReport.jsx"), "utf8");

const baseForm = {
  type: "Suspicious Vehicle",
  location: " 12 Main Road ",
  description: "  People looking into cars ",
  suspectDescription: "  Two adults ",
  vehicleInfo: "  White bakkie ",
  anonymousTip: false,
  legalAccepted: false,
};
const user = { id: "user-1", fullName: "Ada Resident", email: "ada@example.com" };

test("tiles keep the exact stored activity type values", () => {
  assert.deepEqual(ACTIVITY_TILES.map((t) => t.value), ACTIVITY_TYPES);
  assert.deepEqual(ACTIVITY_TYPES, [
    "Suspicious Activity",
    "Suspicious Vehicle",
    "Noise Complaint",
    "Other",
  ]);
});

test("tile grid is an accessible radiogroup of real radio inputs", () => {
  assert.match(pageSource, /role="radiogroup"/);
  assert.match(pageSource, /aria-label="Activity type"/);
  assert.match(pageSource, /type="radio"/);
  assert.match(pageSource, /min-h-\[56px\]/);
  // No stale <select> dropdown for the type anymore.
  assert.doesNotMatch(pageSource, /<select/);
});

test("GPS button is present, labelled, and has loading + inline error states", () => {
  assert.match(pageSource, /Use my GPS/);
  assert.match(pageSource, /Locating…/);
  assert.match(pageSource, /aria-busy=\{locating\}/);
  assert.match(pageSource, /role="alert"/);
  assert.match(pageSource, /fetchCurrentPosition/);
  // Default location text is clean and editable remains a plain input.
  assert.match(pageSource, /Street, address or landmark/);
});

test("gpsFailureMessage distinguishes denied / unavailable / timeout", () => {
  assert.match(gpsFailureMessage({ code: 1 }), /permission was denied/i);
  assert.match(gpsFailureMessage({ code: 2 }), /not available/i);
  assert.match(gpsFailureMessage({ code: 0 }), /not available/i);
  assert.match(gpsFailureMessage({ code: 3 }), /fix in time|signal/i);
  assert.match(gpsFailureMessage(new Error("x")), /type the street or landmark/i);
});

test("resolveGpsLocationText prefers reverse-geocoded label, falls back to coords", () => {
  assert.equal(
    resolveGpsLocationText({ latitude: -33.9, longitude: 18.4, reverseLabel: "Main Road, Sea Point" }),
    "Main Road, Sea Point",
  );
  assert.equal(
    resolveGpsLocationText({ latitude: -33.9, longitude: 18.4, reverseLabel: "—" }),
    "-33.90000, 18.40000",
  );
  assert.equal(
    resolveGpsLocationText({ latitude: -33.9, longitude: 18.4, reverseLabel: "" }),
    "-33.90000, 18.40000",
  );
});

test("collapsible optional details: collapsed by default, badge counts filled fields", () => {
  assert.match(pageSource, /aria-expanded=\{optionalOpen\}/);
  assert.match(pageSource, /Add suspect, vehicle or anonymous options/);
  assert.match(pageSource, /useState\(false\)[\s\S]*optionalOpen/);
  assert.equal(countOptionalDetails({ ...baseForm, suspectDescription: "", vehicleInfo: "" }), 0);
  assert.equal(countOptionalDetails({ ...baseForm, suspectDescription: "x", vehicleInfo: "" }), 1);
  assert.equal(countOptionalDetails({ ...baseForm, suspectDescription: "", vehicleInfo: " y " }), 1);
  assert.equal(
    countOptionalDetails({ ...baseForm, suspectDescription: "", vehicleInfo: "", anonymousTip: true }),
    1,
  );
  assert.equal(
    countOptionalDetails({ ...baseForm, suspectDescription: "x", vehicleInfo: "y", anonymousTip: true }),
    3,
  );
});

test("submit payload integrity: exact columns for a normal report", () => {
  const now = "2026-12-13T01:00:00.000Z";
  const payload = buildResidentReportPayload({ form: baseForm, user, organizationId: "org-1", now });
  assert.deepEqual(payload, {
    incident_date: now,
    submitted_at: now,
    location: "12 Main Road",
    type: "Suspicious Vehicle",
    description: "People looking into cars",
    suspect_description: "Two adults",
    vehicle_info: "White bakkie",
    submitted_by: "user-1",
    submitted_by_name: "Ada Resident",
    reporter_id: "user-1",
    organization_id: "org-1",
    status: "pending",
    title: "Suspicious Vehicle",
  });
});

test("submit payload integrity: anonymous tip adds only the two legal columns", () => {
  const now = "2026-12-13T01:00:00.000Z";
  const payload = buildResidentReportPayload({
    form: { ...baseForm, suspectDescription: " ", vehicleInfo: "", anonymousTip: true, legalAccepted: true },
    user,
    organizationId: "org-1",
    now,
  });
  assert.equal(payload.submitted_by_name, "Anonymous resident");
  assert.equal(payload.is_anonymous_tip, true);
  assert.equal(payload.legal_acknowledged_at, now);
  assert.equal(payload.suspect_description, null);
  assert.equal(payload.vehicle_info, null);
  assert.deepEqual(Object.keys(payload).sort(), [
    "description",
    "incident_date",
    "is_anonymous_tip",
    "legal_acknowledged_at",
    "location",
    "organization_id",
    "reporter_id",
    "status",
    "submitted_at",
    "submitted_by",
    "submitted_by_name",
    "suspect_description",
    "title",
    "type",
    "vehicle_info",
  ]);
});

test("validation preserves original messages and anonymous legal gate", () => {
  assert.equal(
    validateResidentReport({ form: { ...baseForm, location: " " }, user, organizationId: "org-1" }),
    "Location and description are required.",
  );
  assert.equal(
    validateResidentReport({ form: { ...baseForm, description: "" }, user, organizationId: "org-1" }),
    "Location and description are required.",
  );
  assert.equal(
    validateResidentReport({
      form: { ...baseForm, anonymousTip: true, legalAccepted: false },
      user,
      organizationId: "org-1",
    }),
    "You must accept the legal notice for anonymous tips.",
  );
  assert.equal(
    validateResidentReport({ form: baseForm, user, organizationId: "" }),
    "Select or join a neighbourhood before submitting a report.",
  );
  assert.equal(validateResidentReport({ form: baseForm, user, organizationId: "org-1" }), null);
});

test("attachment validation preserves count / type / size messages", () => {
  const img = (name, size = 10) => ({ name, type: "image/jpeg", size });
  assert.equal(validateAttachments([img("a.jpg")]), null);
  assert.equal(
    validateAttachments(Array.from({ length: 6 }, (_, i) => img(`f${i}.jpg`))),
    "Attach up to 5 files.",
  );
  assert.equal(
    validateAttachments([{ name: "notes.pdf", type: "application/pdf", size: 10 }]),
    "notes.pdf is not an image/video file.",
  );
  assert.equal(
    validateAttachments([img("big.jpg", 21 * 1024 * 1024)]),
    "big.jpg is larger than 20MB.",
  );
});

test("post-submit behaviour and legal notice copy are preserved in the page", () => {
  assert.match(pageSource, /toast\.success\("Suspicious activity report submitted\."\)/);
  assert.match(pageSource, /navigate\("\/resident\/activity"\)/);
  assert.match(pageSource, /False, misleading, or malicious reports/);
  assert.match(pageSource, /I understand and accept this legal notice\./);
  assert.match(pageSource, /incident-photos/);
  assert.match(pageSource, /resident_\$\{safePrefix\}/);
  assert.match(pageSource, /min-h-\[48px\].*w-full|w-full.*min-h-\[48px\]/s);
});
