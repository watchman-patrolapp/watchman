/**
 * Pure authorization + copy helpers for the `membership` branch of
 * notify-resident-event (unit-testable, no I/O).
 *
 * F29 model, mirroring review_security_membership() / my_security_company_ids():
 * - Global staff: users.role in ('admin','technical_support')
 *   (is_global_app_staff) or users.platform_role in
 *   ('platform_owner','platform_ops','platform_support') (is_platform_staff).
 *   `security_admin` is NOT global staff.
 * - A security-company admin may act only for rows whose
 *   security_company_id is one of their own security companies:
 *   users.organization_id (with users.role='security_admin') or an active
 *   organization_members row with member_role='security_admin', where the
 *   organization is type='security_company'.
 * - The resident themselves may trigger a push about their own row.
 * Push copy is derived from the authoritative DB row (membership_status +
 * organizations.name), never from request-body strings.
 */

export type MembershipRow = {
  id?: unknown;
  resident_user_id?: unknown;
  security_company_id?: unknown;
  membership_status?: unknown;
};

export type ActorRow = {
  id?: unknown;
  role?: unknown;
  platform_role?: unknown;
  organization_id?: unknown;
};

export type OrgMemberRow = {
  organization_id?: unknown;
  member_role?: unknown;
  status?: unknown;
};

export function normalizeRole(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/-/g, "_");
}

const PLATFORM_ROLES = new Set([
  "platform_owner",
  "platform_ops",
  "platform_support",
]);
const GLOBAL_ROLES = new Set(["admin", "technical_support"]);

export function isGlobalStaff(actor: ActorRow | null | undefined): boolean {
  if (!actor) return false;
  if (GLOBAL_ROLES.has(normalizeRole(actor.role))) return true;
  return PLATFORM_ROLES.has(normalizeRole(actor.platform_role));
}

/**
 * Security-company ids the caller administers, mirroring
 * my_security_company_ids(). `orgTypeById` maps organization id -> type;
 * only type='security_company' organizations count.
 */
export function callerSecurityCompanyIds(
  actor: ActorRow | null | undefined,
  orgMembers: OrgMemberRow[] | null | undefined,
  orgTypeById: Readonly<Record<string, string>>,
): string[] {
  const ids = new Set<string>();
  const isSecurityCompany = (id: string) =>
    normalizeRole(orgTypeById[id]) === "security_company";
  if (actor) {
    const orgId = String(actor.organization_id ?? "").trim();
    if (
      orgId && normalizeRole(actor.role) === "security_admin" &&
      isSecurityCompany(orgId)
    ) {
      ids.add(orgId);
    }
  }
  for (const m of orgMembers ?? []) {
    const orgId = String(m.organization_id ?? "").trim();
    if (!orgId || !isSecurityCompany(orgId)) continue;
    if (m.status != null && normalizeRole(m.status) !== "active") continue;
    if (normalizeRole(m.member_role) === "security_admin") ids.add(orgId);
  }
  return [...ids];
}

export function canNotifyForMembership(args: {
  callerId: string;
  actor: ActorRow | null | undefined;
  callerCompanyIds: readonly string[] | null | undefined;
  row: MembershipRow;
}): boolean {
  const { callerId, actor, row } = args;
  if (isGlobalStaff(actor)) return true;
  const residentId = String(row.resident_user_id ?? "").trim();
  if (residentId && callerId === residentId) return true;
  const companyId = String(row.security_company_id ?? "").trim();
  return !!companyId && (args.callerCompanyIds ?? []).includes(companyId);
}

/**
 * Pick the authoritative membership row the caller may notify about.
 * `membershipId` pins an exact row when supplied; otherwise the most
 * recent authorized row wins (rows are expected newest-first). Returns
 * null when no row is authorized (caller must 403).
 */
export function pickAuthorizedMembership(args: {
  callerId: string;
  actor: ActorRow | null | undefined;
  callerCompanyIds: readonly string[] | null | undefined;
  rows: MembershipRow[] | null | undefined;
  membershipId?: string;
  companyId?: string;
}): MembershipRow | null {
  const { membershipId, companyId } = args;
  for (const row of args.rows ?? []) {
    if (membershipId && String(row.id ?? "").trim() !== membershipId) continue;
    if (
      companyId && String(row.security_company_id ?? "").trim() !== companyId
    ) continue;
    if (canNotifyForMembership({ ...args, row })) return row;
  }
  return null;
}

export function membershipPushCopy(row: MembershipRow, companyName: string): {
  title: string;
  bodyText: string;
  status: string;
} {
  const status = String(row.membership_status ?? "").trim().toLowerCase();
  const company = companyName.trim() || "your security company";
  if (status === "verified") {
    return {
      title: "Security company verified you",
      bodyText: `${company} confirmed you as their client.`,
      status,
    };
  }
  if (status === "rejected") {
    return {
      title: "Security membership was not confirmed",
      bodyText:
        `${company} rejected this client claim. You can withdraw or transfer in Profile.`,
      status,
    };
  }
  return {
    title: "Security membership updated",
    bodyText: `${company} updated your membership.`,
    status,
  };
}
