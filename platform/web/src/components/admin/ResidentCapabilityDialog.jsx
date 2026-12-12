import { useEffect, useState } from "react";
import toast from "../../utils/notify";
import { CAPABILITIES } from "../../auth/capabilities";
import { useAuth } from "../../auth/useAuth";
import { normalizeAppRole } from "../../auth/roleMatrix";
import {
  capabilityErrorMessage,
  grantCapability,
  listOrgSuburbsForCapability,
} from "../../utils/orgCapabilities";

const ALL_OPTIONS = [
  { value: CAPABILITIES.RESIDENT_BROADCASTER, label: "Street rep", hint: "Can post up to 3 neighbourhood notices a day." },
  { value: CAPABILITIES.RESIDENT_MODERATOR, label: "Moderator", hint: "Street rep, plus hides resident notices and handles reports — only in the selected suburb(s)." },
  { value: CAPABILITIES.EQUIPMENT_CUSTODIAN, label: "Equipment custodian", hint: "Watch members only. Looks after shared equipment." },
];

/**
 * Drawer/modal: assign a resident responsibility in the working neighbourhood.
 * NW admins and active committee members can appoint Moderators/Street reps;
 * committee never sees Equipment custodian (enforced server-side too).
 */
export default function ResidentCapabilityDialog({ target, onClose, onGranted }) {
  const { user } = useAuth();
  const appointerRole = normalizeAppRole(user?.role);
  const isCommitteeOnly =
    appointerRole === "committee" && !user?.platformRole;
  const options = ALL_OPTIONS.filter(
    (o) => !(isCommitteeOnly && o.value === CAPABILITIES.EQUIPMENT_CUSTODIAN)
  );

  const [capability, setCapability] = useState(CAPABILITIES.RESIDENT_BROADCASTER);
  const [title, setTitle] = useState("");
  const [expires, setExpires] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [suburbs, setSuburbs] = useState([]);
  const [selectedSuburbs, setSelectedSuburbs] = useState([]);
  const [suburbsHint, setSuburbsHint] = useState("");

  useEffect(() => {
    if (!target) return;
    let alive = true;
    (async () => {
      const { data, error } = await listOrgSuburbsForCapability();
      if (!alive) return;
      if (error) {
        setSuburbsHint("Suburbs aren't available yet — assigning a Moderator may need the latest update.");
        return;
      }
      setSuburbs(data || []);
      // Auto-select when the watch has only one suburb.
      if ((data || []).length === 1) setSelectedSuburbs([data[0].suburb_id]);
    })();
    return () => {
      alive = false;
    };
  }, [target]);

  if (!target) return null;

  const isModerator = capability === CAPABILITIES.RESIDENT_MODERATOR;
  const moderatorBlocked = isModerator && suburbs.length > 0 && selectedSuburbs.length === 0;

  const toggleSuburb = (id) =>
    setSelectedSuburbs((prev) => (prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]));

  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    if (moderatorBlocked) {
      toast.error("Choose at least one suburb for this moderator.");
      return;
    }
    setBusy(true);
    try {
      const expiresAt = expires ? new Date(`${expires}T23:59:59+02:00`).toISOString() : null;
      const { error } = await grantCapability({
        userId: target.uid,
        capability,
        title,
        note,
        expiresAt,
        suburbIds: isModerator ? selectedSuburbs : null,
      });
      if (error) throw error;
      toast.success("Responsibility assigned. They have been notified.");
      onGranted?.();
      onClose?.();
    } catch (err) {
      toast.error(capabilityErrorMessage(err, "Could not assign."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/50 p-4 sm:items-center" role="presentation">
      <form
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-labelledby="resident-cap-title"
        className="max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-2xl border border-gray-200 bg-white p-4 shadow-lg dark:border-gray-700 dark:bg-gray-800"
      >
        <h3 id="resident-cap-title" className="text-sm font-semibold text-gray-900 dark:text-white">
          Resident roles - {target.fullName || "resident"}
        </h3>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          NW Admins and Committee members can appoint Moderators.
        </p>
        <fieldset className="space-y-2">
          {options.map((o) => (
            <label key={o.value} className="flex items-start gap-2 text-sm text-gray-800 dark:text-gray-100">
              <input
                type="radio"
                name="resident-cap"
                value={o.value}
                checked={capability === o.value}
                onChange={() => setCapability(o.value)}
                className="mt-1"
              />
              <span>
                <span className="font-medium">{o.label}</span>
                <span className="block text-xs text-gray-500 dark:text-gray-400">{o.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>

        {isModerator ? (
          <fieldset className="space-y-2 rounded-xl border border-gray-200 p-3 dark:border-gray-700">
            <legend className="px-1 text-sm font-medium text-gray-800 dark:text-gray-100">
              Suburb(s) — Moderator works only here
            </legend>
            {suburbsHint ? (
              <p className="text-xs text-amber-700 dark:text-amber-300">{suburbsHint}</p>
            ) : suburbs.length === 0 ? (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                No suburbs loaded. Leave unselected only if this watch has a single suburb.
              </p>
            ) : (
              suburbs.map((s) => (
                <label key={s.suburb_id} className="flex items-center gap-2 text-sm text-gray-800 dark:text-gray-100">
                  <input
                    type="checkbox"
                    checked={selectedSuburbs.includes(s.suburb_id)}
                    onChange={() => toggleSuburb(s.suburb_id)}
                  />
                  <span>
                    {s.suburb_name || "Suburb"}
                    {s.is_primary ? (
                      <span className="ml-1 rounded-full bg-teal-100 px-1.5 py-0.5 text-[10px] font-medium text-teal-800 dark:bg-teal-900/40 dark:text-teal-200">
                        Main suburb
                      </span>
                    ) : null}
                  </span>
                </label>
              ))
            )}
            {moderatorBlocked ? (
              <p className="text-xs text-red-600 dark:text-red-400">Choose at least one suburb.</p>
            ) : null}
          </fieldset>
        ) : null}

        <label className="block text-sm font-medium text-gray-800 dark:text-gray-100">
          Title (optional)
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value.slice(0, 60))}
            placeholder="Street rep - Oak Avenue"
            className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          />
        </label>
        <label className="block text-sm font-medium text-gray-800 dark:text-gray-100">
          Ends on (optional)
          <input
            type="date"
            value={expires}
            onChange={(e) => setExpires(e.target.value)}
            className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          />
        </label>
        <label className="block text-sm font-medium text-gray-800 dark:text-gray-100">
          Note for admins (optional)
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value.slice(0, 500))}
            rows={2}
            className="mt-1 w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          />
        </label>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-lg px-3 py-1.5 text-sm font-medium text-gray-600 hover:underline dark:text-gray-300"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || moderatorBlocked}
            className="rounded-lg bg-teal-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-teal-700 disabled:opacity-50"
          >
            {busy ? "Assigning…" : "Assign"}
          </button>
        </div>
      </form>
    </div>
  );
}
