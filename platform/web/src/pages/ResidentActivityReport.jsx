import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Capacitor } from "@capacitor/core";
import {
  FiCamera,
  FiCheck,
  FiChevronDown,
  FiCrosshair,
  FiEye,
  FiLayers,
  FiLoader,
  FiTruck,
  FiVolume2,
  FiX,
} from "react-icons/fi";
import toast from "../utils/notify";
import { useAuth } from "../auth/useAuth";
import { supabase } from "../supabase/client";
import { refreshWidgets } from "../geo/widgetBridge";
import PageHeader from "../components/layout/PageHeader";
import { useScopedOrganization } from "../utils/organizationScope";
import { reverseLabel } from "../utils/nominatimLookup";
import {
  ACTIVITY_TILES,
  MAX_ATTACHMENTS,
  buildResidentReportPayload,
  countOptionalDetails,
  gpsFailureMessage,
  resolveGpsLocationText,
  validateAttachments,
  validateResidentReport,
} from "./residentActivityReportModel";

const TILE_ICONS = {
  eye: FiEye,
  car: FiTruck,
  volume: FiVolume2,
  shapes: FiLayers,
};

function isMissingIncidentColumnError(error) {
  const message = String(error?.message || "");
  return /is_anonymous_tip|legal_acknowledged_at|schema cache/i.test(message);
}

/** One GPS fix: Capacitor Geolocation on native (as in permissionsPrimerStorage), navigator.geolocation on web. */
async function fetchCurrentPosition() {
  if (Capacitor.isNativePlatform()) {
    const { Geolocation } = await import("@capacitor/geolocation");
    let perm = await Geolocation.checkPermissions();
    if (perm.location !== "granted") {
      perm = await Geolocation.requestPermissions();
    }
    if (perm.location !== "granted") {
      throw Object.assign(new Error("Location permission denied"), { code: 1 });
    }
    const position = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: 15000,
    });
    return position.coords;
  }
  if (!navigator.geolocation) {
    throw Object.assign(new Error("Geolocation not supported"), { code: 0 });
  }
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (position) => resolve(position.coords),
      reject,
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    );
  });
}

export default function ResidentActivityReport() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { activeOrganizationId } = useScopedOrganization();
  const [saving, setSaving] = useState(false);
  const [attachments, setAttachments] = useState([]);
  const [previewUrls, setPreviewUrls] = useState({});
  const [locating, setLocating] = useState(false);
  const [gpsError, setGpsError] = useState("");
  const [pinnedCoords, setPinnedCoords] = useState(null);
  const [optionalOpen, setOptionalOpen] = useState(false);
  const fileInputRef = useRef(null);
  const [form, setForm] = useState({
    type: "Suspicious Activity",
    location: "",
    description: "",
    suspectDescription: "",
    vehicleInfo: "",
    anonymousTip: false,
    legalAccepted: false,
  });

  const optionalCount = countOptionalDetails(form);

  useEffect(() => {
    const urls = {};
    attachments.forEach((file) => {
      urls[file.name + file.size + file.lastModified] = URL.createObjectURL(file);
    });
    setPreviewUrls(urls);
    return () => {
      Object.values(urls).forEach((url) => URL.revokeObjectURL(url));
    };
  }, [attachments]);

  const handleAttachmentChange = (event) => {
    const files = Array.from(event.target.files || []);
    // Preserve the existing validation messages/behaviour exactly.
    const error = validateAttachments(files);
    if (error) {
      toast.error(error);
      return;
    }
    setAttachments(files);
  };

  const removeAttachment = (indexToRemove) => {
    setAttachments((prev) => prev.filter((_, index) => index !== indexToRemove));
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleUseGps = async () => {
    if (locating || saving) return;
    setLocating(true);
    setGpsError("");
    try {
      const coords = await fetchCurrentPosition();
      const { latitude, longitude, accuracy } = coords;
      setPinnedCoords({ latitude, longitude, accuracy });
      let label = "";
      try {
        label = await reverseLabel(latitude, longitude);
      } catch {
        label = "";
      }
      const text = resolveGpsLocationText({ latitude, longitude, reverseLabel: label });
      setForm((prev) => ({ ...prev, location: text }));
    } catch (err) {
      setPinnedCoords(null);
      setGpsError(gpsFailureMessage(err));
    } finally {
      setLocating(false);
    }
  };

  const submitReport = async (event) => {
    event.preventDefault();
    if (!user?.id || saving) return;
    const organizationId = activeOrganizationId || user.organizationId;
    const validationError = validateResidentReport({ form, user, organizationId });
    if (validationError) {
      toast.error(validationError);
      return;
    }
    setSaving(true);
    try {
      const now = new Date().toISOString();
      const payload = buildResidentReportPayload({ form, user, organizationId, now });

      let { data: inserted, error } = await supabase.from("incidents").insert(payload).select("id").single();
      if (error && isMissingIncidentColumnError(error) && form.anonymousTip) {
        const fallback = { ...payload };
        delete fallback.is_anonymous_tip;
        delete fallback.legal_acknowledged_at;
        ({ data: inserted, error } = await supabase.from("incidents").insert(fallback).select("id").single());
      }
      if (error || !inserted?.id) throw error || new Error("Could not create report.");

      const uploadedUrls = [];
      if (attachments.length > 0) {
        for (let index = 0; index < attachments.length; index += 1) {
          const file = attachments[index];
          const ext = file.name.split(".").pop() || "bin";
          const safePrefix = file.type.startsWith("video/") ? "video" : "image";
          const filePath = `${inserted.id}/resident_${safePrefix}_${Date.now()}_${index}.${ext}`;

          const { error: uploadErr } = await supabase.storage
            .from("incident-photos")
            .upload(filePath, file);
          if (uploadErr) {
            console.error(uploadErr);
            toast.error("That photo could not be saved. Try again.");
            continue;
          }
          uploadedUrls.push(filePath);
        }
      }

      if (uploadedUrls.length > 0) {
        const { error: mediaErr } = await supabase
          .from("incidents")
          .update({ media_urls: uploadedUrls })
          .eq("id", inserted.id);
        if (mediaErr) {
          console.warn("Resident activity media update:", mediaErr.message);
        }

        const { error: evidenceErr } = await supabase.from("incident_evidence").insert({
          incident_id: inserted.id,
          category: "scene_photos",
          description: "Resident attachment bundle",
          metadata: {
            source: "resident_activity_report",
            attachment_count: uploadedUrls.length,
          },
          media_urls: uploadedUrls,
          submitted_by: user.id,
        });
        if (evidenceErr) {
          console.warn("Resident activity evidence insert:", evidenceErr.message);
        }
      }

      const { error: timelineErr } = await supabase.from("resident_report_events").insert({
        incident_id: inserted.id,
        reporter_id: user.id,
        event_type: "received",
        title: "Report received",
        details: "Your report has been received and is awaiting assignment.",
        actor_user_id: user.id,
        organization_id: organizationId,
      });
      if (timelineErr) {
        console.warn("Resident report timeline insert:", timelineErr.message);
      }

      toast.success("Suspicious activity report submitted.");
      void refreshWidgets();
      navigate("/resident/activity");
    } catch (err) {
      console.error(err);
      toast.error("Could not submit suspicious activity report. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const inputClass =
    "w-full min-h-[44px] rounded-lg border border-gray-300 bg-white p-2.5 text-base text-gray-900 placeholder:text-gray-500 dark:border-gray-600 dark:bg-gray-900 dark:text-white dark:placeholder:text-gray-400";

  return (
    <div className="min-h-screen bg-gray-100 p-4 dark:bg-gray-900 sm:p-6">
      <div className="mx-auto max-w-3xl space-y-4 rounded-xl bg-white p-4 shadow dark:bg-gray-800 sm:p-6">
        <PageHeader
          title="Report suspicious activity"
          subtitle="Resident report channel. Patrollers and admins review and action these submissions."
          backTo="/resident"
          backLabel="Back to resident home"
          className="bg-transparent p-0 shadow-none dark:bg-transparent"
        />

        <section className="rounded-lg border bg-sky-50 p-3 text-sm text-sky-900 dark:border-gray-700 dark:bg-sky-950/20 dark:text-sky-200">
          <p className="font-semibold">When to use this page</p>
          <p className="mt-1">
            Use this for suspicious observations that are not immediate life-threatening emergencies.
            For immediate danger, medical emergency, or active attack, use <strong>SOS</strong>.
          </p>
        </section>

        <form onSubmit={submitReport} className="space-y-4">
          {/* 1. Tap-first category tiles */}
          <fieldset>
            <legend className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-200">
              What type of activity?
            </legend>
            <div role="radiogroup" aria-label="Activity type" className="grid grid-cols-2 gap-2 sm:gap-3">
              {ACTIVITY_TILES.map((tile) => {
                const Icon = TILE_ICONS[tile.icon];
                const selected = form.type === tile.value;
                return (
                  <label key={tile.value} className="block cursor-pointer">
                    <input
                      type="radio"
                      name="activity-type"
                      value={tile.value}
                      checked={selected}
                      onChange={() => setForm((prev) => ({ ...prev, type: tile.value }))}
                      className="sr-only"
                    />
                    <span
                      aria-hidden="true"
                      className={`relative flex min-h-[56px] flex-col items-center justify-center gap-1 rounded-xl border-2 px-2 py-3 text-center text-sm font-semibold focus-within:ring-2 focus-within:ring-sky-500 focus-within:ring-offset-2 dark:focus-within:ring-offset-gray-800 ${
                        selected
                          ? "border-sky-600 bg-sky-100 text-sky-950 ring-2 ring-sky-600 dark:border-sky-400 dark:bg-sky-500/25 dark:text-white dark:ring-sky-400"
                          : "border-gray-300 bg-white text-gray-800 hover:border-gray-400 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100 dark:hover:border-gray-500"
                      }`}
                    >
                      {selected ? (
                        <span className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-sky-600 text-white dark:bg-sky-400 dark:text-gray-900">
                          <FiCheck className="h-3.5 w-3.5" aria-hidden="true" />
                        </span>
                      ) : null}
                      <Icon className="h-6 w-6" aria-hidden="true" />
                      {tile.value}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          {/* 2. Location with one-tap GPS */}
          <div>
            <label htmlFor="resident-report-location" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
              Location
            </label>
            <div className="flex gap-2">
              <input
                id="resident-report-location"
                value={form.location}
                onChange={(e) => {
                  setForm((prev) => ({ ...prev, location: e.target.value }));
                  if (gpsError) setGpsError("");
                }}
                className={`${inputClass} min-w-0 flex-1`}
                placeholder="Street, address or landmark"
                autoComplete="street-address"
                required
              />
              <button
                type="button"
                onClick={handleUseGps}
                disabled={locating || saving}
                aria-busy={locating}
                className="flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-lg border-2 border-sky-600 bg-sky-600 px-3 text-sm font-semibold text-white disabled:opacity-60 dark:border-sky-400 dark:bg-sky-500 dark:text-gray-950"
              >
                {locating ? (
                  <FiLoader className="h-5 w-5 animate-spin" aria-hidden="true" />
                ) : (
                  <FiCrosshair className="h-5 w-5" aria-hidden="true" />
                )}
                {locating ? "Locating…" : "Use my GPS"}
              </button>
            </div>
            {pinnedCoords && !gpsError ? (
              <p className="mt-1 text-xs text-gray-600 dark:text-gray-300" role="status">
                GPS pinned
                {Number.isFinite(pinnedCoords.accuracy) ? ` ±${Math.round(pinnedCoords.accuracy)} m` : ""} — add a
                street or landmark if needed.
              </p>
            ) : null}
            {gpsError ? (
              <p className="mt-1 text-xs font-medium text-red-700 dark:text-red-300" role="alert">
                {gpsError}
              </p>
            ) : null}
          </div>

          {/* 3. Description */}
          <div>
            <label htmlFor="resident-report-description" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-200">
              What did you observe?
            </label>
            <textarea
              id="resident-report-description"
              rows={4}
              value={form.description}
              onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
              className="w-full rounded-lg border border-gray-300 bg-white p-3 text-base text-gray-900 placeholder:text-gray-500 dark:border-gray-600 dark:bg-gray-900 dark:text-white dark:placeholder:text-gray-400"
              placeholder="e.g. A person trying door handles on two parked cars…"
              required
            />
          </div>

          {/* Photo attach */}
          <div className="rounded-lg border border-gray-300 p-3 dark:border-gray-700">
            <span className="mb-2 block text-sm font-medium text-gray-700 dark:text-gray-300">
              Photos or video (optional)
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,video/*"
              multiple
              onChange={handleAttachmentChange}
              className="sr-only"
              aria-label="Attach photos or videos"
              id="resident-report-attachments"
            />
            <label
              htmlFor="resident-report-attachments"
              className="flex min-h-[48px] cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-dashed border-gray-400 bg-gray-50 px-3 text-sm font-semibold text-gray-800 dark:border-gray-500 dark:bg-gray-900 dark:text-gray-100"
            >
              <FiCamera className="h-5 w-5" aria-hidden="true" />
              Tap to attach photos / video
            </label>
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
              Up to {MAX_ATTACHMENTS} files, max 20MB each. Sensitive content is visible to moderation roles only.
            </p>
            {attachments.length > 0 ? (
              <ul className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-5" aria-label="Selected attachments">
                {attachments.map((file, index) => {
                  const key = file.name + file.size + file.lastModified;
                  const isVideo = file.type.startsWith("video/");
                  return (
                    <li key={key} className="relative overflow-hidden rounded-lg border border-gray-300 dark:border-gray-600">
                      {isVideo ? (
                        <span className="flex aspect-square items-center justify-center bg-gray-900 text-xs font-semibold text-white">
                          Video
                        </span>
                      ) : previewUrls[key] ? (
                        <img src={previewUrls[key]} alt={file.name} className="aspect-square w-full object-cover" />
                      ) : (
                        <span className="flex aspect-square items-center justify-center bg-gray-200 text-xs text-gray-700 dark:bg-gray-700 dark:text-gray-200">
                          {file.name}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => removeAttachment(index)}
                        aria-label={`Remove ${file.name}`}
                        className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-full bg-gray-900/80 text-white"
                      >
                        <FiX className="h-4 w-4" aria-hidden="true" />
                      </button>
                      <span className="block truncate px-1 py-1 text-[11px] text-gray-600 dark:text-gray-300">{file.name}</span>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>

          {/* 4. Collapsible optional details */}
          <div className="rounded-lg border border-gray-300 dark:border-gray-700">
            <button
              type="button"
              aria-expanded={optionalOpen}
              aria-controls="resident-report-optional"
              onClick={() => setOptionalOpen((prev) => !prev)}
              className="flex min-h-[48px] w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-semibold text-gray-800 dark:text-gray-100"
            >
              <span className="min-w-0 flex-1">+ Add suspect, vehicle or anonymous options</span>
              {optionalCount > 0 ? (
                <span
                  className="shrink-0 rounded-full bg-sky-600 px-2 py-0.5 text-xs font-bold text-white dark:bg-sky-400 dark:text-gray-900"
                  aria-label={`${optionalCount} optional detail${optionalCount === 1 ? "" : "s"} added`}
                >
                  {optionalCount}
                </span>
              ) : null}
              <FiChevronDown
                className={`h-5 w-5 shrink-0 transition-transform ${optionalOpen ? "rotate-180" : ""}`}
                aria-hidden="true"
              />
            </button>
            {optionalOpen ? (
              <div id="resident-report-optional" className="space-y-3 border-t border-gray-300 p-3 dark:border-gray-700">
                <textarea
                  rows={2}
                  value={form.suspectDescription}
                  onChange={(e) => setForm((prev) => ({ ...prev, suspectDescription: e.target.value }))}
                  className="w-full rounded-lg border border-gray-300 bg-white p-3 text-base text-gray-900 placeholder:text-gray-500 dark:border-gray-600 dark:bg-gray-900 dark:text-white dark:placeholder:text-gray-400"
                  placeholder="Optional suspect description"
                  aria-label="Optional suspect description"
                />
                <input
                  value={form.vehicleInfo}
                  onChange={(e) => setForm((prev) => ({ ...prev, vehicleInfo: e.target.value }))}
                  className={inputClass}
                  placeholder="Optional vehicle details (make, colour, plate)"
                  aria-label="Optional vehicle details"
                />

                <div className="space-y-3 rounded-lg border border-gray-300 p-3 dark:border-gray-700">
                  <div className="flex items-start gap-2">
                    <input
                      id="anonymous-tip"
                      type="checkbox"
                      checked={form.anonymousTip}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          anonymousTip: e.target.checked,
                          legalAccepted: e.target.checked ? prev.legalAccepted : false,
                        }))
                      }
                      className="mt-1 h-5 w-5 shrink-0"
                    />
                    <label htmlFor="anonymous-tip" className="min-h-[44px] text-sm text-gray-700 dark:text-gray-300">
                      Submit as anonymous tip (your identity is hidden from standard operational views).
                    </label>
                  </div>

                  {form.anonymousTip ? (
                    <div className="space-y-2 rounded border border-amber-400 bg-amber-50 p-3 text-xs text-amber-950 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
                      <p className="font-semibold">Legal notice</p>
                      <p>
                        False, misleading, or malicious reports may still be investigated by authorized platform/security
                        administrators under applicable law.
                      </p>
                      <label className="flex min-h-[44px] items-start gap-2">
                        <input
                          type="checkbox"
                          checked={form.legalAccepted}
                          onChange={(e) => setForm((prev) => ({ ...prev, legalAccepted: e.target.checked }))}
                          className="mt-0.5 h-5 w-5 shrink-0"
                        />
                        <span>I understand and accept this legal notice.</span>
                      </label>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          {/* 5. Submit CTA */}
          <button
            type="submit"
            disabled={saving}
            aria-busy={saving}
            className="btn-primary flex min-h-[48px] w-full items-center justify-center gap-2 text-base disabled:opacity-50"
          >
            {saving ? (
              <>
                <FiLoader className="h-5 w-5 animate-spin" aria-hidden="true" /> Submitting…
              </>
            ) : (
              "Submit activity report"
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
