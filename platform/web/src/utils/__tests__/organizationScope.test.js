import test from "node:test";
import assert from "node:assert/strict";
import {
  belongsToActiveOrganization,
  getWorkingOrganizationIncludeUnscoped,
  scopeToOrganization,
  scopeToOrganizationForGlobalStaff,
  setWorkingOrganization,
  shouldIncludeUnscopedProfiles,
} from "../organizationScopeCore.js";

test("legacy unscoped rows are no longer treated as the first watch", () => {
  assert.equal(shouldIncludeUnscopedProfiles({ name: "Theescombe Neighbourhood Watch" }), false);
  assert.equal(shouldIncludeUnscopedProfiles({ name: "Gardens Watch" }), false);
  assert.equal(getWorkingOrganizationIncludeUnscoped(), false);
  setWorkingOrganization({ id: "org-1", name: "Theescombe Neighbourhood Watch" });
  assert.equal(getWorkingOrganizationIncludeUnscoped(), false);
});

test("scope and membership use the organisation id only", () => {
  const org = "0a000000-0000-0000-0000-000000000001";
  const calls = [];
  const query = {
    eq(column, value) {
      calls.push(["eq", column, value]);
      return query;
    },
    or(expr) {
      calls.push(["or", expr]);
      return query;
    },
  };
  scopeToOrganization(query, org, true);
  assert.deepEqual(calls, [["eq", "organization_id", org]], "includeUnscoped is ignored");
  assert.equal(belongsToActiveOrganization({ organization_id: org }, org, true), true);
  assert.equal(belongsToActiveOrganization({ organization_id: null }, org, true), false);
  assert.equal(belongsToActiveOrganization({ organization_id: "other" }, org, true), false);
});

test("global-staff patrol scope: unscoped only when global staff and no org selected", () => {
  const org = "0a000000-0000-0000-0000-000000000001";
  const zeroUuid = "00000000-0000-0000-0000-000000000000";
  const track = () => {
    const calls = [];
    const query = {
      eq(column, value) {
        calls.push(["eq", column, value]);
        return query;
      },
    };
    return { calls, query };
  };

  let { calls, query } = track();
  scopeToOrganizationForGlobalStaff(query, null, true);
  assert.deepEqual(calls, [], "global staff with no org selected sees all orgs");

  ({ calls, query } = track());
  scopeToOrganizationForGlobalStaff(query, org, true);
  assert.deepEqual(calls, [["eq", "organization_id", org]], "selected org scopes exactly");

  ({ calls, query } = track());
  scopeToOrganizationForGlobalStaff(query, null, false);
  assert.deepEqual(calls, [["eq", "organization_id", zeroUuid]], "non-global roles keep the zero-UUID guard");

  ({ calls, query } = track());
  scopeToOrganizationForGlobalStaff(query, org, false);
  assert.deepEqual(calls, [["eq", "organization_id", org]], "non-global roles scope to their org");
});
