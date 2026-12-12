import assert from "node:assert/strict";
import test from "node:test";
import {
  CHAT_MEDIA_BUCKET,
  CITY_HUB_PHOTO_BUCKET,
  COMMUNITY_MEDIA_BUCKET,
  INCIDENT_PHOTOS_BUCKET,
  bareMediaPath,
  chatMediaObjectPath,
  isChatMediaRef,
  prefixedMediaRef,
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

test("dot-dot, other buckets, and blob urls are rejected", () => {
  assert.equal(
    resolveMediaRef("https://example.supabase.co/storage/v1/object/public/incident-photos/../secret.jpg"),
    null
  );
  assert.equal(resolveMediaRef("org/../secret.jpg", COMMUNITY_MEDIA_BUCKET), null);
  assert.equal(
    resolveMediaRef("https://example.supabase.co/storage/v1/object/public/avatars/user.png", INCIDENT_PHOTOS_BUCKET),
    null
  );
  assert.equal(resolveMediaRef("blob:http://localhost/preview"), null);
});
