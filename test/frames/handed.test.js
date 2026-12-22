/**
 * `handed` of an OpenPaper frame's view (PIXD-219): what pixdcon handed the frame last, and whether the frame has
 * confirmed it. The page says what is on the frame from this alone. `showing` is the pointer's photo in today's
 * settings and `testCard` / `comparison` are what was asked for: a sleeping frame has neither of them yet.
 *
 * The real service and routes with a double of the frame (test/helpers/openpaper-stack.js). Nothing here reads a
 * clock of the machine or its time zone: the stack runs on a manual clock.
 *
 * Owner: UI worker.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { stack } from "../helpers/openpaper-stack.js";

const sharp = createRequire(import.meta.url)("sharp");
const P = "/api/v2/frames/clients/paper";
const HOURS = 3_600_000;

/** @param {Awaited<ReturnType<typeof stack>>} s what the overview says of the frame */
async function seen(s) {
  const { body } = await s.call("GET", "/api/v2/frames");
  const frame = body.clients.find((/** @type {any} */ c) => c.name === "paper");
  return { frame, handed: frame.handed, render: frame.render, rendering: body.render.frames.paper };
}

/**
 * Until pixdcon says the comparison that was asked for is rendered (the pool's double answers in a turn or two; no
 * fixed wait, so a loaded machine changes nothing).
 * @param {Awaited<ReturnType<typeof stack>>} s
 */
async function compared(s) {
  for (let i = 0; i < 200; i++) {
    const { frame } = await seen(s);
    if (frame.comparison?.state === "ready") return frame;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the comparison was not rendered");
}

test("frame view (PIXD-219): handed is null before the first fetch; then the photo it was given, unconfirmed until the frame names it at a later fetch", async (t) => {
  const s = await stack(t);
  let now = await seen(s);
  assert.equal(now.handed, null, "nothing was handed to it yet");
  assert.equal(Object.hasOwn(now.frame, "handed"), true, "the key is there, with null");
  await s.device.wake();
  now = await seen(s);
  assert.deepEqual(Object.keys(now.handed), ["kind", "guid", "taken", "key", "look", "mixing", "confirmedAt"]);
  assert.deepEqual([now.handed.kind, now.handed.guid, now.handed.taken, now.handed.confirmedAt], ["photo", "a", "2026-01-01", null]);
  assert.equal(typeof now.handed.key, "string");
  assert.equal(now.handed.look, now.frame.settings.look, "the look it was rendered with");
  // The render it got is there by its key, as the page draws it.
  const picture = await s.call("GET", `/api/v2/frames/renders/${now.handed.key}.webp?turn=0`);
  assert.deepEqual([picture.status, picture.headers.get("content-type")], [200, "image/webp"]);
  // Paused, it gets the same picture again at its next fetch: by naming it, it confirms it.
  await s.call("POST", `${P}/commands`, { name: "pause" });
  await s.clock.advance(3 * HOURS);
  const before = s.clock.now();
  await s.device.wake();
  now = await seen(s);
  assert.deepEqual([now.handed.kind, now.handed.guid], ["photo", "a"]);
  assert.equal(typeof now.handed.confirmedAt, "number");
  assert.ok(now.handed.confirmedAt >= before, "confirmed at that fetch");
  // A frame's view as a change of it answers it says the same as the overview.
  const answer = await s.call("PATCH", P, { room: "Room" });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.handed, now.handed);
});

test("frame view (PIXD-219): after a change of the look handed stays the render the sleeping frame has, while showing and render are already the new one", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", `${P}/commands`, { name: "pause" });
  await s.clock.advance(3 * HOURS);
  await s.device.wake();
  const had = (await seen(s)).handed;
  assert.equal(typeof had.confirmedAt, "number");
  await s.patch({ look: "vivid" });
  let now = await seen(s);
  assert.deepEqual(now.handed, had, "the frame has what it had: its key, its look, confirmed");
  assert.notEqual(now.rendering.showing.previewKey, had.key, "showing is the photo as it is set today");
  assert.deepEqual([now.render.guid, now.render.look], ["a", "vivid"], "what it gets at its next fetch");
  assert.notEqual(now.render.id, had.key);
  // It fetches: now it was handed the new render, which it has not confirmed.
  await s.clock.advance(3 * HOURS);
  await s.device.wake();
  now = await seen(s);
  assert.deepEqual([now.handed.guid, now.handed.look, now.handed.confirmedAt], ["a", "vivid", null]);
  assert.equal(now.handed.key, now.render.id);
  await s.clock.advance(3 * HOURS);
  await s.device.wake();
  assert.equal(typeof (await seen(s)).handed.confirmedAt, "number");
});

test("frame view (PIXD-219): a test card and a comparison are handed when the frame fetched them, not when they were asked for; a card stays handed while the next one waits", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  await s.call("POST", `${P}/test-card`, { enabled: true });
  let now = await seen(s);
  assert.equal(now.frame.testCard, true, "asked for");
  assert.deepEqual([now.handed.kind, now.handed.guid], ["photo", "a"], "the frame still has its photo");
  await s.clock.advance(3 * HOURS);
  await s.device.wake();
  now = await seen(s);
  assert.deepEqual([now.handed.kind, now.handed.guid, now.handed.confirmedAt], ["card", null, null]);
  assert.equal(Object.hasOwn(now.handed, "taken"), false, "a card has no day");
  const card = now.handed.key;
  assert.equal((await s.call("GET", `/api/v2/frames/renders/${card}.webp?turn=0`)).status, 200);
  // A comparison is asked for before the frame wakes again: the frame has the test card until then.
  assert.equal((await s.call("POST", `${P}/comparison-card`, {})).status, 200);
  await compared(s);
  now = await seen(s);
  assert.equal(now.frame.comparison.offered, false);
  assert.deepEqual([now.handed.kind, now.handed.key], ["card", card], "the test card, also while the comparison waits");
  await s.clock.advance(3 * HOURS);
  await s.device.wake();
  now = await seen(s);
  assert.deepEqual([now.handed.kind, now.handed.guid, now.handed.taken], ["comparison", now.frame.comparison.guid, "2026-01-01"]);
  assert.notEqual(now.handed.key, card);
  // Back to the photos: the comparison is on the panel until the frame fetches.
  await s.call("POST", `${P}/next`, { step: 1 });
  now = await seen(s);
  assert.equal(now.frame.testCard, false);
  assert.equal(now.handed.kind, "comparison", "still what the frame has");
});

test("frame view (PIXD-219): a photo that was removed or hidden while the frame sleeps is still what it was handed; a removed one is no longer named or served", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const jpeg = await sharp({ create: { width: 60, height: 80, channels: 3, background: "#884422" } }).jpeg().toBuffer();
  const guid = (await s.upload(jpeg)).body.guid;
  await s.call("POST", `${P}/next`, { photo: guid });
  await s.clock.advance(3 * HOURS);
  await s.device.wake();
  let now = await seen(s);
  assert.deepEqual([now.handed.kind, now.handed.guid, now.handed.sent], ["photo", guid, true]);
  assert.equal(Object.hasOwn(now.handed, "taken"), false, "a sent photo says no day here");
  const key = now.handed.key;
  assert.equal((await s.call("DELETE", `${P}/photos/${guid}`)).status, 200);
  now = await seen(s);
  // Something was handed to it (not null: this is no frame before its first fetch), but it is not shown again.
  assert.deepEqual([now.handed.kind, now.handed.guid, now.handed.key], ["photo", null, null]);
  assert.equal(Object.hasOwn(now.handed, "sent"), false);
  assert.equal((await s.call("GET", `/api/v2/frames/renders/${key}.webp?turn=0`)).status, 404, "its render is gone with it");
  assert.equal(now.rendering.showing, null);
  assert.equal(typeof now.rendering.next?.guid, "string", "the photo that follows by itself");
});

test("frame view (PIXD-219): an album photo that left the album while the frame has it is not named or pointed to again, though its render is still in the cache", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const had = (await seen(s)).handed;
  assert.deepEqual([had.guid, typeof had.key], ["a", "string"]);
  // It is taken out of the album (the next sync no longer has it).
  s.photos.splice(s.photos.findIndex((photo) => photo.guid === "a"), 1);
  const now = await seen(s);
  assert.deepEqual(now.handed, { kind: "photo", guid: null, key: null, look: null, mixing: null, confirmedAt: null });
  assert.equal(s.frames().openpaper.cache.entries.has(had.key), true, "the cache still has the render: the page is not pointed to it");
});

test("frame view (PIXD-219): an album photo hidden on the frame while it is on it stays handed with its picture", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const hidden = await s.call("POST", "/api/v2/frames/hidden/set", { step: "handed-test-1", changes: [{ hide: true, frames: ["paper"], photos: ["a"] }] });
  assert.equal(hidden.status, 200);
  const now = await seen(s);
  assert.deepEqual([now.handed.kind, now.handed.guid, now.handed.taken], ["photo", "a", "2026-01-01"]);
  assert.equal((await s.call("GET", `/api/v2/frames/renders/${now.handed.key}.webp?turn=0`)).status, 200);
  assert.equal(now.rendering.showing, null, "no longer the photo it is to show");
  assert.equal(now.rendering.next.guid, "b", "its order goes on by itself");
});

test("frame view (PIXD-219): only an OpenPaper frame has handed", async (t) => {
  const s = await stack(t);
  const { body } = await s.call("GET", "/api/v2/frames");
  for (const frame of body.clients) assert.equal(Object.hasOwn(frame, "handed"), frame.type === "openpaper", frame.name);
});
