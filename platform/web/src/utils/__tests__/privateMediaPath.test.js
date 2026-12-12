import assert from "node:assert/strict";
import test from "node:test";
import {
  AVATARS_BUCKET,
  CHAT_MEDIA_BUCKET,
  CITY_HUB_PHOTO_BUCKET,
  COMMUNITY_MEDIA_BUCKET,
  INCIDENT_PHOTOS_BUCKET,
  avatarObjectPath,
  bareMediaPath,
  chatMediaObjectPath,
  isAvatarRef,
  isChatMediaRef,
  prefixedMediaRef,
  resolveAvatarRef,
  resolveMediaRef,
} from "../privateMediaPath.js";

const INCIDENT_URL =
  "https://example.supabase.co/storage/v1/object/public/incident-photos/abc-incident/entry/1.jpg?token=ignored";

test("public incident URL becomes the object path", () => {
  assert.deepEqual(resolveMediaRef(INCIDENT_URL), {
    bucket: INCIDENT_PHOTOS_BUCKET,
    path: "abc-incident/entry/1.jpg",
  });
  assert.equal(bareMediaPath(INCIDENT_URL, INCIDENT_PHOTOS_BUCKET), "abc-incident/entry/1.jpg");
});

test("bare path uses the caller's bucket and a second pass stays stable", () => {
  const path = "org/needs/item/1.webp";
  assert.equal(bareMediaPath(path, COMMUNITY_MEDIA_BUCKET), path);
  assert.equal(bareMediaPath(bareMediaPath(path, COMMUNITY_MEDIA_BUCKET), COMMUNITY_MEDIA_BUCKET), path);
});

test("prefixed city hub path round-trips", () => {
  const stored = prefixedMediaRef("post/copy_1.jpg", CITY_HUB_PHOTO_BUCKET);
  assert.equal(stored, "city-hub-photos/post/copy_1.jpg");
  assert.deepEqual(resolveMediaRef(stored), {
    bucket: CITY_HUB_PHOTO_BUCKET,
    path: "post/copy_1.jpg",
  });
});

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const CHAT_PUBLIC_URL =
  "https://example.supabase.co/storage/v1/object/public/chat-media/images/img-1.jpg";

test("legacy public chat-media URL becomes the object path", () => {
  assert.deepEqual(resolveMediaRef(CHAT_PUBLIC_URL), {
    bucket: CHAT_MEDIA_BUCKET,
    path: "images/img-1.jpg",
  });
  assert.equal(bareMediaPath(CHAT_PUBLIC_URL, CHAT_MEDIA_BUCKET), "images/img-1.jpg");
  assert.equal(isChatMediaRef(CHAT_PUBLIC_URL), true);
});

test("org-prefixed chat paths resolve with and without the bucket prefix", () => {
  const path = `${ORG_ID}/voice/voice-1.webm`;
  assert.deepEqual(resolveMediaRef(path, CHAT_MEDIA_BUCKET), {
    bucket: CHAT_MEDIA_BUCKET,
    path,
  });
  assert.deepEqual(resolveMediaRef(`chat-media/${path}`), {
    bucket: CHAT_MEDIA_BUCKET,
    path,
  });
  assert.equal(
    resolveMediaRef(`https://example.supabase.co/storage/v1/object/sign/chat-media/${path}?token=x`)?.path,
    path
  );
  assert.equal(isChatMediaRef(path), true);
  assert.equal(isChatMediaRef("https://lh3.googleusercontent.com/a.jpg"), false);
  assert.equal(isChatMediaRef("blob:http://localhost/preview"), false);
});

test("chatMediaObjectPath builds org-prefixed upload paths and rejects bad parts", () => {
  assert.equal(
    chatMediaObjectPath(ORG_ID, "images", "img-1.jpg"),
    `${ORG_ID}/images/img-1.jpg`
  );
  assert.equal(
    chatMediaObjectPath(ORG_ID, "voice", "voice-1.webm"),
    `${ORG_ID}/voice/voice-1.webm`
  );
  assert.equal(chatMediaObjectPath("", "images", "img-1.jpg"), null);
  assert.equal(chatMediaObjectPath("not-a-uuid", "images", "img-1.jpg"), null);
  assert.equal(chatMediaObjectPath(ORG_ID, "videos", "x.mp4"), null);
  assert.equal(chatMediaObjectPath(ORG_ID, "images", "../evil.jpg"), null);
  assert.equal(chatMediaObjectPath(ORG_ID, "images", "nested/x.jpg"), null);
  assert.equal(chatMediaObjectPath(ORG_ID, "images", ""), null);
});

const USER_ID = "a0000000-0000-4000-8000-000000000001";
const AVATAR_PUBLIC_URL = `https://example.supabase.co/storage/v1/object/public/avatars/${USER_ID}-1700000000000.jpg`;
const AVATAR_NEW_PATH = `${USER_ID}/1700000000000.jpg`;

test("legacy public avatar URL becomes the object path", () => {
  assert.deepEqual(resolveMediaRef(AVATAR_PUBLIC_URL), {
    bucket: AVATARS_BUCKET,
    path: `${USER_ID}-1700000000000.jpg`,
  });
  assert.equal(bareMediaPath(AVATAR_PUBLIC_URL, AVATARS_BUCKET), `${USER_ID}-1700000000000.jpg`);
  assert.equal(isAvatarRef(AVATAR_PUBLIC_URL), true);
  assert.deepEqual(resolveAvatarRef(AVATAR_PUBLIC_URL), {
    bucket: AVATARS_BUCKET,
    path: `${USER_ID}-1700000000000.jpg`,
  });
});

test("new bare <user_id>/ avatar paths resolve with and without bucket prefix", () => {
  assert.deepEqual(resolveAvatarRef(AVATAR_NEW_PATH), {
    bucket: AVATARS_BUCKET,
    path: AVATAR_NEW_PATH,
  });
  assert.deepEqual(resolveAvatarRef(`avatars/${AVATAR_NEW_PATH}`), {
    bucket: AVATARS_BUCKET,
    path: AVATAR_NEW_PATH,
  });
  assert.equal(
    resolveAvatarRef(
      `https://example.supabase.co/storage/v1/object/sign/avatars/${AVATAR_NEW_PATH}?token=x`
    )?.path,
    AVATAR_NEW_PATH
  );
  assert.equal(isAvatarRef(AVATAR_NEW_PATH), true);
});

test("external OAuth avatars and local previews are not avatar refs", () => {
  assert.equal(isAvatarRef("https://lh3.googleusercontent.com/a/ACg8ocK.jpg"), false);
  assert.equal(isAvatarRef("blob:http://localhost/preview"), false);
  assert.equal(isAvatarRef("data:image/jpeg;base64,AAAA"), false);
  assert.equal(isAvatarRef(""), false);
  assert.equal(isAvatarRef(null), false);
  assert.equal(
    isAvatarRef("https://example.supabase.co/storage/v1/object/public/chat-media/images/x.jpg"),
    false
  );
});

test("avatarObjectPath builds <user_id>/<file> upload paths and rejects bad parts", () => {
  assert.equal(avatarObjectPath(USER_ID, "1700000000000.jpg"), AVATAR_NEW_PATH);
  assert.equal(avatarObjectPath("", "x.jpg"), null);
  assert.equal(avatarObjectPath("not-a-uuid", "x.jpg"), null);
  assert.equal(avatarObjectPath(USER_ID, "../evil.jpg"), null);
  assert.equal(avatarObjectPath(USER_ID, "nested/x.jpg"), null);
  assert.equal(avatarObjectPath(USER_ID, "/x.jpg"), null);
  assert.equal(avatarObjectPath(USER_ID, ""), null);
});

test("avatar traversal refs are rejected", () => {
  assert.equal(isAvatarRef(`${USER_ID}/../secret.jpg`), false);
  assert.equal(
    resolveAvatarRef(`https://example.supabase.co/storage/v1/object/public/avatars/${USER_ID}/../secret.jpg`),
    null
  );
});

test("dot-dot, other buckets, and blob urls are rejected", () => {
  assert.equal(
    resolveMediaRef("https://example.supabase.co/storage/v1/object/public/incident-photos/../secret.jpg"),
    null
  );
  assert.equal(resolveMediaRef("org/../secret.jpg", COMMUNITY_MEDIA_BUCKET), null);
  // avatars is a private-media bucket now: a URL naming it resolves to avatars
  // even when the caller guessed a different default bucket.
  assert.deepEqual(
    resolveMediaRef("https://example.supabase.co/storage/v1/object/public/avatars/user.png", INCIDENT_PHOTOS_BUCKET),
    { bucket: AVATARS_BUCKET, path: "user.png" }
  );
  assert.equal(resolveMediaRef("blob:http://localhost/preview"), null);
});
