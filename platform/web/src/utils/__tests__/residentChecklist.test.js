import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTACTS_CHECKED_PREFIX,
  RESIDENT_CHECKLIST_TOTAL,
  contactsCheckedKey,
  countCompleteSteps,
  getResidentChecklistSteps,
  isChecklistComplete,
  markContactsChecked,
  readContactsChecked,
  shouldShowResidentChecklist,
} from "../residentChecklist.js";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
}

const doneUser = {
  organizationId: "org-1",
  homeLat: -26.1,
  homeLng: 28.05,
};

test("steps reflect joined, pin, verification and contacts state", () => {
  const steps = getResidentChecklistSteps({
    user: {},
    verification: "pending",
    contactsChecked: false,
  });
  assert.equal(steps.length, RESIDENT_CHECKLIST_TOTAL);
  assert.deepEqual(steps.map((s) => s.id), ["joined", "home-pin", "verified", "contacts"]);
  assert.deepEqual(steps.map((s) => s.complete), [false, false, false, false]);
  assert.equal(countCompleteSteps(steps), 0);
  assert.equal(isChecklistComplete(steps), false);

  const done = getResidentChecklistSteps({
    user: doneUser,
    verification: "verified",
    contactsChecked: true,
  });
  assert.deepEqual(done.map((s) => s.complete), [true, true, true, true]);
  assert.equal(countCompleteSteps(done), 4);
  assert.equal(isChecklistComplete(done), true);
});

test("joined accepts activeOrganizationId and pin accepts snake_case fields", () => {
  const steps = getResidentChecklistSteps({
    user: { activeOrganizationId: "org-9", home_lat: -26.1, home_lng: 28.05 },
    verification: "pending",
    contactsChecked: false,
  });
  assert.equal(steps[0].complete, true);
  assert.equal(steps[1].complete, true);
  assert.equal(countCompleteSteps(steps), 2);
});

test("explicit hasPin overrides pin fields on the user", () => {
  const steps = getResidentChecklistSteps({
    user: { organizationId: "org-1" },
    verification: "pending",
    contactsChecked: false,
    hasPin: true,
  });
  assert.equal(steps[1].complete, true);
});

test("pending verification step carries the calm SOS reassurance copy", () => {
  const steps = getResidentChecklistSteps({
    user: {},
    verification: "pending",
    contactsChecked: false,
  });
  assert.match(steps[2].subtitle, /Patrol still receives your SOS while pending/);
  assert.match(steps[2].subtitle, /2 neighbours who know you to vouch/);
  assert.match(steps[1].subtitle, /Used for My sector — tap your roof on Profile/);
  assert.equal(steps[3].target, "/resident/contacts");
  assert.equal(steps[1].target, "/profile#home-pin");
});

test("card auto-hides when all 4 steps are complete", () => {
  const done = getResidentChecklistSteps({
    user: doneUser,
    verification: "verified",
    contactsChecked: true,
  });
  assert.equal(
    shouldShowResidentChecklist({ householdUser: true, staffPreview: false, watchHousehold: false, steps: done }),
    false,
  );
  const almost = getResidentChecklistSteps({
    user: doneUser,
    verification: "verified",
    contactsChecked: false,
  });
  assert.equal(countCompleteSteps(almost), 3);
  assert.equal(
    shouldShowResidentChecklist({ householdUser: true, staffPreview: false, watchHousehold: false, steps: almost }),
    true,
  );
});

test("card only shows for resident audience (not staff preview or watch household)", () => {
  const steps = getResidentChecklistSteps({ user: {}, verification: "pending", contactsChecked: false });
  assert.equal(shouldShowResidentChecklist({ householdUser: false, staffPreview: false, watchHousehold: false, steps }), false);
  assert.equal(shouldShowResidentChecklist({ householdUser: true, staffPreview: true, watchHousehold: false, steps }), false);
  assert.equal(shouldShowResidentChecklist({ householdUser: true, staffPreview: false, watchHousehold: true, steps }), false);
  assert.equal(shouldShowResidentChecklist({ householdUser: true, staffPreview: false, watchHousehold: false, steps }), true);
});

test("contacts storage is keyed by user id and round-trips safely", () => {
  const storage = memoryStorage();
  assert.equal(contactsCheckedKey("u1"), `${CONTACTS_CHECKED_PREFIX}u1`);
  assert.equal(readContactsChecked("u1", storage), false);
  assert.equal(markContactsChecked("u1", storage), true);
  assert.equal(readContactsChecked("u1", storage), true);
  assert.equal(readContactsChecked("someone-else", storage), false);
});

test("contacts storage fails safe when storage throws or id is missing", () => {
  const throwing = {
    getItem() { throw new Error("denied"); },
    setItem() { throw new Error("denied"); },
  };
  assert.equal(readContactsChecked("u1", throwing), false);
  assert.equal(markContactsChecked("u1", throwing), false);
  assert.equal(readContactsChecked("", memoryStorage()), false);
  assert.equal(readContactsChecked(null, memoryStorage()), false);
  assert.equal(markContactsChecked(undefined, memoryStorage()), false);
  assert.equal(readContactsChecked("u1", null), false);
  assert.equal(markContactsChecked("u1", null), false);
});
