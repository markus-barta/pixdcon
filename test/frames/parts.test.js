/**
 * What the photo frames' part of the Devices page reads like (web/frames/
 * parts.js, settings.js; PIXD-136, PIXD-114): presence, chips, captions and
 * the settings form, from the fields a frame reports. Pure: strings in, HTML
 * out. The iPad's fields are all optional and new ones arrive without a
 * change here: an unknown setting still gets a readable label and a control.
 *
 * Owner: UI worker.
 */

process.env.TZ = "Europe/Vienna";

import assert from "node:assert/strict";
import test from "node:test";

// The two modules are written against the browser (web/ is typechecked with
// the DOM, the tests without), so they are loaded by a path the typecheck
// does not follow, as the device app's pages are in the client tests. What
// these tests call needs no DOM.
/** @type {any} */
const { captionHtml, chipsHtml, factsHtml, presence } = await import(new URL("../../web/frames/parts.js", import.meta.url).href);
/** @type {any} */
const { formHtml, labelOf, valueText } = await import(new URL("../../web/frames/settings.js", import.meta.url).href);

const NOW = new Date("2026-12-02T21:50:00+01:00").getTime();
const MIN = 60_000;
/** Text of a piece of HTML. @param {string} html */
const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** @param {any} [state] @param {any} [more] @returns {any} an iPad as GET /api/v2/frames lists it */
const ipad = (state = {}, more = {}) => ({ name: "ipad-mini", type: "ipad", capabilities: ["commands"], commands: ["next", "prev", "pause", "resume", "set"], settingsBy: "frame", schema: {}, settings: {}, ignored: [], state, lastSeenAt: NOW - MIN, ...more });
/** @param {any} [state] @param {any} [more] @returns {any} an Inkplate */
const inkplate = (state = {}, more = {}) => ({ name: "inkplate6", type: "inkplate", capabilities: ["images", "battery"], commands: [], settingsBy: "server", schema: {}, settings: {}, ignored: [], state, lastSeenAt: NOW - 20 * MIN, ...more });

test("frames parts: an iPad reports every 5 minutes, so it is online until a report is 6 minutes overdue; an e-paper frame sleeps for a day", () => {
  assert.deepEqual(presence(ipad({}, { lastSeenAt: NOW - 5 * MIN - 59_000 }), NOW), { tone: "ok", label: "Online", word: "seen", at: NOW - 5 * MIN - 59_000 });
  assert.deepEqual([presence(ipad({}, { lastSeenAt: NOW - 6 * MIN }), NOW).label, presence(ipad({}, { lastSeenAt: NOW - 6 * MIN }), NOW).tone], ["Offline", "warn"]);
  assert.equal(presence(ipad({}, { lastSeenAt: NOW - 61 * MIN }), NOW).tone, "bad");
  assert.equal(presence(ipad({}, { lastSeenAt: null }), NOW).label, "Not seen yet");
  assert.deepEqual([presence(inkplate({}, { lastSeenAt: NOW - 25 * 60 * MIN }), NOW).label, presence(inkplate({}, { lastSeenAt: NOW - 27 * 60 * MIN }), NOW).label], ["Asleep", "Overdue"]);
});

test("frames parts: the iPad's caption says since when the photo is up and when the next comes, or that the show stands for the night; every field is optional", () => {
  const photo = { id: "2B0FCD6F", taken: "2023-08-20", shownAt: NOW - 2 * MIN };
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "on", photo, nextAt: NOW + 61 * MIN }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48 · next 22:51");
  // Paused is the slideshow chip's word; the caption does not say it a second time, and it is no fault.
  assert.equal(text(captionHtml(ipad({ playing: false, screen: "on", photo }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48");
  assert.equal(text(captionHtml(ipad({ playing: false, screen: "dim", photo }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48 · night (dim)");
  assert.equal(text(captionHtml(ipad({ playing: false, screen: "off", photo: { taken: "2023-08-20" } }), undefined, NOW)), "Taken 20 Aug 2023 night (screen off)");
  // A frame of an older release: only what it reports.
  assert.equal(text(captionHtml(ipad({ playing: true, photo: { taken: "2023-08-20" } }), undefined, NOW)), "Taken 20 Aug 2023");
  assert.equal(captionHtml(ipad({ playing: true }), undefined, NOW), "");
  assert.equal(captionHtml(ipad({}), undefined, NOW), "");
  // Another day: the time says which.
  assert.match(text(captionHtml(ipad({ playing: true, photo: { shownAt: NOW - 24 * 60 * MIN }, nextAt: NOW + 24 * 60 * MIN }), undefined, NOW)), /^since yesterday 21:50 · next tomorrow 21:50$/);
});

test("frames parts: an e-paper frame's caption says what pixdcon knows of the picture it is at", () => {
  const at = { id: "x", taken: "2023-08-18", estimated: true, confirmedAt: NOW - 15 * MIN, nextChangeAt: NOW + 44 * MIN };
  assert.match(text(captionHtml(inkplate(), at, NOW)), /^Probably showing · taken 18 Aug 2023 confirmed · next change 22:34$/);
  assert.match(text(captionHtml(inkplate(), { ...at, estimated: false }, NOW)), /^On the frame now · taken 18 Aug 2023/);
});

test("frames parts: the chips say how a frame is: presence, battery, slideshow, and its pictures only while they are rendered", () => {
  const chips = chipsHtml(ipad({ playing: false, position: { index: 14, total: 192 }, battery: { pct: 99, charging: false }, release: "261202202809.0.0" }), undefined, NOW);
  assert.match(text(chips), /^Online seen Battery 99 % Paused 15 \/ 192$/);
  assert.doesNotMatch(chips, /class="chip (?:bad|warn)"/, "a paused show is a state, not a fault");
  assert.doesNotMatch(chips, /261202202809/, "the release is a fact of the opened card, not a chip");
  assert.match(text(chipsHtml(ipad({ playing: true, position: { index: 0 }, battery: { pct: 12, charging: true } }), undefined, NOW)), /Battery 12 % charging Playing 1$/);
  // Low and not charging: said, in the warning colour.
  assert.match(chipsHtml(inkplate({ battery: { pct: 7, leftMin: 600 } }), undefined, NOW), /class="chip bad"[^>]*>.*7 %.*low · about 10 h left/);
  // Rendering: a chip while it runs, none when all pictures are ready.
  assert.match(text(chipsHtml(inkplate(), { ready: 61, total: 196 }, NOW)), /61 of 196 pictures ready/);
  assert.doesNotMatch(text(chipsHtml(inkplate(), { ready: 196, total: 196 }, NOW)), /pictures/);
  // … the facts say how many, and the release.
  assert.match(text(factsHtml(inkplate({ release: "261202200857.0.0", cached: 94 }, { settingsRev: 5 }), { ready: 196, total: 196 })), /Rendered 196 of 196 pictures On the frame 94 pictures .*Settings revision 5 Release 261202200857\.0\.0$/);
});

test("frames settings: a setting the page has no words for is shown, with a label from its key and a control by its kind", () => {
  assert.deepEqual([labelOf("night_style"), labelOf("wake_seconds"), labelOf("@name")], ["At night", "Wake seconds", "Name"]);
  assert.deepEqual([valueText("night_style", "dark"), valueText("wake_mode", "dim_slow"), valueText("wake_seconds", 60), valueText("night", "21-7"), valueText("interval", 120)], ["Dark", "Dim slow", "60", "21:00 – 07:00", "2 min"]);
  const frame = ipad({}, {
    schema: { interval: { kind: "enum", values: [60, 120] }, wake_mode: { kind: "enum", values: ["dim_slow", "off"] }, wake_seconds: { kind: "range", from: 10, to: 600 }, night_style: { kind: "enum", values: ["dim", "dark"] } },
    settings: { interval: 120, wake_mode: "off", wake_seconds: 60, night_style: "dim" },
    ignored: ["night_style"],
  });
  const html = formHtml(frame, "fx1", "Europe/Vienna");
  // Unknown keys: in the last group, never hidden.
  const more = html.slice(html.indexOf("<legend>More</legend>"));
  assert.match(more, /data-key="wake_mode" data-kind="enum"[\s\S]*Wake mode[\s\S]*Dim slow[\s\S]*Off/);
  assert.match(more, /data-key="wake_seconds" data-kind="range"[\s\S]*type="range" min="10" max="600"/);
  // A known one keeps its words and its group.
  assert.match(html.slice(html.indexOf("<legend>Slideshow</legend>"), html.indexOf("<legend>More</legend>")), /data-key="night_style"[\s\S]*At night[\s\S]*Dim[\s\S]*Dark/);
  // What the frame did not take is said at its row.
  assert.match(html, /class="fs-row ignored" data-key="night_style"[\s\S]*?The frame did not take this value/);
  assert.equal([...html.matchAll(/The frame did not take this value/g)].length, 1);
  // Save on change: every row has its own slot for how its change went, and there is nothing to submit.
  assert.equal([...html.matchAll(/class="fs-mark"/g)].length, [...html.matchAll(/class="fs-row/g)].length);
  assert.doesNotMatch(html, /type="submit"|data-act="revert"/);
});
