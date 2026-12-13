import { useCallback, useEffect, useState } from "react";
import toast from "../utils/notify";
import { usePromptDialog } from "../components/ui/PromptDialog";
import { useAuth } from "../auth/useAuth";
import { canPostAreaBroadcast, homeBackNav } from "../auth/roleMatrix";
import PageHeader from "../components/layout/PageHeader";
import { SkeletonList } from "../components/ui/Skeleton";
import ThemeToggle from "../components/ThemeToggle";
import { useOrgCapabilities } from "../hooks/useOrgCapabilities";
import { isRpcNotFoundError } from "../utils/isRpcNotFound";
import { formatWatchDateTime } from "../utils/watchTime";
import { useScopedOrganization } from "../utils/organizationScope";
import {
  areaBroadcastActionError,
  getMyAreaBroadcastQuota,
  hideAreaBroadcast,
  listAreaBroadcasts,
  listHiddenAreaBroadcasts,
  moderatorBadgeLabel,
  postAreaBroadcast,
  restoreAreaBroadcast,
} from "../utils/areaBroadcasts";
import { useModeratorScope } from "../hooks/useModeratorScope";
import {
  listPendingResidentsForModerator,
  moderatorVerifyResident,
} from "../utils/residentVerification";
import {
  listCommunityReports,
  listHiddenCityHubPosts,
  moderationErrorMessage,
  resolveCommunityReport,
  restoreHiddenCityHubPost,
} from "../utils/communityReports";
import { REPORT_REASONS } from "../components/community/ReportContentButton";

const TABS = [
  { key: "broadcast", label: "Broadcast" },
  { key: "reports", label: "Queue" },
  { key: "verifications", label: "Verifications" },
  { key: "hidden", label: "Hidden" },
];

const REASON_LABELS = Object.fromEntries(REPORT_REASONS.map((r) => [r.value, r.label]));

const CONTENT_TYPE_LABELS = {
  area_broadcast: "Area notice",
  service_listing: "Service listing",
  service_review: "Service review",
  city_hub_post: "City Hub post",
  chat_message: "Chat message",
  user_profile: "User profile",
  incident_report: "Incident report",
  criminal_profile: "Suspect profile",
};

const CARD =
  "rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-800 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100";
const BTN =
  "rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700";
const BTN_PRIMARY =
  "rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-700 disabled:opacity-50";

function BadgeChip({ row }) {
  const label = moderatorBadgeLabel(row);
  if (!label) return null;
  return (
    <span className="ml-1 rounded-full bg-teal-100 px-1.5 py-0.5 text-[10px] font-medium normal-case text-teal-800 dark:bg-teal-900/40 dark:text-teal-200">
      {label}
    </span>
  );
}

export default function ResidentModeration() {
  const { user } = useAuth();
  const { activeOrganizationId } = useScopedOrganization();
  const { has: hasCap } = useOrgCapabilities();
  const isStaff = canPostAreaBroadcast(user?.role, user?.platformRole);
  const isModerator = hasCap("resident_moderator");
  const { suburbs: mySuburbs, hasScopeFor } = useModeratorScope();
  const back = homeBackNav(user?.role, user?.platformRole);

  const [tab, setTab] = useState("reports");
  const [reports, setReports] = useState([]);
  const [hidden, setHidden] = useState([]);
  const [notices, setNotices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [schemaHint, setSchemaHint] = useState("");
  const [pendingKey, setPendingKey] = useState(null);
  const [headline, setHeadline] = useState("");
  const [body, setBody] = useState("");
  const [composeSuburbId, setComposeSuburbId] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [quota, setQuota] = useState(null);
  const [pendingResidents, setPendingResidents] = useState([]);
  const [promptFor, promptDialog] = usePromptDialog();

  const canActOnNotice = useCallback(
    (row) =>
      isStaff ||
      (isModerator && Boolean(row?.author_badge) && hasScopeFor(row?.suburb_id, row?.suburb_name)),
    [isStaff, isModerator, hasScopeFor]
  );
  const effectiveComposeSuburbId =
    composeSuburbId || (mySuburbs.length === 1 ? mySuburbs[0].suburb_id : "");
  const effectiveComposeSuburbName =
    mySuburbs.find((s) => s.suburb_id === effectiveComposeSuburbId)?.suburb_name || "";
  const canRestoreHidden = useCallback(
    (row) => (row.hiddenKind === "city_hub_post" ? isStaff || isModerator : canActOnNotice(row)),
    [isStaff, isModerator, canActOnNotice]
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (tab === "reports") {
        const { data, error } = await listCommunityReports("open");
        if (error) {
          if (isRpcNotFoundError(error)) setSchemaHint("Moderation isn't available yet. Please try again later.");
          else toast.error(moderationErrorMessage(error, "Could not load reports."));
          setReports([]);
          return;
        }
        setSchemaHint("");
        setReports(data);
      } else if (tab === "hidden") {
        const [noticesRes, postsRes] = await Promise.all([
          listHiddenAreaBroadcasts(30),
          listHiddenCityHubPosts({ limit: 30 }),
        ]);
        if (noticesRes.error) {
          toast.error(areaBroadcastActionError(noticesRes.error, "Could not load hidden notices."));
        }
        if (postsRes.error) {
          toast.error(moderationErrorMessage(postsRes.error, "Could not load hidden City Hub posts."));
        }
        const noticeRows = (noticesRes.data || []).map((row) => ({ ...row, hiddenKind: "area_broadcast" }));
        const postRows = (postsRes.data || []).map((row) => ({ ...row, hiddenKind: "city_hub_post" }));
        setHidden(
          [...noticeRows, ...postRows].sort((a, b) => String(b.hidden_at || "").localeCompare(String(a.hidden_at || "")))
        );
      } else if (tab === "verifications") {
        const rows = await listPendingResidentsForModerator();
        setSchemaHint("");
        setPendingResidents(rows);
        const q = await getMyAreaBroadcastQuota();
        setQuota(q.data);
      } else {
        const q = await getMyAreaBroadcastQuota();
        setQuota(q.data);
        const { data, error } = await listAreaBroadcasts(30);
        if (error) {
          toast.error(areaBroadcastActionError(error, "Could not load notices."));
          setNotices([]);
          return;
        }
        setNotices(data);
      }
    } finally {
      setLoading(false);
    }
  }, [tab]);

  useEffect(() => {
    void load();
  }, [load, activeOrganizationId]);

  const resolve = async (item, { status, hideContent }) => {
    const reportId = item.report_ids?.[0];
    if (!reportId || pendingKey) return;
    let note = null;
    if (hideContent) {
      note = await promptFor("Reason for hiding (optional, shown to the author):", "");
      if (note === null) return;
    }
    setPendingKey(`${item.content_type}:${item.content_id}`);
    try {
      const { error } = await resolveCommunityReport(reportId, { status, note, hideContent });
      if (error) throw error;
      toast.success(hideContent ? "Hidden and report closed." : "Report dismissed.");
      await load();
    } catch (err) {
      toast.error(moderationErrorMessage(err, "Could not update the report."));
    } finally {
      setPendingKey(null);
    }
  };

  const hide = async (row) => {
    if (pendingKey) return;
    const reason = await promptFor("Reason for hiding (optional, shown to the author):", "");
    if (reason === null) return;
    setPendingKey(row.id);
    try {
      const { error } = await hideAreaBroadcast(row.id, reason);
      if (error) throw error;
      toast.success("Notice hidden.");
      await load();
    } catch (err) {
      toast.error(areaBroadcastActionError(err, "Could not hide notice."));
    } finally {
      setPendingKey(null);
    }
  };

  const restore = async (row) => {
    if (pendingKey) return;
    setPendingKey(row.id);
    try {
      if (row.hiddenKind === "city_hub_post") {
        const { error } = await restoreHiddenCityHubPost(row.id);
        if (error) throw error;
        toast.success("City Hub post restored.");
      } else {
        const { error } = await restoreAreaBroadcast(row.id);
        if (error) throw error;
        toast.success("Notice restored.");
      }
      await load();
    } catch (err) {
      toast.error(
        row.hiddenKind === "city_hub_post"
          ? moderationErrorMessage(err, "Could not restore the post.")
          : areaBroadcastActionError(err, "Could not restore notice.")
      );
    } finally {
      setPendingKey(null);
    }
  };

  const sendBroadcast = async () => {
    if (pendingKey || !headline.trim() || !body.trim()) return;
    setPendingKey("__compose__");
    try {
      const { error } = await postAreaBroadcast({
        headline: headline.trim(),
        body: body.trim(),
        suburbId: effectiveComposeSuburbId || null,
      });
      if (error) throw error;
      toast.success("Broadcast sent to your suburb.");
      setHeadline("");
      setBody("");
      setConfirming(false);
      await load();
    } catch (err) {
      toast.error(areaBroadcastActionError(err, "Could not send broadcast."));
    } finally {
      setPendingKey(null);
    }
  };

  const verifyResident = async (row, action) => {
    if (pendingKey) return;
    setPendingKey(row.user_id);
    try {
      const { data, error } = await moderatorVerifyResident(row.user_id, action);
      if (error) throw error;
      toast.success(
        data?.already_verified
          ? "Already verified."
          : action === "vouch"
            ? data?.method === "vouch"
              ? "Verified by vouches."
              : "Vouch recorded — one more neighbour vouch verifies them."
            : "Resident verified."
      );
      await load();
    } catch (err) {
      toast.error(moderationErrorMessage(err, "Could not update verification."));
    } finally {
      setPendingKey(null);
    }
  };

  return (
    <div className="min-h-screen bg-gray-100 p-4 dark:bg-gray-900 sm:p-6">
      <div className="mx-auto max-w-2xl space-y-4">
        <PageHeader
          title="Moderator tools"
          subtitle="Review reports and keep neighbourhood notices useful."
          backTo={back.backTo}
          backLabel={back.backLabel}
          rightSlot={<ThemeToggle variant="toolbar" />}
        />

        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-teal-700 dark:text-teal-300">Moderator</span>
          {mySuburbs.length ? (
            mySuburbs.map((s) => (
              <span
                key={s.suburb_id}
                className="rounded-full bg-teal-100 px-2 py-0.5 text-[11px] font-medium text-teal-800 dark:bg-teal-900/40 dark:text-teal-200"
              >
                {s.suburb_name || "Your suburb"}
              </span>
            ))
          ) : isStaff ? (
            <span className="text-xs text-gray-500 dark:text-gray-400">All suburbs in this watch</span>
          ) : (
            <span className="text-xs text-amber-700 dark:text-amber-300">
              No suburb assigned yet — ask your NW admin or committee.
            </span>
          )}
        </div>

        <div className="inline-flex flex-wrap rounded-lg border border-gray-200 bg-white p-0.5 text-xs dark:border-gray-700 dark:bg-gray-800">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`rounded-md px-3 py-1 font-medium ${tab === t.key ? "bg-teal-600 text-white" : "text-gray-500 dark:text-gray-400"}`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {schemaHint ? <p className="text-sm text-amber-800 dark:text-amber-200">{schemaHint}</p> : null}
        {loading ? <SkeletonList rows={3} /> : null}

        {!loading && tab === "broadcast" ? (
          <div className="space-y-4">
            <section className={CARD} aria-label="Suburb broadcast">
              <h2 className="mb-2 font-semibold text-gray-900 dark:text-white">Suburb broadcast</h2>
              {mySuburbs.length > 1 ? (
                <label className="mb-3 block text-xs font-medium text-gray-600 dark:text-gray-300">
                  Send to suburb
                  <select
                    value={effectiveComposeSuburbId}
                    onChange={(e) => setComposeSuburbId(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                  >
                    <option value="">Choose your suburb…</option>
                    {mySuburbs.map((s) => (
                      <option key={s.suburb_id} value={s.suburb_id}>
                        {s.suburb_name || "Suburb"}
                      </option>
                    ))}
                  </select>
                </label>
              ) : effectiveComposeSuburbName ? (
                <p className="mb-3 text-xs text-gray-600 dark:text-gray-300">
                  Sending to{" "}
                  <span className="rounded-full bg-teal-100 px-2 py-0.5 font-medium text-teal-800 dark:bg-teal-900/40 dark:text-teal-200">
                    {effectiveComposeSuburbName}
                  </span>
                </p>
              ) : null}
              <label className="block text-sm font-medium text-gray-800 dark:text-gray-100">
                Headline
                <input
                  type="text"
                  value={headline}
                  onChange={(e) => setHeadline(e.target.value.slice(0, 120))}
                  placeholder="Water shutdown Thursday"
                  className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                />
              </label>
              <label className="mt-3 block text-sm font-medium text-gray-800 dark:text-gray-100">
                Message
                <textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value.slice(0, 4000))}
                  rows={5}
                  placeholder="Paste the WhatsApp notice here…"
                  className="mt-1 w-full resize-y rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                />
              </label>
              <button
                type="button"
                disabled={!headline.trim() || !body.trim() || (isModerator && !isStaff && mySuburbs.length > 1 && !effectiveComposeSuburbId)}
                onClick={() => setConfirming(true)}
                className={`mt-3 ${BTN_PRIMARY}`}
              >
                Review broadcast
              </button>
              {!isStaff && quota != null ? (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  {quota > 0
                    ? `You can send ${quota} more notice${quota === 1 ? "" : "s"} in the next 24 hours.`
                    : "You've used today's 3 notices."}
                </p>
              ) : null}
            </section>

            <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-200">Recent notices</h3>
            {notices.length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">No live notices.</p>
            ) : (
              notices.map((row) => (
                <article key={row.id} className={CARD}>
                  <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-gray-400">
                    {row.author_name}
                    <BadgeChip row={row} /> - {formatWatchDateTime(row.created_at) || ""}
                  </p>
                  <p className="font-semibold text-gray-900 dark:text-white">{row.headline}</p>
                  <p className="whitespace-pre-wrap">{row.body}</p>
                  {canActOnNotice(row) || row.author_id === user?.id ? (
                    <div className="mt-3">
                      <button type="button" disabled={pendingKey === row.id} onClick={() => hide(row)} className={BTN}>
                        Moderate · Hide
                      </button>
                    </div>
                  ) : null}
                </article>
              ))
            )}
          </div>
        ) : null}

        {!loading && tab === "verifications" ? (
          pendingResidents.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">
              No pending residents in your suburb(s).
            </p>
          ) : (
            pendingResidents.map((row) => (
              <article key={row.user_id} className={CARD}>
                <p className="font-semibold text-gray-900 dark:text-white">
                  {row.full_name || "Resident"}
                  {row.suburb_name ? (
                    <span className="ml-1 rounded-full bg-teal-100 px-1.5 py-0.5 text-[10px] font-medium normal-case text-teal-800 dark:bg-teal-900/40 dark:text-teal-200">
                      {row.suburb_name}
                    </span>
                  ) : null}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  {row.street_label || ""}
                  {row.vouch_count ? ` · ${row.vouch_count} vouch${row.vouch_count === 1 ? "" : "es"}` : ""}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={pendingKey === row.user_id}
                    onClick={() => verifyResident(row, "verify")}
                    className={BTN_PRIMARY}
                  >
                    Verify
                  </button>
                  <button
                    type="button"
                    disabled={pendingKey === row.user_id || row.vouched_by_me}
                    onClick={() => verifyResident(row, "vouch")}
                    className={BTN}
                  >
                    {row.vouched_by_me ? "Vouched" : "Vouch"}
                  </button>
                </div>
              </article>
            ))
          )
        ) : null}

        {!loading && tab === "reports" ? (
          reports.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">No open reports.</p>
          ) : (
            reports.map((item) => {
              const key = `${item.content_type}:${item.content_id}`;
              const busy = pendingKey === key;
              return (
                <article key={key} className={CARD}>
                  <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-gray-400">
                    {CONTENT_TYPE_LABELS[item.content_type] ? `${CONTENT_TYPE_LABELS[item.content_type]} - ` : ""}
                    {item.report_count} report{item.report_count === 1 ? "" : "s"} -{" "}
                    {(item.reasons || []).map((r) => REASON_LABELS[r] || r).join(", ")}
                    {item.last_reported_at ? ` - ${formatWatchDateTime(item.last_reported_at)}` : ""}
                  </p>
                  <p className="font-semibold text-gray-900 dark:text-white">
                    {item.headline || "Reported item"}
                  </p>
                  {item.author_name ? (
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      By {item.author_name}
                      <BadgeChip row={item} />
                      {item.content_hidden_at ? " - already hidden" : ""}
                    </p>
                  ) : null}
                  {item.body_preview === "Preview hidden" ? (
                    <p className="mt-1 text-xs italic text-gray-500 dark:text-gray-400">Preview hidden</p>
                  ) : item.body_preview ? (
                    <p className="mt-1 whitespace-pre-wrap">{item.body_preview}</p>
                  ) : null}
                  {(item.details || []).length ? (
                    <ul className="mt-2 list-disc pl-5 text-xs text-gray-600 dark:text-gray-300">
                      {item.details.map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                  ) : null}
                  <div className="mt-3 flex flex-wrap gap-2">
                    {item.can_hide && !item.content_hidden_at ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => resolve(item, { status: "actioned", hideContent: true })}
                        className={BTN_PRIMARY}
                      >
                        Hide
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => resolve(item, { status: "dismissed", hideContent: false })}
                      className={BTN}
                    >
                      Dismiss
                    </button>
                  </div>
                  {!item.can_hide && item.content_type === "area_broadcast" ? (
                    <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                      Staff notices can only be hidden by the NW admin or committee.
                    </p>
                  ) : !item.can_hide && !item.content_hidden_at ? (
                    <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                      This item can&apos;t be hidden from here. You can still dismiss the report.
                    </p>
                  ) : null}
                </article>
              );
            })
          )
        ) : null}

        {!loading && tab === "hidden" ? (
          hidden.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">No hidden notices or City Hub posts.</p>
          ) : (
            hidden.map((row) => (
              <article key={`${row.hiddenKind || "area_broadcast"}:${row.id}`} className={CARD}>
                <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-gray-400">
                  {row.hiddenKind === "city_hub_post" ? "City Hub post" : "Area notice"}
                  {row.author_name ? (
                    <>
                      {" - "}
                      {row.author_name}
                      <BadgeChip row={row} />
                    </>
                  ) : null}
                  {` - hidden ${formatWatchDateTime(row.hidden_at) || ""}`}
                </p>
                <p className="font-semibold text-gray-900 dark:text-white">
                  {row.hiddenKind === "city_hub_post" ? row.title || "City Hub post" : row.headline}
                </p>
                <p className="whitespace-pre-wrap">
                  {row.hiddenKind === "city_hub_post" ? row.content_preview : row.body}
                </p>
                {row.hidden_reason ? (
                  <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">Reason: {row.hidden_reason}</p>
                ) : null}
                {canRestoreHidden(row) ? (
                  <div className="mt-3">
                    <button type="button" disabled={pendingKey === row.id} onClick={() => restore(row)} className={BTN}>
                      Restore
                    </button>
                  </div>
                ) : null}
              </article>
            ))
          )
        ) : null}

        {confirming ? (
          <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/50 p-4 sm:items-center" role="presentation">
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="moderator-confirm-title"
              className="w-full max-w-md space-y-3 rounded-2xl border border-gray-200 bg-white p-4 shadow-lg dark:border-gray-700 dark:bg-gray-800"
            >
              <h3 id="moderator-confirm-title" className="text-sm font-semibold text-gray-900 dark:text-white">
                Send this broadcast?
              </h3>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {effectiveComposeSuburbName
                  ? `Only households in ${effectiveComposeSuburbName} are in scope for moderation.`
                  : "Households in this watch will see this notice."}
              </p>
              <p className="text-sm font-semibold text-gray-900 dark:text-white">{headline.trim()}</p>
              <p className="whitespace-pre-wrap text-sm text-gray-800 dark:text-gray-100">{body.trim()}</p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={pendingKey === "__compose__"}
                  onClick={() => setConfirming(false)}
                  className="rounded-lg px-3 py-1.5 text-sm font-medium text-gray-600 hover:underline dark:text-gray-300"
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={pendingKey === "__compose__"}
                  onClick={() => void sendBroadcast()}
                  className="rounded-lg bg-teal-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-teal-700 disabled:opacity-50"
                >
                  {pendingKey === "__compose__" ? "Sending…" : "Send broadcast"}
                </button>
              </div>
            </div>
          </div>
        ) : null}
        {promptDialog}
      </div>
    </div>
  );
}