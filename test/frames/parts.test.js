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
const { captionHtml, chipsHtml, factsHtml, frameNext, headChipsHtml, nextCaptionHtml, presence, statusHtml } = await import(new URL("../../web/frames/parts.js", import.meta.url).href);
/** @type {any} */
const { bandHtml, formHtml, labelOf, syncRow, valueText } = await import(new URL("../../web/frames/settings.js", import.meta.url).href);

const NOW = new Date("2026-12-02T21:50:00+01:00").getTime();
const MIN = 60_000;
/** Text of a piece of HTML. @param {string} html */
const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
/** What "Up next" says: its when, and its lines. @param {{when: string, html: string}} next @returns {[string, string]} */
const said = (next) => [text(next.when), text(next.html)];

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

test("frames parts: under an iPad's picture is the photo that is up, its place and since when; beside it when the next comes, or why the show stands; every field is optional", () => {
  const photo = { id: "2B0FCD6F", taken: "2023-08-20", shownAt: NOW - 2 * MIN };
  // Each thing in one place (PIXD-219): under the picture what is on the frame now, beside it what comes and when.
  const playing = ipad({ playing: true, screen: "on", photo, nextAt: NOW + 61 * MIN, position: { index: 14, total: 192 } }, { settings: { order: "random" } });
  assert.equal(text(captionHtml(playing, undefined, NOW)), "On the frame now · taken 20 Aug 2023 · 15/192 since 21:48");
  assert.deepEqual(said(frameNext(playing, undefined, NOW)), ["22:51", "The next photo, shuffled"]);
  assert.doesNotMatch(captionHtml(playing, undefined, NOW), /next|22:51/, "when the next comes is said once, beside the picture");
  // Paused is a state, never a fault: the one word where the time would stand. Under the picture nothing says it again.
  const paused = ipad({ playing: false, screen: "on", photo });
  assert.equal(text(captionHtml(paused, undefined, NOW)), "On the frame now · taken 20 Aug 2023 since 21:48");
  assert.deepEqual(said(frameNext(paused, undefined, NOW)), ["Paused", "No change on its own"]);
  assert.deepEqual(said(frameNext(ipad({ playing: false, screen: "dim", photo }), undefined, NOW)), ["Paused", "Night (dim)"]);
  assert.deepEqual(said(frameNext(ipad({ playing: false, screen: "off", photo: { taken: "2023-08-20" } }), undefined, NOW)), ["Night", "Night (screen off)"]);
  // A frame of an older release: only what it reports.
  assert.equal(text(captionHtml(ipad({ playing: true, photo: { taken: "2023-08-20" } }), undefined, NOW)), "On the frame now · taken 20 Aug 2023");
  assert.deepEqual(said(frameNext(ipad({ playing: true, photo: { taken: "2023-08-20" } }), undefined, NOW)), ["", "The next photo"]);
  assert.equal(captionHtml(ipad({ playing: true }), undefined, NOW), "");
  assert.equal(captionHtml(ipad({}), undefined, NOW), "");
  assert.deepEqual(frameNext(ipad({}), undefined, NOW), { when: "", html: "", photo: null }, "a frame that says nothing of its show has no \"next\"");
  // Another day: the time says which; beside the picture its day stands before the clock.
  const far = ipad({ playing: true, photo: { shownAt: NOW - 24 * 60 * MIN }, nextAt: NOW + 24 * 60 * MIN });
  assert.equal(text(captionHtml(far, undefined, NOW)), "On the frame now since yesterday 21:50");
  assert.equal(frameNext(far, undefined, NOW).when, '<span>tomorrow</span><b class="num">21:50</b>');
});

test("frames parts: a time the frame announced that has passed is not shown: no 'next 08:04' at 08:10, no night 'until' that is over, no e-paper 'next change' gone by", () => {
  const photo = { taken: "2023-08-20", shownAt: NOW - 2 * MIN };
  // The iPad went offline, or its timer ran late: its last next_at is behind us.
  assert.equal(frameNext(ipad({ playing: true, screen: "on", photo, nextAt: NOW - 6 * MIN }), undefined, NOW).when, "");
  assert.equal(frameNext(ipad({ playing: true, screen: "on", photo, nextAt: NOW }), undefined, NOW).when, "", "due this very moment is not ahead");
  assert.equal(frameNext(ipad({ playing: true, screen: "on", photo, nextAt: NOW + 1000 }), undefined, NOW).when, '<b class="num">21:50</b>');
  // A night whose end has passed while the screen still reports dark: the night, without an end in the past.
  assert.deepEqual(said(frameNext(ipad({ playing: true, screen: "off", nightUntil: NOW - MIN, photo }), undefined, NOW)), ["Night", "Night (screen off)"]);
  // The e-paper estimate: a next change gone by is dropped as well.
  const at = { taken: "2023-08-18", estimated: true, confirmedAt: NOW - 5 * MIN, nextChangeAt: NOW - MIN };
  assert.equal(frameNext(inkplate(), { showing: at }, NOW, 196).when, "");
  assert.equal(text(captionHtml(inkplate(), at, NOW)), "Probably showing · taken 18 Aug 2023 confirmed");
});

test("frames parts: an e-paper frame's caption says what pixdcon knows of the picture it is at; when it changes next, and when it syncs, stand beside it", () => {
  const at = { id: "x", taken: "2023-08-18", estimated: true, confirmedAt: NOW - 15 * MIN, nextChangeAt: NOW + 44 * MIN };
  assert.equal(text(captionHtml(inkplate(), at, NOW)), "Probably showing · taken 18 Aug 2023 confirmed");
  assert.match(text(captionHtml(inkplate(), { ...at, estimated: false }, NOW)), /^On the frame now · taken 18 Aug 2023/);
  assert.doesNotMatch(captionHtml(inkplate(), at, NOW), /next change|22:34/, "the next change is said once, beside the picture");
  // Beside it: the time of the next change, that its own order goes on, and when it syncs (which is when it takes
  // what is changed here).
  const ink = inkplate({}, { settings: { sync_at: "03:30", order: "date" } });
  assert.deepEqual(said(frameNext(ink, { showing: at, next: null }, NOW, 196)), ["22:34", "The next photo by date Next sync 03:30"]);
  assert.deepEqual(frameNext(ink, { showing: at, next: null }, NOW, 196).photo, null, "which photo follows is the frame's own matter");
  // Paused, and the frame has it: the one word, no time. A pause that waits for its sync is the status line's: until
  // then the frame goes on as it does.
  assert.deepEqual(said(frameNext({ ...ink, paused: true, pauseTaken: true }, { showing: at }, NOW, 196)), ["Paused", "No change on its own Next sync 03:30"]);
  assert.deepEqual(said(frameNext({ ...ink, paused: true, pauseTaken: false }, { showing: at }, NOW, 196)), ["22:34", "The next photo by date Next sync 03:30"]);
  assert.match(statusHtml({ ...ink, paused: true, pauseTaken: false }), /<b>Pause<\/b><span>waiting for the sync<\/span>/);
  // No album, or an empty one: nothing comes.
  assert.deepEqual(frameNext(ink, { showing: null, next: null }, NOW, 0), { when: "", html: "", photo: null });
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

test("frames parts: the iPad's night (OPS-833): the page says it from `screen` and `nightUntil`, never from `playing`, which stays the day's setting", () => {
  const until = new Date("2026-12-03T07:00:00+01:00").getTime();
  const photo = { taken: "2023-08-20", shownAt: NOW - 2 * MIN };
  // A dark night: the screen is off, no next photo, `playing` still true.
  const dark = ipad({ playing: true, screen: "off", nightUntil: until, photo, position: { index: 14, total: 192 } });
  assert.deepEqual(said(frameNext(dark, undefined, NOW)), ["Night", "Night (screen off) until tomorrow 07:00"]);
  // PIXD-219 r2 (11): with its screen off the photo is not what one sees on the frame. It is the last one, and
  // the caption says why, where the picture is on every tab ("Up next" says the night on Content alone).
  assert.equal(text(captionHtml(dark, undefined, NOW)), "Last photo · taken 20 Aug 2023 · 15/192 The screen is off");
  assert.doesNotMatch(captionHtml(dark, undefined, NOW), /On the frame now|since/);
  assert.match(text(chipsHtml(dark, undefined, NOW)), /Night 15 \/ 192$/);
  assert.doesNotMatch(text(chipsHtml(dark, undefined, NOW)), /Playing|Paused/);
  assert.doesNotMatch(chipsHtml(dark, undefined, NOW), /class="chip (?:bad|warn)"/, "a night is no fault");
  // Dimmed, or woken for a while: the show goes on, so the next photo has its time; the night and its end are said under it.
  const dim = ipad({ playing: true, screen: "dim", nightUntil: until, photo, nextAt: NOW + 3 * MIN });
  assert.deepEqual(said(frameNext(dim, undefined, NOW)), ["21:53", "The next photo Night (dim) until tomorrow 07:00"]);
  assert.equal(text(captionHtml(dim, undefined, NOW)), "On the frame now · taken 20 Aug 2023 since 21:48", "dimmed, the photo is on it");
  assert.match(text(chipsHtml(dim, undefined, NOW)), /Playing$/);
  // After midnight the end is today's: only the time.
  const late = new Date("2026-12-03T01:00:00+01:00").getTime();
  assert.deepEqual(said(frameNext(ipad({ playing: true, screen: "off", nightUntil: until }), undefined, late)), ["Night", "Night (screen off) until 07:00"]);
  // "Night now" at the frame: a dark screen with an end outside the night setting's hours reads the same; nothing here looks at the setting.
  assert.deepEqual(said(frameNext(ipad({ playing: true, screen: "off", nightUntil: until, photo }, { settings: { night: "off" } }), undefined, NOW)), ["Night", "Night (screen off) until tomorrow 07:00"]);
  // By day `nightUntil` alone says nothing.
  assert.deepEqual(said(frameNext(ipad({ playing: true, screen: "on", nightUntil: until, photo }), undefined, NOW)), ["", "The next photo"]);
  // Held by the battery ("Bitte laden"): the show waits, so the page says so, not "Playing" (seen live 2026-12-04 07:15).
  const empty = ipad({ playing: true, screen: "on", held: "battery", photo, position: { index: 72, total: 194 }, battery: { pct: 5, charging: false } });
  assert.match(text(chipsHtml(empty, undefined, NOW)), /Waiting 73 \/ 194$/);
  assert.doesNotMatch(text(chipsHtml(empty, undefined, NOW)), /Playing|Paused/);
  assert.deepEqual(said(frameNext(empty, undefined, NOW)), ["Waiting", "Waits for charging"]);
  // … and its notice to charge it is what the screen shows: the photo under it is the last one.
  assert.equal(text(captionHtml(empty, undefined, NOW)), "Last photo · taken 20 Aug 2023 · 73/194 The frame waits for charging");
  assert.equal(text(captionHtml(ipad({ playing: true, screen: "on", photo, position: { index: 72, total: 194 } }), undefined, NOW)), "On the frame now · taken 20 Aug 2023 · 73/194 since 21:48", "by day, playing: as ever");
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
  const ink = { name: "inkplate6", type: "inkplate", capabilities: ["images"], settings: { sync_at: "03:30" }, state: {} };
  const chosen = nextCaptionHtml(ink, { taken: "2023-12-05", index: 57, handed: false }, 196);
  // Under the block's name ("Up next") it is named as what it is: the photo chosen in the page.
  assert.equal(text(chosen), "Chosen photo · taken 5 Dec 2023 · 57/196 Comes after the next sync (03:30), or at once with a long press on the frame Keep its own order");
  assert.match(chosen, /data-act="pick" data-step="clear" data-name="inkplate6"/);
  // The way back stands beside the words as an item of its own, apart by a gap: no separator that ends a line when it wraps (PIXD-190 B5).
  assert.match(chosen, /<span class="cap-act"><span>Comes after the next sync \(03:30\), or at once with a long press on the frame<\/span><button class="link"/);
  assert.doesNotMatch(chosen, /·\s*<button|·\s*<\/span>/);
  // Handed with a sync: the frame has it.
  assert.match(text(nextCaptionHtml(ink, { taken: "2023-12-05", index: 57, handed: true }, 196)), /The frame has it; it comes at its next change/);
  // "Up next" of the frame: these lines, the photo to draw small, and its time once the frame has it (its next
  // change); before that its sync is when it comes, which its own line says.
  const showing = { guid: "A", taken: "2023-12-01", estimated: true, nextChangeAt: NOW + 10 * MIN };
  const waiting = frameNext(ink, { showing, next: { guid: "B", previewKey: "kB", taken: "2023-12-05", index: 57, handed: false } }, NOW, 196);
  assert.deepEqual([waiting.when, waiting.html, waiting.photo], ["", chosen, { guid: "B", key: "kB" }]);
  const handed = frameNext(ink, { showing, next: { guid: "B", previewKey: "kB", taken: "2023-12-05", index: 57, handed: true } }, NOW, 196);
  assert.deepEqual([text(handed.when), handed.photo], ["22:00", { guid: "B", key: "kB" }]);
  assert.match(text(handed.html), /The frame has it; it comes at its next change Keep its own order Next sync 03:30$/);
});

test("an iPad held by its battery says the show waits for charging; a dark night says night", () => {
  const ipad = (/** @type {any} */ state) => ({ name: "ipad-mini", type: "ipad", capabilities: ["commands"], state });
  const photo = { taken: "2023-08-20", shownAt: NOW - 5 * MIN };
  assert.deepEqual(said(frameNext(ipad({ playing: true, screen: "on", held: "battery", photo }), undefined, NOW)), ["Waiting", "Waits for charging"]);
  assert.doesNotMatch(text(frameNext(ipad({ playing: true, screen: "off", held: "night", photo }), undefined, NOW).html), /charging/);
  // Woken in the night with a low battery: dim, and still held by the battery (Codex round 2).
  assert.deepEqual(said(frameNext(ipad({ playing: true, screen: "dim", held: "battery", photo }), undefined, NOW)), ["Waiting", "Night (dim) Waits for charging"]);
  assert.doesNotMatch(text(frameNext(ipad({ playing: true, screen: "on", photo }), undefined, NOW).html), /charging/);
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

test("frames parts, the head of a frame's page (PIXD-219): where it is and its charge, each once; what it shows and what waits for it is said where the picture is", () => {
  const href = "#/displays/~paper/battery";
  const DAY = 86_400_000;
  /** @param {any} [more] @returns {any} an OpenPaper frame with all its states at once */
  const paper = (more = {}) => ({
    name: "paper", type: "openpaper", capabilities: ["images", "battery"], settings: { interval_min: 15 }, state: { volts: 6.43, usb: false, charging: false },
    lastSeenAt: NOW - 4 * MIN, nextFetchAt: NOW + 11 * MIN, paused: true, pauseTaken: true, testMode: { startedAt: NOW, until: NOW + 10 * MIN },
    render: { state: "rendering", progress: 0.4 }, pictureActions: [{ kind: "Next photo", status: "pending" }],
    power: { percent: 70, estimated: true, volts: 6.43, usb: false, charging: false, level: "ok", at: NOW - 4 * MIN, empty: { likely: NOW + 13.5 * DAY } },
    ...more,
  });
  const head = headChipsHtml(paper(), NOW, href);
  // Two chips, whatever else is going on: the frame's own card has one for each state (chipsHtml), the head says them
  // elsewhere. (How long ago it was seen is written by the page's ticker: the chip holds its place.)
  assert.equal(text(head), "Asleep last seen Battery 70 % until about 16 Dec");
  assert.match(head, new RegExp(`<span class="chip-d">last seen <span class="num" data-ago="${NOW - 4 * MIN}"></span></span></span><a `));
  assert.equal(head.match(/class="chip[ "]/g)?.length, 2);
  assert.ok((chipsHtml(paper(), {}, NOW).match(/class="chip[ "]/g)?.length ?? 0) > 3);
  assert.doesNotMatch(head, /Test mode|Paused|Charging|USB|rendering|V<\/span>/);
  // The charge is a link to the fuller place on the page; where it is is not.
  assert.match(head, /^<span class="chip ok">.*<\/span><a class="chip chip-pw" href="#\/displays\/~paper\/battery" title="6\.43 V">.*<\/a>$/);
  // Low, and almost empty, colour the charge only.
  assert.match(headChipsHtml(paper({ power: { percent: 17, level: "low", empty: { likely: NOW + 3 * DAY } } }), NOW, href), /<a class="chip chip-pw warn" /);
  assert.equal(text(headChipsHtml(paper({ power: { percent: 6, level: "critical", empty: { likely: NOW + 1.1 * DAY } } }), NOW, href)), "Asleep last seen Battery 6 % almost empty · about a day left");
  // pixdcon knows no battery of it: where it is, and nothing else.
  assert.equal(text(headChipsHtml(paper({ power: null }), NOW, href)), "Asleep last seen");
  // An answer from before pixdcon reckoned (no `power`): what the frame itself says, in the same chip.
  const old = paper();
  delete old.power;
  assert.equal(text(headChipsHtml(old, NOW, href)), "Asleep last seen Battery 6.43 V");
  assert.equal(text(headChipsHtml(ipad({ battery: { pct: 98, charging: true } }, { lastSeenAt: NOW - MIN }), NOW, href)), "Online seen Battery 98 % charging");
  assert.equal(text(headChipsHtml(inkplate({ battery: { pct: 88 } }, { lastSeenAt: NOW - 23 * MIN }), NOW, href)), "Asleep last seen Battery 88 %");
  assert.equal(headChipsHtml(inkplate({}, { lastSeenAt: NOW - 23 * MIN }), NOW, href).match(/class="chip[ "]/g)?.length, 1, "nothing known of its battery: no chip for it");
});

test("frames settings (PIXD-219): under the choices of an e-paper frame's interval there is room for the day its batteries last with each; no other row and no other frame has it", () => {
  const schema = { interval_min: { kind: "int", min: 5, max: 1440, presets: [30, 60, 180, 720, 1440], default: 180 }, caption_inset: { kind: "int", min: 0, max: 200, presets: [0, 36], default: 36 } };
  const frame = (/** @type {string[]} */ capabilities, /** @type {number} */ interval = 180) => ({ name: "paper", type: "openpaper", capabilities, settingsBy: "server", schema, settings: { interval_min: interval, caption_inset: 36 }, ignored: [], state: {} });
  const html = formHtml(frame(["images", "battery"]), "fx1", "Europe/Vienna");
  // Between the choices and Custom's own number: the page fills it (frames.js paintWhatIf), out of sight until it has days to say.
  assert.match(html, /<div class="ch line" role="radiogroup" aria-labelledby="[^"]+" style="--n:6">.*?<\/div><div class="wi" hidden><\/div><span class="fs-num" hidden>/);
  assert.equal(html.match(/class="wi"/g)?.length, 1, "the interval's row only");
  // Custom chosen: its number shows, the room for the days is the same.
  assert.match(formHtml(frame(["images", "battery"], 15), "fx1", "Europe/Vienna"), /<div class="wi" hidden><\/div><span class="fs-num"><input class="input num"/);
  // A frame without a battery has no days to say.
  assert.doesNotMatch(formHtml(frame(["images"]), "fx1", "Europe/Vienna"), /class="wi"/);
});
