export const INCIDENT_PHOTOS_BUCKET = "incident-photos";
export const COMMUNITY_MEDIA_BUCKET = "community-media";
export const CITY_HUB_PHOTO_BUCKET = "city-hub-photos";
export const CHAT_MEDIA_BUCKET = "chat-media";
export const AVATARS_BUCKET = "avatars";

export const PRIVATE_MEDIA_BUCKETS = [
  INCIDENT_PHOTOS_BUCKET,
  COMMUNITY_MEDIA_BUCKET,
  CITY_HUB_PHOTO_BUCKET,
  CHAT_MEDIA_BUCKET,
  AVATARS_BUCKET,
];

/** Chat uploads are `<org_id>/images/...` (new) or `images/...` (legacy). */
export const CHAT_MEDIA_KINDS = ["images", "voice"];

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Canonical chat-media object path for a new upload:
 * `${orgId}/${kind}/${fileName}`. Returns null for a missing/non-UUID org,
 * an unknown kind, or a file name that is not a single safe path segment.
 */
export function chatMediaObjectPath(orgId, kind, fileName) {
  if (typeof orgId !== "string" || !UUID_LIKE.test(orgId.trim())) return null;
  if (!CHAT_MEDIA_KINDS.includes(kind)) return null;
  if (typeof fileName !== "string") return null;
  const name = fileName.trim();
  if (
    !name ||
    name.startsWith("/") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.includes("\0")
  ) {
    return null;
  }
  return `${orgId.trim()}/${kind}/${name}`;
}

/** True when `stored` resolves to a chat-media object (URL or bare path). */
export function isChatMediaRef(stored) {
  return resolveMediaRef(stored, CHAT_MEDIA_BUCKET)?.bucket === CHAT_MEDIA_BUCKET;
}

/**
 * Canonical avatar object path for a new upload: `${userId}/${fileName}`.
 * Returns null for a missing/non-UUID user, or a file name that is not a
 * single safe path segment.
 */
export function avatarObjectPath(userId, fileName) {
  if (typeof userId !== "string" || !UUID_LIKE.test(userId.trim())) return null;
  if (typeof fileName !== "string") return null;
  const name = fileName.trim();
  if (
    !name ||
    name.startsWith("/") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.includes("\0")
  ) {
    return null;
  }
  return `${userId.trim()}/${name}`;
}

/**
 * True when `stored` resolves to an avatars object: a legacy full public (or
 * signed) URL, a `avatars/<path>` ref, or a bare object path such as
 * `<user_id>/<file>` or a legacy flat `<user_id>-<timestamp>.jpg`. External
 * (OAuth/other-host) URLs and blob:/data: previews are not avatar refs.
 */
export function isAvatarRef(stored) {
  if (typeof stored !== "string") return false;
  const trimmed = stored.trim();
  if (!trimmed || trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return false;
  return resolveMediaRef(trimmed, AVATARS_BUCKET)?.bucket === AVATARS_BUCKET;
}

/** `{ bucket: "avatars", path }` for an avatar ref, or null. */
export function resolveAvatarRef(stored) {
  return isAvatarRef(stored) ? resolveMediaRef(stored, AVATARS_BUCKET) : null;
}

function sanitizeObjectPath(raw) {
  if (!raw) return null;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  if (
    !decoded ||
    decoded.startsWith("/") ||
    decoded.includes("..") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    return null;
  }
  return decoded;
}

/**
 * Turn a stored public URL or object path into `{ bucket, path }`.
 * Bare paths need `defaultBucket` because they do not name a bucket.
 * A URL for a different bucket returns null.
 */
export function resolveMediaRef(stored, defaultBucket = null) {
  if (typeof stored !== "string") return null;
  const trimmed = stored.trim();
  if (!trimmed || trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return null;

  const noQuery = trimmed.split("#")[0].split("?")[0];

  for (const bucket of PRIVATE_MEDIA_BUCKETS) {
    const marker = `/${bucket}/`;
    const at = noQuery.lastIndexOf(marker);
    if (at !== -1) {
      const path = sanitizeObjectPath(noQuery.slice(at + marker.length));
      return path ? { bucket, path } : null;
    }
    const prefix = `${bucket}/`;
    if (noQuery.startsWith(prefix)) {
      const path = sanitizeObjectPath(noQuery.slice(prefix.length));
      return path ? { bucket, path } : null;
    }
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(noQuery)) return null;
  if (!defaultBucket || !PRIVATE_MEDIA_BUCKETS.includes(defaultBucket)) return null;
  const path = sanitizeObjectPath(noQuery.replace(/^\/+/, ""));
  return path ? { bucket: defaultBucket, path } : null;
}

/** `bucket/object/path` so a mixed column can remember which bucket a file came from. */
export function prefixedMediaRef(stored, defaultBucket) {
  const ref = resolveMediaRef(stored, defaultBucket);
  if (!ref) return null;
  return `${ref.bucket}/${ref.path}`;
}

/** Object path only. Use when the column is known to belong to one bucket. */
export function bareMediaPath(stored, defaultBucket) {
  return resolveMediaRef(stored, defaultBucket)?.path ?? null;
}
