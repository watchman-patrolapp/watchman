import { useState } from "react";
import toast from "../../utils/notify";
import { supabase } from "../../supabase/client";

/**
 * "Push New Version Alert" panel (notify-app-update Edge Function).
 * Rendered ONLY for global app staff / platform staff; the Edge Function
 * re-checks the same rule server-side and rejects everyone else with 403.
 *
 * Safe two-step flow: Preview (dryRun) first, then a confirmation modal
 * before any live push is sent.
 */

async function invokeAppUpdate(body) {
  const { data, error } = await supabase.functions.invoke("notify-app-update", { body });
  if (error) {
    let payload = null;
    try {
      payload = await error.context?.json?.();
    } catch {
      payload = null;
    }
    const err = new Error(payload?.message || payload?.error || error.message || "Request failed");
    err.status = error.status ?? payload?.status;
    err.payload = payload;
    throw err;
  }
  return data;
}

const inputClass =
  "mt-1 w-full rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm text-gray-900 dark:text-white";
const labelClass = "block text-sm font-medium text-gray-700 dark:text-gray-300";

export default function AppUpdatePushPanel() {
  const [versionCode, setVersionCode] = useState("");
  const [versionName, setVersionName] = useState("");
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [targetMode, setTargetMode] = useState("outdated_only");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [force, setForce] = useState(false);
  const [cooldownBlocked, setCooldownBlocked] = useState(false);

  const buildBody = (dryRun) => ({
    targetVersionCode: Number(versionCode),
    versionName: versionName.trim(),
    ...(title.trim() ? { title: title.trim() } : {}),
    ...(notes.trim() ? { body: notes.trim().slice(0, 200) } : {}),
    targetMode,
    dryRun,
    ...(dryRun ? {} : { force }),
  });

  const validate = () => {
    const code = Number(versionCode);
    if (!Number.isInteger(code) || code < 1) {
      toast.error("Enter a positive target versionCode (e.g. 16).");
      return false;
    }
    if (!versionName.trim()) {
      toast.error("Enter the version name (e.g. 1.0.14).");
      return false;
    }
    return true;
  };

  const runPreview = async () => {
    if (!validate() || busy) return;
    setBusy(true);
    setResult(null);
    setCooldownBlocked(false);
    try {
      const data = await invokeAppUpdate(buildBody(true));
      setPreview(data);
    } catch (err) {
      toast.error(err.message || "Preview failed. Is notify-app-update deployed?");
    } finally {
      setBusy(false);
    }
  };

  const runSend = async () => {
    if (!validate() || busy) return;
    setBusy(true);
    try {
      const data = await invokeAppUpdate(buildBody(false));
      setResult(data);
      setConfirmOpen(false);
      setCooldownBlocked(false);
      setForce(false);
      toast.success(`Update push sent: ${data.sentCount} delivered, ${data.failedCount} failed.`);
    } catch (err) {
      if (err.status === 409 || err.payload?.error === "cooldown") {
        setCooldownBlocked(true);
        toast.error("Already sent for this version within the last hour. Tick “send anyway” to force it.");
      } else {
        toast.error(err.message || "Send failed.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <p className="mb-4 text-sm text-text-tertiary">
        Sends an FCM “new version available” push to Android users. Tapping it opens the Watchman Play Store listing.
        Always preview first — previewing sends nothing.
      </p>

      <div className="grid gap-4 sm:grid-cols-2">
        <label className={labelClass}>
          Target versionCode
          <input
            className={inputClass}
            inputMode="numeric"
            placeholder="e.g. 16"
            value={versionCode}
            onChange={(e) => { setVersionCode(e.target.value); setPreview(null); }}
          />
        </label>
        <label className={labelClass}>
          Version name
          <input
            className={inputClass}
            placeholder="e.g. 1.0.14"
            value={versionName}
            onChange={(e) => { setVersionName(e.target.value); setPreview(null); }}
          />
        </label>
        <label className={labelClass}>
          Title (optional)
          <input
            className={inputClass}
            maxLength={120}
            placeholder={versionName.trim() ? `Watchman ${versionName.trim()} is available` : "Default title"}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className={labelClass}>
          Audience
          <select
            className={inputClass}
            value={targetMode}
            onChange={(e) => { setTargetMode(e.target.value); setPreview(null); }}
          >
            <option value="outdated_only">Outdated Android users only</option>
            <option value="all_android">All Android users</option>
          </select>
        </label>
        <label className={`${labelClass} sm:col-span-2`}>
          Release notes (optional, max 200 characters)
          <textarea
            className={inputClass}
            rows={2}
            maxLength={200}
            placeholder="Short summary shown in the notification, e.g. Security fixes and faster patrol loading."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
          <span className="mt-1 block text-right text-xs text-text-tertiary">{notes.length}/200</span>
        </label>
      </div>

      {preview ? (
        <p className="mt-4 rounded-xl bg-teal-50 dark:bg-teal-900/30 px-4 py-3 text-sm text-teal-900 dark:text-teal-100" role="status">
          Preview: <strong>{preview.recipientCount} users / {preview.tokenCount} devices</strong> would receive
          Watchman {preview.versionName} (versionCode {preview.targetVersionCode})
          {preview.skippedTokenCount ? ` · ${preview.skippedTokenCount} device(s) already up to date or skipped` : ""}.
          Nothing was sent.
        </p>
      ) : null}

      {result ? (
        <p className="mt-4 rounded-xl bg-teal-50 dark:bg-teal-900/30 px-4 py-3 text-sm text-teal-900 dark:text-teal-100" role="status">
          Sent for versionCode {result.targetVersionCode}: <strong>{result.sentCount} delivered</strong>,{" "}
          {result.failedCount} failed, across {result.recipientCount} users / {result.tokenCount} devices.
        </p>
      ) : null}

      {cooldownBlocked ? (
        <p className="mt-4 rounded-xl bg-amber-50 dark:bg-amber-900/30 px-4 py-3 text-sm text-amber-900 dark:text-amber-100" role="alert">
          This version was already pushed within the last hour. Open the confirmation again and tick
          “Send anyway (force)” to send a second time.
        </p>
      ) : null}

      <div className="mt-5 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void runPreview()}
          disabled={busy}
          className="rounded-xl bg-gray-200 dark:bg-gray-700 px-4 py-2 text-sm font-medium text-gray-800 dark:text-gray-100 transition hover:bg-gray-300 dark:hover:bg-gray-600 disabled:opacity-50"
        >
          {busy ? "Working…" : "Preview Recipients (Dry Run)"}
        </button>
        <button
          type="button"
          onClick={() => { if (validate()) setConfirmOpen(true); }}
          disabled={busy}
          className="rounded-xl bg-teal-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-teal-700 disabled:opacity-50"
        >
          Send Update Push
        </button>
      </div>

      {confirmOpen ? (
        <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/50 px-4" role="alertdialog" aria-modal="true" aria-labelledby="app-update-confirm-title">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-xl">
            <h2 id="app-update-confirm-title" className="text-lg font-semibold text-gray-900 dark:text-white">
              Send update push?
            </h2>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
              This sends an FCM notification for <strong>Watchman {versionName.trim()}</strong> (versionCode{" "}
              {versionCode}) to{" "}
              {targetMode === "all_android" ? "all Android users with push tokens" : "Android users on an older version (or with no recorded version)"}
              {preview ? (
                <> — last preview: {preview.recipientCount} users / {preview.tokenCount} devices</>
              ) : null}
              . This cannot be unsent.
            </p>
            <label className="mt-4 flex items-start gap-2 text-sm text-gray-700 dark:text-gray-300">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={force}
                onChange={(e) => setForce(e.target.checked)}
              />
              Send anyway if this version was pushed within the last hour (force)
            </label>
            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmOpen(false)}
                disabled={busy}
                className="rounded-xl bg-gray-200 dark:bg-gray-700 px-4 py-2 text-sm font-medium text-gray-800 dark:text-gray-100 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void runSend()}
                disabled={busy}
                className="rounded-xl bg-teal-600 px-4 py-2 text-sm font-medium text-white hover:bg-teal-700 disabled:opacity-50"
              >
                {busy ? "Sending…" : "Send push"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
