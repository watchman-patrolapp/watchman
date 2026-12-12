/**
 * Account deletion: permanently remove a member's PERSONAL media from Storage.
 *
 * Deleted (personal):
 *   avatars          legacy "<userId>-<timestamp>.jpg" objects and new
 *                    "<userId>/<file>" objects (profile photos)
 *   chat-media       images/voice notes referenced by chat_messages they sent
 *   city-hub-photos  photos and PDFs on their own City Hub posts of type "general"
 *   community-media  photos on their own local service listings ({org}/services/{listing}/...)
 *
 * Never deleted (safety records / shared data):
 *   incident-photos (incident photos and evidence), criminal-photos,
 *   City Hub suspect alerts, pattern and resource posts, City Hub copies of
 *   incident photos, needs/equipment media, emergency-directory, security-branding.
 *
 * Usage: build the plan BEFORE chat_messages and the users row are deleted (the plan
 * reads those rows), then run it only after the auth user has been deleted.
 * Every step logs and continues: a storage failure never blocks account deletion.
 *
 * Ownership (F02/F67): a user-supplied URL in the deleting user's own rows can point
 * at somebody else's object, so a path is only planned for deletion when it is
 * verifiably theirs: the storage.objects owner (owner_id, falling back to the
 * deprecated owner) equals their user id when that metadata is known, AND the path
 * structurally belongs to them/their record (see isStructurallyOwnedPath). Chat
 * legacy uploads are "images/<name>" / "voice/<name>" with no prefix, so for those
 * the storage.objects owner check is the ownership proof; new uploads are
 * "<orgId>/images/<name>" / "<orgId>/voice/<name>" (the org prefix is not a user
 * prefix), so org-prefixed chat media additionally REQUIRE a known storage owner
 * equal to the deleting user. A known foreign owner always vetoes.
 */

// deno-lint-ignore no-explicit-any
type AdminClient = any;

export const AVATARS_BUCKET = 'avatars';
export const CHAT_MEDIA_BUCKET = 'chat-media';
export const CITY_HUB_BUCKET = 'city-hub-photos';
export const COMMUNITY_MEDIA_BUCKET = 'community-media';

/** Buckets this purge may delete from. incident-photos is deliberately absent. */
export const PURGEABLE_BUCKETS = [
  AVATARS_BUCKET,
  CHAT_MEDIA_BUCKET,
  CITY_HUB_BUCKET,
  COMMUNITY_MEDIA_BUCKET,
] as const;

export const REMOVE_BATCH_SIZE = 100;
const PAGE_SIZE = 1000;

export type PurgePlan = {
  userId: string;
  /** bucket -> object paths */
  objects: Record<string, string[]>;
  /** City Hub general posts whose media references must be cleared after removal. */
  cityHubPosts: { id: string; keepPhotos: string[]; keepDocuments: unknown[] }[];
};

export type PurgeResult = {
  removed: Record<string, number>;
  /** Failed Storage removals as bucket/path values, for manual retry. */
  failed: string[];
  postsCleared: number;
};

function cleanPath(raw: string): string | null {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  decoded = decoded.replace(/^\/+/, '');
  if (!decoded || decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) {
    return null;
  }
  return decoded;
}

/**
 * Object path inside `bucket` for a stored value: a full Storage URL (public or signed),
 * "bucket/path", or (when allowBare) a bare path. Values for other buckets return null.
 */
export function objectPathFor(stored: unknown, bucket: string, allowBare = false): string | null {
  if (typeof stored !== 'string') return null;
  const trimmed = stored.trim();
  if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return null;
  const noQuery = trimmed.split('#')[0].split('?')[0];
  const marker = `/${bucket}/`;
  const at = noQuery.lastIndexOf(marker);
  if (at !== -1) return cleanPath(noQuery.slice(at + marker.length));
  if (noQuery.startsWith(`${bucket}/`)) return cleanPath(noQuery.slice(bucket.length + 1));
  if (/^[a-z][a-z0-9+.-]*:/i.test(noQuery)) return null;
  if (!allowBare) return null;
  // A bare path that names another known bucket is not ours.
  const first = noQuery.replace(/^\/+/, '').split('/')[0];
  if (first && first !== bucket && /-(photos|media|private)$|^avatars$/.test(first)) return null;
  return cleanPath(noQuery);
}

/** Legacy avatar objects are "<userId>-<timestamp>.<ext>" at the bucket root. */
export function isOwnAvatarName(name: unknown, userId: string): boolean {
  return typeof name === 'string' && !!userId && name.startsWith(`${userId}-`) && !name.includes('/');
}

/** New-format avatar objects live at "<userId>/<file>" (see avatars RLS). */
export function isOwnAvatarPath(name: unknown, userId: string): boolean {
  if (typeof name !== 'string' || !userId) return false;
  if (isOwnAvatarName(name, userId)) return true;
  const prefix = `${userId}/`;
  if (!name.startsWith(prefix)) return false;
  const rest = name.slice(prefix.length);
  return rest.length > 0 && !rest.includes('..') && !rest.includes('\\');
}

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Chat uploads live under images/ or voice/, optionally below an org-id prefix. */
export function isChatMediaPath(path: string | null): path is string {
  return !!path && /^(images|voice)\/[^/]+$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(images|voice)\/[^/]+$/i.test(path);
}

function isOrgPrefixedChatMediaPath(bucket: string, path: string | null): boolean {
  if (bucket !== CHAT_MEDIA_BUCKET || !path) return false;
  const [first, second] = path.split('/');
  return UUID_LIKE.test(first) && second !== undefined && (second === 'images' || second === 'voice');
}

/**
 * Path-shape ownership, independent of storage.objects metadata:
 *  - chat-media: legacy "images/..." / "voice/...", new "<orgId>/images/..." /
 *    "<orgId>/voice/..." (org prefix is not a user prefix; ownership is proved by
 *    the storage owner check), or a "<userId>/..." prefix. Any other
 *    "<uuid>/<kind>/..." or non-chat shape is foreign.
 *  - city-hub-photos: "<postId>/..." for the deleting user's own post.
 *  - avatars: "<userId>-<timestamp>.<ext>" at the bucket root, or the new
 *    "<userId>/<file>" prefix.
 *  - community-media: "<orgId>/services/<own listingId>/...".
 * Anything with a traversal segment was already rejected by cleanPath.
 */
export function isStructurallyOwnedPath(
  bucket: string,
  path: string | null,
  userId: string,
  scopeId?: string
): path is string {
  if (!path || !userId) return false;
  const p: string = path;
  const firstSegment = p.split('/')[0];
  if (bucket === CHAT_MEDIA_BUCKET) {
    if (p.startsWith(`${userId}/`) && p.split('/').length >= 2) return true;
    return isChatMediaPath(p);
  }
  if (bucket === CITY_HUB_BUCKET) {
    return !!scopeId && firstSegment === scopeId && path.length > scopeId.length + 1;
  }
  if (bucket === AVATARS_BUCKET) return isOwnAvatarPath(path, userId);
  if (bucket === COMMUNITY_MEDIA_BUCKET) {
    return !!scopeId && path.startsWith(`${scopeId}/`) && path.length > scopeId.length + 1;
  }
  return false;
}

/**
 * Combine path-shape ownership with storage.objects ownership.
 * `owner` is the object's owner_id/owner from storage.objects, or undefined when the
 * object/metadata is unknown (legacy rows, lookup unavailable). A known owner must
 * match the deleting user; an unknown owner falls back to the path shape — that is
 * what keeps legitimately uploaded legacy chat media purgeable while planted
 * foreign-owned objects (whose owner IS known) are always skipped.
 */
export function isOwnedStoragePath(opts: {
  bucket: string;
  path: string | null;
  userId: string;
  scopeId?: string;
  owner?: string | null;
}): boolean {
  if (!isStructurallyOwnedPath(opts.bucket, opts.path, opts.userId, opts.scopeId)) return false;
  if (opts.owner !== undefined && opts.owner !== null) return String(opts.owner) === opts.userId;
  // Org-prefixed chat media: the path names an organisation, not the user, so
  // an unknown storage owner cannot prove ownership — require the known owner.
  if (isOrgPrefixedChatMediaPath(opts.bucket, opts.path)) return false;
  return true;
}

/**
 * Owner lookup (service-role) for objects in one bucket.
 * Returns name -> owner (owner_id, else owner), or null when ownership metadata is
 * unavailable (query error / older schema) so callers fall back to path checks.
 * Tries the storage schema proper first, then a plain table name (test fakes).
 */
export async function fetchStorageOwners(
  admin: AdminClient,
  bucket: string,
  paths: string[],
  log = 'account-delete'
): Promise<Map<string, string | null> | null> {
  const unique = [...new Set(paths.filter(Boolean))];
  if (!unique.length) return new Map();
  const owners = new Map<string, string | null>();
  try {
    const makeObjects = () => typeof admin?.schema === 'function'
      ? admin.schema('storage').from('objects')
      : admin.from('storage.objects');
    for (const part of chunk(unique, 200)) {
      let rows: Record<string, unknown>[] | null = null;
      // Column availability varies (owner deprecated in favour of owner_id): retry narrower.
      for (const cols of ['name, owner_id, owner', 'name, owner_id', 'name, owner']) {
        const { data, error } = await makeObjects()
          .select(cols)
          .eq('bucket_id', bucket)
          .in('name', part);
        if (!error) {
          rows = (data || []) as Record<string, unknown>[];
          break;
        }
      }
      if (!rows) {
        console.error(`${log} media purge [storage.objects lookup ${bucket}]: metadata unavailable, using path checks`);
        return null;
      }
      for (const row of rows) {
        if (typeof row?.name !== 'string') continue;
        const raw = row.owner_id ?? row.owner ?? null;
        owners.set(row.name, raw === null || raw === undefined || raw === '' ? null : String(raw));
      }
    }
  } catch (e) {
    console.error(`${log} media purge [storage.objects lookup ${bucket}]:`, e instanceof Error ? e.message : String(e));
    return null;
  }
  return owners;
}

/** Keep only paths passing isOwnedStoragePath, using one batched owner lookup. */
async function filterOwnedPaths(
  admin: AdminClient,
  bucket: string,
  userId: string,
  candidates: { path: string; scopeId?: string }[],
  log: string
): Promise<string[]> {
  if (!candidates.length) return [];
  const owners = await fetchStorageOwners(admin, bucket, candidates.map((c) => c.path), log);
  return candidates
    .filter(({ path, scopeId }) =>
      isOwnedStoragePath({ bucket, path, userId, scopeId, owner: owners?.get(path) })
    )
    .map(({ path }) => path);
}

/** A City Hub document entry is a string or { url, name }. */
export function cityHubDocumentRef(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && typeof (entry as { url?: unknown }).url === 'string') {
    return (entry as { url: string }).url;
  }
  return null;
}

/**
 * Split one general post's media into paths to delete and entries to keep.
 * Copies of incident photos (registry source_bucket = incident-photos) are kept.
 * When `isOwned` is given, entries pointing at objects the deleting user does not
 * own (another post's folder, or a storage.objects owner that is someone else)
 * are kept untouched — account deletion must never remove them (F67).
 */
export function splitCityHubPostMedia(
  post: { id: string; photo_urls?: unknown; document_attachments?: unknown },
  protectedPaths: Set<string>,
  isOwned?: (path: string) => boolean
): { remove: string[]; keepPhotos: string[]; keepDocuments: unknown[] } {
  const remove: string[] = [];
  const keepPhotos: string[] = [];
  const keepDocuments: unknown[] = [];
  const photos = Array.isArray(post.photo_urls) ? post.photo_urls : [];
  for (const stored of photos) {
    const path = objectPathFor(stored, CITY_HUB_BUCKET, true);
    if (!path) continue;
    if (protectedPaths.has(path) || (isOwned && !isOwned(path))) keepPhotos.push(stored as string);
    else remove.push(path);
  }
  const docs = Array.isArray(post.document_attachments) ? post.document_attachments : [];
  for (const entry of docs) {
    const path = objectPathFor(cityHubDocumentRef(entry), CITY_HUB_BUCKET, true);
    if (!path) continue;
    if (protectedPaths.has(path) || (isOwned && !isOwned(path))) keepDocuments.push(entry);
    else remove.push(path);
  }
  return { remove, keepPhotos, keepDocuments };
}

export function chunk<T>(items: T[], size = REMOVE_BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function addPath(plan: PurgePlan, bucket: string, path: string | null) {
  if (!path || !(PURGEABLE_BUCKETS as readonly string[]).includes(bucket)) return;
  const list = (plan.objects[bucket] ||= []);
  if (!list.includes(path)) list.push(path);
}

async function step(label: string, log: string, run: () => Promise<void>) {
  try {
    await run();
  } catch (e) {
    console.error(`${log} media purge [${label}]:`, e instanceof Error ? e.message : String(e));
  }
}

async function listFolder(admin: AdminClient, bucket: string, folder: string, search?: string) {
  const names: string[] = [];
  for (let offset = 0; offset < 20 * PAGE_SIZE; offset += PAGE_SIZE) {
    const { data, error } = await admin.storage
      .from(bucket)
      .list(folder, { limit: PAGE_SIZE, offset, ...(search ? { search } : {}) });
    if (error) throw error;
    // Folders come back with id null; only files are removed.
    for (const entry of data || []) if (entry?.name && entry.id) names.push(entry.name);
    if (!data || data.length < PAGE_SIZE) break;
  }
  return names;
}

/** Read everything needed to purge. Call before chat_messages / users rows are deleted. */
export async function buildAccountMediaPurgePlan(
  admin: AdminClient,
  userId: string,
  log = 'account-delete'
): Promise<PurgePlan> {
  const plan: PurgePlan = { userId, objects: {}, cityHubPosts: [] };
  if (!userId) return plan;

  await step('avatars', log, async () => {
    const candidates: string[] = [];
    // Legacy flat "<userId>-<timestamp>.<ext>" objects at the bucket root.
    for (const name of await listFolder(admin, AVATARS_BUCKET, '', userId)) {
      if (isOwnAvatarName(name, userId)) candidates.push(name);
    }
    // New-format "<userId>/<file>" objects under the user's own prefix folder.
    for (const name of await listFolder(admin, AVATARS_BUCKET, userId)) {
      const path = `${userId}/${name}`;
      if (isOwnAvatarPath(path, userId) && !candidates.includes(path)) candidates.push(path);
    }
    const { data } = await admin.from('users').select('avatar_url').eq('id', userId).maybeSingle();
    // avatar_url may be a legacy full public URL or the new bare object path.
    const path = objectPathFor(data?.avatar_url, AVATARS_BUCKET, true);
    if (path && isOwnAvatarPath(path, userId) && !candidates.includes(path)) candidates.push(path);
    // A planted avatar_url naming somebody else's avatar is vetoed by its known owner.
    for (const owned of await filterOwnedPaths(admin, AVATARS_BUCKET, userId, candidates.map((p) => ({ path: p })), log)) {
      addPath(plan, AVATARS_BUCKET, owned);
    }
  });

  await step('chat-media', log, async () => {
    const candidates: string[] = [];
    for (let from = 0; from < 200 * PAGE_SIZE; from += PAGE_SIZE) {
      const { data, error } = await admin
        .from('chat_messages')
        .select('id, media_url')
        .eq('sender_id', userId)
        .not('media_url', 'is', null)
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      for (const row of data || []) {
        // New rows store the bare object path ("<orgId>/images/..."); legacy
        // rows store full public URLs. Accept both (allowBare), still gated by
        // the ownership checks below.
        const path = objectPathFor(row?.media_url, CHAT_MEDIA_BUCKET, true);
        if (path && !candidates.includes(path)) candidates.push(path);
      }
      if (!data || data.length < PAGE_SIZE) break;
    }
    // sender_id = userId is not proof the object is theirs (a planted media_url can
    // name another member's upload — F02), so require ownership: a known
    // storage.objects owner must be this user, and the path must not carry a
    // foreign user-id prefix. Unknown-owner legacy uploads keep the path check.
    const owned = await filterOwnedPaths(
      admin, CHAT_MEDIA_BUCKET, userId, candidates.map((p) => ({ path: p })), log
    );
    for (const path of candidates) {
      if (!owned.includes(path)) {
        console.error(`${log} media purge [chat-media]: skipped unowned/foreign object ${path}`);
      }
    }
    owned.forEach((path) => addPath(plan, CHAT_MEDIA_BUCKET, path));
  });

  await step('city-hub general posts', log, async () => {
    const { data: posts, error } = await admin
      .from('city_hub_posts')
      .select('id, type, photo_urls, document_attachments')
      .eq('created_by_user_id', userId)
      .eq('type', 'general');
    if (error) throw error;
    const ids = (posts || []).map((p: { id: string }) => p.id);
    if (!ids.length) return;

    // Copies of incident photos stay: incident media is never deleted on account removal.
    const protectedPaths = new Set<string>();
    for (const part of chunk(ids, 200)) {
      const { data: copies, error: copyErr } = await admin
        .from('city_hub_media_copies')
        .select('dest_path, source_bucket')
        .in('post_id', part);
      if (copyErr) throw copyErr; // unknown registry: keep everything for safety
      for (const c of copies || []) {
        if (c?.source_bucket === 'incident-photos' && c.dest_path) protectedPaths.add(c.dest_path);
      }
    }

    // First pass (path shape only) collects every candidate so ownership can be
    // checked in one batched storage.objects lookup; the second pass applies it.
    const structural = (postId: string) => (path: string) =>
      isStructurallyOwnedPath(CITY_HUB_BUCKET, path, userId, postId);
    const candidates: { path: string; scopeId: string }[] = [];
    const strayByPost = new Map<string, string[]>();
    for (const post of posts || []) {
      const { remove } = splitCityHubPostMedia(post, protectedPaths, structural(String(post.id)));
      remove.forEach((path) => candidates.push({ path, scopeId: String(post.id) }));
      // Leftover files in the post folder that no column points at (e.g. failed edits).
      try {
        const strays: string[] = [];
        for (const name of await listFolder(admin, CITY_HUB_BUCKET, String(post.id))) {
          const path = `${post.id}/${name}`;
          if (!protectedPaths.has(path) && !remove.includes(path)) strays.push(path);
        }
        strayByPost.set(String(post.id), strays);
        strays.forEach((path) => candidates.push({ path, scopeId: String(post.id) }));
      } catch (e) {
        console.error(`${log} media purge [city-hub folder]:`, e instanceof Error ? e.message : String(e));
      }
    }
    const ownedPaths = new Set(
      await filterOwnedPaths(admin, CITY_HUB_BUCKET, userId, candidates, log)
    );
    for (const post of posts || []) {
      // Entries failing ownership (other post's folder / foreign owner — F67) stay
      // referenced on the post; they are never deleted by this account's purge.
      const { remove, keepPhotos, keepDocuments } = splitCityHubPostMedia(
        post, protectedPaths,
        (path) => ownedPaths.has(path) && structural(String(post.id))(path)
      );
      remove.forEach((path) => addPath(plan, CITY_HUB_BUCKET, path));
      const strayRemove = (strayByPost.get(String(post.id)) || []).filter((p) => ownedPaths.has(p));
      strayRemove.forEach((path) => addPath(plan, CITY_HUB_BUCKET, path));
      if (remove.length || strayRemove.length) {
        plan.cityHubPosts.push({ id: post.id, keepPhotos, keepDocuments });
      }
    }
  });

  await step('service listings', log, async () => {
    const { data: listings, error } = await admin
      .from('local_service_listings')
      .select('id, organization_id, photo_paths')
      .eq('owner_user_id', userId);
    if (error) throw error;
    const candidates: { path: string; scopeId: string }[] = [];
    for (const listing of listings || []) {
      const folder = `${listing.organization_id}/services/${listing.id}`;
      const photos = Array.isArray(listing.photo_paths) ? listing.photo_paths : [];
      for (const stored of photos) {
        const path = objectPathFor(stored, COMMUNITY_MEDIA_BUCKET, true);
        // Only this listing's own folder; never another feature's media.
        if (path && path.startsWith(`${folder}/`)) candidates.push({ path, scopeId: folder });
      }
      try {
        for (const name of await listFolder(admin, COMMUNITY_MEDIA_BUCKET, folder)) {
          candidates.push({ path: `${folder}/${name}`, scopeId: folder });
        }
      } catch (e) {
        console.error(`${log} media purge [services folder]:`, e instanceof Error ? e.message : String(e));
      }
    }
    // Folder scope is structural ownership; a known foreign storage.objects owner vetoes.
    for (const path of await filterOwnedPaths(admin, COMMUNITY_MEDIA_BUCKET, userId, candidates, log)) {
      addPath(plan, COMMUNITY_MEDIA_BUCKET, path);
    }
  });

  return plan;
}

/**
 * Remove the planned objects in batches, then clear City Hub references to removed files.
 * Missing objects are fine (remove is idempotent). Never throws.
 */
export async function runAccountMediaPurge(
  admin: AdminClient,
  plan: PurgePlan,
  log = 'account-delete'
): Promise<PurgeResult> {
  const result: PurgeResult = { removed: {}, failed: [], postsCleared: 0 };
  for (const bucket of PURGEABLE_BUCKETS) {
    const paths = plan?.objects?.[bucket] || [];
    for (const batch of chunk(paths)) {
      try {
        const { error } = await admin.storage.from(bucket).remove(batch);
        if (error) throw error;
        result.removed[bucket] = (result.removed[bucket] || 0) + batch.length;
      } catch (e) {
        result.failed.push(...batch.map((path) => `${bucket}/${path}`));
        console.error(`${log} media purge [remove ${bucket}]:`, e instanceof Error ? e.message : String(e));
      }
    }
  }
  for (const post of plan?.cityHubPosts || []) {
    try {
      const { error } = await admin
        .from('city_hub_posts')
        .update({ photo_urls: post.keepPhotos, document_attachments: post.keepDocuments })
        .eq('id', post.id)
        .eq('type', 'general');
      if (error) throw error;
      result.postsCleared += 1;
    } catch (e) {
      console.error(`${log} media purge [city-hub post refs]:`, e instanceof Error ? e.message : String(e));
    }
  }
  console.log(`${log} media purge: removed ${JSON.stringify(result.removed)}, failed ${JSON.stringify(result.failed)}, posts cleared ${result.postsCleared}`);
  return result;
}
