import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  FaClipboardList,
  FaComment,
  FaExclamationTriangle,
  FaBell,
  FaUserFriends,
  FaMapMarkedAlt,
  FaArrowLeft,
  FaPhone,
  FaLightbulb,
  FaBullhorn,
  FaUserShield,
  FaBoxOpen,
  FaBriefcase,
} from "react-icons/fa";
import EmptyState from "../components/ui/EmptyState";
import ErrorState from "../components/ui/ErrorState";
import { SkeletonList } from "../components/ui/Skeleton";
import { supabase } from "../supabase/client";
import { useAuth } from "../auth/useAuth";
import { canPreviewResidentHome, canUseHouseholdMode, isHouseholdModeRole } from "../auth/roleMatrix";
import ResidentSosControl from "../components/resident/ResidentSosControl";
import ReportContentButton from "../components/community/ReportContentButton";
import { useOrgCapabilities } from "../hooks/useOrgCapabilities";
import { listWishlistItems } from "../utils/equipmentWishlist";
import ResidentHomeHero from "../components/resident/ResidentHomeHero";
import OrgRequestStatusBanner from "../components/resident/OrgRequestStatusBanner";
import FindWatchPrompt from "../components/places/FindWatchPrompt";
import ActiveSosBanner from "../components/patrol/ActiveSosBanner";
import { useScopedOrganization } from "../utils/organizationScope";
import { isRpcNotFoundError } from "../utils/isRpcNotFound";
import { formatRelativeTime } from "../utils/formatRelativeTime";
import {
  filterDashboardNeighbourhoodActivity,
  listPendingResidentsForVouch,
  listResidentNeighbourhoodActivity,
} from "../utils/residentVerification";
import {
  areaBroadcastAsActivityRow,
  authorBadgeLabel,
  formatClockTime,
  formatNoticeRemaining,
  isActivityAreaBroadcast,
  isPinnedAreaBroadcast,
  listAreaBroadcasts,
  noticeActivityUntil,
  noticePinnedUntil,
  subscribeAreaBroadcasts,
} from "../utils/areaBroadcasts";
import { formatAwayRange, getMyAway, isAwayNow } from "../utils/residentAway";
import { getMyHouseholdCivic, pingResidentPresence } from "../utils/householdCivic";
import { ensureMyHouseholdProfile } from "../utils/householdProfile";
import { hasHomePin } from "../utils/homePin";
import { parsePatrolTime } from "../utils/watchTime";
import {
  HOUSEHOLD_MODE_INTRO,
  householdIntroWasSeen,
  markHouseholdIntroSeen,
} from "../utils/householdModeIntro";
import HouseholdCivicRow from "../components/resident/HouseholdCivicRow";
import ResidentChecklistCard from "../components/resident/ResidentChecklistCard";

function firstNameFrom(fullName) {
  const raw = String(fullName || "").trim();
  if (!raw) return "there";
  return raw.split(/\s+/)[0];
}

function reportStatusMeta(row) {
  if (row?.is_notice) {
    return {
      label: "Notice",
      dot: "bg-amber-500 shadow-[0_0_0_3px_rgba(245,158,11,0.22)]",
      tag: "bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200",
    };
  }
  if (row?.is_sos) {
    if (row.resolved_at) {
      return {
        label: "Cleared",
        dot: "bg-slate-400 shadow-[0_0_0_3px_rgba(148,163,184,0.22)]",
        tag: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200",
      };
    }
    return {
      label: "SOS",
      dot: "bg-red-500 shadow-[0_0_0_3px_rgba(239,68,68,0.18)]",
      tag: "bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200",
    };
  }
  const s = String(row?.status || "").toLowerCase();
  if (s === "approved") {
    return {
      label: "Logged for patrol",
      dot: "bg-teal-500 shadow-[0_0_0_3px_rgba(20,184,166,0.22)]",
      tag: "bg-teal-50 text-teal-800 dark:bg-teal-950/50 dark:text-teal-200",
    };
  }
  if (s === "rejected") {
    return {
      label: "Not accepted",
      dot: "bg-red-500 shadow-[0_0_0_3px_rgba(239,68,68,0.18)]",
      tag: "bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200",
    };
  }
  return {
    label: "Pending review",
    dot: "bg-amber-500 shadow-[0_0_0_3px_rgba(245,158,11,0.22)]",
    tag: "bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200",
  };
}

function ActionCard({ icon: Icon, tone, title, subtitle, onClick, className = "" }) {
  const tones = {
    watch: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
    safe: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300",
    patrol: "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300",
    chat: "bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300",
    sos: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300",
    neighbours: "bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300",
    sector: "bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300",
    help: "bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300",
    guide: "bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300",
    services: "bg-cyan-100 text-cyan-700 dark:bg-cyan-900/40 dark:text-cyan-300",
  };
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-xl border border-gray-200 bg-white p-4 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-gray-300 dark:border-gray-700 dark:bg-gray-800 dark:hover:border-gray-600 ${className}`.trim()}
    >
      <span className={`mb-3 flex h-8 w-8 items-center justify-center rounded-lg ${tones[tone]}`}>
        <Icon className="h-4 w-4" aria-hidden />
      </span>
      <p className="text-sm font-semibold text-gray-900 dark:text-white">{title}</p>
      <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{subtitle}</p>
    </button>
  );
}

export default function ResidentDashboard() {
  const navigate = useNavigate();
  const { user, signOut } = useAuth();
  const { activeOrganization, activeOrganizationId } = useScopedOrganization();
  const householdUser = canUseHouseholdMode(user?.role);
  const watchHousehold = isHouseholdModeRole(user?.role);
  const staffPreview = canPreviewResidentHome(user?.role) && !householdUser;
  const { has: hasCap } = useOrgCapabilities();
  const isResidentModerator = hasCap("resident_moderator");
  const isStreetRep = hasCap("resident_broadcaster");
  const [activity, setActivity] = useState([]);
  const [activityState, setActivityState] = useState("loading");
  const reloadActivity = useRef(async () => {});
  const [verification, setVerification] = useState("unknown");
  // D16: conditional tile, only when the needs board has open items. Missing RPC reads as 0.
  const [neededCount, setNeededCount] = useState(0);

  useEffect(() => {
    if (!user?.id) return undefined;
    let cancelled = false;
    void listWishlistItems({ status: "needed" }).then(({ data, error }) => {
      if (!cancelled) setNeededCount(error ? 0 : data.length);
    });
    return () => {
      cancelled = true;
    };
  }, [user?.id, activeOrganizationId]);
  const [pendingCount, setPendingCount] = useState(0);
  const [homeAddress, setHomeAddress] = useState("");
  const [broadcasts, setBroadcasts] = useState([]);
  const broadcastGen = useRef(0);
  const [civic, setCivic] = useState(null);
  const [awayRow, setAwayRow] = useState(null);
  const [showHouseholdIntro, setShowHouseholdIntro] = useState(false);

  useEffect(() => {
    if (!user?.id) return;
    let ignore = false;
    const loadProfile = async () => {
      if (householdUser && !staffPreview) {
        const ensured = await ensureMyHouseholdProfile();
        if (!ignore && ensured.data?.home_address) {
          setHomeAddress(String(ensured.data.home_address).trim());
        }
        if (!ignore && watchHousehold && ensured.data?.verified) {
          setVerification("verified");
        }
      }
      const { data: residentProfile } = await supabase
        .from("resident_profiles")
        .select("verification_date, verification_method, home_address")
        .eq("user_id", user.id)
        .maybeSingle();
      const verified =
        Boolean(residentProfile?.verification_date) ||
        residentProfile?.verification_method === "watch_member" ||
        watchHousehold;
      if (!ignore) {
        setVerification(verified ? "verified" : "pending");
        setHomeAddress(String(residentProfile?.home_address || user?.address || "").trim());
      }
      if (verified) {
        const pending = await listPendingResidentsForVouch();
        if (!ignore) setPendingCount(pending.length);
      } else if (!ignore) {
        setPendingCount(0);
      }
    };
    const loadActivity = async () => {
      const { data: feedRows, error: feedError } = await listResidentNeighbourhoodActivity(50);
      if (ignore) return;
      if (feedError && !isRpcNotFoundError(feedError)) {
        setActivityState((current) => (current === "ready" ? current : "error"));
        return;
      }
      if (!feedError) setActivity(feedRows || []);
      setActivityState("ready");
    };
    reloadActivity.current = loadActivity;
    const loadBroadcasts = async () => {
      const gen = ++broadcastGen.current;
      const notices = await listAreaBroadcasts(20);
      if (ignore || gen !== broadcastGen.current || notices.error) return;
      setBroadcasts(notices.data || []);
    };
    void loadProfile();
    void loadActivity();
    void (async () => {
      await pingResidentPresence();
      const [civicRow, away] = await Promise.all([getMyHouseholdCivic(), getMyAway(user.id)]);
      if (ignore) return;
      setCivic(civicRow);
      if (!away.error) setAwayRow(away.data || null);
    })();
    void loadBroadcasts();
    const refresh = setInterval(() => {
      setActivity((prev) => filterDashboardNeighbourhoodActivity(prev));
      void loadActivity();
      void loadBroadcasts();
    }, 30000);
    return () => {
      ignore = true;
      clearInterval(refresh);
    };
  }, [user?.id, user?.role, user?.address, householdUser, staffPreview, watchHousehold, activeOrganizationId]);

  useEffect(() => {
    if (!user?.id) return undefined;
    const unsubscribe = subscribeAreaBroadcasts(activeOrganizationId, () => {
      const gen = ++broadcastGen.current;
      void (async () => {
        const notices = await listAreaBroadcasts(20);
        if (gen !== broadcastGen.current) return;
        if (!notices.error) setBroadcasts(notices.data || []);
      })();
    });
    return unsubscribe;
  }, [user?.id, activeOrganizationId]);

  useEffect(() => {
    if (!watchHousehold || !user?.id) {
      setShowHouseholdIntro(false);
      return;
    }
    setShowHouseholdIntro(!householdIntroWasSeen(user.id));
  }, [watchHousehold, user?.id]);

  const dismissHouseholdIntro = () => {
    if (user?.id) markHouseholdIntroSeen(user.id);
    setShowHouseholdIntro(false);
  };

  const pinnedBroadcasts = broadcasts.filter((row) => isPinnedAreaBroadcast(row));
  const activityFeed = filterDashboardNeighbourhoodActivity([
    ...activity,
    ...broadcasts.filter((row) => isActivityAreaBroadcast(row)).map(areaBroadcastAsActivityRow),
  ]);
  const areaName = activeOrganization?.name || "Your neighborhood";
  const verified = verification === "verified";
  // Resident audience for the unified Get started card (it auto-hides at 4/4).
  const showResidentChecklist = householdUser && !staffPreview && !watchHousehold;
  const lastActivityAt = activityFeed[0]?.submitted_at || null;
  const hasActiveSos = activity.some((row) => row?.is_sos && !row?.resolved_at);

  return (
    <div className="min-h-screen bg-gray-100 dark:bg-gray-900">
      <ActiveSosBanner />
      <div className="mx-auto max-w-lg space-y-4 p-4 sm:max-w-2xl sm:p-6">
        {staffPreview ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => navigate("/admin")}
              className="inline-flex items-center gap-2 rounded-lg bg-gray-900 px-3 py-2 text-sm font-medium text-white dark:bg-white dark:text-gray-900"
            >
              <FaArrowLeft className="h-3.5 w-3.5" aria-hidden />
              Back to admin
            </button>
          </div>
        ) : null}
        {watchHousehold ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                if (showHouseholdIntro) dismissHouseholdIntro();
                navigate("/dashboard");
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-gray-900 px-3 py-2 text-sm font-medium text-white dark:bg-white dark:text-gray-900"
            >
              <FaArrowLeft className="h-3.5 w-3.5" aria-hidden />
              Back to patrol
            </button>
          </div>
        ) : null}
        {householdUser ? <OrgRequestStatusBanner userId={user?.uid || user?.id} /> : null}
        {householdUser && !staffPreview && !user?.organizationId && !user?.activeOrganizationId ? <FindWatchPrompt /> : null}
        <header>
          <ResidentHomeHero
            firstName={firstNameFrom(user?.fullName)}
            fullName={user?.fullName || user?.email || "Resident"}
            avatarUrl={user?.avatarUrl}
            street={homeAddress || user?.address || "Add your home address on Profile"}
            neighborhood={areaName}
            verified={householdUser && verification === "verified"}
            showBadge={householdUser && verification !== "unknown"}
            lastActivityAt={lastActivityAt}
            hasActiveSos={hasActiveSos}
            organizationId={activeOrganizationId}
            awayLabel={
              householdUser && awayRow && isAwayNow(awayRow)
                ? `You're marked away ${formatAwayRange(awayRow)}`
                : ""
            }
            onOpenProfile={() => navigate("/profile")}
          />
        </header>

        {householdUser && civic ? (
          <HouseholdCivicRow civic={civic} compact />
        ) : null}

        {pinnedBroadcasts.length ? (
          <section className="space-y-2">
            {pinnedBroadcasts.map((row) => {
              const until = noticePinnedUntil(row);
              return (
                <article
                  key={row.id}
                  className="whitespace-pre-wrap rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
                >
                  <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                      Neighbourhood notice
                      {authorBadgeLabel(row.author_badge) ? (
                        <span className="ml-2 rounded-full bg-amber-200/70 px-1.5 py-0.5 normal-case text-amber-900 dark:bg-amber-900/60 dark:text-amber-100">
                          {authorBadgeLabel(row.author_badge)}
                        </span>
                      ) : null}
                    </p>
                    <p className="font-mono text-[10px] uppercase text-amber-700/80 dark:text-amber-300/80">
                      {formatNoticeRemaining(until)}
                      {until ? ` · until ${formatClockTime(until)}` : ""}
                      {row.edited_at ? " · edited" : ""}
                    </p>
                  </div>
                  <p className="mb-1 text-base font-semibold text-amber-950 dark:text-white">
                    {row.headline || "Neighbourhood notice"}
                  </p>
                  <p className="text-sm leading-relaxed text-amber-800/90 dark:text-amber-200/85">
                    {row.body}
                  </p>
                  {row.author_id && row.author_id !== user?.id ? (
                    <div className="mt-2 whitespace-normal text-right">
                      <ReportContentButton contentType="area_broadcast" contentId={row.id} />
                    </div>
                  ) : null}
                </article>
              );
            })}
          </section>
        ) : null}

        {!householdUser ? (
          <aside
            className="rounded-xl border border-fuchsia-200 bg-fuchsia-50 px-4 py-3 text-sm text-fuchsia-950 dark:border-fuchsia-900 dark:bg-fuchsia-950/40 dark:text-fuchsia-100"
            role="status"
          >
            <p>
              Previewing the resident home. Households see this screen; use it to check layout and moderate reports.
            </p>
            <button
              type="button"
              onClick={() => navigate("/admin")}
              className="mt-2 inline-flex items-center gap-1.5 text-sm font-semibold text-fuchsia-900 underline dark:text-fuchsia-100"
            >
              <FaArrowLeft className="h-3 w-3" aria-hidden />
              Back to admin dashboard
            </button>
          </aside>
        ) : null}

        {watchHousehold && showHouseholdIntro ? (
          <aside
            className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-950 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-100"
            role="status"
          >
            <p className="font-semibold">{HOUSEHOLD_MODE_INTRO.title}</p>
            <p className="mt-1 text-sm leading-relaxed text-teal-900/90 dark:text-teal-200/90">
              {HOUSEHOLD_MODE_INTRO.body}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  dismissHouseholdIntro();
                  navigate("/profile");
                }}
                className="rounded-lg bg-teal-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-teal-800"
              >
                Open Profile
              </button>
              <button
                type="button"
                onClick={dismissHouseholdIntro}
                className="rounded-lg px-3 py-1.5 text-sm font-medium text-teal-900 underline dark:text-teal-100"
              >
                Got it
              </button>
            </div>
          </aside>
        ) : null}

        {showResidentChecklist ? (
          <ResidentChecklistCard
            user={user}
            verification={verification}
            householdUser={householdUser}
            staffPreview={staffPreview}
            watchHousehold={watchHousehold}
          />
        ) : null}

        {!showResidentChecklist && householdUser && !hasHomePin(user) ? (
          <aside
            className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
            role="status"
          >
            <p className="font-semibold">Pin your home on the map</p>
            <p className="mt-1 leading-relaxed">
              My sector uses the pin, not the typed address. Open Profile and tap your roof.
            </p>
            <button
              type="button"
              onClick={() => navigate("/profile#home-pin")}
              className="mt-2 text-sm font-semibold text-amber-900 underline dark:text-amber-100"
            >
              Open Profile to set pin
            </button>
          </aside>
        ) : null}

        {!showResidentChecklist && householdUser && !watchHousehold && verification === "pending" ? (
          <aside
            className="rounded-xl border-2 border-amber-500 bg-amber-50 p-4 dark:border-amber-400 dark:bg-amber-950/40"
            role="status"
          >
            <p className="flex items-start gap-2 text-sm font-bold text-amber-950 dark:text-amber-100">
              <FaExclamationTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              This account is not verified
            </p>
            <p className="mt-2 text-sm font-medium text-amber-950 dark:text-amber-50">
              Patrol can still receive your SOS. You stay pending until an admin, NW admin, or
              patroller verifies you, or two neighbours who know you personally vouch.
            </p>
            <p className="mt-2 text-sm text-amber-900 dark:text-amber-100">
              If a neighbour already knows you, ask them to open Verify neighbours and vouch. Do not
              ask strangers.
            </p>
          </aside>
        ) : null}

        <section className="rounded-2xl border border-gray-200 bg-white px-4 py-5 shadow-sm dark:border-gray-700 dark:bg-gray-800 sm:px-6">
          <ResidentSosControl
            user={user}
            organizationId={activeOrganizationId || user?.organizationId || null}
          />
          <p className="mt-2 text-center text-[11px] text-gray-400 dark:text-gray-500">
            Immediate danger only. Hold for two seconds, then cancel within five seconds or press
            SOS again to send now. For anything else, report activity below.
          </p>
        </section>

        {isResidentModerator || isStreetRep ? (
          <div className="grid grid-cols-2 gap-3">
            <ActionCard
              icon={FaBullhorn}
              tone="neighbours"
              title="Post a notice"
              subtitle="Up to 3 a day for this neighbourhood"
              onClick={() => navigate("/resident/broadcast")}
            />
            {isResidentModerator ? (
              <ActionCard
                icon={FaUserShield}
                tone="guide"
                title="Moderator tools"
                subtitle="Reports and hidden notices"
                onClick={() => navigate("/resident/moderate")}
              />
            ) : null}
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-3">
          <ActionCard
            icon={FaExclamationTriangle}
            tone="watch"
            title="Report incident"
            subtitle="Non-urgent, logged for patrol"
            onClick={() => navigate("/resident/activity/new")}
          />
          <ActionCard
            icon={FaClipboardList}
            tone="safe"
            title="Your reports"
            subtitle="Status of what you sent"
            onClick={() => navigate("/resident/activity")}
          />
          <ActionCard
            icon={FaBell}
            tone="sos"
            title="SOS board"
            subtitle="Live alerts in this neighborhood"
            onClick={() => navigate("/sos")}
          />
          <ActionCard
            icon={FaComment}
            tone="chat"
            title="Chat with patrol"
            subtitle="Ask the duty team in your neighborhood"
            onClick={() => navigate("/chat")}
          />
          <ActionCard
            icon={FaUserFriends}
            tone="neighbours"
            title="Verify neighbours"
            subtitle={
              verification === "unknown"
                ? "Households in your neighborhood"
                : verified
                  ? pendingCount
                    ? `${pendingCount} waiting for a vouch`
                    : "Help confirm households you know"
                  : "Available after you are verified"
            }
            onClick={() => navigate("/resident/neighbours")}
          />
          <ActionCard
            icon={FaMapMarkedAlt}
            tone="sector"
            title="My sector"
            subtitle="Up to 10 homes within 1.2 km"
            onClick={() => navigate("/resident/sector")}
          />
          <ActionCard
            icon={FaPhone}
            tone="help"
            title="Emergency contacts"
            subtitle="Police, fire, electrical, security companies"
            onClick={() => navigate("/resident/contacts")}
          />
          <ActionCard
            icon={FaLightbulb}
            tone="guide"
            title="How to use"
            subtitle="Guide, about & feedback"
            onClick={() => navigate("/resident/guide")}
          />
          {neededCount > 0 ? (
            <ActionCard
              icon={FaBoxOpen}
              tone="safe"
              title={`Support the Watch (${neededCount})`}
              subtitle="Equipment or funds the patrol needs"
              onClick={() => navigate("/resident/needs")}
            />
          ) : null}
          <ActionCard
            icon={FaBriefcase}
            tone="services"
            title="Local services"
            subtitle="Plumbers, tutors, welders & more"
            className={neededCount > 0 ? undefined : "col-span-2"}
            onClick={() => navigate("/resident/contacts?tab=services")}
          />
        </div>

        <section>
          <div className="mb-2 flex items-center justify-between gap-3 px-0.5">
            <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-gray-500 dark:text-gray-400">
              Neighbourhood activity
            </h2>
            <button
              type="button"
              onClick={() => navigate("/resident/activity")}
              className="inline-flex min-h-11 items-center px-2 text-xs font-medium text-teal-700 dark:text-teal-300"
            >
              Your reports
            </button>
          </div>
          {activityState === "loading" ? (
            <SkeletonList rows={3} />
          ) : activityState === "error" ? (
            <ErrorState
              title="Could not load neighbourhood activity"
              message="Check your connection and try again."
              onRetry={() => {
                setActivityState("loading");
                void reloadActivity.current();
              }}
            />
          ) : activityFeed.length === 0 ? (
            <EmptyState
              title="No recent neighbourhood activity."
              message="Notices and reports from your area will show up here."
            />
          ) : (
            <ul className="space-y-2">
              {activityFeed.map((row, index) => {
                const meta = reportStatusMeta(row);
                const last = index === activityFeed.length - 1;
                return (
                  <li key={row.id}>
                    <div className="flex w-full gap-3 rounded-xl border border-gray-200 bg-white p-3 dark:border-gray-700 dark:bg-gray-800">
                      <div className="flex w-3 shrink-0 flex-col items-center pt-1">
                        <span className={`h-2.5 w-2.5 rounded-full ${meta.dot}`} />
                        {!last ? <span className="mt-1 w-px flex-1 bg-gray-200 dark:bg-gray-700" /> : null}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <p className="truncate text-sm font-semibold text-gray-900 dark:text-white">
                            {row.incident_type || "Activity"}
                          </p>
                          <span className="shrink-0 font-mono text-[10px] uppercase text-gray-500 dark:text-gray-300">
                            {formatRelativeTime(row.submitted_at)}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">
                          {row.reporter_label || "A neighbour"}
                          {row.location_label ? ` · ${row.location_label}` : ""}
                          {row.is_notice && noticeActivityUntil(row)
                            ? ` · until ${formatClockTime(noticeActivityUntil(row))}`
                            : ""}
                          {row.is_notice && row.edited_at ? " · edited" : ""}
                        </p>
                        {row.description ? (
                          <p className="mt-1 line-clamp-2 text-xs text-gray-600 dark:text-gray-400">
                            {row.description}
                          </p>
                        ) : null}
                        <span
                          className={`mt-2 inline-flex rounded-md px-2 py-0.5 font-mono text-[10px] font-medium ${meta.tag}`}
                        >
                          {meta.label}
                        </span>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <div className="flex items-center justify-between gap-3 border-t border-gray-200 pt-4 text-xs text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <span>
            Neighbourhood Watch Platform
            {user?.createdAt
              ? ` • Member since ${parsePatrolTime(user.createdAt)?.toLocaleDateString("en-ZA") || ""}`
              : ""}
          </span>
          <button
            type="button"
            onClick={signOut}
            className="inline-flex min-h-11 shrink-0 items-center px-2 text-gray-500 underline transition hover:text-red-600 dark:text-gray-300 dark:hover:text-red-300"
          >
            Sign Out
          </button>
        </div>
      </div>
    </div>
  );
}
