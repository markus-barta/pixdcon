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
/** @type {any} the page's own functions: what it makes of what pixdcon says */
const renders = await import(new URL("../../web/frames/renders.js", import.meta.url).href);
/** @type {any} */
const looks = await import(new URL("../../web/frames/looks.js", import.meta.url).href);
const P = "/api/v2/frames/clients/paper";
const HOURS = 3_600_000;
/** Text of a piece of HTML, as it reads. @param {string} html */
const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([.,?])/g, "$1").trim();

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
  assert.deepEqual(Object.keys(now.handed), ["kind", "guid", "taken", "key", "geometry", "look", "mixing", "confirmedAt"]);
  assert.deepEqual([now.handed.kind, now.handed.guid, now.handed.taken, now.handed.confirmedAt], ["photo", "a", "2026-01-01", null]);
  assert.equal(typeof now.handed.key, "string");
  assert.equal(now.handed.look, now.frame.settings.look, "the look it was rendered with");
  // The render it got is there by its key and its crop, as the page draws it.
  assert.equal(now.handed.geometry, s.frames().openpaper.cache.entries.get(now.handed.key)?.geometry);
  const picture = await s.call("GET", `/api/v2/frames/renders/${now.handed.key}.webp?turn=0&g=${now.handed.geometry}`);
  assert.deepEqual([picture.status, picture.headers.get("content-type")], [200, "image/webp"]);
  assert.equal((await s.call("GET", `/api/v2/frames/renders/${now.handed.key}.webp?turn=0&g=another-crop`)).status, 404, "not in another crop");
  assert.equal((await s.call("GET", `/api/v2/frames/renders/${now.handed.key}.webp?turn=0&g=${encodeURIComponent("not a crop!")}`)).status, 400);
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
  assert.deepEqual(now.handed, { kind: "photo", guid: null, key: null, geometry: null, look: null, mixing: null, confirmedAt: null });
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

test("frame view (PIXD-219 r3, 7): the comparison the frame holds is told from one made since by the render's key, not by its photo; the caption gives it no other comparison's names", async (t) => {
  const s = await stack(t);
  await s.patch({ night: null });
  await s.device.wake();
  assert.equal((await s.call("POST", `${P}/comparison-card`, {})).status, 200);
  const first = await compared(s);
  await s.clock.advance(HOURS);
  assert.equal((await s.device.wake()).status, 200);
  let now = await seen(s);
  const view = () => ({ looks: undefined, total: 4, now: s.clock.now() });
  const caption = () => text(renders.paperCaptionHtml(now.frame, now.rendering, view()));
  // The comparison pixdcon tells of is the very picture the frame was handed: its four methods are said under it.
  assert.deepEqual([now.handed.kind, now.handed.guid, now.frame.comparison.id], ["comparison", "a", now.handed.key]);
  assert.deepEqual(now.frame.comparison.methods, ["feedback", "balance", "print", "jarvis-judice-ninke"]);
  assert.equal(caption(), "Sent to the frame · comparison · taken 1 Jan 2026 Feedback, Balance, Print, JJN");
  // Its look is changed while the frame sleeps on it. pixdcon makes the comparison anew: the same photo, another
  // render, other quarters (Newspaper's own method lies in the fourth).
  await s.patch({ look: "newspaper" });
  const second = await compared(s);
  now = await seen(s);
  assert.equal(second.comparison.guid, first.comparison.guid, "of the same photo");
  assert.notEqual(now.frame.comparison.id, now.handed.key, "but not the picture the frame has");
  assert.notDeepEqual(now.frame.comparison.methods, first.comparison.methods);
  // Under the picture: what the frame has. It is a comparison of that photo; the names of the new one are not its.
  assert.equal(caption(), "Sent to the frame · comparison · taken 1 Jan 2026");
  const mine = now.frame.comparison.methods.at(-1);
  assert.doesNotMatch(renders.paperCaptionHtml(now.frame, now.rendering, view()), new RegExp(looks.methodOf(mine).short));
  // The new one is what comes, with its own names, beside "Up next".
  assert.deepEqual([now.frame.upcoming.kind, now.frame.upcoming.change, now.frame.upcoming.key], ["comparison", true, now.frame.comparison.id]);
  const next = renders.paperNext(now.frame, now.rendering, view());
  assert.equal(next.at, "fetch");
  assert.match(text(next.html), new RegExp(`^Comparison · taken 1 Jan 2026 Feedback, Balance, Print, ${looks.methodOf(mine).short}$`));
  // The frame fetches it: then that one is what it has, and its names stand under it.
  await s.clock.advance(HOURS);
  assert.equal((await s.device.wake()).status, 200);
  now = await seen(s);
  assert.equal(now.frame.comparison.id, now.handed.key);
  assert.equal(caption(), `Sent to the frame · comparison · taken 1 Jan 2026 Feedback, Balance, Print, ${looks.methodOf(mine).short}`);
});

test("frame view (PIXD-219 r3): handed holds across a restart; a fetch that brought no picture and a probe alone hand nothing out; a store of before it was written down still says its photo", async (t) => {
  // (Without rendering ahead: the next photo's render is made when the frame asks for it.)
  const s = await stack(t, undefined, undefined, false);
  await s.patch({ night: null, interval_min: 30 });
  await s.device.wake();
  await s.clock.advance(HOURS);
  assert.equal((await s.device.wake()).status, 200);
  const before = (await seen(s)).handed;
  assert.deepEqual([before.kind, before.guid, before.confirmedAt], ["photo", "b", null]);
  const drawn = () => s.call("GET", `/api/v2/frames/renders/${before.key}.webp?turn=0&g=${before.geometry}`);
  assert.equal((await drawn()).status, 200);

  // A restart: what the frame was handed is written down, and its render is kept. The page draws the same picture.
  await s.restart();
  assert.deepEqual((await seen(s)).handed, before);
  assert.equal((await drawn()).status, 200);
  assert.deepEqual((await s.disk()).clients.paper.lastPicture.key, before.key);

  // The first leg of a wake alone: the frame asks without naming its picture and drops the answer; its real request
  // never comes (it lost its network). What that wake would have brought is not what the frame has.
  await s.clock.advance(HOURS);
  assert.equal((await s.device.probe()).status, 200);
  assert.deepEqual((await seen(s)).handed, before, "a probe hands nothing out");
  assert.equal(s.current()?.guid, "b", "and moves no pointer");
  // The real request comes after all: that picture is handed, sent and not confirmed; the one before is not it any more.
  assert.equal((await s.device.real()).status, 200);
  const after = (await seen(s)).handed;
  assert.deepEqual([after.kind, after.guid, after.confirmedAt], ["photo", "c", null]);
  assert.notEqual(after.key, before.key);

  // A fetch that could bring no picture (the next photo's render fails): nothing else was handed to the frame. By
  // asking, it named the picture it has: that one is confirmed now, which is all that changed.
  await s.clock.advance(HOURS);
  s.render.fail = true;
  const refused = await s.device.wake();
  s.render.fail = false;
  assert.notEqual(refused.status, 200);
  assert.equal(s.device.draws, 3, "the panel was not drawn again");
  const confirmed = (await seen(s)).handed;
  assert.deepEqual({ ...confirmed, confirmedAt: null }, after, "a fetch without a picture hands nothing out");
  assert.equal(typeof confirmed.confirmedAt, "number");
  // After that failure the frame asks without naming a picture: pixdcon gives it the one it was handed, again.
  await s.clock.advance(HOURS);
  assert.equal((await s.device.wake()).status, 200);
  assert.deepEqual([(await seen(s)).handed.guid, (await seen(s)).handed.key, s.device.draws], ["c", after.key, 4]);

  // A store written before pixdcon kept what it handed out has the photo pointer alone (its tag and its render's
  // key, no crop): it says that photo, points to its render as the cache has it, and claims no confirmation.
  const record = s.frames().clients.get("paper");
  delete record.lastPicture;
  delete record.validatedPicture;
  const old = (await seen(s)).handed;
  assert.deepEqual(old, after);
  assert.equal((await s.call("GET", `/api/v2/frames/renders/${old.key}.webp?turn=0&g=${old.geometry}`)).status, 200);
  // With no pointer either, nothing is known to be on it.
  delete record.current;
  assert.equal((await seen(s)).handed, null);
});

test("frame view (PIXD-219): only an OpenPaper frame has handed", async (t) => {
  const s = await stack(t);
  const { body } = await s.call("GET", "/api/v2/frames");
  for (const frame of body.clients) assert.equal(Object.hasOwn(frame, "handed"), frame.type === "openpaper", frame.name);
});
