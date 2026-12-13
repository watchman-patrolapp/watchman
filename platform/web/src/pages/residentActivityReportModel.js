export const ACTIVITY_TYPES = [
  "Suspicious Activity",
  "Suspicious Vehicle",
  "Noise Complaint",
  "Other",
];

/** Tile metadata — `value` must stay byte-identical to the stored incident type. */
export const ACTIVITY_TILES = [
  { value: "Suspicious Activity", icon: "eye" },
  { value: "Suspicious Vehicle", icon: "car" },
  { value: "Noise Complaint", icon: "volume" },
  { value: "Other", icon: "shapes" },
];

export const MAX_ATTACHMENTS = 5;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export function validateResidentReport({ form, user, organizationId }) {
  if (!form.location.trim() || !form.description.trim()) {
    return "Location and description are required.";
  }
  if (form.anonymousTip && !form.legalAccepted) {
    return "You must accept the legal notice for anonymous tips.";
  }
  if (!organizationId) {
    return "Select or join a neighbourhood before submitting a report.";
  }
  if (!user?.id) return null;
  return null;
}

/**
 * Exact Supabase `incidents` insert payload used before the quick-sheet UI.
 * Anonymous-only columns are added only for anonymous tips (with the
 * missing-column fallback handled by the caller, as before).
 */
export function buildResidentReportPayload({ form, user, organizationId, now }) {
  const payload = {
    incident_date: now,
    submitted_at: now,
    location: form.location.trim(),
    type: form.type,
    description: form.description.trim(),
    suspect_description: form.suspectDescription.trim() || null,
    vehicle_info: form.vehicleInfo.trim() || null,
    submitted_by: user.id,
    submitted_by_name: form.anonymousTip
      ? "Anonymous resident"
      : user.fullName || user.email || "Resident",
    reporter_id: user.id,
    organization_id: organizationId,
    status: "pending",
    title: form.type,
  };
  if (form.anonymousTip) {
    payload.is_anonymous_tip = true;
    payload.legal_acknowledged_at = now;
  }
  return payload;
}

export function validateAttachments(files) {
  const list = Array.from(files || []);
  if (list.length > MAX_ATTACHMENTS) {
    return `Attach up to ${MAX_ATTACHMENTS} files.`;
  }
  const invalid = list.find(
    (file) => !file.type.startsWith("image/") && !file.type.startsWith("video/"),
  );
  if (invalid) return `${invalid.name} is not an image/video file.`;
  const tooLarge = list.find((file) => file.size > MAX_ATTACHMENT_BYTES);
  if (tooLarge) return `${tooLarge.name} is larger than 20MB.`;
  return null;
}

export function countOptionalDetails(form) {
  let count = 0;
  if (form.suspectDescription?.trim()) count += 1;
  if (form.vehicleInfo?.trim()) count += 1;
  if (form.anonymousTip) count += 1;
  return count;
}

/** Human, non-blocking GPS failure copy keyed by GeolocationPositionError code. */
export function gpsFailureMessage(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  if (code === 1) {
    return "Location permission was denied. You can type the street or landmark instead.";
  }
  if (code === 3) {
    return "Could not get a GPS fix in time. Check your signal, or type the street or landmark instead.";
  }
  if (code === 0 || code === 2) {
    return "GPS is not available on this device. Please type the street or landmark instead.";
  }
  return "Couldn’t get your GPS location. Check that location is allowed, or type the street or landmark instead.";
}

export function formatCoordinateLabel(latitude, longitude) {
  return `${Number(latitude).toFixed(5)}, ${Number(longitude).toFixed(5)}`;
}

/** Prefer a clean reverse-geocoded street label; fall back to coordinates. */
export function resolveGpsLocationText({ latitude, longitude, reverseLabel }) {
  const label = typeof reverseLabel === "string" ? reverseLabel.trim() : "";
  if (label && label !== "—") return label;
  return formatCoordinateLabel(latitude, longitude);
}
