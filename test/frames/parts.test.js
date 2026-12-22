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
const { captionHtml, chipsHtml, factsHtml, hiddenSummaryHtml, nextCaptionHtml, presence } = await import(new URL("../../web/frames/parts.js", import.meta.url).href);
/** @type {any} */
const { bandHtml, formHtml, labelOf, syncRow, valueText } = await import(new URL("../../web/frames/settings.js", import.meta.url).href);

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

test("frames parts: a time the frame announced that has passed is not shown: no 'next 08:04' at 08:10, no night 'until' that is over, no e-paper 'next change' gone by", () => {
  const photo = { taken: "2023-08-20", shownAt: NOW - 2 * MIN };
  // The iPad went offline, or its timer ran late: its last next_at is behind us.
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "on", photo, nextAt: NOW - 6 * MIN }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48");
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "on", photo, nextAt: NOW }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48", "due this very moment is not ahead");
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "on", photo, nextAt: NOW + 1000 }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48 · next 21:50");
  // A night whose end has passed while the screen still reports dark: the night, without an end in the past.
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "off", nightUntil: NOW - MIN, photo }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48 · night (screen off)");
  // The e-paper estimate: a next change gone by is dropped as well.
  const at = { taken: "2023-08-18", estimated: true, confirmedAt: NOW - 5 * MIN, nextChangeAt: NOW - MIN };
  assert.match(text(captionHtml(inkplate(), at, NOW)), /^Probably showing · taken 18 Aug 2023 confirmed[^·]*$/);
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
  assert.deepEqual([valueText("night_style", "dark"), valueText("wake_mode", "dim_slow"), valueText("wake_seconds", 60), valueText("night", "21-7"), valueText("interval", 120)], ["Dark (screen off)", "Dim slow", "60", "21:00 – 07:00", "2 min"]);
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

test("frames parts: the iPad's night (OPS-833): the caption and the chip say it from `screen` and `nightUntil`, never from `playing`, which stays the day's setting", () => {
  const until = new Date("2026-12-03T07:00:00+01:00").getTime();
  const photo = { taken: "2023-08-20", shownAt: NOW - 2 * MIN };
  // A dark night: the screen is off, no next photo, `playing` still true.
  const dark = ipad({ playing: true, screen: "off", nightUntil: until, photo, position: { index: 14, total: 192 } });
  assert.equal(text(captionHtml(dark, undefined, NOW)), "Taken 20 Aug 2023 since 21:48 · night (screen off) until tomorrow 07:00");
  assert.match(text(chipsHtml(dark, undefined, NOW)), /Night 15 \/ 192$/);
  assert.doesNotMatch(text(chipsHtml(dark, undefined, NOW)), /Playing|Paused/);
  assert.doesNotMatch(chipsHtml(dark, undefined, NOW), /class="chip (?:bad|warn)"/, "a night is no fault");
  // Dimmed, or woken for a while: the show goes on, the chip says how it is set; the caption says the night and its end.
  const dim = ipad({ playing: true, screen: "dim", nightUntil: until, photo, nextAt: NOW + 3 * MIN });
  assert.equal(text(captionHtml(dim, undefined, NOW)), "Taken 20 Aug 2023 since 21:48 · next 21:53 · night (dim) until tomorrow 07:00");
  assert.match(text(chipsHtml(dim, undefined, NOW)), /Playing$/);
  // After midnight the end is today's: only the time.
  const late = new Date("2026-12-03T01:00:00+01:00").getTime();
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "off", nightUntil: until }), undefined, late)), "night (screen off) until 07:00");
  // "Night now" at the frame: a dark screen with an end outside the night setting's hours reads the same; nothing here looks at the setting.
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "off", nightUntil: until, photo }, { settings: { night: "off" } }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48 · night (screen off) until tomorrow 07:00");
  // By day `nightUntil` alone says nothing.
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "on", nightUntil: until, photo }), undefined, NOW)), "Taken 20 Aug 2023 since 21:48");
  // Held by the battery ("Bitte laden"): the show waits, so the chip says so, not "Playing" (seen live 2026-12-04 07:15).
  const empty = ipad({ playing: true, screen: "on", held: "battery", photo, position: { index: 72, total: 194 }, battery: { pct: 5, charging: false } });
  assert.match(text(chipsHtml(empty, undefined, NOW)), /Waiting 73 \/ 194$/);
  assert.doesNotMatch(text(chipsHtml(empty, undefined, NOW)), /Playing|Paused/);
  assert.match(text(captionHtml(empty, undefined, NOW)), /waits for charging$/);
});

test("frames settings: the night's choices: a list of minutes and 'morning' reads as such, false and true are a switch that is a boolean", () => {
  assert.deepEqual([5, 10, 30, "morning"].map((v) => valueText("night_wake", v)), ["5 min", "10 min", "30 min", "Until morning"]);
  assert.deepEqual(["off", "21-6", "23-8"].map((v) => valueText("night", v)), ["Off", "21:00 – 06:00", "23:00 – 08:00"]);
  assert.deepEqual(["dim", "dark"].map((v) => valueText("night_style", v)), ["Dim", "Dark (screen off)"]);
  // The marks' look: the iPad's "fade" (release 17, "Verlauf" on the frame) next to the Inkplate's looks.
  assert.deepEqual(["fade", "soft", "raster"].map((v) => valueText("overlay_style", v)), ["Dark fade", "Soft outline", "Raster"]);
  const frame = ipad({}, {
    schema: { night: { kind: "enum", values: ["off", "21-6", "22-7", "23-7", "23-8"] }, night_style: { kind: "enum", values: ["dim", "dark"] }, night_wake: { kind: "enum", values: [5, 10, 30, "morning"] }, night_weekend: { kind: "enum", values: [false, true] }, some_flag: { kind: "enum", values: [true, false] } },
    settings: { night: "22-7", night_style: "dark", night_wake: "morning", night_weekend: true, some_flag: false },
  });
  const html = formHtml(frame, "fx1", "Europe/Vienna");
  /** The markup of one row. @param {string} key */
  const row = (key) => html.slice(html.indexOf(`data-key="${key}"`), html.indexOf("</div>\n  </div>", html.indexOf(`data-key="${key}"`)));
  // The mixed list keeps its types in the values it sends: numbers as numbers, the word as a string.
  assert.deepEqual([...row("night_wake").matchAll(/type="radio"[^>]*value="([^"]*)"( checked)?/g)].map(([, value, checked]) => [value.replaceAll("&quot;", '"'), Boolean(checked)]), [["5", false], ["10", false], ["30", false], ['"morning"', true]]);
  assert.match(row("night_wake"), /A wake lasts[\s\S]*How long a tap or a Next, Previous or Resume from here keeps the frame awake in a dark night; Pause does not wake it\.[\s\S]*5 min[\s\S]*Until morning/);
  // false and true: one switch, of the row kind "bool" (read back as a boolean), named by the row's label; no radio buttons.
  assert.match(row("night_weekend"), /^data-key="night_weekend" data-kind="bool"/);
  assert.match(row("night_weekend"), /Weekends one hour longer[\s\S]*<input class="vh" type="checkbox" role="switch" id="fx1-night_weekend" aria-labelledby="fx1-night_weekend-l" checked>[\s\S]*>On</);
  assert.doesNotMatch(row("night_weekend"), /type="radio"/);
  // … also for a flag the page has no words for, off this time.
  assert.match(row("some_flag"), /^data-key="some_flag" data-kind="bool"[\s\S]*Some flag[\s\S]*role="switch" id="fx1-some_flag" aria-labelledby="fx1-some_flag-l">[\s\S]*>Off</);
  // The form reads a "bool" row from its checkbox: a boolean, never a string.
  assert.equal(html.includes('data-kind="bool"'), true);
});

test("a photo chosen to come next: which one, when it comes, and the way back to its own order", () => {
  const ink = { name: "inkplate6", settings: { sync_at: "03:30" } };
  const chosen = nextCaptionHtml(ink, { taken: "2023-12-05", index: 57, handed: false }, 196);
  assert.equal(text(chosen), "Up next · taken 5 Dec 2023 · 57/196 Comes after the next sync (03:30), or at once with a long press on the frame Keep its own order");
  assert.match(chosen, /data-act="pick" data-step="clear" data-name="inkplate6"/);
  // The way back stands beside the words as an item of its own, apart by a gap: no separator that ends a line when it wraps (PIXD-190 B5).
  assert.match(chosen, /<span class="cap-act"><span>Comes after the next sync \(03:30\), or at once with a long press on the frame<\/span><button class="link"/);
  assert.doesNotMatch(chosen, /·\s*<button|·\s*<\/span>/);
  // Handed with a sync: the frame has it.
  assert.match(text(nextCaptionHtml(ink, { taken: "2023-12-05", index: 57, handed: true }, 196)), /The frame has it; it comes at its next change/);
});

test("an iPad held by its battery says the show waits for charging; a dark night says night", () => {
  const ipad = (/** @type {any} */ state) => ({ name: "ipad-mini", type: "ipad", capabilities: ["commands"], state });
  const photo = { taken: "2023-08-20", shownAt: NOW - 5 * MIN };
  assert.match(text(captionHtml(ipad({ playing: true, screen: "on", held: "battery", photo }), undefined, NOW)), /· waits for charging$/);
  assert.doesNotMatch(text(captionHtml(ipad({ playing: true, screen: "off", held: "night", photo }), undefined, NOW)), /charging/);
  // Woken in the night with a low battery: dim, and still held by the battery (Codex round 2).
  assert.match(text(captionHtml(ipad({ playing: true, screen: "dim", held: "battery", photo }), undefined, NOW)), /night \(dim\) · waits for charging$/);
  assert.doesNotMatch(text(captionHtml(ipad({ playing: true, screen: "on", photo }), undefined, NOW)), /charging/);
});

test("an inkplate with its marks hidden at the frame says so under the picture", () => {
  const ink = { name: "inkplate6", type: "inkplate", capabilities: ["images", "battery"], state: { marksHidden: true } };
  const showing = { taken: "2023-08-20", estimated: false, confirmedAt: NOW - 60_000, nextChangeAt: NOW + 10 * MIN };
  assert.match(text(captionHtml(ink, showing, NOW)), /date, number and battery hidden at the frame$/);
  assert.doesNotMatch(text(captionHtml({ ...ink, state: { marksHidden: false } }, showing, NOW)), /hidden/);
});

test("iPad settings v2 in the page: an int with named presets offers them with Custom, a window draws as such, a set as chips", () => {
  const frame = {
    name: "ipad-mini", type: "ipad", capabilities: ["commands"], settingsBy: "frame",
    schema: {
      night_wake: { kind: "int", min: 1, max: 240, presets: [5, 10, 30, "morning"], default: 5 },
      interval: { kind: "int", min: 5, max: 86400, presets: [5, 60, 120], default: 60 },
      night: { kind: "window", nullable: true, presets: [{ start: "21:00", end: "06:00" }], step_minutes: 15, default: null },
      range_years: { kind: "set", values: [2019, 2021], default: [] },
      motion: { kind: "enum", values: ["off", "weak"], default: "off" },
    },
    settings: { night_wake: "morning", interval: 90, night: { start: "21:30", end: "06:45" }, range_years: [2019], motion: "weak" },
  };
  const html = formHtml(frame, "fx1", "Europe/Vienna");
  const row = (/** @type {string} */ key) => html.slice(html.indexOf(`data-key="${key}"`), html.indexOf("</div>\n  </div>", html.indexOf(`data-key="${key}"`)));
  // A name among the presets is checked, as JSON; the custom field stays empty and hidden.
  const radios = (/** @type {string} */ key) => [...row(key).matchAll(/type="radio"[^>]*value="([^"]*)"( checked)?/g)].map(([, value, checked]) => [value.replaceAll("&quot;", '"'), Boolean(checked)]);
  assert.deepEqual(radios("night_wake"), [["5", false], ["10", false], ["30", false], ['"morning"', true], ["custom", false]]);
  assert.match(row("night_wake"), /Until morning[\s\S]*Custom[\s\S]*<span class="fs-num" hidden><input[^>]*value=""/);
  // A value off the presets: Custom, with the number in the field and its unit.
  assert.deepEqual(radios("interval").at(-1), ["custom", true]);
  assert.match(row("interval"), /<span class="fs-num"><input[^>]*value="90"[^>]*>[\s\S]*<span class="fs-unit">s<\/span>/);
  // The night as a window: switch and two times.
  assert.match(row("night"), /^data-key="night" data-kind="window"[\s\S]*value="21:30"[\s\S]*value="06:45"/);
  // A set: one chip per value, the picked ones on; the row's kind "set" reads back a list (P-OPS on #68).
  assert.match(row("range_years"), /^data-key="range_years" data-kind="set"[\s\S]*Years/);
  assert.deepEqual([...row("range_years").matchAll(/type="checkbox"[^>]*value="([^"]*)"( checked)?/g)].map(([, value, checked]) => [value, Boolean(checked)]), [["2019", true], ["2021", false]]);
  assert.match(row("motion"), /Slow zoom[\s\S]*Weak/);
});

test("frames parts: the hidden photos are one line of the album's card (PIXD-200; the list of PIXD-139 is the chooser's hiding view): how many photos, and the way to them", () => {
  const rows = [
    { guid: "11111111-AAAA-4000-8000-000000000001", scope: "all", frame: null, at: 3, taken: "2023-07-01" },
    // The same photo hidden for a frame too is one photo; one the album no longer has is in no grid and not counted.
    { guid: "11111111-AAAA-4000-8000-000000000001", scope: "frame", frame: "inkplate6", at: 2, taken: "2023-07-01" },
    { guid: "22222222-BBBB-4000-8000-000000000002", scope: "frame", frame: "inkplate6", at: 1, taken: null },
  ];
  const one = hiddenSummaryHtml(rows);
  assert.equal(text(one), "1 photo hidden Show again…");
  assert.match(one, /<button class="link" type="button" data-act="show-again" aria-haspopup="dialog">Show again…<\/button>$/);
  assert.equal(text(hiddenSummaryHtml([...rows, { guid: "33333333-CCCC-4000-8000-000000000003", scope: "all", frame: null, at: 4, taken: "2024-05-17" }])), "2 photos hidden Show again…");
  assert.equal(hiddenSummaryHtml([]), "", "nothing hidden: no line");
  assert.equal(hiddenSummaryHtml([rows[2]]), "", "only a photo the album no longer has: no line");
  assert.doesNotMatch(one, /<img|<li/, "no list of pictures on the page any more");
});

test("frame settings in the approved design (PIXD-140): a few choices as one segmented control, presets as dots on a line (labels thinned past 6), the night on a noon-to-noon band", () => {
  const frame = {
    name: "ipad-mini", type: "ipad", capabilities: ["commands"], settingsBy: "frame",
    schema: {
      night_wake: { kind: "int", min: 1, max: 240, presets: [5, 10, 30, "morning"], default: 5 },
      interval: { kind: "int", min: 5, max: 86400, presets: [5, 10, 20, 30, 60, 120, 300, 900], default: 60 },
      night: { kind: "window", nullable: true, presets: [{ start: "21:00", end: "06:00" }], step_minutes: 15, default: null },
      motion: { kind: "enum", values: ["off", "weak"], default: "off" },
    },
    settings: { night_wake: 10, interval: 120, night: { start: "21:00", end: "07:00" }, motion: "weak" },
  };
  const html = formHtml(frame, "fx1", "Europe/Vienna");
  const row = (/** @type {string} */ key) => html.slice(html.indexOf(`data-key="${key}"`), html.indexOf("</div>\n  </div>", html.indexOf(`data-key="${key}"`)));
  assert.match(row("motion"), /<div class="ch fs-seg" role="radiogroup"/, "an enum: one segmented control");
  assert.match(row("night_wake"), /<div class="ch line" role="radiogroup" aria-labelledby="[^"]+" style="--n:5">/, "4 presets and Custom: 5 dots, every label");
  assert.match(row("interval"), /<div class="ch line dense" role="radiogroup"[^>]*style="--n:9">/, "8 presets and Custom: thinned labels");
  assert.doesNotMatch(html, /class="ch seg/, "not the app's .seg (fixed height, clipped)");
  // The band: 21:00 to 07:00 from noon is 37.5 % to 79.17 %, in one piece; its ends as dots; ticks every 6 h.
  assert.match(row("night"), /<span class="fs-band" aria-hidden="true"><span class="fs-band-t"><i style="left:37\.50%;width:41\.67%"><\/i><b style="left:37\.50%"><\/b><b style="left:79\.17%"><\/b><\/span>/);
  // A night that crosses noon (an afternoon nap 13:00 to 11:00 the next day) is drawn in two parts; off, dim.
  assert.equal((bandHtml({ start: "13:00", end: "11:00" }, { start: "13:00", end: "11:00" }).match(/<i /g) ?? []).length, 1, "13:00 to 11:00 is one piece from noon");
  assert.equal((bandHtml({ start: "06:00", end: "13:00" }, { start: "06:00", end: "13:00" }).match(/<i /g) ?? []).length, 2, "06:00 to 13:00 crosses noon: two pieces");
  assert.match(bandHtml(null, { start: "23:00", end: "07:00" }), /^<span class="fs-band" data-off aria-hidden="true">[\s\S]*left:45\.83%/, "off: dim, where the night would be");
  assert.equal((bandHtml({ start: "", end: "07:00" }, { start: "", end: "07:00" }).match(/<[ib] /g) ?? []).length, 0, "a time being typed: no band yet");
  for (const bad of ["25:00", "23:99", "23:00junk", "7"]) assert.equal((bandHtml({ start: bad, end: "07:00" }, { start: bad, end: "07:00" }).match(/<[ib] /g) ?? []).length, 0, `${bad}: no band`);
  assert.match(bandHtml({ start: "21:00:00", end: "07:00" }, { start: "21:00", end: "07:00" }), /left:37\.50%;width:41\.67%/, "seconds from a time input are fine");
  assert.match(bandHtml({ start: "06:00", end: "12:00" }, { start: "06:00", end: "12:00" }), /<i style="left:75\.00%;width:25\.00%"><\/i><b style="left:75\.00%"><\/b><b style="left:100\.00%"><\/b>/, "a night ending at noon ends at the band's end");
  assert.deepEqual([...bandHtml(null, { start: "23:00", end: "07:00" }).matchAll(/>(\d\d:\d\d)</g)].map((m) => m[1]), ["12:00", "18:00", "00:00", "06:00", "12:00"]);
});

test("frame settings (PIXD-142): \"Photos from\" says what the chosen value shows, as the iPad does; This month and On this day are every year", () => {
  const frame = {
    name: "ipad-mini", type: "ipad", capabilities: ["commands"], settingsBy: "frame",
    schema: {
      range: { kind: "enum", values: ["all", "d30", "d90", "m12", "m24", "ytd", "lastyear", "thismonth", "onthisday", "years"], default: "all" },
      range_years: { kind: "set", values: [2024, 2025], default: [] },
    },
    settings: { range: "thismonth", range_years: [] },
  };
  const html = formHtml(frame, "fx1", "Europe/Vienna");
  const month = new Date().toLocaleString("en-GB", { month: "long" });
  assert.match(html, new RegExp(`data-key="range"[\\s\\S]*?<span class="fs-hint">This month in every year: now every ${month}\\.</span>`));
  assert.match(html, /data-key="range_years"[\s\S]*?<span class="fs-hint">For “Chosen years”: tick one or more\.<\/span>/);
  const onthisday = formHtml({ ...frame, settings: { range: "onthisday" } }, "fx1", "Europe/Vienna");
  assert.match(onthisday, /Around today(?:'|&#39;|&#x27;)s date in every year, a week either side\./);
  // The hint follows the choice: syncRow rewrites it from the row's value (Codex P3 on #80: run it, on fake rows).
  /** @type {any} */ (globalThis).HTMLSelectElement ??= class {};
  const Select = /** @type {any} */ (globalThis).HTMLSelectElement;
  /** @param {string} key @param {{radio?: string, select?: string}} pick @param {boolean} [withHint] */
  const fakeRow = (key, pick, withHint = true) => {
    const hint = { textContent: "old" };
    const select = pick.select === undefined ? null : Object.assign(new Select(), { value: JSON.stringify(pick.select) });
    return {
      hint,
      dataset: { kind: "enum", key },
      querySelector: (/** @type {string} */ selector) =>
        selector === ".fs-hint" ? (withHint ? hint : null)
        : selector === "select" ? select
        : selector === "input[type=radio]:checked" && pick.radio !== undefined ? { value: JSON.stringify(pick.radio) }
        : null,
      querySelectorAll: () => [],
      closest: () => null,
    };
  };
  const radio = fakeRow("range", { radio: "onthisday" });
  syncRow(/** @type {any} */ (radio));
  assert.equal(radio.hint.textContent, "Around today's date in every year, a week either side.");
  const dropdown = fakeRow("range", { select: "d90" });
  syncRow(/** @type {any} */ (dropdown));
  assert.equal(dropdown.hint.textContent, "Photos taken in the last 90 days.");
  const other = fakeRow("motion", { radio: "weak" });
  syncRow(/** @type {any} */ (other));
  assert.equal(other.hint.textContent, "old", "a row without value hints keeps its hint");
  assert.doesNotThrow(() => syncRow(/** @type {any} */ (fakeRow("range", { radio: "all" }, false))), "a row without a hint line is fine");
});
