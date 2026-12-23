/**
 * `upcoming` of an OpenPaper frame's view (PIXD-219 round 3): what the frame's next timer wake brings, said by the
 * decision that wake makes, asked ahead of it. The page's "Up next" says this and guesses nothing.
 *
 * Each scenario runs three things together: what pixdcon says before the wake (the overview, as the page gets it),
 * what the page makes of that (its own functions: web/frames/renders.js, parts.js), and then the frame's real
 * next wake (the real service and routes with a double of the frame: test/helpers/openpaper-stack.js). What was
 * said is what happens. test/frames/openpaper.test.js holds the same against every row of its wake matrix.
 *
 * Nothing here reads the machine's clock or its time zone: the stack runs on a manual clock, and no assertion is
 * on a time of day.
 *
 * Owner: UI worker.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { stack } from "../helpers/openpaper-stack.js";

const sharp = createRequire(import.meta.url)("sharp");
/** @type {any} */
const renders = await import(new URL("../../web/frames/renders.js", import.meta.url).href);
/** @type {any} */
const parts = await import(new URL("../../web/frames/parts.js", import.meta.url).href);
/** @type {any} */
const openpaper = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);

const P = "/api/v2/frames/clients/paper";
const MIN = 60_000;
/** @typedef {Awaited<ReturnType<typeof stack>>} Stack */

/** Text of a piece of HTML, as it reads. @param {string} html */
const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([.,?])/g, "$1").replaceAll("&#39;", "'").trim();

/**
 * What pixdcon says of the frame now, and what the page says of that: the caption under the picture, "Up next"
 * (its word or "fetch", its lines without the time of the fetch, the photo it draws small), and the drawing's words
 * when it has no picture.
 * @param {Stack} s
 */
async function told(s) {
  const { body } = await s.call("GET", "/api/v2/frames");
  const frame = body.clients.find((/** @type {any} */ c) => c.name === "paper");
  const rendering = body.render.frames.paper;
  const view = { looks: body.types.openpaper.looks, total: body.album.set ? body.album.photos : 0, now: s.clock.now() };
  const next = renders.paperNext(frame, rendering, view);
  return {
    frame,
    rendering,
    upcoming: frame.upcoming,
    handed: frame.handed,
    caption: text(renders.paperCaptionHtml(frame, rendering, view)),
    // (Without when the fetch comes, and without how far the render of what comes is: neither is said by `upcoming`.)
    next: [next.at || next.word, text(next.html).replace(/ ?Next (fetch|picture) .*$/, ""), next.photo?.guid ?? null],
    nextHtml: next.html,
    drawing: text(parts.deviceEmptyHtml(frame, body.album, openpaper.openPaperPreview(frame) ? "loading" : "empty", rendering)),
  };
}

/**
 * The frame's next timer wake, at the time it said it comes: its answer, whether the panel drew, and what the frame
 * holds after it.
 * @param {Stack} s @param {Record<string, string>} [headers] what this wake brings along (a sensor reading)
 */
async function wakes(s, headers) {
  const at = Number(s.frames().clients.get("paper").nextFetchAt);
  if (at > s.clock.now()) await s.clock.advance(at - s.clock.now());
  const draws = s.device.draws;
  const reply = await s.device.wake(headers ? { headers } : {});
  const handed = s.frames().openpaper.handed("paper");
  return { status: reply.status, drew: s.device.draws - draws, kind: handed?.kind ?? null, guid: handed?.guid ?? null, key: handed?.key ?? null };
}

/**
 * What was said before a wake is what that wake did. First what a person reads: the page said that fetch brings a
 * picture (and drew its photo small), or a word for why it brings none. Then pixdcon's own word of that wake, which
 * the page read: no change said, the panel was left as it is (304); a change said, the frame got that picture, in
 * that render.
 * @param {Awaited<ReturnType<typeof told>>} before @param {Awaited<ReturnType<typeof wakes>>} woke
 */
function held(before, woke) {
  const [word, , small] = before.next;
  const label = `the page said ${JSON.stringify(before.next)}; the wake was answered ${woke.status} and the frame holds ${woke.kind} ${woke.guid}`;
  assert.equal(word === "fetch", woke.status === 200, label);
  assert.equal(woke.drew, woke.status === 200 ? 1 : 0, label);
  if (typeof small === "string" && small) assert.equal(woke.guid, small, `the photo drawn beside "Up next" is the one the frame got: ${label}`);
  const said = before.upcoming;
  assert.ok(said && typeof said === "object", "pixdcon says what the frame's next timer wake brings (`upcoming`)");
  assert.equal(said.change, woke.status === 200, JSON.stringify(said));
  if (said.change) assert.deepEqual([woke.kind, woke.guid, woke.key], [said.kind, said.guid, said.key], JSON.stringify(said));
}

/** Until pixdcon says the comparison that was asked for is rendered. @param {Stack} s */
async function compared(s) {
  for (let i = 0; i < 200; i++) {
    const { frame } = await told(s);
    if (frame.comparison?.state === "ready") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the comparison was not rendered");
}

/** Test mode, with the frame in it: turned on in the page, and fetched once since (from then on it asks every minute). @param {Stack} s */
async function testing(s) {
  assert.equal((await s.call("POST", `${P}/test-mode`, { enabled: true })).status, 200);
  await s.clock.advance(MIN);
  assert.equal((await s.device.wake()).status, 304);
  assert.ok(Number(s.frames().clients.get("paper").nextFetchAt) - s.clock.now() <= 2 * MIN, "it asks again within minutes");
}

const jpeg = () => sharp({ create: { width: 60, height: 80, channels: 3, background: "#884422" } }).jpeg().toBuffer();

test("upcoming (PIXD-219 r3, 1): \"Back to the photos\" after the photo's interval is over brings that photo again, not the next one, though the render job is the next one's", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  // A comparison of the photo it has; the frame fetches it.
  assert.equal((await s.call("POST", `${P}/comparison-card`, {})).status, 200);
  await compared(s);
  assert.equal((await wakes(s)).kind, "comparison");
  // The photo's own five minutes are long over when the comparison is ended.
  await s.clock.advance(12 * MIN);
  assert.equal((await s.call("DELETE", `${P}/comparison-card`)).status, 200);
  const before = await told(s);
  // The page says what the frame's next wake does: its photo again, small beside the comparison. Not the next photo.
  assert.deepEqual(before.next, ["fetch", "The photo again · taken 1 Jan 2026 · 1/4 as the frame · Natural · JJN", "a"]);
  assert.equal(before.caption, "Sent to the frame · comparison · taken 1 Jan 2026");
  // The render job pixdcon reports is the next photo's: by the clock a change is due. But the frame's next wake
  // names the comparison, which is no word about its photo: pixdcon gives it that photo again, and steps after.
  assert.equal(before.frame.render.guid, "b", "the render job: the next photo's");
  assert.deepEqual([before.upcoming.kind, before.upcoming.guid, before.upcoming.change, before.upcoming.why, before.upcoming.chosen], ["photo", "a", true, "anew", false]);
  const woke = await wakes(s);
  held(before, woke);
  assert.deepEqual([woke.status, woke.kind, woke.guid], [200, "photo", "a"]);
  assert.equal(s.current()?.guid, "a", "the pointer stayed on it");
  // From there its own order goes on.
  const after = await told(s);
  assert.deepEqual([after.upcoming.guid, after.upcoming.why, after.next], ["b", "step", ["fetch", "The next photo by date", "b"]]);
  held(after, await wakes(s));
});

test("upcoming (PIXD-219 r3, 2): in test mode a turned frame's other render is not announced; the wake leaves the panel as it is until the page asks for something", async (t) => {
  const s = await stack(t);
  await s.patch({ orientation: "auto", night: null });
  await s.device.wake();
  await s.call("POST", `${P}/test-mode`, { enabled: true });
  // Its next wake brings a sensor turn. Test mode holds the picture: 304.
  const turned = { "X-OpenPaper-Orientation": "1" };
  await s.clock.advance(MIN);
  assert.equal((await s.device.wake({ headers: turned })).status, 304);
  const before = await told(s);
  // As the frame hangs now its photo has another render (another key), and that is the render job pixdcon reports.
  assert.notEqual(before.frame.render.id, before.handed.key);
  assert.equal(before.frame.render.guid, before.handed.guid);
  // … but no wake hands it out while test mode is on and nothing was asked for in the page: the page promises none.
  assert.deepEqual(before.next, ["Stays", "No change while test mode is on", null]);
  assert.deepEqual([before.upcoming.kind, before.upcoming.guid, before.upcoming.change, before.upcoming.why], ["photo", "a", false, "test"]);
  for (let i = 0; i < 3; i++) held(await told(s), await wakes(s, turned));
  assert.equal(s.device.draws, 1, "the panel was drawn once, at its first fetch");
  // Something asked for in the page (a setting) is what test mode is for: that comes with the next wake.
  await s.patch({ dither: "sierra-2" });
  const asked = await told(s);
  assert.equal(asked.next[0], "fetch");
  assert.match(asked.next[1], /^The same photo, rendered anew /);
  assert.deepEqual([asked.upcoming.change, asked.upcoming.why, asked.upcoming.guid], [true, "anew", "a"]);
  held(asked, await wakes(s, turned));
  // … and from then on the panel is left again.
  const again = await told(s);
  assert.deepEqual([again.upcoming.change, again.upcoming.why], [false, "test"]);
  held(again, await wakes(s, turned));
});

test("upcoming (PIXD-219 r3, 3): the only photo of a frame is removed: no fetch takes it off the panel, and the page does not promise that one will", async (t) => {
  const s = await stack(t);
  s.album.setSource(null);
  await s.patch({ night: null, interval_min: 30 });
  const guid = (await s.upload(await jpeg())).body.guid;
  await s.call("POST", `${P}/next`, { photo: guid });
  assert.equal((await wakes(s)).status, 200);
  // Alone on the frame, it is handed the same picture at every fetch.
  assert.equal((await wakes(s)).status, 304);
  const tag = s.device.etag;
  assert.equal((await s.call("DELETE", `${P}/photos/${guid}`)).status, 200);
  const before = await told(s);
  assert.deepEqual([before.handed.kind, before.handed.guid, before.handed.key], ["photo", null, null]);
  // pixdcon has no picture to give it: every fetch is answered "nothing new", for as long as that is so. The page
  // does not say the next fetch takes the photo off the frame.
  assert.equal(before.drawing, "Photo removed It stays until another picture comes.");
  assert.doesNotMatch(before.drawing, /next fetch/);
  assert.equal(before.caption, "On the frame now · a photo that was removed");
  assert.deepEqual(before.next, ["Stays", "No other picture to show", null]);
  assert.deepEqual(before.upcoming, { kind: null, guid: null, key: null, job: null, standIn: null, geometry: null, chosen: false, change: false, why: "none" });
  for (let i = 0; i < 3; i++) held(await told(s), await wakes(s));
  assert.equal(s.device.etag, tag, "the panel still has the removed photo's picture");
  assert.equal(s.device.draws, 1);
  // Another picture comes (a photo sent to it): then it is that fetch.
  const other = (await s.upload(await jpeg())).body.guid;
  await s.call("POST", `${P}/next`, { photo: other });
  const coming = await told(s);
  assert.equal(coming.drawing, "Photo removed It is on the frame until its next fetch.");
  assert.deepEqual([coming.upcoming.guid, coming.upcoming.change, coming.upcoming.chosen], [other, true, true]);
  held(coming, await wakes(s));
});

test("upcoming (PIXD-219 r3, 3): a sent photo that is the frame's only picture is said to stay, fetch after fetch", async (t) => {
  const s = await stack(t);
  s.album.setSource(null);
  await s.patch({ night: null, interval_min: 30 });
  const guid = (await s.upload(await jpeg())).body.guid;
  await s.call("POST", `${P}/next`, { photo: guid });
  held(await told(s), await wakes(s));
  const alone = await told(s);
  assert.deepEqual(alone.next, ["Stays", "Nothing new at its next fetch", null]);
  assert.deepEqual([alone.upcoming.guid, alone.upcoming.change, alone.upcoming.why], [guid, false, "same"]);
  for (let i = 0; i < 2; i++) held(await told(s), await wakes(s));
});

test("upcoming (PIXD-219 r3, 3): with an album the removed photo's place is taken at the next fetch, and the page says so", async (t) => {
  const s = await stack(t);
  await s.patch({ night: null, interval_min: 30 });
  await s.device.wake();
  const guid = (await s.upload(await jpeg())).body.guid;
  await s.call("POST", `${P}/next`, { photo: guid });
  assert.equal((await wakes(s)).status, 200);
  assert.equal((await s.call("DELETE", `${P}/photos/${guid}`)).status, 200);
  const before = await told(s);
  assert.equal(before.drawing, "Photo removed It is on the frame until its next fetch.");
  assert.equal(before.next[0], "fetch");
  assert.match(before.next[1], /^Next photo · taken \d+ Jan 2026 · \d\/4 /, "named as the next one: not a first, not a chosen one");
  assert.deepEqual([before.upcoming.kind, before.upcoming.change, before.upcoming.why, typeof before.upcoming.guid], ["photo", true, "gone", "string"]);
  held(before, await wakes(s));
});

test("upcoming (PIXD-219 r3, 8): a choice that was taken back is no choice: pixdcon says whether what comes was chosen, the list of changes does not", async (t) => {
  const s = await stack(t);
  await s.patch({ night: null });
  // Before its first fetch: b is chosen in the page …
  await s.call("POST", `${P}/next`, { photo: "b" });
  const chosen = await told(s);
  assert.match(chosen.next[1], /^Chosen photo · taken 2 Jan 2026 · 2\/4 .* Keep its own order$/);
  // … and then "Keep its own order". That leaves a change in the list that names a photo and still waits.
  await s.call("POST", `${P}/next`, { photo: null });
  const cleared = await told(s);
  assert.ok(cleared.frame.pictureActions.some((/** @type {any} */ action) => action.kind === "Choose photo" && action.status === "pending"), "the list of changes still has a pending Choose photo");
  // The frame's own first photo, named as that; nothing to take back.
  assert.deepEqual(cleared.next, ["fetch", "First photo · taken 1 Jan 2026 · 1/4 as the frame · Natural · JJN", "a"]);
  assert.doesNotMatch(cleared.next[1], /Chosen|Keep its own order/);
  assert.equal(renders.compareTarget(cleared.frame, cleared.rendering).which, "first");
  // pixdcon says it: of what comes, and of the playlist's photo.
  assert.deepEqual([chosen.upcoming.guid, chosen.upcoming.chosen, chosen.upcoming.why, chosen.rendering.next.chosen], ["b", true, "choice", true]);
  assert.deepEqual([cleared.upcoming.guid, cleared.upcoming.chosen, cleared.upcoming.why], ["a", false, "first"]);
  assert.equal(Object.hasOwn(cleared.rendering.next, "chosen"), false, "the photo that follows by itself is not marked chosen");
  held(cleared, await wakes(s));
  // The same once it has a photo: a choice, then taken back.
  await s.call("POST", `${P}/next`, { photo: "c" });
  assert.equal((await told(s)).upcoming.chosen, true);
  assert.equal(renders.compareTarget((await told(s)).frame, (await told(s)).rendering).which, "chosen");
  await s.call("POST", `${P}/next`, { photo: null });
  const back = await told(s);
  assert.equal(back.upcoming.chosen, false);
  assert.doesNotMatch(back.next[1], /Chosen|Keep its own order/);
  held(back, await wakes(s));
});

test("upcoming (PIXD-219 r4, 1): Next and then Previous choose the photo the frame has: no change comes, but the way back to its own order stays, and with it the next photo follows when it was due", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 30, night: null });
  await s.device.wake();
  const record = () => s.frames().clients.get("paper");
  assert.deepEqual((await told(s)).next, ["fetch", "The next photo by date", "b"]);
  const press = async (/** @type {number} */ step) => assert.equal((await s.call("POST", `${P}/next`, { step })).status, 200);

  // Next, then Previous: back at the photo the frame has. The playlist names that photo as a choice now.
  await press(1);
  assert.match((await told(s)).next[1], /^Chosen photo · taken 2 Jan 2026 · 2\/4 .* Keep its own order$/);
  await press(-1);
  assert.equal(record().playlist.next, "a", "the playlist's choice is the photo it has");
  const back = await told(s);
  // The page: nothing new comes, and the choice can still be taken back (the control was gone here).
  assert.deepEqual(back.next, ["Stays", "The chosen photo is the one it has Keep its own order", null]);
  assert.match(back.nextHtml, /<button class="link" type="button" data-act="pick" data-step="clear" data-name="paper">Keep its own order<\/button>/);
  assert.deepEqual([back.upcoming.guid, back.upcoming.change, back.upcoming.chosen, back.upcoming.why, back.rendering.next?.chosen], ["a", false, true, "same", true]);
  // Left as it is, the frame's next fetch brings nothing new, takes the choice, and the photo's time starts anew:
  // the next photo, which was due at this fetch, comes one whole interval later.
  const due = Number(record().nextFetchAt);
  held(back, await wakes(s));
  assert.deepEqual([s.current()?.guid, s.current()?.since, record().playlist.next], ["a", s.clock.now(), null]);
  const later = await told(s);
  assert.deepEqual([later.next, later.upcoming.chosen], [["fetch", "The next photo by date", "b"], false]);
  assert.ok(Number(record().nextFetchAt) - due >= 29 * MIN, "a whole interval after the fetch at which it was due");
  held(later, await wakes(s));
  assert.equal(s.current()?.guid, "b");

  // The same again, on the photo it has now: with "Keep its own order" the next photo follows when it is due.
  await press(1);
  await press(-1);
  const again = await told(s);
  assert.deepEqual([again.next[0], again.next[1], again.upcoming.guid, again.upcoming.chosen], ["Stays", "The chosen photo is the one it has Keep its own order", "b", true]);
  assert.equal((await s.call("POST", `${P}/next`, { photo: null })).status, 200);
  const cleared = await told(s);
  assert.deepEqual([cleared.next, cleared.upcoming.chosen, cleared.upcoming.why], [["fetch", "The next photo by date", "c"], false, "step"]);
  held(cleared, await wakes(s));
  assert.equal(s.current()?.guid, "c", "the next photo followed");

  // Paused, the word stays "Paused"; the way back is there all the same.
  await s.call("POST", `${P}/commands`, { name: "pause" });
  await press(1);
  await press(-1);
  const paused = await told(s);
  assert.deepEqual([paused.next[0], paused.next[1], paused.upcoming.why, paused.upcoming.chosen], ["Paused", "The chosen photo is the one it has Keep its own order", "paused", true]);
  held(paused, await wakes(s));
});

test("upcoming (PIXD-219 r4, 3): a comparison that is rendered for the frame as it hangs now is not promised while test mode holds the panel: the block and the screen reader say what Up next says", async (t) => {
  const s = await stack(t);
  await s.patch({ orientation: "auto", night: null });
  await s.device.wake();
  assert.equal((await s.call("POST", `${P}/comparison-card`, {})).status, 200);
  await compared(s);
  assert.equal((await wakes(s)).kind, "comparison");
  await testing(s);
  /** What the page says of the comparison: where it is, the block's line, and what a screen reader hears. @param {Awaited<ReturnType<typeof told>>} now */
  const block = (now) => [renders.compareState(now.frame), text(renders.compareHtml(now.frame, s.clock.now(), {})).replace(/^.*(?=Rendered\.)/, "").replace(/, \d\d:\d\d · in [\d:]+/, ""), renders.compareLiveText(now.frame, null)];
  // The frame is turned. As it hangs now the comparison is another render, which pixdcon makes; it is not offered.
  const turned = { "X-OpenPaper-Orientation": "1" };
  assert.equal((await wakes(s, turned)).status, 304);
  await compared(s);
  const before = await told(s);
  assert.notEqual(before.frame.comparison.id, before.handed.key, "another render than the frame has");
  assert.deepEqual(block(before), ["waiting", "Rendered. No change while test mode is on.", "The comparison is rendered. No change while test mode is on."]);
  assert.deepEqual(before.next, ["Stays", "No change while test mode is on", null]);
  assert.deepEqual([before.upcoming.kind, before.upcoming.change, before.upcoming.why], ["comparison", false, "test"]);
  held(before, await wakes(s, turned));
  // Turned back, the comparison is the one it has; turned again, the other one is in the cache already: rendered
  // at once, and still not promised.
  assert.equal((await wakes(s)).status, 304);
  assert.equal(block(await told(s))[0], "shown");
  assert.equal((await wakes(s, turned)).status, 304);
  const cached = await told(s);
  assert.deepEqual(block(cached), ["waiting", "Rendered. No change while test mode is on.", "The comparison is rendered. No change while test mode is on."]);
  held(cached, await wakes(s, turned));
  assert.equal(s.device.draws, 2, "the panel was drawn twice: its photo, and the comparison once");
  // Test mode is ended in the page: then it comes with the next fetch, and that is said.
  await s.call("POST", `${P}/test-mode`, { enabled: false });
  const after = await told(s);
  assert.deepEqual(block(after), ["waiting", "Rendered. It comes on the frame's next fetch.", "The comparison is rendered. It comes on the frame's next fetch."]);
  assert.deepEqual([after.next[0], after.upcoming.change, after.upcoming.why], ["fetch", true, "card"]);
  held(after, await wakes(s, turned));
});

test("upcoming (PIXD-219 r4, 5): a frame that has had no picture and whose photos are all hidden is promised no first picture: pixdcon has none to show, and its first fetch is answered that", async (t) => {
  const s = await stack(t);
  await s.patch({ night: null });
  const hide = await s.call("POST", "/api/v2/frames/hidden/set", { step: "upcoming-r4-hide", changes: [{ hide: true, frames: "all", photos: ["a", "b", "c", "d"] }] });
  assert.equal(hide.status, 200);
  const before = await told(s);
  assert.equal(before.frame.lastSeenAt ?? null, null, "it never fetched");
  assert.deepEqual([before.handed, before.upcoming.kind, before.upcoming.change, before.upcoming.why], [null, null, false, "none"]);
  // The album has photos (the count the page went by), but none this frame may show.
  assert.equal(before.drawing, "No photo to show Every photo is hidden on this frame or cannot be read. The Photos page shows which.");
  assert.doesNotMatch(before.drawing, /first picture|first fetch/);
  assert.deepEqual(before.next, ["", "", null], "nothing is up next");
  // Its first fetch: "no photos", and nothing is drawn. (Not the 304 a frame that keeps a picture gets.)
  const reply = await s.device.real();
  assert.deepEqual([reply.status, s.device.draws, (await told(s)).handed], [404, 0, null]);
  // A photo is shown again: then the frame is promised its first picture, and gets it.
  assert.equal((await s.call("POST", "/api/v2/frames/hidden/set", { step: "upcoming-r4-show", changes: [{ hide: false, frames: "all", photos: ["b"] }] })).status, 200);
  const shown = await told(s);
  assert.equal(shown.drawing, "Nothing on it yet The frame gets its first picture at its first fetch.");
  assert.deepEqual([shown.next[0], shown.upcoming.guid, shown.upcoming.why], ["fetch", "b", "first"]);
  const first = await s.device.wake();
  assert.deepEqual([first.status, s.frames().openpaper.handed("paper")?.guid], [200, "b"]);
});

test("overview (PIXD-219 r4, 8): one overview reads the album's list once, however its frame stands; no reading is kept for anybody else", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 30, night: null });
  const photos = s.album.photos;
  let readings = 0;
  s.album.photos = () => {
    readings += 1;
    return photos();
  };
  t.after(() => void (s.album.photos = photos));
  /** One overview: how often it read the album's list, and what it answered. */
  const overview = async () => {
    readings = 0;
    const { body } = await s.call("GET", "/api/v2/frames");
    return { readings, frame: body.clients[0], total: body.render.faces.total };
  };
  /** @type {Array<[string, () => Promise<unknown>, string]>} how the frame stands, and what the forecast says of it */
  const states = [
    ["never fetched", async () => {}, "first"],
    ["running, a change due", async () => s.device.wake(), "step"],
    ["a photo chosen", async () => s.call("POST", `${P}/next`, { photo: "c" }), "choice"],
    ["paused", async () => { await s.call("POST", `${P}/next`, { photo: null }); await s.call("POST", `${P}/commands`, { name: "pause" }); }, "paused"],
    ["a test card asked for", async () => s.call("POST", `${P}/test-card`, { enabled: true }), "card"],
    ["a comparison asked for", async () => { await s.call("POST", `${P}/comparison-card`, {}); await compared(s); }, "card"],
  ];
  for (const [name, set, why] of states) {
    await set();
    const one = await overview();
    assert.deepEqual([one.readings, one.frame.upcoming.why, one.total], [1, why, 4], name);
  }
  // Asked outside an overview, every reader reads the album for itself, as before: nothing was kept.
  readings = 0;
  s.frames().openpaper.upcoming("paper");
  assert.ok(readings > 1, `${readings} readings for one question outside an overview`);
  // … so an album that changed is the next overview's, and the frame's next fetch reads it itself.
  s.photos.push({ guid: "e", taken: "2026-01-05", width: 20, height: 30, file: "e", bytes: 1 });
  assert.deepEqual([(await overview()).total, (await overview()).readings, s.frames().openpaper.numbering().length], [5, 1, 5]);
});

test("upcoming (PIXD-219 r4): when the question fails half-way the record is as it was: what was laid over it for the asking is taken off again, whatever it was", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 30, night: null });
  await s.device.wake();
  const store = s.frames().clients;
  const op = s.frames().openpaper;
  const record = /** @type {Record<string, any>} */ (/** @type {unknown} */ (store.get("paper")));
  /** The record as it is: its own keys in their order, each with the very value it has (no copy). */
  const own = () => Object.entries(record);
  /** The question fails after the wake's decision was asked: the crop cannot be said. */
  const failing = (/** @type {() => void} */ ask) => {
    op.geometryFor = () => { throw new Error("synthetic: no crop"); };
    try {
      ask();
    } finally {
      delete (/** @type {any} */ (op)).geometryFor;
    }
  };
  /** Each own property is the one it was (the same value, the same object), no key more and none less. @param {Array<[string, any]>} was @param {string} label */
  const same = (was, label) => {
    const now = own();
    assert.deepEqual(now.map(([key]) => key), was.map(([key]) => key), `${label}: the same own keys, in their order`);
    for (const [i, [key, value]] of now.entries()) assert.ok(Object.is(value, was[i][1]), `${label}: ${key} is the value it was`);
  };

  // 1. An answer that is still being written: for the asking the playback before it is laid on the record.
  await s.clock.advance(Number(record.nextFetchAt) - s.clock.now());
  const save = store.save.bind(store);
  let held = false;
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = () => resolve(undefined); });
  store.save = () => {
    const committed = store.beforeOffer.get(/** @type {any} */ (record));
    if (held || !committed || committed.current?.guid === record.current?.guid) return save();
    held = true;
    return gate.then(save);
  };
  t.after(() => { release(); store.save = save; });
  const fetching = s.device.wake();
  for (let i = 0; i < 400 && !held; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(held, true, "the answer's write is held");
  const committed = store.beforeOffer.get(/** @type {any} */ (record));
  assert.notEqual(committed?.current?.guid, record.current.guid, "the playback the answer set is another one than the committed one");
  let was = own();
  failing(() => assert.throws(() => op.upcoming("paper"), /synthetic: no crop/));
  same(was, "an answer being written");
  assert.equal(store.beforeOffer.get(/** @type {any} */ (record)), committed, "and what was committed is still kept beside it");
  release();
  assert.equal((await fetching).status, 200);
  store.save = save;
  assert.equal(op.handed("paper")?.guid, "b", "the answer went on from the playback it had set");

  // 2. Test mode that is over by the frame's next fetch, on a record that has neither `normalSince` nor
  // `resumeNormal` of its own: for the asking the mode is ended and both are laid on it.
  await s.call("POST", `${P}/test-mode`, { enabled: true });
  record.testMode = { ...record.testMode, served: true };
  delete record.normalSince;
  delete record.resumeNormal;
  assert.ok(Number(record.nextFetchAt) >= record.testMode.until, "over by its next fetch");
  was = own();
  failing(() => assert.throws(() => op.upcoming("paper"), /synthetic: no crop/));
  same(was, "test mode over by then");
  assert.deepEqual([Object.hasOwn(record, "normalSince"), Object.hasOwn(record, "resumeNormal"), record.testMode.served], [false, false, true]);
  // (It is asked again without the fault, and answers.)
  assert.equal(op.upcoming("paper").guid, "b");
  same(was, "and after a question that went through");
});

/** A frame on four cells, and one on USB power, as their wakes say it. */
const CELLS = { "X-OpenPaper-Battery-Millivolts": "6430", "X-OpenPaper-USB-Connected": "0", "X-OpenPaper-Charging": "0" };
const USB = { "X-OpenPaper-Battery-Millivolts": "6760", "X-OpenPaper-USB-Connected": "1", "X-OpenPaper-Charging": "0" };

/**
 * The table: how a frame can stand, what pixdcon and the page say of its next timer wake, and that wake. Each row
 * sets a frame up and says what is expected of `upcoming` ([kind, guid, change, why]) and of "Up next" (its word
 * or "fetch", and how its lines begin).
 * @type {Array<{name: string, policy?: Record<string, string>, setup: (s: Stack) => Promise<void>, brings?: Record<string, string>, upcoming: [string|null, string|null, boolean, string], next: [string, RegExp]}>}
 *   brings: what the frame's wakes bring along in this row (its power reading)
 */
const TABLE = [
  { name: "never fetched: its first photo", setup: async () => {}, upcoming: ["photo", "a", true, "first"], next: ["fetch", /^First photo · taken 1 Jan 2026/] },
  { name: "running, its interval over at the next fetch: its order goes on", setup: async (s) => void (await s.device.wake()), upcoming: ["photo", "b", true, "step"], next: ["fetch", /^The next photo by date$/] },
  {
    name: "paused: nothing changes on its own",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/commands`, { name: "pause" }); },
    upcoming: ["photo", "a", false, "paused"], next: ["Paused", /^No change on its own$/],
  },
  {
    name: "paused, and its look changed in the page: the same photo comes anew",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/commands`, { name: "pause" }); await s.patch({ look: "vivid" }); },
    upcoming: ["photo", "a", true, "anew"], next: ["fetch", /^The same photo, rendered anew as the frame · Vivid/],
  },
  {
    name: "paused, a photo chosen: it comes all the same",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/commands`, { name: "pause" }); await s.call("POST", `${P}/next`, { photo: "c" }); },
    upcoming: ["photo", "c", true, "choice"], next: ["fetch", /^Chosen photo · taken 3 Jan 2026 · 3\/4 .* Keep its own order$/],
  },
  {
    name: "test mode, nothing asked for: the panel is left",
    setup: async (s) => { await s.device.wake(); await testing(s); },
    upcoming: ["photo", "a", false, "test"], next: ["Stays", /^No change while test mode is on$/],
  },
  {
    name: "test mode, Next pressed in the page: that photo comes",
    setup: async (s) => { await s.device.wake(); await testing(s); await s.call("POST", `${P}/next`, { step: 1 }); },
    upcoming: ["photo", "b", true, "choice"], next: ["fetch", /^Chosen photo · taken 2 Jan 2026/],
  },
  {
    // Half an hour between its fetches, a quarter of an hour of test mode: the frame sleeps through all of it.
    name: "test mode that is over before the frame's next fetch, which it never fetched in: its order goes on as without it",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/test-mode`, { enabled: true }); },
    upcoming: ["photo", "b", true, "step"], next: ["fetch", /^The next photo by date$/],
  },
  {
    name: "test mode the frame fetched in, over by its next fetch: normal running starts with the photo it has",
    setup: async (s) => {
      await s.device.wake();
      await testing(s);
      const record = () => s.frames().clients.get("paper");
      for (let i = 0; i < 20 && Number(record().nextFetchAt) < Number(record().testMode?.until); i++) await wakes(s);
      assert.ok(Number(record().nextFetchAt) >= Number(record().testMode?.until), "still on, over by the next fetch");
    },
    upcoming: ["photo", "a", false, "same"], next: ["Stays", /^Nothing new at its next fetch$/],
  },
  {
    // Test mode needs more than its cells give: its next wake ends the mode before it decides (it brings the same
    // reading as its last). A change is due at that fetch: it comes, test mode or not.
    name: "test mode turned on for a frame on batteries too weak for it: the mode ends as it fetches, and its order goes on",
    brings: CELLS,
    setup: async (s) => { await s.patch({ interval_min: 5 }); await s.device.wake({ headers: CELLS }); await s.call("POST", `${P}/test-mode`, { enabled: true }); },
    upcoming: ["photo", "b", true, "step"], next: ["fetch", /^The next photo by date$/],
  },
  {
    name: "test mode turned on for a frame on USB power, before it fetched in it: the panel is left",
    brings: USB,
    setup: async (s) => { await s.patch({ interval_min: 5 }); await s.device.wake({ headers: USB }); await s.call("POST", `${P}/test-mode`, { enabled: true }); },
    upcoming: ["photo", "a", false, "test"], next: ["Stays", /^No change while test mode is on$/],
  },
  {
    name: "a test card asked for: it comes",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/test-card`, { enabled: true }); },
    upcoming: ["card", null, true, "card"], next: ["fetch", /^Test card$/],
  },
  {
    name: "a test card on the frame: it stays",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/test-card`, { enabled: true }); await wakes(s); },
    upcoming: ["card", null, false, "same"], next: ["Stays", /^No change on its own$/],
  },
  {
    name: "a test card on the frame, then Next in the page: back to a photo",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/test-card`, { enabled: true }); await wakes(s); await s.call("POST", `${P}/next`, { step: 1 }); },
    upcoming: ["photo", "b", true, "choice"], next: ["fetch", /^Chosen photo · taken 2 Jan 2026/],
  },
  {
    name: "a comparison asked for: it comes",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/comparison-card`, {}); await compared(s); },
    upcoming: ["comparison", "a", true, "card"], next: ["fetch", /^Comparison · taken 1 Jan 2026 /],
  },
  {
    name: "a comparison on the frame: it stays",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/comparison-card`, {}); await compared(s); await wakes(s); },
    upcoming: ["comparison", "a", false, "same"], next: ["Stays", /^No change on its own$/],
  },
  {
    name: "a comparison ended before the photo's interval is over: the photo again",
    setup: async (s) => { await s.device.wake(); await s.call("POST", `${P}/comparison-card`, {}); await compared(s); await wakes(s); await s.call("DELETE", `${P}/comparison-card`); },
    upcoming: ["photo", "a", true, "anew"], next: ["fetch", /^The photo again · taken 1 Jan 2026 · 1\/4/],
  },
  {
    name: "the photo on the frame hidden: the next one takes its place, named",
    setup: async (s) => { await s.device.wake(); await s.call("POST", "/api/v2/frames/hidden/set", { step: "upcoming-test-1", changes: [{ hide: true, frames: ["paper"], photos: ["a"] }] }); },
    upcoming: ["photo", "b", true, "gone"], next: ["fetch", /^Next photo · taken 2 Jan 2026 · 2\/4 /],
  },
  {
    name: "a sent photo that stays until it is removed",
    policy: { stay: "until-removed" },
    setup: async (s) => { await s.device.wake(); const guid = (await s.upload(await jpeg())).body.guid; await s.call("POST", `${P}/next`, { photo: guid }); await wakes(s); },
    upcoming: ["photo", "SENT", false, "stays"], next: ["Stays", /^The sent photo stays until you remove it$/],
  },
  {
    name: "a sent photo that goes with the next regular change: the album's photo follows",
    setup: async (s) => { await s.device.wake(); const guid = (await s.upload(await jpeg())).body.guid; await s.call("POST", `${P}/next`, { photo: guid }); await wakes(s); },
    upcoming: ["photo", "b", true, "step"], next: ["fetch", /^The next photo by date$/],
  },
  {
    name: "a frame that woke before its change is due (a setting made its interval longer): nothing new at that fetch",
    setup: async (s) => { await s.device.wake(); await s.patch({ interval_min: 720 }); },
    upcoming: ["photo", "a", false, "same"], next: ["Stays", /^Nothing new at its next fetch$/],
  },
];

for (const row of TABLE)
  test(`upcoming (PIXD-219 r3), what is said is what the next wake does: ${row.name}`, async (t) => {
    const s = await stack(t, undefined, undefined, true, row.policy ?? {});
    await s.patch({ interval_min: 30, night: null });
    await row.setup(s);
    const before = await told(s);
    const [kind, guid, change, why] = row.upcoming;
    const sent = s.frames().clients.get("paper").sent?.[0]?.guid ?? null;
    // What the page says …
    assert.equal(before.next[0], row.next[0]);
    assert.match(before.next[1], row.next[1]);
    // … is pixdcon's word of that wake.
    assert.ok(before.upcoming, "pixdcon says what the frame's next timer wake brings (`upcoming`)");
    assert.deepEqual([before.upcoming.kind, before.upcoming.guid, before.upcoming.change, before.upcoming.why], [kind, guid === "SENT" ? sent : guid, change, why]);
    // The small picture beside "Up next" is of what comes, when a photo comes.
    assert.equal(before.next[2], change && kind === "photo" ? before.upcoming.guid : change ? "" : null);
    // Asking it changed nothing: not what is said, and not the frame's record.
    const record = structuredClone(s.frames().clients.get("paper"));
    assert.deepEqual(s.frames().openpaper.upcoming("paper"), before.upcoming);
    assert.deepStrictEqual(s.frames().clients.get("paper"), record);
    assert.deepEqual((await told(s)).upcoming, before.upcoming);
    held(before, await wakes(s, row.brings));
  });

test("upcoming (PIXD-219 r3): while an answer is still being written it is said of the committed playback, as handed is: the page never shows the wake after the one that is being answered", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 30, night: null });
  await s.device.wake();
  const store = s.frames().clients;
  const record = store.get("paper");
  const before = await told(s);
  assert.deepEqual([before.handed.guid, before.upcoming.guid, before.upcoming.why], ["a", "b", "step"]);
  // The frame's next wake. Its picture is there at once; the write of the answer that carries it is held.
  await s.clock.advance(Number(record.nextFetchAt) - s.clock.now());
  const save = store.save.bind(store);
  let held = false;
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = () => resolve(undefined); });
  store.save = () => {
    // (The write of the real answer: the playback it set is another one than the committed one.)
    const committed = store.beforeOffer.get(record);
    if (held || !committed || committed.current?.guid === record.current?.guid) return save();
    held = true;
    return gate.then(save);
  };
  t.after(() => { release(); store.save = save; });
  const fetching = s.device.wake();
  for (let i = 0; i < 400 && !held; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(held, true, "the answer's write is held");
  assert.equal(record.current?.guid, "b", "the answer set the pointer already");
  // Until that write is through the page is told what it was told before the wake: the frame has a, and b comes.
  const during = await told(s);
  assert.deepEqual([during.handed.guid, during.upcoming.kind, during.upcoming.guid, during.upcoming.change, during.upcoming.why, during.upcoming.key], ["a", "photo", "b", true, "step", before.upcoming.key]);
  assert.deepEqual(during.next, before.next);
  // Saying it left the record as the answer set it (the answer goes on from there).
  const snapshot = structuredClone({ ...record, wake: null });
  s.frames().openpaper.upcoming("paper");
  assert.deepStrictEqual({ ...record, wake: null }, snapshot);
  assert.equal(record.current?.guid, "b");
  release();
  assert.equal((await fetching).status, 200);
  store.save = save;
  // Written down: the frame has b, and c comes.
  const after = await told(s);
  assert.deepEqual([after.handed.guid, after.upcoming.guid, after.upcoming.why], ["b", "c", "step"]);
});

test("upcoming (PIXD-219 r3): what it reads back from before an answer is all that an answer sets and takes back", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../../src/frames/openpaper.js", import.meta.url), "utf8");
  // deliver's `old` is what its rollback restores; `upcoming` reads those fields as they were committed.
  const old = /\n {4}const old = \{\n([\s\S]*?)\n {4}\};/.exec(source)?.[1] ?? "";
  const listed = /\nconst OFFERED = \[([^\]]*)\];/.exec(source)?.[1] ?? "";
  const keys = (/** @type {string} */ text) => [...text.matchAll(/"?(\w+)"?\s*(?::|,|$)/g)].map(([, key]) => key);
  assert.ok(old && listed);
  assert.deepEqual([...old.matchAll(/^\s+(\w+): c\.\1,$/gm)].map(([, key]) => key).sort(), keys(listed).sort());
  assert.equal(keys(listed).length, 14);
});

test("upcoming (PIXD-219 r3): only an OpenPaper frame has it, and the view a change answers says the same as the overview", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const { body } = await s.call("GET", "/api/v2/frames");
  for (const frame of body.clients) assert.equal(Object.hasOwn(frame, "upcoming"), frame.type === "openpaper", frame.name);
  const paper = body.clients.find((/** @type {any} */ c) => c.name === "paper");
  assert.deepEqual(Object.keys(paper.upcoming), ["kind", "guid", "taken", "key", "job", "standIn", "geometry", "chosen", "change", "why"]);
  // The crop of what comes, as pixdcon knows it now: with the key it names the picture.
  assert.equal(paper.upcoming.geometry, s.frames().openpaper.geometryFor("paper", paper.upcoming.guid, false));
  // The render job pixdcon reports beside it is this picture's when it carries the same id.
  assert.equal(paper.upcoming.job, paper.upcoming.key);
  assert.deepEqual([paper.render.id, parts.comingRender(paper)?.id], [paper.upcoming.job, paper.upcoming.job]);
  const answer = await s.call("PATCH", P, { room: "Room" });
  assert.deepEqual(answer.body.upcoming, paper.upcoming);
});
