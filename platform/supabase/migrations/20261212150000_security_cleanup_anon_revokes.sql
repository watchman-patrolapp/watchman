-- Security cleanup — explicit anon revokes on SECURITY DEFINER functions.
-- Additive and idempotent. Safe to run more than once in the SQL editor.
-- Does not edit Batches 4, 8, or 9 (20261212040000, 20261212080000,
-- 20261212090000), which revoked from PUBLIC but not explicitly from anon.
-- Each existing GRANT EXECUTE target is preserved exactly as in those batches.

-- ---------------------------------------------------------------------------
-- Pre-check: all 9 function signatures must exist.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_signature text;
  v_signatures text[] := ARRAY[
    'public.invite_org_member(uuid, uuid, text)',
    'public.set_org_member_status(uuid, uuid, text)',
    'public.admin_set_user_role(uuid, text)',
    'public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text)',
    'public.chat_unread_for_me(uuid, text)',
    'public.chat_unread_for_me()',
    'public.security_partner_can_view()',
    'public.security_partner_coverage_areas()',
    'public.security_partner_assigned_org_ids()'
  ];
BEGIN
  FOREACH v_signature IN ARRAY v_signatures LOOP
    IF to_regprocedure(v_signature) IS NULL THEN
      RAISE EXCEPTION 'security_cleanup_anon_revokes: missing function %', v_signature;
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Batch 4: invite_org_member, set_org_member_status, admin_set_user_role.
-- Existing grants: invite/set_status to authenticated; admin_set_user_role
-- to authenticated, service_role.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.invite_org_member(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.invite_org_member(uuid, uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.set_org_member_status(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_org_member_status(uuid, uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.admin_set_user_role(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_user_role(uuid, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Batch 8: post_sos_chat_message and both chat_unread_for_me overloads.
-- Existing grants: post_sos_chat_message to authenticated, service_role;
-- chat_unread_for_me(uuid, text) and chat_unread_for_me() to authenticated.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.chat_unread_for_me(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.chat_unread_for_me(uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.chat_unread_for_me() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.chat_unread_for_me() TO authenticated;

-- ---------------------------------------------------------------------------
-- Batch 9: security_partner_can_view, security_partner_coverage_areas,
-- security_partner_assigned_org_ids.
-- Existing grants: all three to authenticated, service_role.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.security_partner_can_view() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.security_partner_can_view() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.security_partner_coverage_areas() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.security_partner_coverage_areas() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.security_partner_assigned_org_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.security_partner_assigned_org_ids() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Verification: anon must have no EXECUTE privilege on any of the 9 functions.
-- Guarded on the anon role existing (absent on minimal local databases).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_signature text;
  v_signatures text[] := ARRAY[
    'public.invite_org_member(uuid, uuid, text)',
    'public.set_org_member_status(uuid, uuid, text)',
    'public.admin_set_user_role(uuid, text)',
    'public.post_sos_chat_message(uuid, uuid, text, text, text, text, double precision, double precision, text, text)',
    'public.chat_unread_for_me(uuid, text)',
    'public.chat_unread_for_me()',
    'public.security_partner_can_view()',
    'public.security_partner_coverage_areas()',
    'public.security_partner_assigned_org_ids()'
  ];
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    FOREACH v_signature IN ARRAY v_signatures LOOP
      IF has_function_privilege('anon', v_signature::regprocedure::oid, 'EXECUTE') THEN
        RAISE EXCEPTION 'security_cleanup_anon_revokes: anon still has EXECUTE on %', v_signature;
      END IF;
    END LOOP;
  END IF;
  RAISE NOTICE 'OK: security_cleanup_anon_revokes verified';
END $$;

NOTIFY pgrst, 'reload schema';
