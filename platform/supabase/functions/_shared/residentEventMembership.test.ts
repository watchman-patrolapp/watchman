import { assertEquals } from "jsr:@std/assert@1";
import {
  callerSecurityCompanyIds,
  canNotifyForMembership,
  isGlobalStaff,
  membershipPushCopy,
  pickAuthorizedMembership,
} from "./residentEventMembership.ts";

const COMPANY_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const COMPANY_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const RESIDENT = "resident-1";
const TYPES = {
  [COMPANY_A]: "security_company",
  [COMPANY_B]: "security_company",
};

const rowA = {
  id: "m-a",
  resident_user_id: RESIDENT,
  security_company_id: COMPANY_A,
  membership_status: "verified",
};
const rowB = {
  id: "m-b",
  resident_user_id: RESIDENT,
  security_company_id: COMPANY_B,
  membership_status: "rejected",
};
// security_admin of company A via users.organization_id + role
const actorA = {
  id: "admin-a",
  role: "security_admin",
  organization_id: COMPANY_A,
};

Deno.test("F29: security_admin is not global staff; admin/technical_support/platform are", () => {
  assertEquals(isGlobalStaff(actorA), false);
  assertEquals(isGlobalStaff({ role: "security-admin" }), false);
  assertEquals(isGlobalStaff({ role: "admin" }), true);
  assertEquals(isGlobalStaff({ role: "technical_support" }), true);
  assertEquals(
    isGlobalStaff({ role: "resident", platform_role: "platform_ops" }),
    true,
  );
  assertEquals(isGlobalStaff(null), false);
});

Deno.test("F29: callerSecurityCompanyIds mirrors my_security_company_ids", () => {
  assertEquals(callerSecurityCompanyIds(actorA, [], TYPES), [COMPANY_A]);
  // via active organization_members member_role=security_admin
  assertEquals(
    callerSecurityCompanyIds(
      { id: "x", role: "resident" },
      [{
        organization_id: COMPANY_B,
        member_role: "security_admin",
        status: "active",
      }],
      TYPES,
    ),
    [COMPANY_B],
  );
  // plain org member (not security_admin) gets nothing
  assertEquals(
    callerSecurityCompanyIds(
      { id: "x", role: "resident" },
      [{
        organization_id: COMPANY_B,
        member_role: "patroller",
        status: "active",
      }],
      TYPES,
    ),
    [],
  );
  // neighborhood (non security_company) org does not count
  assertEquals(
    callerSecurityCompanyIds(
      { id: "x", role: "security_admin", organization_id: "org-1" },
      [],
      { "org-1": "neighborhood_watch" },
    ),
    [],
  );
});

Deno.test("F29: security_admin of A cannot notify for resident not in A (403 path)", () => {
  const companies = callerSecurityCompanyIds(actorA, [], TYPES);
  assertEquals(
    canNotifyForMembership({
      callerId: "admin-a",
      actor: actorA,
      callerCompanyIds: companies,
      row: rowB,
    }),
    false,
  );
  assertEquals(
    pickAuthorizedMembership({
      callerId: "admin-a",
      actor: actorA,
      callerCompanyIds: companies,
      rows: [rowB],
    }),
    null,
  );
});

Deno.test("F29: legitimate company admin reviewing a real membership succeeds", () => {
  const companies = callerSecurityCompanyIds(actorA, [], TYPES);
  assertEquals(
    canNotifyForMembership({
      callerId: "admin-a",
      actor: actorA,
      callerCompanyIds: companies,
      row: rowA,
    }),
    true,
  );
  assertEquals(
    pickAuthorizedMembership({
      callerId: "admin-a",
      actor: actorA,
      callerCompanyIds: companies,
      rows: [rowB, rowA],
    }),
    rowA,
  );
  // membershipId pins the exact row
  assertEquals(
    pickAuthorizedMembership({
      callerId: "admin-a",
      actor: actorA,
      callerCompanyIds: companies,
      rows: [rowA, rowB],
      membershipId: "m-b",
    }),
    null,
  );
  // global staff and the resident themselves are authorized for any real row
  assertEquals(
    canNotifyForMembership({
      callerId: "root",
      actor: { role: "admin" },
      callerCompanyIds: [],
      row: rowB,
    }),
    true,
  );
  assertEquals(
    canNotifyForMembership({
      callerId: RESIDENT,
      actor: { role: "resident" },
      callerCompanyIds: [],
      row: rowB,
    }),
    true,
  );
  // an unrelated resident-like caller is not
  assertEquals(
    canNotifyForMembership({
      callerId: "stranger",
      actor: { role: "resident" },
      callerCompanyIds: [],
      row: rowB,
    }),
    false,
  );
});

Deno.test("F29: copy derives from DB row, forged body companyName/status ignored", () => {
  // Even if a caller sends companyName="Forged Co" / status="verified",
  // membershipPushCopy only sees the DB row + DB org name.
  const forgedBody = { companyName: "Forged Co", status: "verified" };
  void forgedBody;
  assertEquals(membershipPushCopy(rowA, "Acme Security"), {
    title: "Security company verified you",
    bodyText: "Acme Security confirmed you as their client.",
    status: "verified",
  });
  // DB rejected + DB name wins over any claimed verified/Acme text
  assertEquals(membershipPushCopy(rowB, "RealGuard"), {
    title: "Security membership was not confirmed",
    bodyText:
      "RealGuard rejected this client claim. You can withdraw or transfer in Profile.",
    status: "rejected",
  });
  assertEquals(
    membershipPushCopy({ membership_status: "self_reported" }, "").bodyText
      .includes("your security company"),
    true,
  );
});

