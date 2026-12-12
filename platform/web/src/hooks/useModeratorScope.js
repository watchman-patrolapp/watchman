import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../auth/useAuth";
import { useOrgCapabilities } from "./useOrgCapabilities";
import { listMyModeratorSuburbs } from "../utils/orgCapabilities";
import { canPostAreaBroadcast, normalizeAppRole } from "../auth/roleMatrix";

/**
 * Suburb scope for the signed-in moderator.
 * - Grant moderators: only their assigned suburb rows (fail closed: none listed = no scope).
 * - Staff moderators (nw_admin / committee / admin / technical support / platform console):
 *   org-wide within their watch, reported as isStaffModerator with no suburb restriction.
 */
export function useModeratorScope() {
  const { user } = useAuth();
  const { has: hasCap } = useOrgCapabilities();
  const userId = user?.id ?? null;
  const orgId = user?.activeOrganizationId ?? user?.organizationId ?? null;

  const query = useQuery({
    queryKey: ["moderator-suburbs", userId, orgId],
    queryFn: async () => (await listMyModeratorSuburbs()).data,
    enabled: Boolean(userId),
    staleTime: 60_000,
    retry: false,
  });

  const suburbs = useMemo(() => query.data || [], [query.data]);
  const isGrantModerator = hasCap("resident_moderator");
  const role = normalizeAppRole(user?.role);
  const isStaffModerator =
    canPostAreaBroadcast(user?.role, user?.platformRole) &&
    ["admin", "technical_support", "nw_admin", "committee"].includes(role) ||
    Boolean(user?.platformRole);
  const showModerateTab = isGrantModerator || isStaffModerator;

  const hasScopeFor = useCallback(
    (suburbId, suburbName) => {
      if (isStaffModerator) return true;
      if (!isGrantModerator) return false;
      if (suburbId) return suburbs.some((s) => s.suburb_id === suburbId);
      if (suburbName) return suburbs.some((s) => s.suburb_name === suburbName);
      // No suburb on the row: only an unambiguous single-suburb moderator is in scope.
      return suburbs.length === 1;
    },
    [isStaffModerator, isGrantModerator, suburbs]
  );

  return {
    suburbs,
    suburbIds: suburbs.map((s) => s.suburb_id),
    isGrantModerator,
    isStaffModerator,
    showModerateTab,
    hasScopeFor,
    loading: Boolean(userId) && query.isLoading,
    refetch: query.refetch,
  };
}

export default useModeratorScope;
