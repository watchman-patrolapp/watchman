# Migration status

Production Supabase migrations are applied by hand in the SQL editor, not through `supabase db push`. This file is the record of what is live. Every new migration must receive a row here when it is run live, as part of the release checklist.

## December 2026 migrations

| File | What it does | Live? | Date run |
|---|---|---|---|
| `20261212030000_security_batch_3_verification_and_rpc_grants.sql` | Security Batch 3: `mark_resident_verified` back to service_role only (F03); `signup_track` immutable in the G5 guard and sign-up wrappers return `already_applied` cleanly (F01); `resolve_patrol_organization_id`, `resident_watch_area_id`, `security_company_staff_ids`, and `patroller_request_staff_ids` to service_role only (F44, F48, F69, F70); advisor bulk-grant audit re-asserts (F71). | **Applied** | **12 Dec 2026** |
| `20261212130000_security_batch_13_realtime_channels.sql` | Security Batch 13 (F35, F41): org-scoped private realtime topics — `emergency-chat-typing-<orgId>` member SELECT/INSERT and `area-broadcasts-<orgId>` member SELECT only (no client INSERT) via `realtime.messages` RLS; `trg_area_broadcast_visibility_signal` now sends privately. Applied live without `ALTER TABLE realtime.messages` (hosted Supabase table is owned by `supabase_realtime_admin` and already has RLS enabled) and with `GRANT SELECT, INSERT`. | **Applied** | **12 Dec 2026** |
| `20261212150000_security_cleanup_anon_revokes.sql` | Security cleanup: explicit `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon` on 9 `SECURITY DEFINER` functions from Batches 4, 8, and 9, preserving their existing `authenticated` / `service_role` EXECUTE grants (additive; Batches 4, 8, and 9 unchanged). | **Applied** | **12 Dec 2026** |
| `20261212160000_chat_media_private_rls.sql` | Chat-media private step 1: org-scoped INSERT/SELECT/UPDATE/DELETE policies on `storage.objects` for `chat-media` (new `<org_id>/images/...` + `<org_id>/voice/...` paths; legacy `images/...` + `voice/...` readable via the referencing `chat_messages` row). Does **not** flip the bucket. Rollout: run this first, then deploy web + Android, then Migration B. | **Applied** | **12 Dec 2026** |
| `20261212160500_flip_chat_media_bucket_private.sql` | Chat-media private step 2 (guarded flip): refuses to run unless Migration A's `chat_media_select_org` policy exists, then sets `chat-media` `public = false`. Run **only after** the signing/org-prefix web + Android clients are live. | **Applied** | **12 Dec 2026** |
| `20261212170000_avatars_private_rls.sql` | Avatars private step 1: owner/org-scoped INSERT/SELECT/UPDATE/DELETE policies on `storage.objects` for `avatars` (new `<user_id>/<file>` paths; legacy flat `<userId>-<timestamp>.<ext>` and `users.avatar_url`-referenced objects readable by the owner, global/platform staff, or same-org members). Does **not** flip the bucket. Rollout: run this first, then deploy the web + Android 1.0.13 (15) clients (signed avatar URLs on web, authenticated widget fetch, `<user_id>/<file>` uploads storing the bare object path in `users.avatar_url`) plus the updated `delete-my-account` / `admin-delete-user` purge, then Migration B. | **Applied (12 Dec 2026)** | **12 Dec 2026** |
| `20261212170500_flip_avatars_bucket_private.sql` | Avatars private step 2 (guarded flip): refuses to run unless Migration A's `avatars_select_owner_or_org` policy exists, then sets `avatars` `public = false`. Run **only after** the 1.0.13 signing/authenticated-fetch clients are live. | **Applied (12 Dec 2026)** | **12 Dec 2026** |
| `20261212180000_international_countries_layer.sql` | International Places Layer: country metadata columns + curated starter countries (inactive, live toggles preserved on re-run), `list_active_countries` / `admin_list_countries` / `admin_set_country_active` (global staff only, last-active-country guard), multi-country `search_cities(p_country_iso2 DEFAULT 'ZA')`, and `register_or_find_city_for_country`. ZA stays active/default with no picker friction while it is the only active country. | **Pending** | — |
| `20261212190000_play_integrity_checks.sql` | Google Play Integrity audit log: `public.play_integrity_checks` written only by the `verify-play-integrity` Edge Function (`service_role`); global app staff / platform staff SELECT only; regular users, `nw_admin` and `anon` cannot read or write. See `PLAY_INTEGRITY_SETUP.md` (ships in `log_only` mode). | **Pending** | — |

## November 2026 migrations

| File | What it does | Live? | Date run |
|---|---|---|---|
| `20261101010000_patrol_share.sql` | Adds patrol sign-on/sign-off WhatsApp share references and tracking. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261101020000_equipment_catalogue.sql` | Creates the organisation-scoped equipment catalogue, ledger, QR resolution, and member reads. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261101021000_equipment_admin.sql` | Adds equipment item/gallery administration, kit contents, labels, and richer views. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261101030000_equipment_borrowing.sql` | Adds equipment requests, loans, transfers, issues, training, reminders, and notifications. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261101040000_equipment_desk_fixes.sql` | Fixes equipment return/transfer handling and administrator unit-status controls. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261104100000_rls_tenant_isolation_intelligence.sql` | Closes remaining tenant-isolation gaps in intelligence child tables, incident updates, and feedback. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261104120000_leaderboard_patrol_stats.sql` | Adds organisation-scoped leaderboard patrol aggregates and indexes. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261105120000_storage_policies_consolidated.sql` | Restates the surviving Storage object policies after earlier migrations. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106180000_equipment_custody_handover.sql` | Adds equipment hand-over codes and mutual transfer confirmation. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106180100_equipment_custody_desk.sql` | Adds equipment theft cases, write-offs, liability, maintenance, and overdue reminders. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106180200_equipment_custody_cron.sql` | Adds equipment overdue escalation and service-role housekeeping support. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106180300_equipment_custody_reads.sql` | Adds member reads for equipment hand-overs and theft reports. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106190000_equipment_custody_columns.sql` | Repairs missing equipment custody transfer columns and constraints. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106191000_equipment_custody_functions.sql` | Recreates and repairs P3c custody functions, tables, and read policies. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106200000_equipment_reporting_schema.sql` | Adds stocktake, paper hand-over claims, offline idempotency, and ledger-event schema. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106201000_equipment_stocktake.sql` | Adds organisation stocktakes, holder confirmation, discrepancy recording, and finalisation. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106202000_equipment_dashboard_export.sql` | Adds equipment custodian dashboard, member overview, and ledger export. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106203000_equipment_offline_actions.sql` | Makes selected equipment returns, issue reports, and hand-overs offline-idempotent. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106210000_private_media_read_policies_and_copy_registry.sql` | Adds private-media read controls and City Hub copy registry. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106215000_private_media_store_paths.sql` | Rewrites stored media references from URLs to Storage paths. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261106220000_flip_incident_community_city_hub_buckets_private.sql` | Makes incident, community, and City Hub media buckets private after prerequisites. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261107010000_camera_spots_own_area.sql` | Limits camera-spot access to a member's area and authorised partners/staff. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261107020000_private_media_keep_unparsed_entries.sql` | Preserves unparseable media entries during path rewriting. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261111010000_android_auto_car_dashboard.sql` | Adds Android Auto server support and car-dashboard data. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261112010000_android_auto_car_dashboard_polish.sql` | Polishes Android Auto dashboard data and functions. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261112140000_local_services_taxonomy.sql` | Adds local-services taxonomy, categories, synonyms, policies, and seed data. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261112141000_local_services_listings_search.sql` | Adds local-service listings, search, triggers, and RPCs. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261112141500_local_services_fixes.sql` | Fixes local-services search, listing pause, and moderation behavior. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261112142000_local_services_reviews.sql` | Adds local-service reviews, reports, and moderation. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261113010000_home_widgets.sql` | Adds Android home-widget snapshots and SOS support. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261117010000_ugc_reports_posts_chat_users.sql` | Adds in-context reports for City Hub posts, chat messages, and user profiles. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261117020000_criminal_profiles_role_gate.sql` | Restricts criminal-profile reads and creation to intelligence roles. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261117030000_city_hub_suspect_alert_cross_watch.sql` | Shares City Hub suspect alerts between watches in the same city. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261117040000_city_hub_photos_role_lock.sql` | Restricts City Hub photos and PDFs to City Hub post readers. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261118010000_ugc_reports_incidents_suspects.sql` | Adds reports for incidents and suspect profiles. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261118020000_incidents_resident_read_lock.sql` | Prevents residents reading other residents' incidents and incident photos. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261118030000_incident_evidence_profile_incidents_lock.sql` | Locks incident evidence, profile links, and acknowledgements to incident viewers. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261118040000_incident_suspects_lock.sql` | Locks incident-suspect links to watch roles. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261119010000_incident_evidence_keep_submitter.sql` | Preserves original evidence submitters when incidents are edited. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261120010000_user_blocks.sql` | Adds member blocking for chat messages and general City Hub posts. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261121010000_terms_acceptance.sql` | Adds current-version Terms and Privacy acceptance records and gate RPC. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261122010000_app_config_min_version.sql` | Adds server-configured minimum Android version support. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261122020000_analytics_foundation.sql` | Adds global analytics KPIs, watch table, and app-version reporting. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261122030000_analytics_phase3.sql` | Adds distance fixes and analytics Patrols, Safety, People, and Community sections. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261122040000_analytics_names.sql` | Shows full profile names for top patrollers in analytics. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261122050000_analytics_phase4.sql` | Adds resident, local-services, security, and activity-day analytics. | Live (assumed, applied before 2026-11-23) | Before 2026-11-23 (assumed) |
| `20261123010000_signup_admin_gate.sql` | Converts Watch and security sign-ups into reviewed admin requests. | Live | 2026-11-23 |
| `20261123020000_retire_city_admin.sql` | Retires the `city_admin` role and removes its permissions. | Live | 2026-11-23 |
| `20261123030000_sa_places_schema.sql` | Adds South African places schema, aliases, normalised search, and indexes. | Live | 2026-11-23 |
| `20261123040101_sa_places_seed_01.sql` | Loads SA places seed 01 of 07 from GeoNames. | Live | 2026-11-23 |
| `20261123040102_sa_places_seed_02.sql` | Loads SA places seed 02 of 07 from GeoNames. | Live | 2026-11-23 |
| `20261123040103_sa_places_seed_03.sql` | Loads SA places seed 03 of 07 from GeoNames. | Live | 2026-11-23 |
| `20261123040104_sa_places_seed_04.sql` | Loads SA places seed 04 of 07 from GeoNames. | Live | 2026-11-23 |
| `20261123040105_sa_places_seed_05.sql` | Loads SA places seed 05 of 07 from GeoNames. | Live | 2026-11-23 |
| `20261123040106_sa_places_seed_06.sql` | Loads SA places seed 06 of 07 from GeoNames. | Live | 2026-11-23 |
| `20261123040107_sa_places_seed_07.sql` | Loads SA places seed 07 of 07 from GeoNames. | Live | 2026-11-23 |
| `20261126010000_sa_places_search.sql` | Adds city search, the watch list for a city, suburb suggestions, and suburb or watch requests. | Live | 2026-11-26 |
| `20261126020000_sa_places_review.sql` | Extends the approval queue with resident requesters, possible duplicates, merge into an existing watch, and watch join requests. | Live | 2026-11-26 |
| `20261126030000_sa_places_profile.sql` | Adds a saved home city, `my_home_area`, `set_my_home_city`, and `switch_my_watch`. | Live | 2026-11-26 |
| `20261126040000_sa_places_city_defaults.sql` | Makes the default city caller-based, keeps an explicit city, applies the sign-up city, and lists contacts with city and suburb. | Live | 2026-11-26 |
| `20261126050000_sa_places_tighten.sql` | Tightens CHECKs (drops `city_admin`), attaches leftover unscoped rows to the first watch, and requires a city on organisations and suburbs. | Live | 2026-11-27 |
| `20261212090000_security_batch_9_profiles_and_partners.sql` | Security Batch 9 (F14, F22, F45, F66, F16, F28, F27): guards resident verification fields, pins `criminal_profiles.created_by` and City Hub post authors, scopes away rows and hotspot camera checks, blocks resident self-verified security memberships, and limits security-partner coverage to explicitly assigned watches. | **Applied** | **12 Dec 2026** |
| `20261212140000_security_batch_14_final_guards.sql` | Security Batch 14 (F68, F38, F40, F46): criminal-photo reads/writes tied to the uploader's watch (foreign photo paths blocked), SOS chat cleanup in `delete_sos_board_alert` scoped to the alert's watch, `incident_report` rows gated by `can_view_criminal_intelligence()` in report/list/resolve community-content RPCs, and neighbour links requiring both watches to link each other (`set_org_neighbour` only writes the caller's edge). | **Applied** | **12 Dec 2026** |
## December 2026 migrations
| File | What it does | Live? | Date run |
| `20261212080000_security_batch_8_chat_channel_locks.sql` | Batch 8 chat locks: UPDATE trigger + tightened insert/update policies (F13/F26), SOS patrol-chat RPC tied to active alerts, org/channel guard in `chat_unread_for_me` (F33/F59), and visible-message guard on `chat_message_reads` inserts (F32/F60). | **Applied** | **12 Dec 2026** |
| `20261212070000_security_batch_7_incidents_and_evidence.sql` | Security Batch 7 (F04, F15, F21, F25, F31, F30): reserves incident moderation fields to moderators, pins reporter/submitter, gates profile_incidents writes and incident_acks inserts, freezes evidence incident_id, and adds a visibility check to get_evidence_summary. | **Applied** | **12 Dec 2026** |
| `20261212050000_security_batch_5_watch_switching.sql` | Security Batch 5 (F23, F43, F64): `switch_my_watch` returns `pending` instead of self-activating a pending join (with an `ON CONFLICT ... WHERE status <> 'pending'` guard); `join_watch` and `switch_my_watch` take a per-user advisory lock before reading memberships, and a trigger limits each user to one active `nw_group` membership. | **Applied** | **12 Dec 2026** |
| `20261212040000_security_batch_4_membership_and_roles.sql` | Security Batch 4 (F34, F47, F49, F42, F63): suspended/pending members lose legacy org access, staff cannot force-activate unaccepted or cross-watch invites or mint `nw_admin` memberships, committee cannot demote an `nw_admin`, and org promotion never grants cross-watch admin. | **Applied** | **12 Dec 2026** |
| `20261211010000_security_batch_1_rls.sql` | Security Batch 1 (F09/F08/F11/F10/F36/F37): drops leftover membership-only `*_org` policies on sos_alerts, patrol tables, resident_report_events and profile_match_queue; adds role/org-scoped replacements and an SOS identity-column update guard trigger. | **Applied** | **12 Dec 2026** |
| `20261212020000_security_batch_2_assign_resident.sql` | Security Batch 2 (F18): `assign_resident_to_neighborhood` now requires a destination nw_admin/committee (or platform/global staff), an in-scope resident or an approvable pending join request, never grants nw_admin/committee from `users.role`, and never strips another watch's nw_admin membership. | **Applied** | **12 Dec 2026** |
All 7 SA places seed chunks (12,162 places) were verified live as of 2026-11-26.
## December 2026 migrations
| File | What it does | Live? | Date run |
| `20261212060000_security_batch_6_pii_guards.sql` | Security Batch 6 PII guards (F20, F05, F17, F12, F62, F19): SOS board gated to responders/intelligence for other households; resident_profiles SELECT limited to self or staff verifiers in scope; list_users_for_staff / list_neighborhood_next_of_kin gated to staff/responders; live-map RPCs gated to patrollers/responders/staff; vouch list drops raw address columns; emergency-contact candidates drop neighbour phone. | **Applied** | **12 Dec 2026** |
## Edge functions

- `notify-chat-message` deployed 2026-11-23.
- `delete-my-account` and `admin-delete-user` deployed 2026-11-23 (PR #83). The avatars-private update to `_shared/accountMediaPurge.ts` (new `<user_id>/<file>` + legacy avatar paths) needs a **redeploy of both** before `20261212170500_flip_avatars_bucket_private.sql` is applied; until then the deployed purge still handles legacy flat avatars only.

Older migrations, before November 2026, were applied earlier; see [MIGRATION_VERSION_REPAIR.md](MIGRATION_VERSION_REPAIR.md).