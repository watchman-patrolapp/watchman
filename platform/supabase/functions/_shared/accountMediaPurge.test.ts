import { assert, assertEquals } from 'jsr:@std/assert@1';
import {
  buildAccountMediaPurgePlan,
  chunk,
  isChatMediaPath,
  isOwnedStoragePath,
  isOwnAvatarName,
  isOwnAvatarPath,
  isStructurallyOwnedPath,
  objectPathFor,
  runAccountMediaPurge,
  splitCityHubPostMedia,
} from './accountMediaPurge.ts';

const U = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';
const BASE = 'https://x.supabase.co/storage/v1/object';

Deno.test('objectPathFor reads public and signed URLs and bare paths', () => {
  assertEquals(objectPathFor(`${BASE}/public/chat-media/images/img-1.jpg`, 'chat-media'), 'images/img-1.jpg');
  assertEquals(objectPathFor(`${BASE}/sign/city-hub-photos/p1/img_1.jpg?token=abc`, 'city-hub-photos'), 'p1/img_1.jpg');
  assertEquals(objectPathFor('p1/img_1.jpg', 'city-hub-photos'), null);
  assertEquals(objectPathFor('p1/img_1.jpg', 'city-hub-photos', true), 'p1/img_1.jpg');
  assertEquals(objectPathFor('city-hub-photos/p1/a.jpg', 'city-hub-photos', true), 'p1/a.jpg');
  // Never resolves into another bucket (incident photos stay).
  assertEquals(objectPathFor(`${BASE}/public/incident-photos/i1/a.jpg`, 'city-hub-photos', true), null);
  assertEquals(objectPathFor('incident-photos/i1/a.jpg', 'city-hub-photos', true), null);
  assertEquals(objectPathFor('https://lh3.googleusercontent.com/a.jpg', 'avatars'), null);
  assertEquals(objectPathFor('../etc/passwd', 'avatars', true), null);
  assertEquals(objectPathFor(null, 'avatars'), null);
});

Deno.test('avatar and chat path guards', () => {
  assertEquals(isOwnAvatarName(`${U}-1700000000000.jpg`, U), true);
  assertEquals(isOwnAvatarName(`22222222-2222-2222-2222-222222222222-1.jpg`, U), false);
  assertEquals(isOwnAvatarName(`folder/${U}-1.jpg`, U), false);
  // New-format "<userId>/<file>" avatar paths (private avatars rollout).
  assertEquals(isOwnAvatarPath(`${U}/avatar.jpg`, U), true);
  assertEquals(isOwnAvatarPath(`${U}-1700000000000.jpg`, U), true);
  assertEquals(isOwnAvatarPath(`${OTHER}/avatar.jpg`, U), false);
  assertEquals(isOwnAvatarPath(`${U}/../evil.jpg`, U), false);
  assertEquals(isOwnAvatarPath('avatar.jpg', U), false);
  assertEquals(isStructurallyOwnedPath('avatars', `${U}/avatar.jpg`, U), true);
  assertEquals(isStructurallyOwnedPath('avatars', `${OTHER}/avatar.jpg`, U), false);
  assertEquals(isOwnedStoragePath({ bucket: 'avatars', path: `${U}/avatar.jpg`, userId: U, owner: OTHER }), false);
  assertEquals(isOwnedStoragePath({ bucket: 'avatars', path: `${U}/avatar.jpg`, userId: U, owner: U }), true);
  // Bare object paths resolve for avatars; external URLs never do.
  assertEquals(objectPathFor(`${U}/avatar.jpg`, 'avatars', true), `${U}/avatar.jpg`);
  assertEquals(objectPathFor(`${BASE}/public/avatars/${U}/avatar.jpg`, 'avatars', true), `${U}/avatar.jpg`);
  assertEquals(isChatMediaPath('images/img-1.jpg'), true);
  assertEquals(isChatMediaPath('voice/voice-1.webm'), true);
  assertEquals(isChatMediaPath(`${OTHER}/images/img-1.jpg`), true);
  assertEquals(isChatMediaPath(`${OTHER}/voice/voice-1.webm`), true);
  assertEquals(isChatMediaPath(`${OTHER}/videos/x.mp4`), false);
  assertEquals(isChatMediaPath('other/x.jpg'), false);
});

Deno.test('general post media keeps incident-photo copies', () => {
  const post = {
    id: 'p1',
    photo_urls: ['p1/img_1.jpg', 'p1/copy_2.jpg', `${BASE}/public/incident-photos/i1/a.jpg`],
    document_attachments: [{ url: 'p1/pdf_1.pdf', name: 'a.pdf' }, 'p1/pdf_2.pdf'],
  };
  const out = splitCityHubPostMedia(post, new Set(['p1/copy_2.jpg']));
  assertEquals(out.remove, ['p1/img_1.jpg', 'p1/pdf_1.pdf', 'p1/pdf_2.pdf']);
  assertEquals(out.keepPhotos, ['p1/copy_2.jpg']);
  assertEquals(out.keepDocuments, []);
});

Deno.test('ownership: path shape alone never proves a foreign object is ownable (F02/F67)', () => {
  // Chat uploads have no user prefix (storageService.js): shape matches either way,
  // so a known foreign storage.objects owner must veto.
  assertEquals(isStructurallyOwnedPath('chat-media', 'images/img-1.jpg', U), true);
  assertEquals(isOwnedStoragePath({ bucket: 'chat-media', path: 'images/img-1.jpg', userId: U, owner: OTHER }), false);
  assertEquals(isOwnedStoragePath({ bucket: 'chat-media', path: 'images/img-1.jpg', userId: U, owner: U }), true);
  // Unknown owner (legacy object) falls back to the path shape.
  assertEquals(isOwnedStoragePath({ bucket: 'chat-media', path: 'images/img-1.jpg', userId: U, owner: null }), true);
  assertEquals(isOwnedStoragePath({ bucket: 'chat-media', path: 'images/img-1.jpg', userId: U }), true);
  // Org-prefixed chat media: the prefix is an organisation id, not a user id,
  // so the shape passes for any org — ownership is proved (or vetoed) by the
  // known storage.objects owner. Unknown owner cannot prove an org path.
  assertEquals(isStructurallyOwnedPath('chat-media', `${OTHER}/images/img-1.jpg`, U), true);
  assertEquals(isOwnedStoragePath({ bucket: 'chat-media', path: `${OTHER}/images/img-1.jpg`, userId: U, owner: U }), true);
  assertEquals(isOwnedStoragePath({ bucket: 'chat-media', path: `${OTHER}/images/img-1.jpg`, userId: U, owner: null }), false);
  assertEquals(isOwnedStoragePath({ bucket: 'chat-media', path: `${OTHER}/images/img-1.jpg`, userId: U }), false);
  // A bare foreign uuid prefix without an images/voice kind is never chat media.
  assertEquals(isStructurallyOwnedPath('chat-media', `${OTHER}/img.jpg`, U), false);
  assertEquals(isStructurallyOwnedPath('chat-media', `${U}/images/img-1.jpg`, U), true);
  assertEquals(isOwnedStoragePath({ bucket: 'chat-media', path: `${OTHER}/img.jpg`, userId: U, owner: U }), false);
  // City Hub: only the deleting user's own post folder, and still owner-vetoed.
  assertEquals(isStructurallyOwnedPath('city-hub-photos', 'p1/a.jpg', U, 'p1'), true);
  assertEquals(isStructurallyOwnedPath('city-hub-photos', 'p2/a.jpg', U, 'p1'), false);
  assertEquals(isOwnedStoragePath({ bucket: 'city-hub-photos', path: 'p1/a.jpg', userId: U, scopeId: 'p1', owner: OTHER }), false);
  // Traversal never resolves to a deletable path at all.
  assertEquals(objectPathFor(`${BASE}/public/chat-media/images/../../${OTHER}/x.jpg`, 'chat-media'), null);
  assertEquals(objectPathFor(`${BASE}/public/chat-media/%2e%2e/${OTHER}/x.jpg`, 'chat-media'), null);
  assertEquals(objectPathFor('../other-user/x.jpg', 'city-hub-photos', true), null);
  assertEquals(objectPathFor('p1/../../p2/x.jpg', 'city-hub-photos', true), null);
});

Deno.test('general post media keeps entries the deleting user does not own', () => {
  const post = {
    id: 'p1',
    photo_urls: ['p1/own.jpg', 'p2/victim.jpg', 'p1/planted.jpg'],
    document_attachments: [{ url: 'p1/own.pdf', name: 'own.pdf' }, 'p1/planted.pdf'],
  };
  const owned = new Set(['p1/own.jpg', 'p1/own.pdf']);
  const out = splitCityHubPostMedia(post, new Set(), (path) => owned.has(path));
  assertEquals(out.remove, ['p1/own.jpg', 'p1/own.pdf']);
  assertEquals(out.keepPhotos, ['p2/victim.jpg', 'p1/planted.jpg']);
  assertEquals(out.keepDocuments, ['p1/planted.pdf']);
});

Deno.test('chunk splits into batches', () => {
  assertEquals(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assertEquals(chunk([], 2), []);
});

// Minimal fake of the supabase-js query/storage surface used by the purge.
function fakeAdmin(tables: Record<string, Record<string, unknown>[]>, files: Record<string, string[]>, opts: { failRemove?: string } = {}) {
  const removed: Record<string, string[]> = {};
  const updates: { table: string; values: unknown; filters: [string, unknown][] }[] = [];
  function query(table: string) {
    const filters: [string, string, unknown][] = [];
    let updateValues: unknown = null;
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (c: string, v: unknown) => (filters.push(['eq', c, v]), q),
      in: (c: string, v: unknown) => (filters.push(['in', c, v]), q),
      not: (c: string) => (filters.push(['notnull', c, null]), q),
      order: () => q,
      range: () => q,
      update: (v: unknown) => ((updateValues = v), q),
      maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      then: (res: (v: unknown) => unknown) => {
        if (updateValues) {
          updates.push({ table, values: updateValues, filters: filters.map(([, c, v]) => [c, v]) });
          return Promise.resolve({ error: null }).then(res);
        }
        return Promise.resolve({ data: rows(), error: null }).then(res);
      },
    };
    function rows() {
      return (tables[table] || []).filter((r) =>
        filters.every(([op, c, v]) =>
          op === 'eq' ? r[c] === v : op === 'in' ? (v as unknown[]).includes(r[c]) : r[c] != null
        )
      );
    }
    return q;
  }
  return {
    removed,
    updates,
    from: query,
    storage: {
      from: (bucket: string) => ({
        list: (folder: string, o: { search?: string }) => {
          const all = (files[bucket] || []).filter((p) => (folder ? p.startsWith(`${folder}/`) : !p.includes('/')));
          const names = all.map((p) => (folder ? p.slice(folder.length + 1) : p)).filter((n) => !n.includes('/'));
          const hit = o?.search ? names.filter((n) => n.startsWith(o.search!)) : names;
          return Promise.resolve({ data: hit.map((name) => ({ name, id: 'x' })), error: null });
        },
        remove: (paths: string[]) => {
          if (opts.failRemove === bucket) return Promise.resolve({ error: { message: 'boom' } });
          (removed[bucket] ||= []).push(...paths);
          return Promise.resolve({ error: null });
        },
      }),
    },
  };
}

Deno.test('plan + run deletes personal media only and never incident photos', async () => {
  const admin = fakeAdmin(
    {
      users: [{ id: U, avatar_url: `${BASE}/public/avatars/${U}-2.jpg` }],
      chat_messages: [
        { id: 'm1', sender_id: U, media_url: `${BASE}/public/chat-media/images/img-1.jpg` },
        { id: 'm2', sender_id: U, media_url: `${BASE}/public/chat-media/voice/voice-1.webm` },
        { id: 'm3', sender_id: 'other', media_url: `${BASE}/public/chat-media/images/img-9.jpg` },
      ],
      city_hub_posts: [
        { id: 'p1', created_by_user_id: U, type: 'general', photo_urls: ['p1/img_1.jpg', 'p1/copy_1.jpg'], document_attachments: [] },
        { id: 'p2', created_by_user_id: U, type: 'suspect_alert', photo_urls: ['p2/img_1.jpg'], document_attachments: [] },
      ],
      city_hub_media_copies: [{ post_id: 'p1', dest_path: 'p1/copy_1.jpg', source_bucket: 'incident-photos' }],
      local_service_listings: [{ id: 'l1', owner_user_id: U, organization_id: 'o1', photo_paths: ['o1/services/l1/1_0.jpg', 'o1/needs/n1/x.jpg'] }],
    },
    {
      avatars: [`${U}-1.jpg`, `${U}-2.jpg`, 'someone-else-1.jpg'],
      'city-hub-photos': ['p1/img_1.jpg', 'p1/copy_1.jpg', 'p1/stray.jpg', 'p2/img_1.jpg'],
      'community-media': ['o1/services/l1/1_0.jpg', 'o1/services/l1/2_1.jpg', 'o1/needs/n1/x.jpg'],
      'incident-photos': ['i1/a.jpg'],
    }
  );
  const plan = await buildAccountMediaPurgePlan(admin, U, 'test');
  const res = await runAccountMediaPurge(admin, plan, 'test');
  assertEquals(admin.removed['avatars']?.sort(), [`${U}-1.jpg`, `${U}-2.jpg`]);
  assertEquals(admin.removed['chat-media']?.sort(), ['images/img-1.jpg', 'voice/voice-1.webm']);
  assertEquals(admin.removed['city-hub-photos']?.sort(), ['p1/img_1.jpg', 'p1/stray.jpg']);
  assertEquals(admin.removed['community-media']?.sort(), ['o1/services/l1/1_0.jpg', 'o1/services/l1/2_1.jpg']);
  assertEquals(admin.removed['incident-photos'], undefined);
  assertEquals(res.postsCleared, 1);
  assertEquals(admin.updates[0].values, { photo_urls: ['p1/copy_1.jpg'], document_attachments: [] });
});

Deno.test('a storage failure is logged, returned as bucket paths, and never throws', async () => {
  const admin = fakeAdmin({ users: [{ id: U, avatar_url: null }] }, { avatars: [`${U}-1.jpg`] }, { failRemove: 'avatars' });
  const plan = await buildAccountMediaPurgePlan(admin, U, 'test');
  const res = await runAccountMediaPurge(admin, plan, 'test');
  assertEquals(res.failed, [`avatars/${U}-1.jpg`]);
});

Deno.test('a broken client during planning yields an empty plan, not an error', async () => {
  const broken = { from: () => { throw new Error('down'); }, storage: { from: () => { throw new Error('down'); } } };
  const plan = await buildAccountMediaPurgePlan(broken, U, 'test');
  assertEquals(plan.objects, {});
  const res = await runAccountMediaPurge(broken, { userId: U, objects: { avatars: ['a'] }, cityHubPosts: [] }, 'test');
  assertEquals(res.failed, ['avatars/a']);
});

Deno.test('planted foreign-owned chat/City Hub media is skipped, own media still purged (F02/F67)', async () => {
  const admin = fakeAdmin(
    {
      users: [{ id: U, avatar_url: `${BASE}/public/avatars/${U}-2.jpg` }],
      chat_messages: [
        { id: 'm1', sender_id: U, media_url: `${BASE}/public/chat-media/images/own.jpg` },
        { id: 'm2', sender_id: U, media_url: `${BASE}/public/chat-media/images/legacy.jpg` },
        // Planted in the deleting user's own message, but owned by someone else:
        { id: 'm3', sender_id: U, media_url: `${BASE}/public/chat-media/images/victim.jpg` },
        { id: 'm4', sender_id: U, media_url: `${BASE}/public/chat-media/${OTHER}/images/foreign.jpg` },
        { id: 'm5', sender_id: U, media_url: `${BASE}/public/chat-media/images/../../${OTHER}/x.jpg` },
        // New canonical stored path: bare "<orgId>/images/..." owned by this user.
        { id: 'm6', sender_id: U, media_url: `${OTHER}/images/org-owned.jpg` },
        // Org-prefixed but owner unknown: shape alone cannot prove ownership.
        { id: 'm7', sender_id: U, media_url: `${OTHER}/voice/org-unknown.webm` },
      ],
      city_hub_posts: [{
        id: 'p1', created_by_user_id: U, type: 'general',
        photo_urls: ['p1/own.jpg', 'p1/planted.jpg', 'p2/victim.jpg'],
        document_attachments: [{ url: 'p1/own.pdf', name: 'own.pdf' }, 'p1/planted.pdf'],
      }],
      city_hub_media_copies: [],
      local_service_listings: [],
      'storage.objects': [
        { bucket_id: 'chat-media', name: 'images/own.jpg', owner_id: U },
        { bucket_id: 'chat-media', name: 'images/victim.jpg', owner_id: OTHER },
        { bucket_id: 'chat-media', name: `${OTHER}/images/foreign.jpg`, owner: OTHER },
        { bucket_id: 'chat-media', name: `${OTHER}/images/org-owned.jpg`, owner_id: U },
        { bucket_id: 'city-hub-photos', name: 'p1/own.jpg', owner_id: U },
        { bucket_id: 'city-hub-photos', name: 'p1/planted.jpg', owner_id: OTHER },
        { bucket_id: 'city-hub-photos', name: 'p2/victim.jpg', owner_id: OTHER },
        { bucket_id: 'city-hub-photos', name: 'p1/own.pdf', owner_id: U },
        { bucket_id: 'city-hub-photos', name: 'p1/planted.pdf', owner_id: OTHER },
        { bucket_id: 'city-hub-photos', name: 'p1/stray-own.jpg', owner_id: U },
        { bucket_id: 'city-hub-photos', name: 'p1/stray-foreign.jpg', owner_id: OTHER },
        { bucket_id: 'avatars', name: `${U}-2.jpg`, owner_id: U },
      ],
    },
    {
      avatars: [`${U}-2.jpg`, `${OTHER}-1.jpg`],
      'city-hub-photos': ['p1/own.jpg', 'p1/planted.jpg', 'p1/stray-own.jpg', 'p1/stray-foreign.jpg', 'p2/victim.jpg'],
    }
  );
  const plan = await buildAccountMediaPurgePlan(admin, U, 'test');
  await runAccountMediaPurge(admin, plan, 'test');
  // Own-owned and unknown-owner legacy chat media are purged; foreign-owned are not.
  // Org-prefixed media purging requires a known owner equal to the user.
  assertEquals(admin.removed['chat-media']?.sort(), [`${OTHER}/images/org-owned.jpg`, 'images/legacy.jpg', 'images/own.jpg']);
  assertEquals(admin.removed['avatars']?.sort(), [`${U}-2.jpg`]);
  assertEquals(admin.removed['city-hub-photos']?.sort(), ['p1/own.jpg', 'p1/own.pdf', 'p1/stray-own.jpg']);
  // Foreign City Hub references stay on the post instead of being deleted/cleared.
  assertEquals(admin.updates[0].values, {
    photo_urls: ['p1/planted.jpg', 'p2/victim.jpg'],
    document_attachments: ['p1/planted.pdf'],
  });
});

Deno.test('plan purges new-format <userId>/<file> avatars plus legacy flat avatars', async () => {
  const admin = fakeAdmin(
    {
      // New canonical stored value: the bare object path.
      users: [{ id: U, avatar_url: `${U}/current.jpg` }],
      chat_messages: [],
      city_hub_posts: [],
      city_hub_media_copies: [],
      local_service_listings: [],
    },
    {
      avatars: [`${U}-1.jpg`, `${U}/current.jpg`, `${U}/stray.jpg`, `${OTHER}/victim.jpg`, 'someone-else-1.jpg'],
    }
  );
  const plan = await buildAccountMediaPurgePlan(admin, U, 'test');
  await runAccountMediaPurge(admin, plan, 'test');
  assertEquals(admin.removed['avatars']?.sort(), [`${U}-1.jpg`, `${U}/current.jpg`, `${U}/stray.jpg`]);
});

Deno.test('account deletion purges media before deleting referenced rows', async () => {
  for (const entry of ['delete-my-account', 'admin-delete-user']) {
    const source = await Deno.readTextFile(new URL(`../${entry}/index.ts`, import.meta.url));
    const authDelete = source.indexOf('auth.admin.deleteUser(targetId)');
    const mediaPurge = source.indexOf('runAccountMediaPurge(supabaseAdmin, mediaPlan');
    const chatCleanup = source.indexOf("safeCleanup('chat_messages'");
    const profileDelete = source.indexOf("from('users').delete().eq('id', targetId)");
    assert(authDelete !== -1 && mediaPurge !== -1 && chatCleanup !== -1 && profileDelete !== -1);
    assert(authDelete < mediaPurge);
    assert(mediaPurge < chatCleanup);
    assert(chatCleanup < profileDelete);
  }
});
