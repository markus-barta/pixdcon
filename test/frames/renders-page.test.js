/**
 * The OpenPaper frame's looks, mixing methods, comparison and renders in the
 * page (PIXD-190; web/frames/looks.js, renders.js, and their wiring in
 * frames.js, settings.js, gallery.js, openpaper.js and parts.js): every new
 * section in every state it can be in, from the answers the frames API
 * gives (test/contract/frames-api.test.js pins those).
 *
 * The builders are pure, so they are called as they are. What frames.js does
 * with them (asks, paints, sends) is run from its source in a small sandbox,
 * with stand-ins for the document, as test/frames/page.test.js does. No
 * browser: what the page looks like is not tested here, only that every
 * class it writes has a rule and every icon is in the sprite.
 *
 * Synthetic data only: guids and dates are made up.
 *
 * Owner: UI worker.
 */

process.env.TZ = "Europe/Vienna";

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { HttpServer } from "../../src/api/http-server.js";
import { LOOKS as SERVER_LOOKS, METHODS as SERVER_METHODS, RESEARCH, comparisonMethods, picturePatch, preset } from "../../src/frames/looks.js";
import { looksView } from "../../src/frames/openpaper-admin.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";
import { CLIENT_TYPES, defaultsOf } from "../../src/frames/schema.js";
import { CALIBRATION } from "../../src/frames/spectra.js";
import { esc } from "../../web/js/format.js";

/** @type {any} */
const { icon, setAttr, setClass, setHtml } = await import(new URL("../../web/js/dom.js", import.meta.url).href);
/** @type {any} */
const looks = await import(new URL("../../web/frames/looks.js", import.meta.url).href);
/** @type {any} */
const renders = await import(new URL("../../web/frames/renders.js", import.meta.url).href);
/** @type {any} */
const settings = await import(new URL("../../web/frames/settings.js", import.meta.url).href);
/** @type {any} */
const openpaper = await import(new URL("../../web/frames/openpaper.js", import.meta.url).href);
/** @type {any} */
const parts = await import(new URL("../../web/frames/parts.js", import.meta.url).href);
/** @type {any} */

const webRoot = resolve(fileURLToPath(new URL("../../web", import.meta.url)));
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const NOW = new Date("2026-12-19T14:28:50+01:00").getTime();
const PRESETS = looksView();
const KEY = (/** @type {string} */ c) => c.repeat(64);
/** Text of a piece of HTML, as it reads. @param {string} html */
const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([.,?])/g, "$1").replaceAll("&#39;", "'").trim();
/** What a function of the page's sandbox answered, as a value of this realm. @param {unknown} value */
const here = (value) => JSON.parse(JSON.stringify(value));

/** @param {string} source @param {string} name @returns {string} the source of a top-level function of the page */
function functionSource(source, name) {
  const start = source.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `function ${name}`);
  const end = source.indexOf("\n}\n", start);
  assert.ok(end > start, `the end of ${name}`);
  return source.slice(start, end + 2);
}

/** An element as far as the page's painters use one. @param {Record<string, unknown>} [extra] @returns {any} */
function fakeEl(extra = {}) {
  const attrs = new Map();
  return {
    attrs,
    hidden: false,
    innerHTML: "",
    textContent: "",
    dataset: {},
    focused: 0,
    isConnected: true,
    offsetParent: {},
    getAttribute: (/** @type {string} */ name) => attrs.get(name) ?? null,
    hasAttribute: (/** @type {string} */ name) => attrs.has(name),
    setAttribute: (/** @type {string} */ name, /** @type {unknown} */ value) => void attrs.set(name, String(value)),
    removeAttribute: (/** @type {string} */ name) => void attrs.delete(name),
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
    focus() {
      this.focused += 1;
    },
    ...extra,
  };
}

/** @param {Record<string, unknown>} [more] @returns {any} an OpenPaper frame as GET /api/v2/frames lists it */
function paper(more = {}) {
  const schema = CLIENT_TYPES.openpaper.settings;
  return {
    name: "living-room",
    displayName: "Living room frame",
    type: "openpaper",
    capabilities: ["images", "battery"],
    schema,
    settings: defaultsOf(schema),
    settingsRev: 7,
    settingsBy: "server",
    state: { volts: 4.05 },
    lastSeenAt: NOW - 132_000,
    nextFetchAt: NOW + 190_000,
    testMode: null,
    testCard: false,
    photoLooks: {},
    pictureActions: [],
    render: { id: KEY("a"), guid: "AAAA-1", look: "natural", mixing: "jarvis-judice-ninke", state: "ready", progress: 1, etaMs: null, error: null },
    comparison: null,
    // What it was handed last (PIXD-219): its photo AAAA-1, the render pixdcon also hands it next (`render`), confirmed.
    handed: handed(),
    // What its next timer wake brings (round 3): that picture again, so nothing new.
    upcoming: coming(),
    ...more,
  };
}

/**
 * `handed` of a frame's view: the picture pixdcon gave it last. By default the photo AAAA-1 as a new frame is set
 * (Natural, which mixes with Feedback), and the frame has confirmed it.
 * @param {Record<string, unknown>} [more] @returns {any}
 */
function handed(more = {}) {
  return { kind: "photo", guid: "AAAA-1", taken: "2026-08-14", key: KEY("a"), look: "natural", mixing: "feedback", confirmedAt: NOW - 600_000, ...more };
}

/**
 * `upcoming` of a frame's view (PIXD-219 round 3): what pixdcon says the frame's next timer wake brings, by the
 * decision that wake makes. It is all the page says of what comes: it reckons none of it (not from the render job,
 * the playlist, the list of changes or a clock). By default the picture the frame has, so nothing new. `why` is
 * pixdcon's word: without a change the frame's own photo AAAA-1; with one the photo AAAA-2 in its render
 * KEY("n"), or (anew) AAAA-1 again.
 * @param {string} [why] @param {Record<string, unknown>} [more] @returns {any}
 */
function coming(why = "same", more = {}) {
  const change = !["none", "same", "paused", "stays", "test"].includes(why);
  const own = !change || why === "anew";
  const said = { kind: "photo", guid: own ? "AAAA-1" : "AAAA-2", taken: own ? "2026-08-14" : "2026-08-03", key: KEY(own ? "a" : "n"), standIn: null, geometry: null, chosen: why === "choice", change, why, ...more };
  // (`job`: the render that is made for it, by the id the render job has; its key but while a stand-in goes out.
  // `standIn`: what a frame that names no picture gets first; `geometry`: the crop of what comes.)
  return { ...said, job: said.key, ...("job" in more ? { job: more.job } : {}) };
}
/** … of a test card and of a comparison: on their way to the frame, and once it has them (nothing follows them by itself). */
const CARD_COMING = coming("card", { kind: "card", guid: null, taken: undefined, key: KEY("t") });
const CARD_STAYS = { ...CARD_COMING, change: false, why: "same" };
const COMPARISON_COMING = coming("card", { kind: "comparison", guid: "AAAA-1", taken: "2026-08-14", key: KEY("c") });
const COMPARISON_STAYS = { ...COMPARISON_COMING, change: false, why: "same" };
/** … and of a frame pixdcon has no picture for. */
const NOTHING_COMING = { kind: null, guid: null, key: null, job: null, standIn: null, geometry: null, chosen: false, change: false, why: "none" };

/**
 * A frame whose method is Jarvis–Judice–Ninke on the calibrated inks: what Natural set until PIXD-193, now a choice
 * of Fine-tune. For what these tests say of a classic method.
 * @param {Record<string, unknown>} [more] @returns {any}
 */
const classicPaper = (more = {}) => paper({ settings: { ...defaultsOf(CLIENT_TYPES.openpaper.settings), dither: "jarvis-judice-ninke", prepare: "calibrated" }, handed: handed({ mixing: "jarvis-judice-ninke" }), ...more });

/** A test card and a comparison as the frame holds them once it fetched them. */
const CARD_ON = handed({ kind: "card", guid: null, taken: undefined, key: KEY("t"), mixing: "jarvis-judice-ninke", confirmedAt: null });
const COMPARISON_ON = handed({ kind: "comparison", key: KEY("c"), mixing: null, confirmedAt: null });

/** @param {Record<string, unknown>} [more] @returns {any} a frame with a comparison up */
const comparing = (more = {}) =>
  classicPaper({
    testCard: true,
    upcoming: COMPARISON_COMING,
    comparison: { id: KEY("c"), guid: "AAAA-1", taken: "2026-08-14", methods: ["feedback", "balance", "print", "jarvis-judice-ninke"], state: "rendering", progress: 0.4, etaMs: 12_000, error: null, offered: false, deliveredAt: null, ...more },
  });

/** `GET /render-cache`: one render runs, two wait, one failed. @returns {any} */
function busyStats() {
  const job = (/** @type {Record<string, unknown>} */ more) => ({ frame: "living-room", look: "natural", mixing: "feedback", kind: "photo", state: "queued", progress: null, startedAt: null, etaMs: null, ...more });
  return {
    bytes: 64 * 960_630,
    limitBytes: 1024 ** 3,
    entries: 64,
    photos: 24,
    queue: [
      job({ id: KEY("1"), guid: "AAAA-1", taken: "2026-08-14", reason: "current", state: "rendering", progress: 0.4, startedAt: NOW - 8000, etaMs: 12_000 }),
      job({ id: KEY("2"), guid: "AAAA-2", taken: "2026-08-03", reason: "next" }),
      job({ id: KEY("3"), frame: "hallway", guid: "AAAA-3", taken: "2026-07-11", mixing: "jarvis-judice-ninke", reason: "sample" }),
    ],
    recent: [
      { id: KEY("4"), guid: "AAAA-1", taken: "2026-08-14", look: "natural", mixing: "balance", kind: "photo", frame: "living-room", ms: 60_000, at: NOW - 95_000, ok: false, error: "Render timed out" },
      { id: KEY("5"), guid: "AAAA-2", taken: "2026-08-03", look: "natural", mixing: "jarvis-judice-ninke", kind: "photo", frame: "living-room", ms: 2380, at: NOW - 760_000, ok: true },
      { id: KEY("6"), guid: "AAAA-2", taken: "2026-08-03", look: "natural", mixing: "feedback", kind: "photo", frame: "living-room", ms: 14_200, at: NOW - 900_000, ok: true },
      { id: KEY("7"), guid: "AAAA-3", taken: "2026-07-11", look: "natural", mixing: "feedback", kind: "photo", frame: "hallway", ms: 13_000, at: NOW - 950_000, ok: true },
      { id: KEY("8"), guid: "AAAA-3", taken: "2026-07-11", look: "natural", mixing: "feedback", kind: "comparison", frame: "hallway", ms: 30_000, at: NOW - 990_000, ok: true },
    ],
    failures: [{ id: KEY("4"), guid: "AAAA-1", taken: "2026-08-14", look: "natural", mixing: "balance", kind: "photo", frame: "living-room", error: "Render timed out", count: 1, at: NOW - 95_000 }],
  };
}

/** `GET /render-cache/photos`: two groups of 24. @returns {any} */
function cacheList() {
  const render = (/** @type {string} */ key, /** @type {string} */ look, /** @type {string} */ mixing, /** @type {string} */ kind = "photo", /** @type {string[]} */ frames = []) => ({ key, look, mixing, kind, bytes: 960_630, at: NOW, frames });
  return {
    total: 24,
    offset: 0,
    limit: 6,
    photos: [
      {
        guid: "AAAA-1",
        taken: "2026-08-14",
        bytes: 5 * 960_630,
        renders: [render("k1", "natural", "jarvis-judice-ninke", "photo", ["living-room"]), render("k2", "natural", "feedback"), render("k3", "natural", "feedback"), render("k4", "natural", "feedback", "comparison"), render("k5", "vivid", "jarvis-judice-ninke")],
      },
      { guid: "test-card", taken: null, bytes: 960_630, renders: [render("k6", "natural", "jarvis-judice-ninke", "card")] },
    ],
  };
}

const CLIENTS = [paper(), { name: "hallway", displayName: "Hallway frame", type: "openpaper", render: { state: "ready" } }, { name: "ipad-mini", type: "ipad" }];
/** The quarters as pixdcon says them (src/frames/looks.js): the page's own reckoning must give the same. */
const SERVER_COMPARISON = comparisonMethods;

test("looks: the page's looks and methods are pixdcon's, new methods first; what a look sets comes from the answer, never from a copy", () => {
  assert.deepEqual(looks.LOOKS.map((/** @type {any} */ look) => look.id), SERVER_LOOKS, "the looks, in pixdcon's order");
  assert.deepEqual([...looks.METHODS.map((/** @type {any} */ method) => method.id)].sort(), [...SERVER_METHODS].sort(), "every method has its words");
  assert.deepEqual(looks.METHODS.filter((/** @type {any} */ method) => method.group === "new").map((/** @type {any} */ method) => method.id), RESEARCH, "the new ones are the research methods");
  assert.deepEqual(looks.METHODS.slice(0, 3).map((/** @type {any} */ method) => method.id), RESEARCH, "and they come first");
  assert.ok(looks.LOOKS.every((/** @type {any} */ look) => look.name && look.desc) && looks.METHODS.every((/** @type {any} */ method) => method.name && method.short && method.desc));
  // The two-tone colours are the panel's inks, in the calibration's colours.
  for (const [id, , colour] of looks.INKS) {
    const ink = CALIBRATION.inks.find((/** @type {any} */ entry) => entry.name === id);
    assert.ok(ink, id);
    assert.equal(colour, `#${ink.rgb.map((/** @type {number} */ c) => c.toString(16).padStart(2, "0")).join("")}`, id);
  }
  assert.deepEqual([...looks.INKS.map((/** @type {any} */ ink) => ink[0])].sort(), [.../** @type {any} */ (CLIENT_TYPES.openpaper.settings.accent).values].sort());
  assert.doesNotMatch(looks.pictureHtml.toString() + looks.tuned.toString(), /1\.3|1\.1/, "no preset value lives in the page");
  // A look or method the page does not know yet reads in its own word.
  assert.deepEqual([looks.lookOf("soft_glow").name, looks.methodOf("stucki-2").name, looks.methodOf("stucki-2").group], ["Soft glow", "Stucki 2", "plain"]);
  assert.equal(looks.isNew("balance") && !looks.isNew("atkinson") && looks.isClassic("sierra-2") && !looks.isClassic("bayer"), true);
});

test("looks: Fine-tune says how it stands against the look; a new method's preparation, the custom inks out of use and the two-tone colour are no change", () => {
  const { tuned, tunedText } = looks;
  // PIXD-193: Natural mixes with Feedback on the ink mixtures, so that is "As Natural sets it".
  const natural = { ...preset("natural") };
  assert.deepEqual([natural.dither, natural.prepare], ["feedback", "mixtures"]);
  assert.deepEqual(tuned(natural, PRESETS.natural), []);
  assert.deepEqual(tunedText(natural, PRESETS.natural), { text: "As Natural sets it", changed: 0 });
  // One change is named; a method brings its preparation with it: another research method the ink mixtures, a
  // classic one the calibrated inks (Jarvis–Judice–Ninke, what Natural had until then, is one change, the method).
  assert.deepEqual(tuned({ ...natural, dither: "balance" }, PRESETS.natural), ["dither"]);
  const classic = { ...natural, dither: "jarvis-judice-ninke", prepare: "calibrated" };
  assert.deepEqual(tuned(classic, PRESETS.natural), ["dither"]);
  assert.deepEqual(tunedText(classic, PRESETS.natural), { text: "Mixing method changed from Natural", changed: 1 });
  // … but the mixtures chosen for a classic method are a change of their own, and so are the calibrated inks
  // under the look's own research method.
  assert.deepEqual(tuned({ ...classic, prepare: "mixtures" }, PRESETS.natural), ["dither", "prepare"]);
  assert.deepEqual(tuned({ ...natural, prepare: "calibrated" }, PRESETS.natural), ["prepare"]);
  // The same for a look whose own method is the classic one (Vivid).
  const vivid = { ...preset("vivid") };
  const feedback = { ...vivid, dither: "feedback", prepare: "mixtures" };
  assert.deepEqual(tuned(feedback, PRESETS.vivid), ["dither"]);
  assert.deepEqual(tunedText(feedback, PRESETS.vivid), { text: "Mixing method changed from Vivid", changed: 1 });
  assert.deepEqual(tuned({ ...vivid, prepare: "mixtures" }, PRESETS.vivid), ["prepare"]);
  assert.deepEqual(tuned({ ...feedback, prepare: "calibrated" }, PRESETS.vivid), ["dither", "prepare"]);
  assert.deepEqual(tuned({ ...vivid, dither: "atkinson" }, PRESETS.vivid), ["dither"]);
  // What a method brings, as the form selects it and Fine-tune counts it (pixdcon's picturePatch says the same).
  for (const dither of SERVER_METHODS) {
    assert.equal(looks.preparationOf(dither, PRESETS.natural), picturePatch({ dither }).prepare, `natural: ${dither}`);
    assert.equal(looks.preparationOf(dither, PRESETS.vivid), picturePatch({ dither }).prepare, `vivid: ${dither}`);
  }
  assert.equal(looks.preparationOf("atkinson", undefined), "calibrated");
  const three = { ...classic, dither: "atkinson", brightness: 1.1, optimize: true };
  assert.deepEqual(tunedText(three, PRESETS.natural), { text: "3 changes to Natural", changed: 3 });
  // Vivid's own tone is no change of Vivid's.
  assert.deepEqual(tuned({ ...preset("vivid") }, PRESETS.vivid), []);
  assert.deepEqual(tuned({ ...preset("vivid"), saturation: 1 }, PRESETS.vivid), ["saturation"]);
  // The colour stays across looks; the custom inks count while they are in use, in any order.
  assert.deepEqual(tuned({ ...natural, accent: "blue", custom_inks: ["red"] }, PRESETS.natural), []);
  assert.deepEqual(tuned({ ...natural, inks: "custom", custom_inks: ["red"] }, PRESETS.natural), ["inks", "custom_inks"]);
  assert.deepEqual(tuned({ ...natural, inks: "custom", custom_inks: ["yellow", "red", "green", "blue"] }, PRESETS.natural), ["inks"]);
  // Without the presets (an older answer) the page claims nothing.
  assert.deepEqual([tuned(three, undefined), tunedText(three, undefined)], [[], { text: "", changed: 0 }]);
  // What follows the method: the scan is the classic methods', the preparation is fixed for the new ones.
  assert.deepEqual(looks.methodRules("jarvis-judice-ninke", "calibrated"), { serpentine: { off: false, hint: "Alternate the scan direction on each row." }, prepare: { off: false, hint: "Each ink by its measured colour." } });
  assert.equal(looks.methodRules("atkinson", "mixtures").prepare.hint, "Colours are chosen from the ink mixtures measured on this panel.");
  assert.deepEqual(looks.methodRules("balance", "mixtures"), { serpentine: { off: true, hint: "Only the four classic methods scan row by row." }, prepare: { off: true, hint: "Balance always uses the ink mixtures." } });
  assert.equal(looks.methodRules("blue-noise", "calibrated").serpentine.off, true);
});

test("looks: a render's name is its look, with the method where it is not the look's own; a look is sent with the two-tone colour", () => {
  const { renderName, lookPatch, sampleSrc } = looks;
  // Natural's own method is Feedback (PIXD-193); the method it had until then is said.
  assert.equal(renderName("natural", "feedback", PRESETS), "Natural");
  assert.equal(renderName("natural", "jarvis-judice-ninke", PRESETS), "Natural · JJN");
  assert.equal(renderName("natural", "balance", PRESETS), "Natural · Balance");
  assert.equal(renderName("vivid", "jarvis-judice-ninke", PRESETS), "Vivid");
  assert.equal(renderName("newspaper", "bayer", PRESETS), "Newspaper");
  assert.equal(renderName("newspaper", "jarvis-judice-ninke", PRESETS), "Newspaper · JJN");
  assert.equal(renderName("twotone-warm", "none", PRESETS), "Two-tone warm · No mixing");
  assert.equal(renderName("natural", "feedback", PRESETS, "comparison"), "Comparison");
  assert.equal(renderName("natural", "jarvis-judice-ninke", PRESETS, "card"), "Test card");
  assert.equal(renderName("vivid", "jarvis-judice-ninke", undefined), "Vivid · JJN", "without the presets the method is always said");
  assert.equal(renderName("vivid", null, PRESETS), "Vivid");
  // The colour goes with a look, and only with a look that goes without one.
  assert.deepEqual(lookPatch({ look: "vivid" }, "blue"), { look: "vivid", accent: "blue" });
  assert.deepEqual(lookPatch({ look: "twotone", accent: "green" }, "blue"), { look: "twotone", accent: "green" });
  assert.deepEqual(lookPatch({ dither: "feedback" }, "blue"), { dither: "feedback" });
  assert.deepEqual(lookPatch({ look: "vivid" }, undefined), { look: "vivid" });
  assert.equal(lookPatch(undefined, "blue"), undefined);
  // A sample's two pictures are addresses that say all of the picture.
  assert.equal(sampleSrc(KEY("a"), 90), `/api/v2/frames/renders/${KEY("a")}.webp?turn=90`);
  assert.equal(sampleSrc(KEY("a"), 0, true), `/api/v2/frames/renders/${KEY("a")}.png?turn=0`);
  // … with the crop pixdcon holds that render in, when it says it (PIXD-219 round 4, 6): the same key in another
  // crop is another picture, with another address.
  assert.equal(sampleSrc(KEY("a"), 90, false, "crop-1"), `/api/v2/frames/renders/${KEY("a")}.webp?turn=90&g=crop-1`);
  assert.equal(sampleSrc(KEY("a"), 90, true, "crop 2/x"), `/api/v2/frames/renders/${KEY("a")}.png?turn=90&g=crop%202%2Fx`);
  assert.deepEqual([sampleSrc(KEY("a"), 90, false, null), sampleSrc(KEY("a"), 90, false, undefined), sampleSrc(KEY("a"), 90, false, "")], Array(3).fill(sampleSrc(KEY("a"), 90)));
  const routes = routesOf();
  assert.ok(routes.some((route) => route.method === "GET" && route.regex.test(sampleSrc(KEY("a"), 0).replace(/\?.*$/, ""))), "a declared frames route");
});

/** Routes the frames API declares, without starting it. */
function routesOf() {
  const server = new HttpServer({ port: 0, webRoot, logger: quiet, position: () => "e-0" });
  registerFrameRoutes(server, /** @type {any} */ ({ clients: {} }));
  return server.routes().map(({ method, path }) => ({
    method,
    regex: new RegExp(`^${path.split("/").map((part) => (part.startsWith(":") ? "[^/]+" : part.replace(/[.]/g, "\\."))).join("/")}$`),
  }));
}

test("settings form (OpenPaper): Picture opens with nine look cards and Fine-tune; each is a row of the form; Rendering and Render cache follow", () => {
  const frame = paper();
  const html = settings.formHtml(frame, "fx1", "Europe/Vienna", { looks: PRESETS });
  // The groups, in the page's order: the picture first (Slideshow is the Shows tab's), then the renders, then the rest.
  assert.deepEqual([...html.matchAll(/class="fs-g[^"]*" data-group="([a-z]+)"/g)].map(([, group]) => group), ["show", "picture", "rendering", "cache", "night", "screen", "frame"]);
  assert.doesNotMatch(html, /data-group="fine"|<legend>Fine-tune/, "Fine-tune is no group of its own any more");
  // Every setting is still a row the form reads, saves and marks; the looks and the methods are no dropdown.
  const rows = [...html.matchAll(/class="[^"]*fs-row[^"]*" data-key="([^"]+)" data-kind="([a-z]+)"/g)].map(([, key, kind]) => `${key}:${kind}`);
  for (const row of ["look:enum", "accent:enum", "dither:enum", "serpentine:bool", "prepare:enum", "inks:enum", "custom_inks:set", "brightness:range", "contrast:range", "saturation:range", "optimize:bool", "fit:enum", "orientation:enum"]) assert.ok(rows.includes(row), row);
  assert.equal(new Set(rows).size, rows.length, "no setting has two rows");
  assert.equal((html.match(/<select/g) ?? []).length, 1, "one dropdown is left: the inks");
  assert.match(html, /data-key="inks" data-kind="enum">[\s\S]*?<select id="fx1-inks">/);
  // The look's row: nine cards in pixdcon's order, one choice, each with a sample slot that is kept across a rebuild.
  const look = html.slice(html.indexOf('class="lk-row fs-row"'), html.indexOf("<details"));
  assert.match(look, /^class="lk-row fs-row" data-key="look" data-kind="enum" data-radio="fx1-look">/);
  assert.match(look, /<div class="lk-grid" role="radiogroup" aria-labelledby="fx1-look-l">/);
  const cards = [...look.matchAll(/<div class="lk" data-look="([^"]+)"><label class="lk-pick"><input class="vh" type="radio" id="fx1-look-(\d)" name="fx1-look" value="([^"]+)"( checked)?><span class="lk-box"><span class="lk-sw" data-sample="([^"]+)" data-keep="([^"]+)"><img class="lk-img" alt="" decoding="async"><span class="lk-loupe" aria-hidden="true"><img alt="" decoding="async"><\/span><span class="lk-wait" aria-hidden="true"><\/span><\/span><span class="lk-tick" aria-hidden="true">.*?<\/span><\/span><span class="lk-n">([^<]+)<\/span><span class="lk-d">([^<]+)<\/span><\/label>/g)];
  assert.deepEqual(cards.map(([, id]) => id), SERVER_LOOKS);
  assert.deepEqual(cards.map(([, , , value]) => JSON.parse(value.replaceAll("&quot;", '"'))), SERVER_LOOKS, "the values are read back as JSON, like every choice");
  assert.deepEqual(cards.filter(([, , , , checked]) => checked).map(([, id]) => id), ["natural"]);
  assert.ok(cards.every(([, id, , , , sample, keep]) => sample === `look:${id}` && keep === sample));
  assert.deepEqual(cards.map(([, , , , , , , name]) => name), ["Natural", "Vivid", "Black and white", "No dither", "Ink drawing", "Two-tone", "Two-tone warm", "Newspaper", "Grain"]);
  // Its own mark stands before any other row's (the page takes a row's first).
  assert.ok(look.indexOf('class="fs-mark"') < look.indexOf('class="lk-grid"'));
  // The two-tone card carries its colour: a row of its own inside the card, with the panel's four inks.
  const ink = look.slice(look.indexOf('class="lk-ink fs-row"'));
  assert.match(ink, /^class="lk-ink fs-row" data-key="accent" data-kind="enum" role="radiogroup" aria-label="Two-tone colour">/);
  assert.deepEqual([...ink.matchAll(/<label title="(\w+)"><input class="vh" type="radio" id="fx1-accent-\d" name="fx1-accent" value="&quot;(\w+)&quot;" aria-label="\w+"( checked)?><i style="--ink:(#[0-9a-f]{6})"><\/i><\/label>/g)].map(([, word, value, checked]) => `${word}:${value}${checked ? "*" : ""}`), ["Blue:blue", "Green:green", "Red:red*", "Yellow:yellow"]);
  assert.equal(look.split('data-look="twotone"')[1].split('data-look="twotone-warm"')[0].includes("lk-ink"), true, "on the Two-tone card, and only there");
  assert.equal((look.match(/lk-ink fs-row/g) ?? []).length, 1);
  // The sections after the picture: slots the page fills, kept across a rebuild; the heading takes the focus when jumped to.
  assert.match(html, /<\/fieldset><section class="fs-g rg" data-group="rendering" data-keep="rendering" aria-labelledby="fx1-rq-h"><div class="rg-h"><h5 id="fx1-rq-h" tabindex="-1">Rendering<\/h5><span class="rg-sum"><\/span><\/div><div class="rq"><\/div><details class="rq-recent" hidden><summary id="fx1-rq-recent"><span>Last renders<\/span><span class="t3 num rq-recent-n"><\/span><svg class="i sm" aria-hidden="true"><use href="#i-down"\/><\/svg><\/summary><ul><\/ul><\/details><\/section>\s*<section class="fs-g rg" data-group="cache" data-keep="cache" aria-labelledby="fx1-rc-h"><div class="rg-h"><h5 id="fx1-rc-h">Render cache<\/h5><span class="rg-sum"><\/span><\/div><div class="rc-slot"><\/div><p class="vh rg-live" aria-live="polite"><\/p><\/section><fieldset class="fs-g" data-group="night">/);
  // Other frames' forms are as they were: no looks, no sections, their groups in their order.
  const ink6 = settings.formHtml({ name: "inkplate6", type: "inkplate", capabilities: ["images"], schema: CLIENT_TYPES.inkplate.settings, settings: defaultsOf(CLIENT_TYPES.inkplate.settings) }, "fx2", "Europe/Vienna", { looks: PRESETS });
  assert.doesNotMatch(ink6, /lk-|mx-|data-keep|class="ft"|data-group="rendering"/);
  const others = [...ink6.matchAll(/data-group="([a-z]+)"/g)].map(([, group]) => group);
  assert.deepEqual(others.filter((group) => group === "night" || group === "picture"), ["night", "picture"], "their night stays before their picture");
});

test("settings form (OpenPaper): Fine-tune folds while it is as the look sets it, lists the methods in three groups with the new ones first, and says what does not apply", () => {
  const plain = settings.formHtml(paper(), "fx1", undefined, { looks: PRESETS });
  const fine = (/** @type {string} */ html) => html.slice(html.indexOf("<details"), html.indexOf("</details>"));
  assert.match(fine(plain), /^<details class="ft">\s*<summary id="fx1-ft-sum"><span class="ft-t">Fine-tune<\/span><span class="ft-sum">As Natural sets it<\/span>/);
  assert.match(fine(plain), /<button class="link" type="button" data-act="ft-reset" data-name="living-room" disabled>.*Reset to Natural<\/button>/);
  // Changed: unfolded, and its line says what; as the person left it wins either way.
  const frame = paper({ settings: { ...defaultsOf(CLIENT_TYPES.openpaper.settings), ...preset("vivid"), dither: "feedback", prepare: "mixtures", brightness: 1.1 } });
  const changed = settings.formHtml(frame, "fx1", undefined, { looks: PRESETS });
  assert.match(fine(changed), /^<details class="ft" open>\s*<summary id="fx1-ft-sum"><span class="ft-t">Fine-tune<\/span><span class="ft-sum chg">2 changes to Vivid<\/span>/);
  assert.match(fine(changed), /data-act="ft-reset" data-name="living-room">.*Reset to Vivid<\/button>/);
  assert.match(settings.formHtml(frame, "fx1", undefined, { looks: PRESETS, fineOpen: false }), /<details class="ft">/);
  assert.match(settings.formHtml(paper(), "fx1", undefined, { looks: PRESETS, fineOpen: true }), /<details class="ft" open>/);
  // The rows, in Fine-tune's order, the mixing method first.
  assert.deepEqual([...fine(changed).matchAll(/class="[^"]*fs-row[^"]*" data-key="([^"]+)"/g)].map(([, key]) => key), ["dither", "serpentine", "prepare", "inks", "custom_inks", "brightness", "contrast", "saturation", "optimize"]);
  // The methods: a list of radios in three groups; the first group's heading carries the columns of the two pictures.
  const list = fine(changed).slice(fine(changed).indexOf('class="mx-row fs-row"'), fine(changed).indexOf('data-key="serpentine"'));
  assert.match(list, /^class="mx-row fs-row" data-key="dither" data-kind="enum">\s*<div class="ft-k"><span class="fs-label" id="fx1-dither-l">Mixing method<\/span><span class="fs-hint">How the six inks are placed to make every other colour\. The pictures show this photo as Vivid sets it, with each method\.<\/span><span class="ft-cp"><\/span><span class="fs-mark" role="status"><\/span><\/div>\s*<div class="mx" role="radiogroup" aria-labelledby="fx1-dither-l">/);
  assert.deepEqual([...list.matchAll(/<div class="mx-g"><span>([^<]+)<\/span>(<span class="mx-cols" aria-hidden="true"><span>1 m<\/span><span>Dots<\/span><\/span>)?<\/div>/g)].map(([, title, cols]) => `${title}${cols ? " +cols" : ""}`), ["New: tuned to how this panel's inks really mix +cols", "Classic error diffusion", "Without diffusion"]);
  const methods = [...list.matchAll(/<label class="mx-o" data-m="([^"]+)"><input class="vh" type="radio" id="fx1-dither-\d" name="fx1-dither" value="&quot;[^&]+&quot;"( checked)?><span class="mx-r"><span class="mx-rd" aria-hidden="true"><\/span><span class="mx-t"><span class="mx-n"><span>([^<]+)<\/span>(<span class="tag-new">New<\/span>)?<svg class="mx-q" data-m="[^"]+" viewBox="0 0 14 14" role="img" hidden>.*?<\/svg><\/span><span class="mx-d">([^<]+)<\/span><span class="mx-st"><\/span><\/span><span class="mx-ms num" title="[^"]+"><\/span><span class="mx-pv" data-sample="dither:([^"]+)" data-keep="dither:[^"]+" aria-hidden="true"><span class="mx-view"><img alt="" decoding="async"><\/span><span class="mx-dots"><img alt="" decoding="async"><\/span><\/span><\/span><\/label>/g)];
  assert.deepEqual(methods.map(([, id]) => id), ["feedback", "balance", "print", "jarvis-judice-ninke", "floyd-steinberg", "atkinson", "sierra-2", "bayer", "blue-noise", "none"]);
  assert.deepEqual(methods.filter(([, , checked]) => checked).map(([, id]) => id), ["feedback"]);
  assert.deepEqual(methods.filter(([, , , , fresh]) => fresh).map(([, id]) => id), RESEARCH);
  assert.ok(methods.every(([, id, , , , , sample]) => sample === id));
  assert.match(list, /Sierra 2/);
  // With a new method the scan does not apply and the preparation is fixed: dimmed, no input, and the hint says why.
  assert.match(fine(changed), /<div class="fs-row off" data-key="serpentine" data-kind="bool">\s*<div class="fs-k"><span class="fs-label" id="fx1-serpentine-l">Serpentine scan<\/span><span class="fs-hint">Only the four classic methods scan row by row\.<\/span><\/div>\s*<div class="fs-c"><label class="sw"><input disabled class="vh" type="checkbox"/);
  assert.match(fine(changed), /<div class="fs-row off" data-key="prepare" data-kind="enum">[\s\S]*?<span class="fs-hint">Feedback always uses the ink mixtures\.<\/span>[\s\S]*?<input disabled class="vh" type="radio" id="fx1-prepare-0" name="fx1-prepare" value="&quot;calibrated&quot;"><span>Calibrated<\/span><\/label><label class="ch-o"><input disabled class="vh" type="radio" id="fx1-prepare-1" name="fx1-prepare" value="&quot;mixtures&quot;" checked><span>Ink mixtures<span class="tag-new">New<\/span><\/span>/);
  // Natural as it is set (PIXD-193): Feedback is checked, and its rows say the same as for any new method.
  assert.match(fine(plain), /<label class="mx-o" data-m="feedback"><input class="vh" type="radio" id="fx1-dither-0" name="fx1-dither" value="&quot;feedback&quot;" checked>/);
  assert.match(fine(plain), /<div class="fs-row off" data-key="serpentine" data-kind="bool">/);
  assert.match(fine(plain), /<div class="fs-row off" data-key="prepare" data-kind="enum">[\s\S]*?<span class="fs-hint">Feedback always uses the ink mixtures\.<\/span>/);
  // With a classic one both take input; the custom inks say when they are used.
  const classic = settings.formHtml(classicPaper(), "fx1", undefined, { looks: PRESETS });
  assert.match(fine(classic), /^<details class="ft" open>\s*<summary id="fx1-ft-sum"><span class="ft-t">Fine-tune<\/span><span class="ft-sum chg">Mixing method changed from Natural<\/span>/);
  assert.match(fine(classic), /<div class="fs-row" data-key="serpentine" data-kind="bool">[\s\S]*?<span class="fs-hint">Alternate the scan direction on each row\.<\/span>/);
  assert.match(fine(classic), /<div class="fs-row" data-key="prepare" data-kind="enum">[\s\S]*?Each ink by its measured colour\./);
  assert.match(fine(plain), /<div class="fs-row off" data-key="custom_inks" data-kind="set">[\s\S]*?Used with the inks set to Custom\. Black and white are always included\./);
  assert.match(fine(plain), /data-key="optimize" data-kind="bool">[\s\S]*?Sets exposure and contrast from each photo\./);
  assert.match(fine(plain), /data-key="brightness" data-kind="range">[\s\S]*?<output class="val num" for="fx1-brightness">100 %<\/output>/);
  assert.equal(settings.labelOf("dither"), "Mixing method", "the word an owner reads, in the status line's list of changes too");
});

test("settings form (OpenPaper): a row that holds another row's choices reads its own; a colour picks Two-tone; a method brings its preparation", async () => {
  // readForm, on stand-ins for the rows: what each row is asked for is what counts.
  /** @type {string[]} */
  const asked = [];
  const row = (/** @type {Record<string, string>} */ dataset, /** @type {Record<string, any>} */ answers) => ({ dataset, querySelector: (/** @type {string} */ selector) => (asked.push(selector), answers[selector] ?? null) });
  const g = /** @type {any} */ (globalThis);
  const had = g.HTMLSelectElement;
  g.HTMLSelectElement = class {};
  try {
    const form = {
      querySelectorAll: () => [
        row({ key: "look", kind: "enum", radio: "fx1-look" }, { 'input[type=radio][name="fx1-look"]:checked': { value: '"grain"' }, "input[type=radio]:checked": { value: '"red"' } }),
        row({ key: "accent", kind: "enum" }, { "input[type=radio]:checked": { value: '"red"' } }),
      ],
    };
    assert.deepEqual(settings.readForm(form), { look: "grain", accent: "red" }, "the look, not the colour that stands before it in the card");
    assert.ok(asked.includes('input[type=radio][name="fx1-look"]:checked'));
  } finally {
    if (had === undefined) delete g.HTMLSelectElement;
    else g.HTMLSelectElement = had;
  }
  const source = await readFile(resolve(webRoot, "frames/settings.js"), "utf8");
  const sync = functionSource(source, "syncPicture");
  assert.match(sync, /if \(key === "accent"\) choose\("look", "twotone"\);/);
  // A method brings its preparation (looks.js preparationOf, pinned against pixdcon's own rule in the Fine-tune test).
  assert.match(sync, /if \(key === "dither"\) \{\s*choose\("prepare", preparationOf\(values\.dither, looks\?\.\[String\(values\.look\)\]\)\);/);
  assert.match(sync, /row\.classList\.toggle\("off", rule\.off\);\s*for \(const input of row\.querySelectorAll\("input"\)\) input\.disabled = rule\.off;/);
  assert.match(sync, /if \(key === "look" \|\| key === "accent"\) return;/, "a look just chosen: Fine-tune's line follows with pixdcon's answer");
  // The page runs it on every input of an OpenPaper form, before the change is read and sent; a click on a colour that
  // is chosen already still picks Two-tone.
  const page = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.match(functionSource(page, "onInput"), /if \(row instanceof HTMLElement\) syncRow\(row\);\s*(?:\/\/[^\n]*\n\s*)*if \(card\.frame\.type === "openpaper" && card\.form\) syncPicture\(card\.form, looksOf\(\), row instanceof HTMLElement \? \(row\.dataset\.key \?\? ""\) : ""\);[\s\S]*card\.saver\.edited\(/);
  assert.match(functionSource(page, "onClick"), /if \(event\.target instanceof Element && event\.target\.matches\?\.\("\.lk-ink input"\)\) \{\s*pickTwoTone\(event\.target\);\s*return;\s*\}/);
  /** @type {string[]} */
  const edited = [];
  const look = { checked: false };
  const card = { saver: { edited: (/** @type {string} */ key, /** @type {boolean} */ typed) => void edited.push(`${key}:${typed}`) } };
  class Input {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value === look;
    }
  }
  const form = { dataset: { name: "living-room" }, querySelector: (/** @type {string} */ selector) => (assert.equal(selector, `.fs-row[data-key="look"] input[type=radio][value='"twotone"']`), look) };
  const pickTwoTone = runInNewContext(`${functionSource(page, "pickTwoTone")}\npickTwoTone`, { cards: new Map([["living-room", card]]), HTMLElement: class { static [Symbol.hasInstance](/** @type {any} */ v) { return v === form; } }, HTMLInputElement: Input });
  pickTwoTone({ closest: () => form });
  assert.deepEqual([look.checked, edited], [true, ["look:false"]]);
  pickTwoTone({ closest: () => form });
  assert.deepEqual(edited, ["look:false"], "Two-tone is the look already: nothing more to send");
});

test("frame status (OpenPaper): the next picture in the status line, the chips and what a screen reader hears, in every state", () => {
  const { nextPictureItem, openPaperStatusHtml, openPaperLiveText } = openpaper;
  const render = (/** @type {Record<string, unknown>} */ more) => ({ id: KEY("a"), guid: "AAAA-1", look: "natural", mixing: "balance", state: "ready", progress: null, etaMs: null, error: null, ...more });
  assert.equal(nextPictureItem(null), "");
  assert.equal(nextPictureItem(render({})), '<span class="fp-s"><span class="fp-k">Next picture</span><span class="fp-v">ready</span></span>');
  // Rendering: a row of its own, with how far it is when pixdcon knows, and a meter for the share.
  assert.equal(text(nextPictureItem(render({ state: "rendering", progress: 0.4, etaMs: 11_200 }))), "Next picture rendering… 40 % · ~12 s");
  assert.match(nextPictureItem(render({ state: "rendering", progress: 0.4, etaMs: 11_200 })), /^<span class="fp-s fp-change fp-next wait"><svg class="i sm spin".*<b>Next picture<\/b><span>rendering… <span class="num">40 %<\/span> · <span class="num">~12 s<\/span><\/span><span class="chip-m" aria-hidden="true"><i style="width:40%"><\/i><\/span><\/span>$/);
  assert.equal(text(nextPictureItem(render({ state: "rendering", progress: 0.4 }))), "Next picture rendering… 40 %");
  assert.equal(text(nextPictureItem(render({ state: "rendering" }))), "Next picture rendering…", "neither figure: neither is made up");
  assert.doesNotMatch(nextPictureItem(render({ state: "rendering" })), /chip-m|NaN|null|undefined/);
  assert.equal(text(nextPictureItem(render({ state: "queued" }))), "Next picture queued");
  assert.match(nextPictureItem(render({ state: "missing" })), /^<span class="fp-s" title="It has no render\. One is made before the frame gets it; until then the frame keeps its picture\."><span class="fp-k">Next picture<\/span><span class="fp-v">not rendered yet<\/span><\/span>$/);
  // Failed: red, and what it means for the frame; after three failures the frame gets the method until now.
  assert.match(nextPictureItem(render({ state: "failed", error: "Render timed out" })), /^<span class="fp-s fp-change fp-next bad"><svg class="i sm" aria-hidden="true"><use href="#i-alert"\/><\/svg><b>Next picture<\/b><span>not rendered · the frame keeps its picture<\/span><\/span>$/);
  assert.equal(text(nextPictureItem(render({ state: "failed", error: "Render timed out", fallback: true }))), "Next picture comes with Jarvis–Judice–Ninke · Balance failed three times");
  // Each thing once (PIXD-219). The line under the picture says what waits for the frame, and nothing else: how
  // its next picture stands is said where that picture is, beside "Up next", while it is not simply ready.
  const queued = paper({ render: render({ guid: "AAAA-2", state: "queued" }), pictureActions: [{ kind: "Settings: dither", status: "pending" }] });
  assert.equal(text(openPaperStatusHtml(queued, NOW)), "Settings changed waiting for the frame");
  const step = coming("step", { key: KEY("b") });
  const upNext = renders.paperNext(paper({ ...queued, render: render({ id: KEY("b"), guid: "AAAA-2", state: "queued" }), upcoming: step }), { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }, { looks: PRESETS, total: 24, now: NOW });
  assert.equal(text(upNext.html), "The next photo by date Next picture queued");
  assert.ok(upNext.html.endsWith(nextPictureItem(render({ id: KEY("b"), guid: "AAAA-2", state: "queued" }))), "the same item, in its new place");
  assert.equal(text(renders.paperNext(paper({ render: render({ id: KEY("b"), guid: "AAAA-2" }), upcoming: step }), { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }, { looks: PRESETS, total: 24, now: NOW }).html), "The next photo by date", "ready is the normal state: not said");
  // PIXD-219 r3 (1): … and only of the render of what comes. The job pixdcon reports can be another picture's (the
  // photo the clock would bring, while the frame's next wake brings its own again): nothing of that one is said here.
  assert.equal(text(renders.paperNext(paper({ render: render({ id: KEY("x"), guid: "AAAA-3", state: "queued" }), upcoming: step }), { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }, { looks: PRESETS, total: 24, now: NOW }).html), "The next photo by date");
  assert.doesNotMatch(openPaperStatusHtml(paper({ render: render({ state: "queued" }) }), NOW), /Next picture|Seen|Next fetch|Battery/);
  // The screen reader hears the state, never a percentage: it is said again only when it changes.
  // (The render job is the next picture's: pixdcon says the frame's next fetch brings the photo it is of, `upcoming.job`.)
  const anew = coming("anew");
  assert.equal(openPaperLiveText(paper({ render: render({ state: "rendering", progress: 0.1 }), upcoming: anew }), NOW), "Normal operation. The next picture is being rendered.");
  assert.equal(openPaperLiveText(paper({ render: render({ state: "rendering", progress: 0.9 }), upcoming: anew }), NOW), "Normal operation. The next picture is being rendered.");
  assert.equal(openPaperLiveText(paper({ render: render({ state: "failed" }), upcoming: anew, testMode: { startedAt: NOW, until: NOW + 60_000 }, pictureActions: [{ kind: "Next photo", status: "pending" }] }), NOW), "Test mode is on. 1 change waiting for the frame. The next picture was not rendered.");
  assert.deepEqual(["ready", "queued", "missing"].map((state) => openPaperLiveText(paper({ render: render({ state }), upcoming: anew }), NOW)), ["Normal operation. The next picture is ready.", "Normal operation. The next picture is queued.", "Normal operation. The next picture is not rendered yet."]);
  assert.equal(openPaperLiveText(paper({ render: null }), NOW), "Normal operation.");
  // The chips (the card's head and the Display Admin's): only while it is not simply ready.
  const chips = (/** @type {Record<string, unknown>} */ more) => parts.chipsHtml(paper({ upcoming: anew, ...more }), {}, NOW);
  assert.doesNotMatch(chips({}), /Next picture|next picture|Test mode/);
  // PIXD-219 r3: a render job that is not the next picture's is not called that: not in the chip, not to a screen
  // reader. pixdcon renders ahead what the clock would bring; the frame's next fetch can bring nothing new (test
  // mode holds the panel, the picture it has is the one it gets) or another picture (its photo again after a
  // comparison). The job is `render`; what comes is `upcoming`.
  const { comingRender } = parts;
  for (const upcoming of [coming("same"), coming("test"), coming("paused"), coming("step", { key: KEY("b") }), NOTHING_COMING, null]) {
    const other = paper({ render: render({ state: "rendering", progress: 0.4 }), upcoming });
    assert.equal(comingRender(other), null, JSON.stringify(upcoming));
    assert.doesNotMatch(parts.chipsHtml(other, {}, NOW), /next picture/i, JSON.stringify(upcoming));
    assert.equal(openPaperLiveText(other, NOW), "Normal operation.", JSON.stringify(upcoming));
  }
  // While a stand-in goes out for a render that failed three times, the job is still that picture's (`job`, not `key`).
  const standIn = paper({ render: render({ state: "failed", fallback: true, mixing: "balance" }), upcoming: coming("anew", { key: KEY("f"), job: KEY("a") }) });
  assert.equal(comingRender(standIn), standIn.render);
  assert.match(parts.chipsHtml(standIn, {}, NOW), /Next picture not rendered/);
  assert.equal(text(renders.paperNext(standIn, { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }, { looks: PRESETS, total: 24, now: NOW }).html), "The same photo, rendered anew as the frame · Natural Next picture comes with Jarvis–Judice–Ninke · Balance failed three times");
  // An answer that says nothing of what comes (from before pixdcon did): the job is taken for the next picture's, as it was.
  assert.match(parts.chipsHtml(paper({ render: render({ state: "queued" }), upcoming: undefined }), {}, NOW), /Next picture<span class="chip-d">queued/);
  assert.deepEqual([comingRender(paper({ render: null })), comingRender(null), comingRender({})], [null, null, null]);
  assert.match(chips({ render: render({ state: "rendering", progress: 0.4 }) }), /<span class="chip" title="The picture this frame gets next"><svg class="i sm spin".*<span class="num">40 %<\/span><span class="chip-d">next picture rendering<\/span><span class="chip-m" aria-hidden="true"><i style="width:40%"><\/i><\/span><\/span>$/);
  assert.match(chips({ render: render({ state: "rendering" }) }), /<span class="chip-d">next picture rendering<\/span><\/span>$/);
  assert.match(chips({ render: render({ state: "queued" }) }), /Next picture<span class="chip-d">queued<\/span><\/span>$/);
  assert.match(chips({ render: render({ state: "missing" }) }), /Next picture<span class="chip-d">not rendered yet<\/span><\/span>$/);
  assert.match(chips({ render: render({ state: "failed" }) }), /<span class="chip bad" title="The picture this frame gets next">.*Next picture not rendered<\/span>$/);
  assert.match(chips({ testMode: { startedAt: NOW, until: NOW + 1 } }), /<span class="chip">.*Test mode<\/span>$/);
  assert.doesNotMatch(chips({ testMode: { startedAt: NOW - 2, until: NOW } }), /Test mode/);
  assert.doesNotMatch(parts.chipsHtml({ ...paper({ render: render({ state: "failed" }), upcoming: anew }), type: "inkplate" }, {}, NOW), /Next picture/);
});

test("frame caption, up next and alert (OpenPaper): what the frame was handed and in which look; what comes next and when; the alert when the next picture was not rendered", () => {
  const { paperCaptionHtml, paperNext, renderAlertHtml, photoLook, drawnPhoto, chosenPhoto } = renders;
  const view = { looks: PRESETS, total: 24, now: NOW };
  const showing = { guid: "AAAA-1", taken: "2026-08-14", index: 9, nextChangeAt: NOW + 3_600_000 };
  /** What "Up next" says: when it comes ("fetch", or the word why nothing new does), and its lines. @param {any} next */
  const said = (next) => [next.at || next.word, text(next.html)];
  // Under the picture: what the frame was handed (`handed`), with its place in the album, and in which look it has
  // it (PIXD-193). The frame's is said as "as the frame", with the method where it is not the look's own (Natural's
  // own is Feedback).
  assert.equal(text(paperCaptionHtml(paper(), { showing }, view)), "On the frame now · taken 14 Aug 2026 · 9/24 as the frame · Natural");
  assert.equal(text(paperCaptionHtml(classicPaper(), { showing }, view)), "On the frame now · taken 14 Aug 2026 · 9/24 as the frame · Natural · JJN");
  assert.doesNotMatch(paperCaptionHtml(paper(), { showing }, view), /look-frame|cap-act/, "nothing to go back from");
  // PIXD-219: when the next one comes is said once, beside the picture. Never under it.
  assert.doesNotMatch(paperCaptionHtml(paper(), { showing }, view), /next change|15:28|fetch/);
  // "On the frame now" is said of what the frame confirmed (it named that picture at a later fetch). Until then the
  // picture was sent to it, which is all pixdcon knows.
  assert.equal(text(paperCaptionHtml(paper({ handed: handed({ confirmedAt: null }) }), { showing }, view)), "Sent to the frame · taken 14 Aug 2026 · 9/24 as the frame · Natural");
  // Its own look: said as that, with the way back to the frame's beside the words.
  const vivid = handed({ look: "vivid", mixing: PRESETS.vivid.dither });
  const own = paper({ photoLooks: { "AAAA-1": "vivid", "AAAA-2": "bw" }, handed: vivid });
  assert.equal(text(paperCaptionHtml(own, { showing }, view)), "On the frame now · taken 14 Aug 2026 · 9/24 own look · Vivid Use the frame's look");
  assert.match(paperCaptionHtml(own, { showing }, view), /<span class="cap-act"><span>own look · Vivid<\/span><button class="link" type="button" data-act="look-frame" data-name="living-room" data-guid="AAAA-1">Use the frame's look<\/button><\/span>$/);
  assert.deepEqual([photoLook(paper(), "AAAA-1", PRESETS), photoLook(own, "AAAA-1", PRESETS), photoLook(own, "AAAA-2", PRESETS)], [{ own: false, text: "as the frame · Natural" }, { own: true, text: "own look · Vivid" }, { own: true, text: "own look · Black and white" }]);
  assert.deepEqual([photoLook(own, "test-card", PRESETS), photoLook(own, "", PRESETS), photoLook(own, undefined, PRESETS), photoLook({ name: "x", settings: {} }, "AAAA-1", PRESETS)], [null, null, null, null]);
  assert.equal(photoLook(paper(), "AAAA-1", undefined)?.text, "as the frame · Natural · Feedback", "without the presets the method is always said");
  // The photos "Look for this photo" is for: under the picture the one the frame has, beside "Up next" one that is
  // named to come (when it is another one); none while a test card or a comparison is asked for or on the frame,
  // none for a photo that is gone, and none before the frame's first picture.
  assert.deepEqual(
    [drawnPhoto(paper()), drawnPhoto(paper({ testCard: true })), drawnPhoto(comparing()), drawnPhoto(paper({ handed: CARD_ON })), drawnPhoto(paper({ handed: COMPARISON_ON })), drawnPhoto(paper({ handed: handed({ guid: null, key: null }) })), drawnPhoto(paper({ handed: null })), drawnPhoto(undefined)],
    ["AAAA-1", "", "", "", "", "", "", ""],
  );
  // (By pixdcon's word of what comes, `upcoming`: a photo the playlist names is not one that comes.)
  assert.deepEqual(
    [chosenPhoto(paper()), chosenPhoto(paper({ upcoming: coming("choice") })), chosenPhoto(paper({ upcoming: coming("choice", { guid: "AAAA-1" }) })), chosenPhoto(paper({ testCard: true, upcoming: CARD_COMING })), chosenPhoto(comparing()),
      chosenPhoto(paper({ upcoming: coming("step") })), chosenPhoto(paper({ upcoming: undefined })), chosenPhoto(undefined)],
    ["", "AAAA-2", "", "", "", "", "", ""],
  );

  // PIXD-219 r2 (2): the frame sleeps on a photo in Natural and the look is changed. The panel has what it was
  // handed: the caption says that render's look, never the one set since, and nothing of a new render. That the
  // same photo comes anew, in which look and how far its render is, is "Up next"'s.
  const set = { ...paper().settings, look: "vivid", dither: PRESETS.vivid.dither };
  for (const state of ["ready", "rendering", "queued", "missing"]) {
    const changed = paper({ settings: set, render: { ...paper().render, id: KEY("v"), look: "vivid", mixing: set.dither, state, progress: null }, upcoming: coming("anew", { key: KEY("v") }) });
    assert.equal(text(paperCaptionHtml(changed, { showing }, view)), "On the frame now · taken 14 Aug 2026 · 9/24 Natural", state);
    const anew = paperNext(changed, { showing, next: null }, view);
    assert.deepEqual(said(anew), ["fetch", `The same photo, rendered anew as the frame · Vivid${{ ready: "", rendering: " Next picture rendering…", queued: " Next picture queued", missing: " Next picture not rendered yet" }[state]}`], state);
    assert.deepEqual(anew.photo, { key: KEY("v"), guid: "AAAA-1", src: `/api/v2/frames/clients/living-room/preview.png?photo=AAAA-1&r=${KEY("v")}` }, state);
    assert.equal(chosenPhoto(changed), "", "its look field is the one under the picture");
  }
  // The same for the photo's own look, set while the frame sleeps: the way back to the frame's look is where the
  // own look is said, beside "Up next"; under the picture stands what the frame has.
  const owned = paper({ photoLooks: { "AAAA-1": "bw" }, render: { ...paper().render, id: KEY("w"), look: "bw" }, upcoming: coming("anew", { key: KEY("w") }) });
  assert.equal(text(paperCaptionHtml(owned, { showing }, view)), "On the frame now · taken 14 Aug 2026 · 9/24 Natural");
  assert.doesNotMatch(paperCaptionHtml(owned, { showing }, view), /look-frame/);
  assert.deepEqual(said(paperNext(owned, { showing, next: null }, view)), ["fetch", "The same photo, rendered anew own look · Black and white Use the frame's look"]);
  // Only the method was changed (Fine-tune): the frame's look by name, but no longer "as the frame".
  const mixed = paper({ settings: { ...paper().settings, dither: "balance" }, render: { ...paper().render, id: KEY("m"), mixing: "balance" }, upcoming: coming("anew", { key: KEY("m") }) });
  assert.equal(text(paperCaptionHtml(mixed, { showing }, view)), "On the frame now · taken 14 Aug 2026 · 9/24 Natural");
  assert.deepEqual(said(paperNext(mixed, { showing, next: null }, view)), ["fetch", "The same photo, rendered anew as the frame · Natural · Balance"]);

  // Beside the picture, "Up next". pixdcon says which picture it hands the frame at its next fetch (`upcoming`). Its
  // own order: the next photo follows, with that fetch (which the page counts down to); it is the small picture.
  const ahead = paper({ render: { ...paper().render, id: KEY("b"), guid: "AAAA-2" }, upcoming: coming("step", { key: KEY("b") }) });
  const byOrder = paperNext(ahead, { showing, next: null }, view);
  assert.deepEqual(said(byOrder), ["fetch", "The next photo by date"]);
  assert.deepEqual(byOrder.photo, { key: KEY("b"), guid: "AAAA-2", src: `/api/v2/frames/clients/living-room/preview.png?photo=AAAA-2&r=${KEY("b")}` });
  assert.deepEqual(said(paperNext(paper({ ...ahead, settings: { ...paper().settings, order: "random" } }), { showing, next: null }, view)), ["fetch", "The next photo, shuffled"]);
  // PIXD-219 r2 (5): a fetch that brings nothing new is said as that, never as a photo that follows, and with no
  // time of a change. pixdcon hands the frame the render it has: no other photo is due at that fetch, or there is
  // no other (one sent photo and no album: it is shown again and again).
  const same = paperNext(paper(), { showing, next: null }, view);
  assert.deepEqual([...said(same), same.photo], ["Stays", "Nothing new at its next fetch Next fetch 14:32 · in 3:10", null]);
  const alone = paper({ handed: handed({ guid: "SENT-1", sent: true, taken: undefined, key: KEY("s") }), render: { ...paper().render, id: KEY("s"), guid: "SENT-1" }, sent: [{ guid: "SENT-1", state: "showing" }], upcoming: coming("same", { guid: "SENT-1", sent: true, taken: undefined, key: KEY("s") }) });
  const again = paperNext(alone, { showing: { guid: "SENT-1", sent: true, nextChangeAt: NOW + 900_000 }, next: null }, { ...view, total: 0 });
  assert.deepEqual([...said(again), again.photo], ["Stays", "Nothing new at its next fetch Next fetch 14:32 · in 3:10", null]);
  assert.doesNotMatch(again.html, /next photo|15:28|14:43/i, "no photo and no change is promised");
  // Test mode fetches every minute and holds the photo: said as that.
  assert.deepEqual(said(paperNext(paper({ testMode: { startedAt: NOW - 1000, until: NOW + 600_000 }, upcoming: coming("test") }), { showing: { ...showing, nextChangeAt: null }, next: null }, view)), ["Stays", "No change while test mode is on Next fetch 14:32 · in 3:10"]);
  // PIXD-219 r3 (2): … also when the render job is another one than the frame has (an Auto frame turned in test
  // mode has another render due, its job is `render`): no wake hands that out while the mode holds the panel, and
  // the page promises none. That test mode is on is not what says it either: pixdcon's word of the next wake is.
  const turned = paper({ testMode: { startedAt: NOW - 1000, until: NOW + 600_000 }, render: { ...paper().render, id: KEY("r") }, upcoming: coming("test") });
  const heldInTest = paperNext(turned, { showing: { ...showing, nextChangeAt: null }, next: null }, view);
  assert.deepEqual([...said(heldInTest), heldInTest.photo], ["Stays", "No change while test mode is on Next fetch 14:32 · in 3:10", null]);
  assert.doesNotMatch(heldInTest.html, /rendered anew|Next picture/);
  // (Test mode that is over before the frame fetches again holds nothing: then its order goes on, and that is said.)
  assert.deepEqual(said(paperNext(paper({ testMode: { startedAt: NOW - 1000, until: NOW + 60_000 }, upcoming: coming("step") }), { showing, next: null }, view)), ["fetch", "The next photo by date"]);
  assert.deepEqual(said(paperNext(paper({ nextFetchAt: null }), { showing, next: null }, view)), ["Stays", "Nothing new at its next fetch Next fetch unknown"], "known once the frame has fetched a picture");
  // A photo chosen in the page, with its way back to the frame's own order.
  const next = { guid: "AAAA-2", taken: "2026-08-03", index: 5, previewKey: KEY("n") };
  /** A choice waits for the frame; pixdcon hands it that photo. @param {Record<string, unknown>} [more] */
  const picked = (more = {}) => paper({ pictureActions: [{ kind: "Choose photo", status: "pending" }], render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("choice"), ...more });
  const chosen = paperNext(picked(), { showing, next }, view);
  assert.deepEqual(said(chosen), ["fetch", "Chosen photo · taken 3 Aug 2026 · 5/24 as the frame · Natural Keep its own order"]);
  assert.deepEqual(chosen.photo, { key: KEY("n"), guid: "AAAA-2", src: `/api/v2/frames/clients/living-room/preview.png?photo=AAAA-2&r=${KEY("n")}` });
  assert.match(chosen.html, /<button class="link" type="button" data-act="pick" data-step="clear" data-name="living-room">Keep its own order<\/button>/);
  // PIXD-219 r3 (8): that it was chosen is pixdcon's word (`chosen`: the playlist's own choice). The list of changes
  // says nothing of it: with none in it a chosen photo is a chosen photo, …
  for (const pictureActions of [[], [{ kind: "Next photo", status: "pending" }], [{ kind: "Sent photo", status: "delivered" }]]) assert.match(text(paperNext(picked({ pictureActions }), { showing, next }, view).html), /^Chosen photo .* Keep its own order$/, JSON.stringify(pictureActions));
  // … and with a "Choose photo" that still waits in it (a choice that was taken back, another one after it) the
  // photo that comes by itself is not one: its own order, a frame's first photo, the one after a removed photo.
  const waits = [{ kind: "Choose photo", status: "pending" }, { kind: "Next photo", status: "pending" }];
  const unchosen = paperNext(paper({ pictureActions: waits, render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("step") }), { showing, next }, view);
  assert.deepEqual(said(unchosen), ["fetch", "The next photo by date"]);
  const firstUnchosen = paperNext(paper({ handed: null, pictureActions: waits, render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("first") }), { showing: null, next }, view);
  assert.deepEqual(said(firstUnchosen), ["fetch", "First photo · taken 3 Aug 2026 · 5/24 as the frame · Natural"]);
  for (const one of [unchosen, firstUnchosen]) assert.doesNotMatch(one.html, /Chosen photo|Keep its own order/);
  // A sent photo that waits says so itself (its change may be off the list of the last ones by then).
  assert.match(text(paperNext(picked({ pictureActions: [], sent: [{ guid: "AAAA-2", state: "waiting" }], upcoming: coming("choice", { sent: true, taken: undefined }) }), { showing, next: { guid: "AAAA-2", sent: true, previewKey: KEY("n") } }, view).html), /^Chosen photo · sent photo Remove as the frame · Natural Keep its own order$/);
  // PIXD-219 r2 (15): how the chosen photo's render stands is said as for every next picture: that it waits, how
  // far it is and how long it takes, that it has none yet, that it failed. Not one sentence for all of them.
  const rendering = (/** @type {Record<string, unknown>} */ more) => text(paperNext(picked({ render: { ...paper().render, id: KEY("n"), guid: "AAAA-2", ...more } }), { showing, next }, view).html);
  const lead = "Chosen photo · taken 3 Aug 2026 · 5/24 as the frame · Natural Keep its own order";
  assert.equal(rendering({ state: "queued" }), `${lead} Next picture queued`);
  assert.equal(rendering({ state: "rendering", progress: 0.4, etaMs: 11_200 }), `${lead} Next picture rendering… 40 % · ~12 s`);
  assert.equal(rendering({ state: "missing" }), `${lead} Next picture not rendered yet`);
  assert.equal(rendering({ state: "failed", error: "Render timed out" }), `${lead} Next picture not rendered · the frame keeps its picture`);
  assert.doesNotMatch(rendering({ state: "queued" }), /rendered first/);
  // Before the frame has a picture, what comes is its first: named as that (nobody chose it), with its first fetch.
  const first = paper({ handed: null, render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("first") });
  assert.deepEqual(said(paperNext(first, { showing: null, next }, view)), ["fetch", "First photo · taken 3 Aug 2026 · 5/24 as the frame · Natural"]);
  assert.equal(text(paperCaptionHtml(first, { showing: null, next }, view)), "Nothing on the frame yet");
  // PIXD-219 r2 (4): the photo the frame has was removed while it sleeps. That is no frame before its first fetch:
  // something is on it, which is not named or shown again; and what comes is the next photo, not a first one and
  // not a chosen one.
  const gone = paper({ handed: handed({ guid: null, key: null, taken: undefined, sent: undefined }), render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("gone") });
  assert.equal(text(paperCaptionHtml(gone, { showing: null, next }, view)), "On the frame now · a photo that was removed");
  assert.equal(text(paperCaptionHtml({ ...gone, handed: { ...gone.handed, confirmedAt: null } }, { showing: null, next }, view)), "Sent to the frame · a photo that was removed");
  const follows = paperNext(gone, { showing: null, next }, view);
  assert.deepEqual(said(follows), ["fetch", "Next photo · taken 3 Aug 2026 · 5/24 as the frame · Natural"]);
  assert.doesNotMatch(follows.html, /First photo|Chosen photo|Keep its own order/);
  assert.deepEqual([follows.photo?.guid, drawnPhoto(gone), chosenPhoto(gone)], ["AAAA-2", "", "AAAA-2"]);
  // The same for a photo that was hidden on the frame while it is on it: it is still named under the picture (its
  // look field stands there), and the photo that takes its place is named, with a field of its own.
  const hidden = paper({ render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("gone") });
  assert.deepEqual(said(paperNext(hidden, { showing: null, next }, view)), ["fetch", "Next photo · taken 3 Aug 2026 · 5/24 as the frame · Natural"]);
  assert.deepEqual([drawnPhoto(hidden), chosenPhoto(hidden)], ["AAAA-1", "AAAA-2"]);
  // The chosen photo's own look, and both ways back: to the frame's order, and to the frame's look.
  assert.equal(text(paperNext(picked({ photoLooks: own.photoLooks }), { showing, next }, view).html), "Chosen photo · taken 3 Aug 2026 · 5/24 own look · Black and white Keep its own order Use the frame's look");
  assert.match(paperNext(picked({ photoLooks: own.photoLooks }), { showing, next }, view).html, /Keep its own order<\/button><button class="link" type="button" data-act="look-frame" data-name="living-room" data-guid="AAAA-2">Use the frame's look<\/button><\/span>$/);
  // No change is due: the one word why, that nothing changes on its own, and when the frame fetches all the same
  // (which is when it takes what is changed here). Of a photo that is to stay (SENT_POLICY) nothing else says why.
  const paused = paperNext(paper({ paused: true, pauseTaken: true, upcoming: coming("paused") }), { showing: { ...showing, nextChangeAt: null }, next: null }, view);
  assert.deepEqual([...said(paused), paused.photo], ["Paused", "No change on its own Next fetch 14:32 · in 3:10", null]);
  assert.deepEqual(said(paperNext(paper({ upcoming: coming("stays") }), { showing: { ...showing, nextChangeAt: null, sent: true, stays: true }, next: null }, view)), ["Stays", "The sent photo stays until you remove it Next fetch 14:32 · in 3:10"]);
  // A choice comes also while the slideshow is paused: pixdcon hands it out at the next fetch.
  assert.equal(paperNext(picked({ paused: true, pauseTaken: true }), { showing, next }, view).at, "fetch");
  // Nothing to come: no album photo, nothing on the frame. Where pixdcon has no picture for a frame that holds
  // one (PIXD-219 r3, 3: its only photo was removed), it keeps that, and no fetch is said to change it. And where
  // pixdcon says nothing of the next fetch (an answer from before it did), only when the frame fetches.
  assert.deepEqual(paperNext(paper({ render: null, handed: null, upcoming: NOTHING_COMING }), { showing: null, next: null }, { ...view, total: 0 }), { at: "", word: "", html: "", photo: null });
  const kept = paperNext(paper({ render: null, handed: handed({ guid: null, key: null, taken: undefined }), upcoming: NOTHING_COMING }), { showing: null, next: null }, { ...view, total: 0 });
  assert.deepEqual([...said(kept), kept.photo], ["Stays", "No other picture to show Next fetch 14:32 · in 3:10", null]);
  assert.deepEqual(said(paperNext(paper({ render: null, upcoming: undefined }), { showing, next: null }, view)), ["", "Next fetch 14:32 · in 3:10"]);
  assert.deepEqual(paperNext(paper({ render: null, handed: null, upcoming: undefined }), { showing: null, next: null }, view), { at: "", word: "", html: "", photo: null });
  // B5: no line ends in a separator, however it wraps. A way back is an item of its own beside the words (a gap,
  // no dot); every other line is joined from what it has to say, and from nothing else.
  assert.match(chosen.html, /<span class="cap-act"><span>as the frame · Natural<\/span><button class="link"/);
  const dangling = /·\s*(?:<\/span>|<button|$)|<span>\s*·/;
  for (const [name, html] of /** @type {Array<[string, string]>} */ ([
    ["up next", chosen.html],
    ["up next, own look", paperNext(picked({ photoLooks: own.photoLooks }), { showing, next }, view).html],
    ["up next, no render known", paperNext(picked({ render: null }), { showing, next }, view).html],
    ["up next, no look known", paperNext(picked({ render: null, settings: {} }), { showing, next }, view).html],
    ["up next, queued", paperNext(picked({ render: { ...paper().render, id: KEY("n"), guid: "AAAA-2", state: "queued" } }), { showing, next }, view).html],
    ["up next, no day", paperNext(picked(), { showing, next: { guid: "AAAA-2", taken: "", index: 0 } }, view).html],
    ["up next, its own order", byOrder.html],
    ["up next, paused", paused.html],
    ["up next, nothing new", same.html],
    ["up next, rendered anew", paperNext(owned, { showing, next: null }, view).html],
    ["up next, after a removal", follows.html],
    ["up next, nothing else to show", kept.html],
    ["up next, held in test mode", heldInTest.html],
    ["on the frame, own look", paperCaptionHtml(own, { showing }, view)],
    ["on the frame, own look, no day", paperCaptionHtml(paper({ photoLooks: own.photoLooks, handed: { ...vivid, taken: "" } }), { showing: { guid: "AAAA-1", taken: "" } }, view)],
    ["on the frame, no look known", paperCaptionHtml(paper({ render: null, settings: {}, handed: handed({ look: null, mixing: null, taken: "" }) }), { showing: { guid: "AAAA-1", taken: "" } }, view)],
    ["on the frame", paperCaptionHtml(paper(), { showing }, view)],
    ["on the frame, another look since", paperCaptionHtml(owned, { showing }, view)],
    ["sent to the frame", paperCaptionHtml(paper({ handed: handed({ confirmedAt: null }) }), { showing }, view)],
    ["on the frame, removed", paperCaptionHtml(gone, { showing: null, next }, view)],
    ["comparison, to come", paperNext(comparing(), { showing }, view).html],
    ["comparison, to come, no day", paperNext(comparing({ taken: null }), { showing }, view).html],
    ["comparison, on the frame", paperCaptionHtml({ ...comparing({ state: "ready", offered: true }), handed: COMPARISON_ON }, { showing }, view)],
    ["test card", paperCaptionHtml(paper({ testCard: true, handed: CARD_ON }), { showing }, view)],
    ["inkplate", parts.nextCaptionHtml({ name: "inkplate6", settings: {} }, { taken: "2023-12-05", index: 57 }, 196)],
  ])) {
    assert.doesNotMatch(html, dangling, name);
    assert.doesNotMatch(text(html), /·$|^·|· ·/, name);
  }
  // The look of what comes is the frame's settings', known without a render; a frame without a look (an answer that
  // has none) says none. Of what the frame has, the look is its render's: no render known, no look said.
  assert.equal(text(paperNext(picked({ render: null }), { showing, next }, view).html), "Chosen photo · taken 3 Aug 2026 · 5/24 as the frame · Natural Keep its own order");
  assert.equal(text(paperNext(picked({ render: null, settings: {} }), { showing, next }, view).html), "Chosen photo · taken 3 Aug 2026 · 5/24 Keep its own order");
  assert.equal(text(paperCaptionHtml(paper({ render: null, settings: {}, handed: handed({ look: null, mixing: null, taken: "" }) }), { showing: { guid: "AAAA-1", taken: "" } }, view)), "On the frame now");
  // A comparison that is still to come is "Up next"'s, as it stands; until the frame has it the frame's photo is
  // what is on it. Once the frame fetched it, it is what the frame has, and nothing follows it by itself.
  assert.deepEqual(said(paperNext(comparing(), { showing }, view)), ["fetch", "Comparison · taken 14 Aug 2026 Feedback, Balance, Print, JJN · being rendered"]);
  assert.deepEqual(said(paperNext(comparing({ state: "ready" }), { showing }, view)), ["fetch", "Comparison · taken 14 Aug 2026 Feedback, Balance, Print, JJN"]);
  assert.deepEqual(said(paperNext(comparing({ state: "failed" }), { showing }, view)), ["fetch", "Comparison · taken 14 Aug 2026 Feedback, Balance, Print, JJN · not rendered"]);
  for (const state of ["rendering", "ready", "failed"]) assert.equal(text(paperCaptionHtml(comparing({ state }), { showing }, view)), "On the frame now · taken 14 Aug 2026 · 9/24 as the frame · Natural · JJN", state);
  const compared = { ...comparing({ state: "ready", offered: true }), handed: COMPARISON_ON, upcoming: COMPARISON_STAYS };
  assert.equal(text(paperCaptionHtml(compared, { showing }, view)), "Sent to the frame · comparison · taken 14 Aug 2026 Feedback, Balance, Print, JJN");
  assert.equal(text(paperCaptionHtml({ ...comparing({ state: "ready", offered: true, deliveredAt: NOW - 5000 }), handed: { ...COMPARISON_ON, confirmedAt: NOW - 5000 } }, { showing }, view)), "On the frame now · comparison · taken 14 Aug 2026 Feedback, Balance, Print, JJN");
  assert.deepEqual(said(paperNext(compared, { showing }, view)), ["Stays", "No change on its own Next fetch 14:32 · in 3:10"]);
  // A test card: on its way while the frame has not fetched it (what it holds is still its photo); then on the frame.
  const card = (/** @type {Record<string, unknown>} */ more = {}) => paper({ testCard: true, cardKey: "card-1", render: { ...paper().render, id: KEY("t"), guid: "test-card" }, upcoming: CARD_COMING, ...more });
  assert.deepEqual(said(paperNext(card(), { showing }, view)), ["fetch", "Test card"]);
  assert.equal(paperNext(card(), { showing }, view).photo?.key, "card-1");
  assert.equal(text(paperCaptionHtml(card(), { showing }, view)), "On the frame now · taken 14 Aug 2026 · 9/24 as the frame · Natural");
  assert.deepEqual(said(paperNext(card({ handed: null }), { showing: null }, view)), ["fetch", "Test card"], "its first picture can be a card");
  assert.equal(text(paperCaptionHtml(card({ handed: CARD_ON }), { showing }, view)), "Sent to the frame · test card Stays until a photo is chosen here or at the frame");
  assert.equal(text(paperCaptionHtml(card({ handed: { ...CARD_ON, confirmedAt: NOW - 1000 } }), { showing }, view)), "On the frame now · test card Stays until a photo is chosen here or at the frame");
  assert.deepEqual(said(paperNext(card({ handed: CARD_ON, upcoming: CARD_STAYS }), { showing }, view)), ["Stays", "No change on its own Next fetch 14:32 · in 3:10"]);
  // PIXD-219 r4 (3): a card that waits while test mode holds the panel does not come with the next fetch: said as that.
  assert.deepEqual(said(paperNext(card({ upcoming: { ...CARD_COMING, change: false, why: "test" } }), { showing }, view)), ["Stays", "No change while test mode is on Next fetch 14:32 · in 3:10"]);
  assert.deepEqual(said(paperNext({ ...comparing({ state: "ready" }), handed: CARD_ON, upcoming: { ...COMPARISON_COMING, change: false, why: "test" } }, { showing }, view)), ["Stays", "No change while test mode is on Next fetch 14:32 · in 3:10"]);
  // PIXD-219 r3 (1): a comparison was ended ("Back to the photos") when the photo's own time was long over. The
  // render job is the next photo's; the frame's next wake cannot name the photo it had (it names the comparison),
  // so pixdcon hands it that photo again, and says so: "Up next" is that photo, small beside the comparison.
  const back = paper({ handed: COMPARISON_ON, render: { ...paper().render, id: KEY("b"), guid: "AAAA-2" }, upcoming: coming("anew") });
  const again1 = paperNext(back, { showing, next: null }, view);
  assert.deepEqual(said(again1), ["fetch", "The photo again · taken 14 Aug 2026 · 9/24 as the frame · Natural"]);
  assert.deepEqual(again1.photo, { key: KEY("a"), guid: "AAAA-1", src: `/api/v2/frames/clients/living-room/preview.png?photo=AAAA-1&r=${KEY("a")}` });
  assert.doesNotMatch(again1.html, /AAAA-2|next photo/i);
  assert.equal(chosenPhoto(back), "AAAA-1", "its look can be set beside it");
  // A frame that was given nothing yet says so; one pixdcon says nothing of has no line.
  assert.equal(text(paperCaptionHtml(paper({ render: null, handed: null }), {}, view)), "Nothing on the frame yet");
  assert.equal(paperCaptionHtml(paper({ render: null, handed: null }), undefined), "");
  assert.equal(text(paperCaptionHtml(paper({ handed: undefined }), { showing }, view)), "Nothing on the frame yet", "an answer without the key (an older pixdcon) claims nothing");
  // The alert: only for a failure; what failed, why, what the frame does, and the two ways on.
  for (const state of ["ready", "rendering", "queued", "missing"]) assert.equal(renderAlertHtml(paper({ render: { ...paper().render, state } }), PRESETS), "", state);
  assert.equal(renderAlertHtml(paper({ render: null }), PRESETS), "");
  const failed = paper({ render: { ...paper().render, mixing: "balance", state: "failed", error: "Render timed out" }, upcoming: coming("anew") });
  assert.equal(text(renderAlertHtml(failed, PRESETS)), "The next picture was not rendered. Natural · Balance: Render timed out. The frame keeps the picture it shows; pixdcon tries again by itself. Try again · See Rendering");
  // A render pixdcon makes ahead that the frame's next fetch does not bring failed: said, with its ways on, but not
  // as the next picture (PIXD-219 r3), and no stand-in is promised for a picture that is not coming.
  for (const other of [{ ...failed, upcoming: coming("test") }, { ...failed, upcoming: coming("step", { key: KEY("b") }) }, { ...failed, upcoming: coming("same"), render: { ...failed.render, fallback: true } }])
    assert.equal(text(renderAlertHtml(other, PRESETS)), "A picture was not rendered. Natural · Balance: Render timed out. The frame keeps the picture it shows; pixdcon tries again by itself. Try again · See Rendering", JSON.stringify(other.upcoming));
  assert.match(renderAlertHtml(failed, PRESETS), new RegExp(`<button class="link" type="button" data-act="rq-retry" data-name="living-room" data-id="${KEY("a")}">Try again</button> · <button class="link" type="button" data-act="rq-show" data-name="living-room">See Rendering</button></span>$`));
  assert.equal(text(renderAlertHtml({ ...failed, render: { ...failed.render, fallback: true } }, PRESETS)), "The next picture comes with Jarvis–Judice–Ninke. Natural · Balance failed three times (Render timed out); the look stays as it is set. Try again · See Rendering");
  assert.match(text(renderAlertHtml({ ...failed, render: { ...failed.render, error: "<b>x</b>" } }, PRESETS)), /Natural · Balance: &lt;b&gt;x&lt;\/b&gt;\./, "pixdcon's words are escaped");
});

test("a photo removed from a sleeping frame (PIXD-219 r2, 4): the frame is not one before its first fetch; what it has is said as that and not shown again, and what comes is the next photo", () => {
  const { paperCaptionHtml, paperNext } = renders;
  const view = { looks: PRESETS, total: 24, now: NOW };
  // As pixdcon answers it (test/frames/handed.test.js): the photo the frame was handed is gone, so the pointer has
  // no photo to show (`showing` null) and names the one that follows by itself (`next`), which it hands out next.
  const next = { guid: "AAAA-2", taken: "2026-08-03", index: 5, previewKey: KEY("n") };
  const rendering = { showing: null, next };
  const gone = paper({ handed: handed({ guid: null, key: null, taken: undefined, confirmedAt: null }), render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("gone") });
  assert.equal(text(paperCaptionHtml(gone, rendering, view)), "Sent to the frame · a photo that was removed");
  assert.doesNotMatch(paperCaptionHtml(gone, rendering, view), /Nothing on the frame yet/);
  const comes = paperNext(gone, rendering, view);
  assert.deepEqual([comes.at, text(comes.html), comes.photo?.guid], ["fetch", "Next photo · taken 3 Aug 2026 · 5/24 as the frame · Natural", "AAAA-2"]);
  assert.doesNotMatch(comes.html, /First photo|Chosen photo|Keep its own order/, "it is neither the frame's first nor anybody's choice");
  for (const state of ["empty", "loading", "failed"]) {
    const drawn = text(parts.deviceEmptyHtml(gone, { set: true, photos: 24 }, state, rendering));
    assert.equal(drawn, "Photo removed It is on the frame until its next fetch.", state);
    assert.doesNotMatch(drawn, /first picture|first fetch|Nothing on it yet/, state);
  }
  assert.equal(openpaper.openPaperPreview(gone, rendering), null, "the removed photo is not drawn again");
  // PIXD-219 r3 (3): it was the frame's only picture (a sent photo, no album). pixdcon has nothing to hand it, so
  // every fetch is answered "nothing new" and the removed photo stays on the panel: for days, if no other picture
  // comes. The page promised its next fetch would take it away. It says what is so, in both places.
  const only = paper({ handed: handed({ guid: null, key: null, taken: undefined, confirmedAt: NOW - 600_000 }), render: null, sent: [], upcoming: NOTHING_COMING });
  const nothing = { showing: null, next: null };
  for (const state of ["empty", "loading", "failed"]) {
    const drawn = text(parts.deviceEmptyHtml(only, { set: false, photos: 0 }, state, nothing));
    assert.equal(drawn, "Photo removed It stays until another picture comes.", state);
    assert.doesNotMatch(drawn, /next fetch|No album yet|Nothing on it yet/, state);
  }
  assert.equal(text(paperCaptionHtml(only, nothing, { ...view, total: 0 })), "On the frame now · a photo that was removed");
  const stays = paperNext(only, nothing, { ...view, total: 0 });
  assert.deepEqual([stays.at, stays.word, text(stays.html), stays.photo], ["", "Stays", "No other picture to show Next fetch 14:32 · in 3:10", null]);
  // (The same where pixdcon hands it the picture it has, and where it says nothing of the next fetch.)
  for (const upcoming of [coming("same"), coming("paused"), undefined]) assert.equal(text(parts.deviceEmptyHtml({ ...only, upcoming }, { set: false, photos: 0 }, "empty", nothing)), "Photo removed It stays until another picture comes.", JSON.stringify(upcoming));
  // A frame that really has had nothing says so, and what comes is its first.
  const never = paper({ handed: null, render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("first") });
  assert.equal(text(paperCaptionHtml(never, rendering, view)), "Nothing on the frame yet");
  assert.match(text(paperNext(never, rendering, view).html), /^First photo · taken 3 Aug 2026/);
  assert.equal(text(parts.deviceEmptyHtml(never, { set: true, photos: 24 }, "empty", rendering)), "Nothing on it yet The frame gets its first picture at its first fetch.");
});

test("up next (PIXD-219 r2, 5): a fetch that brings nothing new is said as that; no photo and no time of a change is promised where pixdcon hands the frame the picture it has", () => {
  const { paperNext } = renders;
  const view = { looks: PRESETS, total: 0, now: NOW };
  const said = (/** @type {any} */ next) => [next.at || next.word, text(next.html), next.photo];
  // One sent photo and no album (it stays by the interval's policy: pixdcon shows it again and again). As pixdcon
  // answers it: the pointer is on that photo with a time of its "next change", and the render it hands out next is
  // the one the frame has.
  const sent = { guid: "SENT-1", sent: true, nextChangeAt: NOW + 900_000 };
  const alone = paper({ handed: handed({ guid: "SENT-1", sent: true, taken: undefined, key: KEY("s") }), render: { ...paper().render, id: KEY("s"), guid: "SENT-1" }, sent: [{ guid: "SENT-1", state: "showing" }], upcoming: coming("same", { guid: "SENT-1", sent: true, taken: undefined, key: KEY("s") }) });
  const again = paperNext(alone, { showing: sent, next: null }, view);
  assert.deepEqual(said(again), ["Stays", "Nothing new at its next fetch Next fetch 14:32 · in 3:10", null]);
  assert.doesNotMatch(`${again.at}${again.html}`, /next photo|change|14:43/i);
  // Test mode: the frame fetches every minute and pixdcon holds its photo.
  const testing = paper({ testMode: { startedAt: NOW - 1000, until: NOW + 600_000 }, upcoming: coming("test") });
  assert.deepEqual(said(paperNext(testing, { showing: { guid: "AAAA-1", taken: "2026-08-14", nextChangeAt: null }, next: null }, { ...view, total: 24 })), ["Stays", "No change while test mode is on Next fetch 14:32 · in 3:10", null]);
  // An album photo whose next change is not due at the frame's next fetch.
  const early = paperNext(paper(), { showing: { guid: "AAAA-1", taken: "2026-08-14", nextChangeAt: NOW + 3_600_000 }, next: null }, { ...view, total: 24 });
  assert.deepEqual(said(early), ["Stays", "Nothing new at its next fetch Next fetch 14:32 · in 3:10", null]);
  // The three are told apart: a known successor (with the fetch that brings it), a fetch without a change (above),
  // and a hold with no end of its own.
  const follows = paperNext(paper({ render: { ...paper().render, id: KEY("b"), guid: "AAAA-2" }, upcoming: coming("step", { key: KEY("b") }) }), { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }, { ...view, total: 24 });
  assert.deepEqual([follows.at, text(follows.html), follows.photo?.guid], ["fetch", "The next photo by date", "AAAA-2"]);
  assert.deepEqual(said(paperNext(paper({ paused: true, pauseTaken: true, upcoming: coming("paused") }), { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }, { ...view, total: 24 })), ["Paused", "No change on its own Next fetch 14:32 · in 3:10", null]);
  assert.deepEqual(said(paperNext(paper({ upcoming: coming("stays") }), { showing: { ...sent, stays: true }, next: null }, view)), ["Stays", "The sent photo stays until you remove it Next fetch 14:32 · in 3:10", null]);
  // PIXD-219 r4 (1): the photo it has was chosen in the page (Next, then Previous: back to it). No change comes,
  // but that fetch takes the choice and the photo's time starts anew: the way back to its own order stands here,
  // as beside every choice. The word is the one it would have without the choice.
  const repeat = paperNext(paper({ upcoming: coming("same", { chosen: true }) }), { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: { guid: "AAAA-1", taken: "2026-08-14", chosen: true } }, { ...view, total: 24 });
  assert.deepEqual(said(repeat), ["Stays", "The chosen photo is the one it has Keep its own order Next fetch 14:32 · in 3:10", null]);
  assert.match(repeat.html, /^<span class="cap-act"><span>The chosen photo is the one it has<\/span><button class="link" type="button" data-act="pick" data-step="clear" data-name="living-room">Keep its own order<\/button><\/span><span class="fp-s">/);
  assert.deepEqual(said(paperNext(paper({ paused: true, pauseTaken: true, upcoming: coming("paused", { chosen: true }) }), { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null }, { ...view, total: 24 })).slice(0, 2), ["Paused", "The chosen photo is the one it has Keep its own order Next fetch 14:32 · in 3:10"]);
  for (const why of ["same", "test", "stays"]) assert.match(paperNext(paper({ upcoming: coming(why, { chosen: true }) }), { showing: null, next: null }, view).html, /data-step="clear"/, why);
  for (const why of ["same", "test", "stays", "paused"]) assert.doesNotMatch(paperNext(paper({ upcoming: coming(why) }), { showing: null, next: null }, view).html, /Keep its own order|chosen/, `${why}: nothing chosen, nothing to take back`);
  // PIXD-219 r3: which of them it is, is pixdcon's word of the frame's next wake alone. What the page went by
  // before says nothing: the render job (another photo's), the pointer's time of a change, a pause, test mode.
  const misleading = { render: { ...paper().render, id: KEY("b"), guid: "AAAA-2" }, paused: true, pauseTaken: true, testMode: { startedAt: NOW - 1000, until: NOW + 600_000 } };
  assert.deepEqual(said(paperNext(paper({ ...misleading, upcoming: coming("same") }), { showing: { guid: "AAAA-1", taken: "2026-08-14", nextChangeAt: NOW + 1000 }, next: null }, { ...view, total: 24 })), ["Stays", "Nothing new at its next fetch Next fetch 14:32 · in 3:10", null]);
  assert.equal(paperNext(paper({ ...misleading, render: paper().render, upcoming: coming("step") }), { showing: { guid: "AAAA-1", taken: "2026-08-14", nextChangeAt: null }, next: null }, { ...view, total: 24 }).at, "fetch");
});

test("a card on the frame (PIXD-219): what the frame holds is what it was handed, whatever was asked for since; a card that was asked for is not on it yet, and one it has stays until it fetches", () => {
  const { deviceEmptyHtml, handedOf, upcomingOf } = parts;
  const { paperCaptionHtml, paperNext, drawnPhoto, chosenPhoto, comingAs } = renders;
  const { openPaperPreview, openPaperNextPreview } = openpaper;
  const view = { looks: PRESETS, total: 24, now: NOW };
  const showing = { guid: "AAAA-1", taken: "2026-08-14", index: 9, previewKey: KEY("s"), nextChangeAt: NOW + 3_600_000 };
  const chosen = { guid: "AAAA-2", taken: "2026-08-03", index: 5, previewKey: KEY("n") };
  const album = { set: true, photos: 24 };
  /** The address of a render as pixdcon keeps it: the panel from a distance, upright. @param {string} key */
  const kept = (key) => ({ key, src: `/api/v2/frames/renders/${key}.webp?turn=0` });

  // PIXD-219 r2 (3): the frame fetched a test card; before it wakes again a comparison is asked for. The frame
  // still has the test card: that is what is said and drawn (not the photo it had before the card), and the
  // comparison is what comes.
  const replaced = { ...comparing({ state: "ready" }), handed: CARD_ON, cardKey: "comparison-7" };
  assert.equal(comingAs(replaced), "comparison");
  assert.equal(text(paperCaptionHtml(replaced, { showing }, view)), "Sent to the frame · test card");
  assert.deepEqual(openPaperPreview(replaced), kept(KEY("t")));
  assert.equal(drawnPhoto(replaced), "", "no photo's look is in question under a card");
  const comes = paperNext(replaced, { showing }, view);
  assert.deepEqual([comes.at, text(comes.html), comes.photo?.key], ["fetch", "Comparison · taken 14 Aug 2026 Feedback, Balance, Print, JJN", "comparison-7"]);
  // … and the other way round: a test card asked for while the comparison is on the frame.
  const other = paper({ testCard: true, cardKey: "test-7", handed: COMPARISON_ON, render: { ...paper().render, id: KEY("u"), guid: "test-card" }, upcoming: { ...CARD_COMING, key: KEY("u") } });
  assert.equal(text(paperCaptionHtml(other, { showing }, view)), "Sent to the frame · comparison · taken 14 Aug 2026");
  assert.deepEqual([paperNext(other, { showing }, view).at, text(paperNext(other, { showing }, view).html), openPaperPreview(other)], ["fetch", "Test card", kept(KEY("c"))]);

  assert.deepEqual([handedOf(paper()), handedOf(paper({ handed: null })), handedOf(paper({ handed: undefined })), handedOf(null)], [handed(), null, null, null]);
  // PIXD-219 r3: what comes with the frame's next fetch is pixdcon's word (`upcoming`), which the page reads and
  // never reckons: whether a card is still on its way, whether a photo was chosen, whether anything comes at all.
  assert.deepEqual([upcomingOf(paper()), upcomingOf(paper({ upcoming: null })), upcomingOf(paper({ upcoming: undefined })), upcomingOf(paper({ upcoming: "soon" })), upcomingOf(null)], [coming(), null, null, null, null]);
  // How "Up next" names it: by that word and by what the frame has.
  assert.deepEqual(
    [comingAs(paper({ testCard: true, upcoming: CARD_COMING })), comingAs(paper({ testCard: true, handed: null, upcoming: CARD_COMING })), comingAs(paper({ testCard: true, handed: CARD_ON, upcoming: CARD_STAYS })), comingAs(paper({ testCard: true, handed: COMPARISON_ON, upcoming: CARD_COMING }))],
    ["card", "card", null, "card"], "a test card: on its way while the frame has not fetched it");
  assert.deepEqual([comingAs(comparing()), comingAs({ ...comparing({ offered: true }), handed: COMPARISON_ON, upcoming: COMPARISON_STAYS })], ["comparison", null]);
  assert.deepEqual(
    [comingAs(paper({ upcoming: coming("choice") })), comingAs(paper({ handed: null, upcoming: coming("first") })), comingAs(paper({ upcoming: coming("step") })), comingAs(paper({ upcoming: coming("anew", { key: KEY("v") }) })),
      comingAs(paper({ handed: handed({ guid: null, key: null }), upcoming: coming("gone") })), comingAs(paper({ handed: COMPARISON_ON, upcoming: coming("anew") })), comingAs(paper({ handed: CARD_ON, upcoming: coming("first") })), comingAs(paper({ handed: CARD_ON, upcoming: coming("step") })),
      // (Hidden on the frame while it is on it: still named under the picture, and the one that takes its place is named too.)
      comingAs(paper({ upcoming: coming("gone") })), comingAs(paper({ handed: CARD_ON, upcoming: coming("gone") }))],
    ["chosen", "first", "order", "anew", "next", "again", "next", "order", "next", "next"]);
  // Nothing new, nothing to show, or no word of it: nothing is named, whatever the list of changes and the render job say.
  const noise = { pictureActions: [{ kind: "Choose photo", status: "pending" }, { kind: "Test card", status: "pending" }], render: { ...paper().render, id: KEY("b"), guid: "AAAA-2" } };
  assert.deepEqual([comingAs(paper(noise)), comingAs(paper({ ...noise, upcoming: coming("paused") })), comingAs(paper({ ...noise, upcoming: NOTHING_COMING })), comingAs(paper({ ...noise, upcoming: undefined })), comingAs(null)], [null, null, null, null, null]);

  // The drawing is the render the frame was handed, by its key: never today's render of its photo.
  assert.deepEqual(openPaperPreview(paper()), kept(KEY("a")));
  assert.deepEqual(openPaperPreview(paper({ handed: CARD_ON })), kept(KEY("t")));
  assert.deepEqual([openPaperPreview(paper({ handed: null })), openPaperPreview(paper({ handed: handed({ key: null }) })), openPaperPreview({})], [null, null, null]);
  // What comes is drawn small by pixdcon's word of it: the photo it names, in the render it names. Nothing where
  // no change comes or pixdcon does not say, though the render job is another picture's (r3, 1 and 2).
  assert.deepEqual([openPaperNextPreview(paper()), openPaperNextPreview(paper(noise)), openPaperNextPreview(paper({ ...noise, upcoming: undefined })), openPaperNextPreview(paper({ ...noise, upcoming: coming("test") }))], [null, null, null, null]);
  assert.deepEqual(openPaperNextPreview(paper({ render: null, upcoming: coming("step") })), { key: KEY("n"), guid: "AAAA-2", src: `/api/v2/frames/clients/living-room/preview.png?photo=AAAA-2&r=${KEY("n")}` });
  // PIXD-219 r4 (6): … and by its crop, where pixdcon says it: the same key in another crop (a refreshed focus) is
  // another picture, and has another identity and address. A card's too.
  const cropped = (/** @type {string} */ geometry) => openPaperNextPreview(paper({ render: null, upcoming: coming("step", { geometry }) }));
  assert.deepEqual(cropped("crop-1"), { key: `${KEY("n")}-crop-1`, guid: "AAAA-2", src: `/api/v2/frames/clients/living-room/preview.png?photo=AAAA-2&r=${KEY("n")}-crop-1` });
  assert.notEqual(cropped("crop-1")?.key, cropped("crop-2")?.key);
  assert.equal(openPaperNextPreview(paper({ testCard: true, cardKey: "comparison-7", upcoming: { ...COMPARISON_COMING, geometry: "crop-1" } }))?.key, "comparison-7-crop-1");
  assert.equal(openPaperNextPreview(paper({ testCard: true, upcoming: CARD_COMING })), null, "a card without an address of its own is not drawn");

  // The card reached the frame and a photo was chosen since: the card is on the panel until the frame fetches.
  const left = paper({ handed: CARD_ON, pictureActions: [{ kind: "Next photo", status: "pending" }], render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("choice") });
  assert.equal(text(paperCaptionHtml(left, { showing, next: chosen }, view)), "Sent to the frame · test card");
  assert.deepEqual([drawnPhoto(left), openPaperPreview(left)], ["", kept(KEY("t"))]);
  const next = paperNext(left, { showing, next: chosen }, view);
  assert.deepEqual([next.at, text(next.html)], ["fetch", "Chosen photo · taken 3 Aug 2026 · 5/24 as the frame · Natural Keep its own order"]);
  assert.deepEqual([next.photo?.guid, next.photo?.key, chosenPhoto(left)], ["AAAA-2", KEY("n"), "AAAA-2"]);
  // Back to the photos without a choice: the photo the frame had comes again, small beside the card, also while
  // the slideshow is paused.
  const back = paper({ handed: COMPARISON_ON, pictureActions: [{ kind: "Photo again", status: "pending" }], render: { ...paper().render, id: KEY("s") }, upcoming: coming("anew", { key: KEY("s") }) });
  const again = paperNext(back, { showing, next: null }, view);
  assert.deepEqual([again.at, again.word, text(again.html)], ["fetch", "", "The photo again · taken 14 Aug 2026 · 9/24 as the frame · Natural"]);
  assert.deepEqual(again.photo, { guid: "AAAA-1", key: KEY("s"), src: `/api/v2/frames/clients/living-room/preview.png?photo=AAAA-1&r=${KEY("s")}` });
  assert.deepEqual(openPaperNextPreview(back), again.photo);
  assert.equal(chosenPhoto(back), "AAAA-1", "its look can be set while it is on its way back");
  // PIXD-219 r3 (1): … and it is that photo also when its own time is long over and the render job is the next
  // photo's (the frame's wake names the comparison, which is no word about its photo: pixdcon hands it out again).
  const late = { ...back, render: { ...paper().render, id: KEY("b"), guid: "AAAA-2" } };
  assert.deepEqual([paperNext(late, { showing, next: null }, view).photo, text(paperNext(late, { showing, next: null }, view).html)], [again.photo, "The photo again · taken 14 Aug 2026 · 9/24 as the frame · Natural"]);
  assert.equal(paperNext({ ...back, paused: true, pauseTaken: true }, { showing, next: null }, view).at, "fetch", "a pause does not keep a card on the frame");
  assert.equal(text(paperNext({ ...back, photoLooks: { "AAAA-1": "vivid" } }, { showing, next: null }, view).html), "The photo again · taken 14 Aug 2026 · 9/24 own look · Vivid Use the frame's look");
  // A frame that had no photo before the card: the next one of its order follows, named by pixdcon.
  const none = paper({ handed: CARD_ON, render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("first") });
  assert.deepEqual([paperNext(none, { showing: null, next: chosen }, view).at, text(paperNext(none, { showing: null, next: chosen }, view).html)], ["fetch", "Next photo · taken 3 Aug 2026 · 5/24 as the frame · Natural"]);
  // Once the frame fetched, what it was handed is that photo.
  const fetched = paper({ handed: handed({ guid: "AAAA-2", taken: "2026-08-03", key: KEY("n"), confirmedAt: null }), render: { ...paper().render, id: KEY("n"), guid: "AAAA-2" }, upcoming: coming("same", { guid: "AAAA-2", taken: "2026-08-03", key: KEY("n") }) });
  assert.equal(text(paperCaptionHtml(fetched, { showing: { ...chosen, index: 5 } }, view)), "Sent to the frame · taken 3 Aug 2026 · 5/24 as the frame · Natural");
  assert.equal(drawnPhoto(fetched), "AAAA-2");

  // Without a picture the drawing says what is known of what the frame has, and nothing of a render still to come.
  assert.equal(deviceEmptyHtml(paper(), album, "ready", { showing }), "");
  assert.equal(text(deviceEmptyHtml(paper(), album, "loading", { showing })), "Loading the picture…");
  assert.equal(text(deviceEmptyHtml(paper(), album, "failed", { showing })), "No preview This picture could not be loaded. Trying again shortly.");
  // Nothing was handed to it yet: its first picture comes with its first fetch.
  for (const state of ["empty", "loading", "failed"]) assert.equal(text(deviceEmptyHtml(paper({ handed: null, upcoming: coming("first") }), album, state, { showing: null, next: chosen })), "Nothing on it yet The frame gets its first picture at its first fetch.", state);
  assert.equal(text(deviceEmptyHtml(paper({ handed: null, upcoming: undefined }), album, "empty", { showing: null, next: chosen })), "Nothing on it yet The frame gets its first picture at its first fetch.", "pixdcon does not say: as it was");
  assert.equal(text(deviceEmptyHtml(paper({ handed: null, testCard: true, upcoming: CARD_COMING }), { set: false, photos: 0 }, "empty", { showing: null, next: null })), "Nothing on it yet The frame gets its first picture at its first fetch.", "a test card needs no album");
  // PIXD-219 r4 (5): the album has photos, but pixdcon has none this frame may show (all are hidden on it): its
  // first fetch is answered "no photos". No first picture is promised; the page says where one can be shown again.
  for (const state of ["empty", "loading", "failed"]) {
    const none = text(deviceEmptyHtml(paper({ handed: null, render: null, upcoming: NOTHING_COMING }), album, state, { showing: null, next: null }));
    assert.equal(none, "No photo to show Every photo is hidden on this frame or cannot be read. The Photos page shows which.", state);
    assert.doesNotMatch(none, /first picture|first fetch/, state);
  }
  // (Without an album, or with one that has no photos yet, the words are the album's, as they were.)
  assert.equal(text(deviceEmptyHtml(paper({ handed: null, render: null, upcoming: NOTHING_COMING }), { set: false, photos: 0 }, "empty", { showing: null, next: null })), "No album yet Set the album link on the Photos page and this frame gets its pictures.");
  assert.equal(text(deviceEmptyHtml(paper({ handed: null, render: null, upcoming: NOTHING_COMING }), { set: true, photos: 0 }, "empty", { showing: null, next: null })), "No pictures yet The album has no photos so far.");
  // PIXD-219 r2 (4): a photo that was removed since is on the panel until the frame fetches. Not "nothing yet".
  const gone = paper({ handed: handed({ guid: null, key: null, taken: undefined }), upcoming: coming("gone") });
  for (const state of ["empty", "loading", "failed"]) assert.equal(text(deviceEmptyHtml(gone, album, state, { showing: null, next: chosen })), "Photo removed It is on the frame until its next fetch.", state);
  assert.equal(openPaperPreview(gone), null, "and it is not shown again");
  // pixdcon keeps the render no more (its cache let go of it): said as that, by what it was.
  assert.equal(text(deviceEmptyHtml(paper({ handed: handed({ key: null }) }), album, "empty", { showing })), "Photo pixdcon no longer has the picture it sent.");
  assert.equal(text(deviceEmptyHtml(paper({ handed: { ...CARD_ON, key: null } }), album, "empty", { showing })), "Test card pixdcon no longer has the picture it sent.");
  assert.equal(text(deviceEmptyHtml(paper({ handed: { ...COMPARISON_ON, key: null } }), album, "empty", { showing })), "Comparison pixdcon no longer has the picture it sent.");
  assert.equal(text(deviceEmptyHtml(paper({ handed: handed({ kind: null, guid: null, key: null }) }), album, "empty", { showing })), "Test picture pixdcon no longer has the picture it sent.");
  // The render pixdcon reports is the coming picture's: it says nothing in the drawing of what the frame has.
  for (const state of ["queued", "rendering", "missing", "failed"]) assert.doesNotMatch(text(deviceEmptyHtml(paper({ render: { ...paper().render, state } }), album, "loading", { showing })), /Queued|Rendering this|Not rendered/, state);
});

test("Compare on the frame: one block that sends the comparison, says where it is, and takes the winner once the frame has it", () => {
  const { compareHtml, comparePointerHtml, compareState, quarterOf, quarterText } = renders;
  // Nothing up: the four quarters as they lie on the panel, the frame's own method last, and the one primary action.
  // (A frame on the classic method. Natural as it is set mixes with Feedback, PIXD-193: Feedback is "Current" in the
  // first quarter and the fourth is Jarvis–Judice–Ninke, as for every photo whose method is one of the three.)
  const mine = { guid: "AAAA-1", taken: "2026-08-14", sent: false, which: "frame" };
  assert.equal(text(compareHtml(paper(), NOW, { target: mine })), "Compare on the frame The frame's photo in four quarters, each labelled with its method. Feedback Current Balance New Print New JJN Send the comparison");
  assert.deepEqual(SERVER_COMPARISON(preset("natural").dither), ["feedback", "balance", "print", "jarvis-judice-ninke"]);
  const idle = compareHtml(classicPaper(), NOW, { target: mine });
  assert.equal(compareState(paper()), "idle");
  assert.equal(text(idle), "Compare on the frame The frame's photo in four quarters, each labelled with its method. Feedback New Balance New Print New JJN Current Send the comparison");
  // PIXD-219 r2 (6): pixdcon makes the comparison of the photo that is to come when one is named (chosen in the
  // page, the frame's first, the one after a photo that is gone), else of the frame's own. The block names that
  // photo before it is sent: it said "the photo on the frame" of a photo that was not on it.
  const { compareTarget } = renders;
  const on = { guid: "AAAA-1", taken: "2026-08-14" };
  const coming = { guid: "AAAA-2", taken: "2026-08-03" };
  const picked = paper({ pictureActions: [{ kind: "Choose photo", status: "pending" }] });
  // (That it was chosen is pixdcon's word of the playlist, `next.chosen`.)
  const choice = { ...coming, chosen: true };
  assert.deepEqual(compareTarget(paper(), { showing: on, next: null }), mine);
  assert.deepEqual(compareTarget(picked, { showing: on, next: choice }), { guid: "AAAA-2", taken: "2026-08-03", sent: false, which: "chosen" });
  // PIXD-219 r3 (8): a "Choose photo" that still waits in the list of changes makes no photo a chosen one (the
  // choice was taken back; the list keeps it): the photo that comes by itself is named as that.
  assert.deepEqual([compareTarget(picked, { showing: on, next: coming })?.which, compareTarget({ ...picked, handed: null }, { showing: null, next: coming })?.which], ["next", "first"]);
  assert.deepEqual(compareTarget(paper({ pictureActions: [] }), { showing: on, next: choice })?.which, "chosen", "and a chosen one is, with nothing in the list");
  assert.deepEqual(compareTarget(paper({ handed: null }), { showing: null, next: coming })?.which, "first");
  assert.deepEqual(compareTarget(paper({ handed: handed({ guid: null, key: null }) }), { showing: null, next: coming })?.which, "next", "the photo it had is gone: the next one, which nobody chose");
  assert.deepEqual(compareTarget(paper({ handed: CARD_ON }), { showing: on, next: null })?.which, "before", "a card is on it: the photo it had last");
  assert.deepEqual([compareTarget(paper({ handed: null }), { showing: null, next: null }), compareTarget(paper(), undefined)], [null, null]);
  const says = (/** @type {any} */ frame, /** @type {any} */ rendering) => text(compareHtml(frame, NOW, { target: compareTarget(frame, rendering) })).replace(/^Compare on the frame /, "").replace(/ in four quarters.*$/, "");
  assert.equal(says(picked, { showing: on, next: choice }), "The chosen photo (taken 3 Aug 2026)");
  assert.equal(says({ ...picked, handed: null }, { showing: null, next: coming }), "The frame's first photo (taken 3 Aug 2026)", "not chosen: the frame's own first photo");
  assert.equal(says(paper({ sent: [{ guid: "SENT-1", state: "waiting" }] }), { showing: on, next: { guid: "SENT-1", sent: true, chosen: true } }), "The chosen photo (the sent photo)");
  assert.equal(says(paper({ handed: null }), { showing: null, next: coming }), "The frame's first photo (taken 3 Aug 2026)");
  assert.equal(says(paper({ handed: handed({ guid: null, key: null }) }), { showing: null, next: coming }), "The next photo (taken 3 Aug 2026)");
  assert.equal(says(paper({ handed: CARD_ON }), { showing: on, next: null }), "The frame's last photo (taken 14 Aug 2026)");
  assert.equal(says(paper(), { showing: on, next: null }), "The frame's photo");
  assert.equal(says(paper({ handed: null }), { showing: null, next: null }), "A photo");
  assert.doesNotMatch(compareHtml(picked, NOW, { target: compareTarget(picked, { showing: on, next: choice }) }), /photo on the frame/);
  assert.match(idle, /<div class="cp-q" role="group" aria-label="The four quarters, as they lie on the panel"><span class="cp-c"><span>Feedback<\/span><small>New<\/small><\/span>/);
  assert.match(idle, /<div class="cp-a"><button class="btn" type="button" data-act="op-comparison" data-name="living-room">Send the comparison<\/button><p class="cp-s slot"><\/p><\/div>$/);
  assert.equal((idle.match(/<button/g) ?? []).length, 1);
  // B1: no method lies in two quarters. With one of the three new methods as the photo's own, the last quarter is the
  // method until now (as pixdcon renders it), and "Current" marks the photo's own method where it lies.
  assert.match(text(compareHtml(paper({ settings: { ...paper().settings, dither: "print" } }), NOW)), /Feedback New Balance New Print Current JJN Send the comparison$/);
  for (const dither of ["feedback", "balance", "print", "jarvis-judice-ninke", "atkinson", "none"]) {
    const frame = paper({ settings: { ...paper().settings, dither } });
    for (const html of [compareHtml(frame, NOW), compareHtml({ ...frame, testCard: true, comparison: { ...comparing().comparison, methods: SERVER_COMPARISON(dither), current: dither, state: "ready", offered: true } }, NOW)]) {
      const cells = [...html.matchAll(/class="cp-c"[^>]*>(?:<span>)?(?:Use |Keep )?([^<]+)<\/span>(?:<small>(\w+)<\/small>)?/g)].map(([, word, tag]) => `${word}${tag ? `:${tag}` : ""}`);
      assert.equal(cells.length, 4, dither);
      assert.equal(new Set(cells.map((cell) => cell.split(":")[0])).size, 4, `${dither}: ${cells.join(" · ")}`);
      assert.deepEqual(cells.filter((cell) => cell.endsWith(":Current")), [`${looks.methodOf(dither).short}:Current`], dither);
    }
  }
  // The caption under the drawing says the same four, none twice.
  assert.equal(text(renders.paperNext({ ...paper({ settings: { ...paper().settings, dither: "feedback" } }), testCard: true, comparison: { ...comparing().comparison, methods: SERVER_COMPARISON("feedback"), current: "feedback" }, upcoming: COMPARISON_COMING }, {}, {}).html), "Comparison · taken 14 Aug 2026 Feedback, Balance, Print, JJN · being rendered");
  // The photo a comparison would be of has a look of its own: its method is the look's, whatever the frame's is.
  assert.match(text(compareHtml(paper({ settings: { ...paper().settings, dither: "feedback" } }), NOW, { current: "jarvis-judice-ninke" })), /Feedback New Balance New Print New JJN Current Send/);
  assert.deepEqual([renders.compareCurrent(paper()), renders.compareCurrent(classicPaper()), renders.compareCurrent(paper(), "bayer"), renders.compareCurrent(comparing({ current: "print" }), "bayer")], ["feedback", "jarvis-judice-ninke", "bayer", "print"]);
  // On its way: where it is, in pixdcon's figures when it has them; the button takes it back.
  const rendering = compareHtml(comparing(), NOW, { target: { guid: "AAAA-9", taken: "2026-01-01", sent: false, which: "chosen" } });
  assert.equal(compareState(comparing()), "rendering");
  // (Once it is asked for, the comparison says itself which photo it is of, whatever is chosen since.)
  assert.match(text(rendering), /^Compare on the frame The photo taken 14 Aug 2026 in four quarters, each labelled with its method\. Feedback New/);
  assert.match(text(compareHtml(comparing({ taken: null }), NOW)), /^Compare on the frame The photo in four quarters/);
  assert.match(text(rendering), /JJN Current Cancel Rendering the four quarters… 40 % · about 12 s left$/);
  assert.match(rendering, /<button class="btn" type="button" data-act="cp-back" data-name="living-room">Cancel<\/button><p class="cp-s slot wait">/);
  assert.match(text(compareHtml(comparing({ progress: null, etaMs: null }), NOW)), /Cancel Rendering the four quarters…$/);
  assert.match(text(compareHtml(comparing({ state: "queued", progress: null, etaMs: null }), NOW)), /Cancel Queued: it is rendered as soon as the renderer is free\.$/);
  assert.match(text(compareHtml(comparing({ state: "missing", progress: null, etaMs: null }), NOW)), /Cancel Not rendered yet\.$/);
  // Not rendered: why, what the frame does, and the two ways on.
  const failed = compareHtml(comparing({ state: "failed", error: "Not enough memory" }), NOW);
  assert.equal(compareState(comparing({ state: "failed" })), "failed");
  assert.match(text(failed), /Try again Back to the photos Not rendered: Not enough memory\. The frame keeps the picture it shows\.$/);
  assert.match(failed, new RegExp(`data-act="rq-retry" data-name="living-room" data-id="${KEY("c")}">`));
  assert.match(failed, /<p class="cp-s slot bad">/);
  // Rendered: it waits for the frame's fetch, with the time when that is known and ahead.
  const waiting = compareHtml(comparing({ state: "ready", progress: 1 }), NOW);
  assert.equal(compareState(comparing({ state: "ready" })), "waiting");
  assert.match(text(waiting), /Back to the photos Rendered\. It comes on the frame's next fetch, 14:32 · in 3:10\.$/);
  assert.match(waiting, new RegExp(`<span class="num" data-op-countdown="${NOW + 190_000}">3:10</span>`), "the countdown is the page's ticker's");
  assert.match(text(compareHtml({ ...comparing({ state: "ready" }), nextFetchAt: null }, NOW)), /Rendered\. It comes on the frame's next fetch\.$/);
  assert.match(text(compareHtml({ ...comparing({ state: "ready" }), nextFetchAt: NOW - 5 }, NOW)), /Rendered\. It comes on the frame's next fetch\.$/);
  // PIXD-219 r4 (3): rendered, but pixdcon says the frame's next fetch does not bring it (test mode holds what is on
  // the panel; the frame was turned and this is the comparison for how it hangs now). No fetch is promised, in the
  // block's line and in what a screen reader hears: the words are Up next's.
  const heldBack = { ...comparing({ state: "ready" }), upcoming: { ...COMPARISON_COMING, change: false, why: "test" } };
  assert.equal(compareState(heldBack), "waiting");
  assert.match(text(compareHtml(heldBack, NOW)), /Back to the photos Rendered\. No change while test mode is on\.$/);
  assert.doesNotMatch(compareHtml(heldBack, NOW), /next fetch|data-op-countdown/);
  assert.equal(renders.compareLiveText(heldBack, null), "The comparison is rendered. No change while test mode is on.");
  assert.match(text(compareHtml({ ...heldBack, upcoming: { ...COMPARISON_COMING, change: false, why: "same" } }, NOW)), /Rendered\. Nothing new at its next fetch\.$/);
  // (Where pixdcon does not say what the next fetch brings, as it was.)
  assert.match(text(compareHtml({ ...heldBack, upcoming: undefined }, NOW)), /Rendered\. It comes on the frame's next fetch, 14:32 · in 3:10\.$/);
  assert.equal(renders.compareLiveText({ ...heldBack, upcoming: undefined }, null), "The comparison is rendered. It comes on the frame's next fetch.");
  // On the frame: the four cells are the buttons that take the winner; the frame's own method is kept.
  const shown = compareHtml(comparing({ state: "ready", offered: true }), NOW);
  assert.equal(compareState(comparing({ state: "ready", offered: true })), "shown");
  assert.equal(compareState(comparing({ state: "ready", deliveredAt: NOW })), "shown");
  // (The frame fetched it: sent. "On the frame now" once the frame named it at a later fetch.)
  assert.equal(text(shown), "Compare on the frame Sent to the frame. Judge from across the room, then look at faces and sky up close. Which quarter wins? Use Feedback New Use Balance New Use Print New Keep JJN Current Back to the photos");
  assert.match(text(compareHtml(comparing({ state: "ready", offered: true, deliveredAt: NOW - 1000 }), NOW)), /^Compare on the frame On the frame now\. Judge from across the room/);
  assert.deepEqual([...shown.matchAll(/<button class="cp-c" type="button" data-act="cp-use" data-name="living-room" data-method="([^"]+)" data-q="(\d)" aria-label="([^"]+)">/g)].map(([, method, q, label]) => `${q}:${method}:${label}`), [
    "0:feedback:Use Feedback, the top left quarter",
    "1:balance:Use Balance, the top right quarter",
    "2:print:Use Print, the bottom left quarter",
    "3:jarvis-judice-ninke:Keep Jarvis–Judice–Ninke, the bottom right quarter",
  ]);
  assert.match(shown, /<div class="cp-q" role="group" aria-label="Choose the method that wins">/);
  assert.match(shown, /<button class="btn" type="button" data-act="cp-back" data-name="living-room">Back to the photos<\/button>/);
  // With Feedback as the photo's own: it is kept where it lies, and the method until now can be taken like the others.
  const kept = compareHtml({ ...paper({ settings: { ...paper().settings, dither: "feedback" } }), testCard: true, comparison: { ...comparing().comparison, methods: SERVER_COMPARISON("feedback"), current: "feedback", state: "ready", offered: true } }, NOW);
  assert.deepEqual([...kept.matchAll(/data-method="([^"]+)" data-q="(\d)" aria-label="([^"]+)"><span>([^<]+)<\/span>(?:<small>(\w+)<\/small>)?/g)].map(([, method, q, label, word, tag]) => `${q}:${method}:${label}:${word}:${tag ?? ""}`), [
    "0:feedback:Keep Feedback, the top left quarter:Keep Feedback:Current",
    "1:balance:Use Balance, the top right quarter:Use Balance:New",
    "2:print:Use Print, the bottom left quarter:Use Print:New",
    "3:jarvis-judice-ninke:Use Jarvis–Judice–Ninke, the bottom right quarter:Use JJN:",
  ]);
  // A5: a photo with a look of its own says before the click what taking another method does to it.
  const owned = compareHtml({ ...comparing({ state: "ready", offered: true }), photoLooks: { "AAAA-1": "vivid" } }, NOW);
  assert.match(text(owned), /Which quarter wins\? This photo has its own look \(Vivid\), which sets its method: taking another method removes that look\. Use Feedback/);
  assert.doesNotMatch(text(compareHtml({ ...comparing({ state: "ready", offered: true }), photoLooks: { "AAAA-9": "vivid" } }, NOW)), /its own look/, "another photo's look says nothing here");
  assert.doesNotMatch(text(compareHtml({ ...comparing({ state: "ready" }), photoLooks: { "AAAA-1": "vivid" } }, NOW)), /its own look/, "not before it is on the frame");
  // How the last step went stands in the block's line, whatever the state.
  assert.match(text(compareHtml(paper(), NOW, { note: { text: "Feedback it is. The photo returns in it on the frame's next fetch.", tone: "ok" } })), /Send the comparison Feedback it is\. The photo returns in it on the frame's next fetch\.$/);
  assert.match(compareHtml(comparing({ state: "ready", offered: true }), NOW, { note: { text: "pixdcon did not answer in time", tone: "bad" } }), /<p class="cp-s slot bad">.*<span>pixdcon did not answer in time<\/span><\/p>/);
  // Beside "Mixing method": the same send, or where the comparison is.
  assert.match(comparePointerHtml(paper()), /^<button class="link" type="button" data-act="op-comparison" data-name="living-room">.*Compare on the frame<\/button>$/);
  assert.deepEqual([comparing(), comparing({ state: "failed" }), comparing({ state: "ready" }), comparing({ state: "ready", offered: true }), comparing({ state: "ready", offered: true, deliveredAt: NOW })].map((frame) => text(comparePointerHtml(frame))), ["Rendering the comparison…", "Comparison not rendered", "Comparison on its way to the frame", "Comparison sent to the frame", "Comparison on the frame"]);
  // PIXD-219 r2 (9): asked for from here and not gone through: why, right beside the button (on a phone "Try out",
  // which says it too, is far above Fine-tune).
  const refused = comparePointerHtml(paper(), false, { text: "Choose an album photo for the comparison card" });
  assert.match(refused, /Compare on the frame<\/button><span class="ft-cp-n"><svg class="i[^"]*" aria-hidden="true"><use href="#i-alert"\/><\/svg><span>Choose an album photo for the comparison card<\/span><\/span>$/);
  assert.doesNotMatch(comparePointerHtml(paper(), false, null), /ft-cp-n/);
  assert.match(comparePointerHtml(paper(), false, { text: "<b>x</b>" }), /<span>&lt;b&gt;x&lt;\/b&gt;<\/span>/, "pixdcon's words are escaped");
  // While it is on its way to the frame or on it, each compared method's row shows its quarter.
  const up = comparing({ state: "ready", offered: true });
  assert.deepEqual(["feedback", "balance", "print", "jarvis-judice-ninke", "atkinson"].map((method) => quarterOf(up, method)), [0, 1, 2, 3, -1]);
  assert.deepEqual(["feedback", "jarvis-judice-ninke"].map((method) => quarterOf(comparing(), method)), [-1, -1], "not while it is still being rendered");
  assert.equal(quarterOf(paper(), "feedback"), -1);
  // The photo's own method is one of the first three: it has that quarter, and the last one is the method until now.
  const own = comparing({ state: "ready", methods: SERVER_COMPARISON("balance"), current: "balance" });
  assert.deepEqual(["balance", "jarvis-judice-ninke", "atkinson"].map((method) => quarterOf(own, method)), [1, 3, -1]);
  assert.equal(quarterText(2), "The bottom left quarter of the comparison");
  // The block's line moves with every answer (percent, countdown), so it is no live region; what a screen reader hears
  // is a sentence per state, in a line of the card that stays.
  for (const html of [idle, rendering, failed, waiting, shown]) assert.doesNotMatch(html, /aria-live|role="status"/);
  const { compareLiveText } = renders;
  assert.deepEqual(
    [paper(), comparing(), comparing({ progress: 0.9 }), comparing({ state: "failed" }), comparing({ state: "ready" }), comparing({ state: "ready", offered: true }), comparing({ state: "ready", offered: true, deliveredAt: NOW })].map((frame) => compareLiveText(frame, null)),
    ["", "The comparison is being rendered.", "The comparison is being rendered.", "The comparison was not rendered.", "The comparison is rendered. It comes on the frame's next fetch.", "The comparison was sent to the frame. Choose the method that wins.", "The comparison is on the frame. Choose the method that wins."],
  );
  assert.equal(compareLiveText(paper(), { text: "Print it is.", tone: "ok" }), "Print it is.");
});

test("Rendering section: loading, idle, a render that runs, what waits, a failure with Try again, and the last renders", () => {
  const { queueHtml, queueSummary, recentHtml, typicalMs, seconds, progressText } = renders;
  const view = { name: "living-room", clients: CLIENTS, looks: PRESETS };
  // Before the first answer, and when it could not be had.
  assert.equal(text(queueHtml(null, view)), "Loading…");
  assert.equal(text(queueHtml(null, { ...view, error: "pixdcon did not answer in time" })), "How the renders stand could not be loaded: pixdcon did not answer in time");
  assert.equal(queueSummary(null), "");
  // Idle: said as far as it is known.
  const idle = { ...busyStats(), queue: [], failures: [], recent: [] };
  assert.equal(queueSummary(idle), "All frames · idle");
  assert.equal(text(queueHtml(idle, view)), "Nothing to render. The next picture of every frame is ready.");
  assert.equal(text(queueHtml(idle, { ...view, clients: [paper({ render: { state: "missing" } })] })), "Nothing to render.", "not every next picture is there: not claimed");
  assert.equal(text(queueHtml(idle, { ...view, clients: [paper()] })), "Nothing to render. The next picture of the frame is ready.");
  assert.doesNotMatch(queueHtml(idle, view), /rq-recent|rq-fail|rq-now|rq-list/);
  // Busy: the failure first, then what runs with its bar, then what waits, each with whose it is and what for.
  const stats = busyStats();
  assert.equal(queueSummary(stats), "All frames · 1 rendering · 2 waiting · 1 not rendered");
  const html = queueHtml(stats, view);
  assert.deepEqual([html.indexOf('class="rq-fail"'), html.indexOf('class="rq-now"'), html.indexOf('class="rq-list"')].map((at, i, all) => at > (all[i - 1] ?? -1)), [true, true, true]);
  const fail = html.slice(html.indexOf('<div class="rq-fail"'), html.indexOf('<div class="rq-now"'));
  assert.equal(text(fail), "Not rendered · Taken 14 Aug 2026 · Natural · Balance Render timed out · for Living room frame. pixdcon tries again by itself after a pause; a frame that waits for it keeps its picture. Try again");
  assert.match(fail, new RegExp(`<button class="btn" type="button" data-act="rq-retry" data-name="living-room" data-id="${KEY("4")}">`));
  assert.match(fail, /<img class="rq-th" alt="" loading="lazy" decoding="async" src="\/api\/v2\/frames\/photos\/AAAA-1\.jpg">/);
  const now = html.slice(html.indexOf('<div class="rq-now"'), html.indexOf('<ol class="rq-list"'));
  assert.equal(text(now), "Taken 14 Aug 2026 Living room frame · the picture it gets next Natural 40 % rendered about 12 s left");
  assert.match(now, /<div class="fa-bar" role="progressbar" aria-label="Rendering: Taken 14 Aug 2026" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40"><span class="fa-fill" style="width:40%"><\/span><\/div>/);
  const list = html.slice(html.indexOf('<ol class="rq-list"'));
  assert.deepEqual([...list.matchAll(/<li class="rq-row">.*?<\/li>/g)].map(([row]) => text(row)), ["Taken 3 Aug 2026 Living room frame · next picture, rendered ahead Natural", "Taken 11 Jul 2026 Hallway frame · a sample for the looks Natural · JJN"]);
  // A render pixdcon has no figures for yet: an indeterminate bar, no percent, no time.
  const unknown = queueHtml({ ...stats, queue: [{ ...stats.queue[0], progress: null, etaMs: null }], failures: [] }, view);
  assert.match(unknown, /<div class="fa-bar ind" role="progressbar" aria-label="Rendering: Taken 14 Aug 2026" aria-valuemin="0" aria-valuemax="100"><span class="fa-fill"><\/span><\/div>\s*<div class="fa-phase"><span>Rendering…<\/span><span class="num"><\/span><\/div>/);
  assert.doesNotMatch(unknown, /aria-valuenow|NaN|null|undefined/);
  // What a job is for: a fetch, the page's preview, a comparison with its four methods, a test card.
  const kinds = queueHtml({ ...stats, failures: [], recent: [], queue: [
    { ...stats.queue[1], reason: "fetch" }, { ...stats.queue[1], reason: "preview" },
    { ...stats.queue[1], kind: "comparison", reason: null }, { ...stats.queue[1], kind: "card", guid: "test-card", taken: null, reason: null }, { ...stats.queue[1], taken: null, reason: null },
  ] }, { ...view, clients: [comparing()] });
  assert.deepEqual([...kinds.matchAll(/<li class="rq-row">.*?<\/li>/g)].map(([row]) => text(row)), [
    "Taken 3 Aug 2026 Living room frame · the frame is waiting for it Natural",
    "Taken 3 Aug 2026 Living room frame · for the picture on this page Natural",
    "Comparison card Living room frame · the photo on the frame, four ways Feedback Balance Print JJN",
    "Test card Living room frame · test card Test card",
    "A photo no longer in the album Living room frame Natural",
  ]);
  assert.match(kinds, /<li class="rq-row"><span class="rq-th" aria-hidden="true"><\/span><span class="rq-rt"><span class="rq-n">Test card<\/span>/, "a card has no photo to show");
  // Failures: after three the frame gets the method until now; one recovered after a restart is named as far as it is known; more than four are counted.
  const third = queueHtml({ ...stats, queue: [], failures: [{ ...stats.failures[0], count: 3 }] }, view);
  assert.match(text(third), /Render timed out · 3 times · for Living room frame\. A frame that needs it gets this photo with Jarvis–Judice–Ninke instead\. Try again/);
  // A photo file that could not be read says nothing about the method (PIXD-178): no fallback is promised for it.
  const unread = (/** @type {number} */ count) => text(queueHtml({ ...stats, queue: [], failures: [{ ...stats.failures[0], error: "Photo file could not be read", count, unread: 4 }] }, view));
  assert.match(unread(4), /Photo file could not be read · 4 times · for Living room frame\. pixdcon tries again by itself after a pause; a frame that waits for it keeps its picture\. Try again/);
  assert.match(unread(7), /7 times · for Living room frame\. A frame that needs it gets this photo with Jarvis–Judice–Ninke instead\./);
  assert.match(text(queueHtml({ ...stats, queue: [], failures: [{ id: KEY("9"), guid: "AAAA-9", taken: null, look: null, mixing: null, kind: null, frame: null, error: "Render interrupted", count: 2, at: NOW }] }, view)), /^Not rendered · A photo no longer in the album Render interrupted · 2 times\. pixdcon tries again by itself/);
  const many = queueHtml({ ...stats, queue: [], failures: Array.from({ length: 6 }, (_, i) => ({ ...stats.failures[0], id: KEY(String(i)) })) }, view);
  assert.equal((many.match(/class="rq-fail"/g) ?? []).length, 4);
  assert.match(many, /<p class="rq-more">and 2 more renders not rendered<\/p>/);
  // The last renders are no part of what is written anew with every answer (A7): the queue holds no <details>, so
  // nothing the keyboard can stand on goes when a percent changes. They are the rows of a list that stays (settings.js
  // writes its element once, frames.js fills it): how many, and the newest eight; a failure reads as one.
  assert.doesNotMatch(html, /<details|<summary|rq-recent/);
  const recent = recentHtml(stats, view);
  assert.equal(recent.count, 5);
  assert.deepEqual(recentHtml(null, view), { count: 0, rows: "" });
  assert.deepEqual(recentHtml({ ...stats, recent: [] }, view), { count: 0, rows: "" });
  assert.deepEqual([...recent.rows.matchAll(/<li( class="bad")?>(.*?)<\/li>/g)].map(([, bad, row]) => `${bad ? "!" : ""}${text(row)}`), [
    "!Taken 14 Aug 2026 · Render timed out Natural · Balance 60 s 14:27",
    "Taken 3 Aug 2026 Natural · JJN 2.4 s 14:16",
    "Taken 3 Aug 2026 Natural 14 s 14:13",
    "Taken 11 Jul 2026 Natural 13 s 14:13",
    "Comparison card Comparison 30 s 14:12",
  ]);
  const twenty = recentHtml({ ...stats, recent: Array.from({ length: 20 }, () => stats.recent[1]) }, view);
  assert.deepEqual([twenty.count, (twenty.rows.match(/<li>/g) ?? []).length], [20, 8], "the newest eight; the count is all pixdcon remembers");
  // How long one picture takes per method: the median of the photo renders that went through; none for a method without one.
  const typical = typicalMs(stats.recent);
  assert.deepEqual([...typical].sort(), [["feedback", 13_000], ["jarvis-judice-ninke", 2380]]);
  assert.equal(typical.get("balance"), undefined, "a failure is no figure");
  assert.deepEqual([...typicalMs(undefined)], []);
  assert.deepEqual([seconds(2380), seconds(9999), seconds(14_200), seconds(0)], ["2.4 s", "10.0 s", "14 s", "0.0 s"]);
  assert.deepEqual([text(progressText({ progress: 0.4, etaMs: 11_200 })), text(progressText({ progress: 0.4, etaMs: 11_200 }, true)), progressText({ progress: null, etaMs: null }), text(progressText({ progress: 1.7, etaMs: -5 }))], ["40 % · about 12 s left", "40 % · ~12 s", "", "100 %"]);
});

test("Render cache section: how full, the photos with their renders as chips, the limit's warning, the two deletions that ask in place, and the empty cache", () => {
  const { cacheHtml, renderGroups, CACHE_FEW, CACHE_MANY, CACHE_WARN_SHARE } = renders;
  const view = { name: "living-room", clients: CLIENTS, looks: PRESETS };
  const stats = busyStats();
  const list = cacheList();
  assert.equal(text(cacheHtml(null, null, view)), "Loading…");
  assert.equal(text(cacheHtml(null, null, { ...view, error: "pixdcon answered 500" })), "The render cache could not be loaded: pixdcon answered 500");
  // One figure and a meter, neutral below the share where the limit matters.
  const html = cacheHtml(stats, list, view);
  assert.match(html, /^<div class="rc" data-level="">/);
  assert.match(html, /<p class="rc-fig"><b class="num">58\.6 MB<\/b><span>of 1\.0 GB<\/span><span class="rc-pct num">6 %<\/span><\/p>\s*<div class="rc-meter" role="meter" aria-label="Render cache in use" aria-valuemin="0" aria-valuemax="100" aria-valuenow="6" aria-valuetext="58\.6 MB of 1\.0 GB"><i style="width:5\.7%"><\/i><\/div>/);
  assert.match(html, /<dl class="rc-facts"><div><dt>Renders<\/dt><dd class="num">64<\/dd><\/div><div><dt>Photos<\/dt><dd class="num">24<\/dd><\/div><\/dl>/);
  assert.doesNotMatch(html, /rc-warn/);
  // A photo's renders by name: the one that fits a frame's settings first and marked, equal names counted, a comparison
  // as what it is. A9: the mark says what pixdcon's answer says (`frames`: whose settings give that render for this
  // photo), never that a frame shows the photo: it may never have.
  const row = html.slice(html.indexOf('<li class="rc-row">'), html.indexOf("</li>"));
  assert.equal(text(row), "Taken 14 Aug 2026 fits Living room frame Natural · JJN Natural ×2 Comparison Vivid 4.6 MB");
  assert.match(row, /<span class="rk use" title="Fits the settings of Living room frame: the render it gets of this photo">Natural · JJN<\/span><span class="rk" title="2 renders that differ in tone, crop or caption">Natural ×2<\/span><span class="rk" title="Kept; fits no frame&#39;s settings now">Comparison<\/span>/);
  const shared = cacheHtml(stats, { ...list, photos: [{ ...list.photos[0], renders: [{ ...list.photos[0].renders[0], frames: ["living-room", "hallway"] }] }] }, view);
  assert.match(shared, /title="Fits the settings of Living room frame and Hallway frame: the render they get of this photo"/);
  for (const piece of [html, shared, cacheHtml(stats, list, { ...view, ask: "AAAA-1" }), cacheHtml(stats, list, { ...view, ask: "all" })])
    assert.doesNotMatch(text(piece) + piece, /shows? this render|shown by a frame|a frame shows this/i, "nothing claims a frame shows a render");
  assert.match(row, /<button class="btn fb-sq rc-del" type="button" data-act="rc-ask" data-name="living-room" data-guid="AAAA-1" aria-label="Delete the renders of the photo taken 14 Aug 2026" title="Delete this photo's renders"><span class="fb-i">/);
  assert.deepEqual(renderGroups(list.photos[0].renders, PRESETS).map((/** @type {any} */ group) => `${group.name}×${group.n}${group.frames.length ? "*" : ""}`), ["Natural · JJN×1*", "Natural×2", "Comparison×1", "Vivid×1"]);
  // A test card's renders are a group of their own, without a photo.
  assert.match(html, /<li class="rc-row"><span class="rc-th" aria-hidden="true"><\/span><div class="rc-t"><span class="rc-d">Test card<\/span>.*?aria-label="Delete the renders of the test card"/);
  // The list's line says how much of it is shown; "Show all" when the answer can hold all, else the largest.
  assert.match(html, /<div class="rc-lh"><span>The 2 largest of 24 photos<\/span><span class="rc-key">fits a frame's settings now<\/span><\/div>/);
  assert.match(html, /<button class="btn" type="button" data-act="rc-more" data-name="living-room" aria-expanded="false">Show all 24 photos<\/button><p class="slot"><\/p><button class="btn rc-all" type="button" data-act="rc-all-ask" data-name="living-room">Delete all renders…<\/button>/);
  assert.match(cacheHtml(stats, { ...list, total: 200 }, view), new RegExp(`>Show the ${CACHE_MANY} largest</button>`));
  assert.match(cacheHtml(stats, list, { ...view, many: true }), new RegExp(`aria-expanded="true">Show the ${CACHE_FEW} largest</button>`));
  assert.match(cacheHtml(stats, { ...list, total: 2 }, view), /<div class="rc-lh"><span>Photos, the largest first<\/span>/);
  assert.doesNotMatch(cacheHtml(stats, { ...list, total: 2 }, view), /rc-more/);
  // Near the limit: amber, with what the limit does.
  assert.equal(CACHE_WARN_SHARE, 0.9);
  const full = cacheHtml({ ...stats, bytes: 951 * 1_048_576, entries: 1038 }, list, view);
  assert.match(full, /^<div class="rc" data-level="warn">/);
  assert.match(text(full), /951 MB of 1\.0 GB 93 % Renders 1 038 Photos 24 Nearly full\. At the limit the renders used longest ago are deleted to make room\. A photo without its render is rendered again before it shows\./);
  assert.doesNotMatch(cacheHtml({ ...stats, bytes: Math.floor(0.89 * 1024 ** 3) }, list, view), /rc-warn/);
  // The question before one photo's renders are deleted: in its row, Cancel first; what follows depends on whether a frame shows one.
  const ask = cacheHtml(stats, list, { ...view, ask: "AAAA-1" });
  assert.match(ask, /<li class="rc-row ask"><img class="rc-th"[^>]*><div class="fx-confirm" role="group" aria-label="Delete the renders of the photo taken 14 Aug 2026"><span>Delete the <b>5 renders<\/b> of the photo taken 14 Aug 2026 \(4\.6 MB\)\? A frame keeps the picture it shows; this photo is rendered again when a frame needs it\.<\/span><span class="fx-confirm-b"><button class="btn" type="button" data-act="rc-no" data-name="living-room">Cancel<\/button><button class="btn danger" type="button" data-act="rc-yes" data-name="living-room" data-guid="AAAA-1">.*Delete renders<\/button><\/span><\/div><\/li>/);
  assert.equal((ask.match(/class="rc-row ask"/g) ?? []).length, 1);
  assert.match(text(cacheHtml(stats, list, { ...view, ask: "test-card" })), /Delete the 1 render of the test card \(938 kB\)\? It is rendered again when a frame needs it\. Cancel Delete renders/);
  // … and before all are deleted: in place of the foot.
  const all = cacheHtml(stats, list, { ...view, ask: "all" });
  assert.match(all, /<div class="fx-confirm" role="group" aria-label="Delete all renders"><span>Delete all <b>64 renders<\/b> \(58\.6 MB\)\? The frames keep the picture they show\. Their next pictures are rendered again\.<\/span><span class="fx-confirm-b"><button class="btn" type="button" data-act="rc-no" data-name="living-room">Cancel<\/button><button class="btn danger" type="button" data-act="rc-all-yes" data-name="living-room">.*Delete all renders<\/button><\/span><\/div>\s*<\/div>$/);
  assert.doesNotMatch(all, /rc-foot|rc-all-ask/);
  // While it runs the question stays, its buttons marked (not disabled: the keyboard stays where it is).
  const busy = cacheHtml(stats, list, { ...view, busy: "AAAA-1" });
  assert.match(busy, /data-act="rc-no" data-name="living-room" aria-disabled="true">Cancel<\/button><button class="btn danger" type="button" data-act="rc-yes" data-name="living-room" data-guid="AAAA-1" aria-disabled="true">.*Deleting…<\/button>/);
  assert.match(cacheHtml(stats, list, { ...view, busy: "all" }), /data-act="rc-all-yes" data-name="living-room" aria-disabled="true">.*Deleting…<\/button>/);
  assert.doesNotMatch(busy, /\sdisabled[\s>]/);
  // The outcome is one line; a failure is said in the same place.
  assert.match(cacheHtml(stats, list, { ...view, note: { text: "Deleted 5 renders · 4.6 MB freed", tone: "ok" } }), /<p class="slot">.*<span>Deleted 5 renders · 4\.6 MB freed<\/span><\/p>/);
  assert.match(cacheHtml(stats, list, { ...view, note: { text: "Not deleted: pixdcon answered 500", tone: "bad" } }), /<p class="slot bad">/);
  // Empty: what the cache is for, no list, nothing to delete; the meter draws no bar.
  const empty = cacheHtml({ ...stats, bytes: 0, entries: 0, photos: 0 }, { total: 0, offset: 0, limit: 6, photos: [] }, { ...view, note: { text: "Deleted 64 renders · 58.6 MB freed", tone: "ok" } });
  assert.match(empty, /^<div class="rc" data-level="none">/);
  assert.equal(text(empty), "0 kB of 1.0 GB 0 % Renders 0 Photos 0 No renders. The picture each frame gets next is rendered ahead and kept here, so the frame never waits for it. Deleted 64 renders · 58.6 MB freed");
  assert.doesNotMatch(empty, /rc-list|rc-all-ask|rc-more/);
  // The totals are there before the list: the list's place waits, nothing is claimed empty.
  assert.doesNotMatch(cacheHtml(stats, null, view), /rc-list|rc-empty/);
  // Names from pixdcon are escaped.
  assert.match(cacheHtml(stats, { total: 1, photos: [{ guid: 'x"<y', taken: "2026-01-01", bytes: 1, renders: [{ key: "k", look: "<i>", mixing: "none", kind: "photo", frames: [] }] }] }, view), /data-guid="x&quot;&lt;y"[\s\S]*|&lt;i&gt;/);
});

test("gallery (OpenPaper): a photo's renders in words, what choosing it does, and a look of its own: one queue per photo", async () => {
  const { tileRenders, pickedText } = renders;
  // A photo's line: the render that fits this frame's look first and marked, the rest counted; or that it has none.
  const fits = [{ look: "natural", mixing: "feedback", kind: "photo", fits: false }, { look: "natural", mixing: "jarvis-judice-ninke", kind: "photo", fits: true }, { look: "vivid", mixing: "jarvis-judice-ninke", kind: "photo", fits: false }];
  assert.deepEqual(tileRenders(fits, PRESETS), { html: '<span class="rk use">Natural · JJN</span><span class="rk more" title="Natural, Vivid">+2</span>', label: "rendered for this frame's look" });
  assert.deepEqual(tileRenders([fits[0]], PRESETS), { html: '<span class="rk">Natural</span>', label: "rendered in other looks" });
  assert.deepEqual(tileRenders([], PRESETS), { html: '<span class="rk none">Not rendered yet</span>', label: "not rendered yet" });
  assert.deepEqual(tileRenders(undefined, PRESETS).label, "not rendered yet");
  assert.equal(pickedText(fits, 14_000), "rendered: it comes on the frame's next fetch");
  assert.equal(pickedText([fits[0]], 14_000), "rendered first, about 14 s, then it comes on a fetch");
  assert.equal(pickedText([], undefined), "rendered first, then it comes on a fetch", "no figure without a render to go by");
  // "Look for this photo": with the frame's looks for an OpenPaper frame, not there for another.
  const field = looks.lookFieldHtml(paper(), "gv-look");
  assert.match(field, /^<label class="lk-photo"><span>Look for this photo<\/span><span class="select"><select class="gv-look" data-name="living-room" disabled><option value="">As the frame<\/option>/);
  assert.equal((field.match(/<option /g) ?? []).length, 10);
  assert.equal(looks.lookFieldHtml({ name: "inkplate6", type: "inkplate" }, "gv-look"), "");
  // One PATCH of the photo's route, sent from one place; the answer is the frame's at once.
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const [savePhotoLook, sendPhotoLook] = [functionSource(source, "savePhotoLook"), functionSource(source, "sendPhotoLook")];
  assert.equal((source.match(/sendPhotoLook\(/g) ?? []).length, 3, "its definition, the save, and the comparison's winner: no other place sends a photo's look");
  /** The save, run from the page's source: requests are recorded, and a PATCH may be held or failed. */
  const lookRig = () => {
    /** @type {Array<[string, string, unknown]>} */
    const requests = [];
    /** @type {Array<(fail?: string) => void>} */
    const held = [];
    const state = { hold: false, fail: "" };
    const run = runInNewContext(`${sendPhotoLook}\n${savePhotoLook}\nsavePhotoLook`, {
      call: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
        requests.push([method, path, JSON.parse(JSON.stringify(body))]);
        const failed = state.hold ? await new Promise((release) => held.push((fail = "") => release(fail))) : state.fail;
        if (failed) throw new Error(String(failed));
        return { guid: path.split("/").at(-2), look: body.look };
      },
      say() {}, reason: (/** @type {Error} */ error) => error.message,
    });
    /** @type {any} */
    const own = { frame: paper(), lookNote: null, looks: new Map() };
    return { run: (/** @type {string} */ guid, /** @type {string|null} */ look) => run(own, guid, look), requests, held, state, own, turn: () => new Promise((done) => setImmediate(done)) };
  };
  const one = lookRig();
  assert.equal(await one.run("AAAA-1", "vivid"), "");
  assert.deepEqual(one.requests, [["PATCH", "/api/v2/frames/clients/living-room/photos/AAAA-1/look", { look: "vivid" }]]);
  assert.deepEqual([here(one.own.frame.photoLooks), one.own.looks.size], [{ "AAAA-1": "vivid" }, 0]);
  // Back to the frame's look: null. A failure is answered, and nothing of it is kept as the photo's.
  assert.equal(await one.run("AAAA-1", null), "");
  assert.deepEqual([one.requests.at(-1)?.[2], here(one.own.frame.photoLooks)], [{ look: null }, {}]);
  one.state.fail = "Unknown look";
  assert.equal(await one.run("AAAA-1", "grain"), "Unknown look");
  assert.deepEqual([here(one.own.frame.photoLooks), one.own.looks.size], [{}, 0]);

  // What is wanted is kept per photo: while A's save runs, B's own request goes at once; a second choice for A waits
  // for the first, and goes when that is through.
  const two = lookRig();
  two.state.hold = true;
  const savingA = two.run("AAAA-1", "vivid");
  const savingB = two.run("AAAA-2", "grain");
  await two.turn();
  assert.deepEqual(two.requests.map(([, path, body]) => `${path.split("/").at(-2)} ${JSON.stringify(body)}`), ['AAAA-1 {"look":"vivid"}', 'AAAA-2 {"look":"grain"}']);
  assert.equal(await two.run("AAAA-1", "bw"), null, "it joined the request that runs: that one's outcome is said");
  assert.equal(two.requests.length, 2, "one request at a time per photo");
  two.held[0]();
  await two.turn();
  assert.deepEqual(two.requests.at(-1)?.[2], { look: "bw" });
  two.held[1]();
  two.held[2]();
  assert.deepEqual([await savingA, await savingB, here(two.own.frame.photoLooks), two.own.looks.size], ["", "", { "AAAA-1": "bw", "AAAA-2": "grain" }, 0]);
  // A choice that fails while a newer one for the same photo waits is no error: the newer one counts.
  const three = lookRig();
  three.state.hold = true;
  const first = three.run("AAAA-1", "vivid");
  await three.turn();
  await three.run("AAAA-1", "grain");
  three.held[0]("pixdcon answered 500");
  await three.turn();
  three.held[1]();
  assert.deepEqual([await first, here(three.own.frame.photoLooks)], ["", { "AAAA-1": "grain" }]);
  // The field shows the photo's own state: what was chosen for it while its save runs, else what pixdcon has;
  // another photo's save neither freezes it nor shows in it.
  const shownField = { value: "vivid", disabled: true, options: [{ textContent: "" }] };
  const lookField = runInNewContext(`${functionSource(source, "lookField")}\nlookField`, { lookOf: looks.lookOf });
  /** @type {any} */
  const shownCard = { frame: paper({ photoLooks: { "AAAA-2": "grain" } }), looks: new Map([["AAAA-1", { want: "vivid", dirty: false }]]) };
  lookField(shownCard, shownField, "AAAA-2", true);
  assert.deepEqual([shownField.value, shownField.disabled, shownField.options[0].textContent], ["grain", false, "As the frame: Natural"], "B is picked: B's look, and the field takes a choice although A's save runs");
  shownField.disabled = false;
  lookField(shownCard, shownField, "AAAA-1", false);
  assert.deepEqual([shownField.value, shownField.disabled], ["vivid", false], "A again: what was chosen for it; the field stays as it is while its own save runs");
  shownCard.looks.clear();
  lookField(shownCard, shownField, "AAAA-1", false);
  assert.deepEqual([shownField.value, shownField.disabled], ["", true]);
});

/**
 * A card's samples as frames.js handles them, run from its source: the form's sample slots as looks.js writes them
 * (two pictures, the word; a method's slot in a row with a line for its state), requests recorded, and a clock the
 * test moves.
 *
 * @param {string} source frames.js
 */
function sampleRig(source) {
  class Details {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value?.details === true;
    }
  }
  /** @type {Array<[string, string]>} */
  const requests = [];
  /** `hidden`: the tab is in the background (the page's `document.hidden`); `fail`: a part of the address pixdcon answers 500 to. */
  const world = { answer: /** @type {any} */ ({}), now: NOW, hidden: false, fail: "" };
  const fine = { details: true, open: false };
  const grid = fakeEl();
  const line = fakeEl();
  const cardEl = fakeEl();
  cardEl.setAttribute("data-frame", "living-room");
  /** @type {any[]} */
  const boxes = [];
  const form = { querySelector: (/** @type {string} */ selector) => (selector === "details.ft" ? fine : selector === ".lk-grid" ? grid : selector === ".lk-of" ? line : null), querySelectorAll: () => boxes };
  /** @type {any} */
  const card = { frame: paper(), form, samples: { sig: "", answer: null, asking: false, askedAt: 0, error: "", again: false, pics: new Map() } };
  /** @type {any} */
  const data = { render: { frames: { "living-room": { showing: { guid: "AAAA-1" }, next: null } } } };
  /** A sample's slot. @param {string} name "look:vivid", "dither:feedback" */
  const slot = (name) => {
    const wait = name.startsWith("look:") ? fakeEl() : null;
    const said = fakeEl();
    const row = name.startsWith("dither:") ? fakeEl({ said, querySelector: (/** @type {string} */ selector) => (selector === ".mx-st" ? said : null) }) : null;
    /** @type {any} */
    const box = fakeEl({ wait, row, said, querySelectorAll: () => box.imgs, querySelector: (/** @type {string} */ selector) => (selector === "img" ? box.imgs[0] : selector === ".lk-wait" ? wait : null), closest: (/** @type {string} */ selector) => (selector === ".mx-o" ? row : null) });
    box.imgs = [0, 1].map(() => fakeEl({ closest: (/** @type {string} */ selector) => (selector === "[data-sample]" ? box : selector === "[data-frame]" ? cardEl : null) }));
    box.setAttribute("data-sample", name);
    boxes.push(box);
    return box;
  };
  const names = ["inSight", "sampleWord", "paintSamples", "sampleSig", "samplesDue", "askSamples", "samplePicture", "retryRender"];
  /** @type {string[]} */
  const said = [];
  class FakeDate extends Date {
    static now() {
      return world.now;
    }
  }
  const api = runInNewContext(`const POLL_BUSY_MS = 2000; const SAMPLE_PIC_RETRY_MS = 2000; const SAMPLE_PIC_RETRY_MAX_MS = 60000; const CONSUMER = "page-0123abcd";\n${names.map((name) => functionSource(source, name)).join("\n")}\n({${names.join(",")}})`, {
    data, cards: new Map([["living-room", card]]), root: { isConnected: true }, Date: FakeDate, document: world,
    say: (/** @type {string} */ words, /** @type {string} */ tone) => void said.push(`${tone}: ${words}`), askRenders: async () => {}, refresh: async () => {},
    HTMLElement: class { static [Symbol.hasInstance](/** @type {any} */ v) { return typeof v?.getAttribute === "function"; } }, HTMLDetailsElement: Details,
    setAttr, taken: parts.taken, lookOf: looks.lookOf, sampleSrc: looks.sampleSrc, reason: (/** @type {Error} */ error) => error.message,
    call: async (/** @type {string} */ method, /** @type {string} */ path) => {
      requests.push([method, path]);
      if (world.fail && path.includes(world.fail)) throw new Error("pixdcon answered 500");
      if (method === "POST") return { ok: true };
      if (world.answer instanceof Error) throw world.answer;
      return world.answer;
    },
  });
  const sample = (/** @type {string} */ id, /** @type {string} */ state, /** @type {Record<string, unknown>} */ more = {}) => ({ id: KEY(id), state, progress: state === "ready" ? 1 : null, etaMs: null, error: null, ...more });
  return { api, card, world, data, requests, said, fine, grid, line, slot, sample, boxes };
}

test("page wiring (OpenPaper): samples are asked for while the looks are in sight, shown when their render is ready, and never shown for another setting", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const { api, card, world, data, requests, fine, grid, line, slot, sample } = sampleRig(source);
  const boxes = [slot("look:natural"), slot("look:vivid"), slot("dither:feedback")];
  // Not in sight (another tab, a closed card): nothing is asked.
  grid.offsetParent = null;
  assert.equal(api.samplesDue(card, NOW), false);
  grid.offsetParent = {};
  assert.equal(api.samplesDue({ ...card, frame: { ...card.frame, type: "inkplate" } }, NOW), false);
  // In sight and never asked: asked, for the looks alone while Fine-tune is folded; the page says who it is (A2).
  assert.equal(api.samplesDue(card, NOW), true);
  world.answer = { guid: "AAAA-1", taken: "2026-08-14", turn: 90, looks: { natural: sample("a", "ready"), vivid: sample("b", "rendering", { progress: 0.4 }) } };
  await api.askSamples(card);
  assert.deepEqual(requests, [["GET", "/api/v2/frames/clients/living-room/samples?consumer=page-0123abcd"]]);
  // A sample whose render is ready gets its two pictures, upright by the frame's turn; one on its way says how it stands.
  assert.deepEqual(boxes[0].imgs.map((/** @type {any} */ img) => img.getAttribute("src")), [`/api/v2/frames/renders/${KEY("a")}.webp?turn=90`, `/api/v2/frames/renders/${KEY("a")}.png?turn=90`]);
  assert.deepEqual([boxes[0].getAttribute("data-state"), boxes[0].wait.textContent], ["ready", ""]);
  assert.deepEqual([boxes[1].imgs[0].getAttribute("src"), boxes[1].getAttribute("data-state"), boxes[1].wait.textContent], [null, "rendering", "Rendering… 40 %"]);
  assert.deepEqual([boxes[2].imgs[0].getAttribute("src"), boxes[2].getAttribute("data-state")], [null, "wait"], "the methods were not asked for");
  assert.equal(line.textContent, "Samples: the photo taken 14 Aug 2026.");
  // One is still on its way: asked again with the busy rhythm, not before.
  card.samples.askedAt = NOW;
  assert.deepEqual([api.samplesDue(card, NOW + 1999), api.samplesDue(card, NOW + 2000)], [false, true]);
  // It arrives; the picture that loaded is marked by the page's picture listener (onPicture → samplePicture).
  api.samplePicture(boxes[0].imgs[0], false);
  assert.equal(boxes[0].hasAttribute("data-loaded"), true);
  world.answer = { ...world.answer, looks: { natural: sample("a", "ready"), vivid: sample("b", "ready") } };
  await api.askSamples(card);
  assert.equal(boxes[1].imgs[0].getAttribute("src"), `/api/v2/frames/renders/${KEY("b")}.webp?turn=90`);
  assert.equal(boxes[0].hasAttribute("data-loaded"), true, "the same render: nothing is loaded anew");
  card.samples.askedAt = NOW;
  assert.equal(api.samplesDue(card, NOW + 30_000), false, "all there: nothing more to ask");
  // PIXD-219 round 4 (6): the focus of the frame's photo is found anew. Its renders are made again under the keys
  // they had, in another crop: other pictures. pixdcon says the crop of what the frame has and of what comes, so
  // the samples are asked for again; each names its crop, and the pictures on the page give way to the new ones.
  world.answer = { ...world.answer, looks: { natural: sample("a", "ready", { geometry: "crop-1" }), vivid: sample("b", "ready", { geometry: "crop-1" }) } };
  card.frame = { ...card.frame, handed: handed({ geometry: "crop-1" }), upcoming: coming("same", { geometry: "crop-1" }) };
  assert.equal(api.samplesDue(card, NOW + 30_000), true, "pixdcon says a crop now: asked again");
  await api.askSamples(card);
  assert.deepEqual(boxes[0].imgs.map((/** @type {any} */ img) => img.getAttribute("src")), [`/api/v2/frames/renders/${KEY("a")}.webp?turn=90&g=crop-1`, `/api/v2/frames/renders/${KEY("a")}.png?turn=90&g=crop-1`]);
  api.samplePicture(boxes[0].imgs[0], false);
  assert.equal(boxes[0].hasAttribute("data-loaded"), true);
  card.samples.askedAt = NOW;
  assert.equal(api.samplesDue(card, NOW + 30_000), false);
  card.frame = { ...card.frame, handed: handed({ key: null, geometry: null }), upcoming: coming("anew", { geometry: "crop-2" }) };
  assert.equal(api.samplesDue(card, NOW + 30_000), true, "the same keys in another crop: asked again");
  world.answer = { ...world.answer, looks: { natural: sample("a", "ready", { geometry: "crop-2" }), vivid: sample("b", "ready", { geometry: "crop-2" }) } };
  await api.askSamples(card);
  assert.deepEqual([boxes[0].imgs[0].getAttribute("src"), boxes[0].hasAttribute("data-loaded"), boxes[1].imgs[0].getAttribute("src")], [`/api/v2/frames/renders/${KEY("a")}.webp?turn=90&g=crop-2`, false, `/api/v2/frames/renders/${KEY("b")}.webp?turn=90&g=crop-2`], "the pictures of the crop before are not kept");
  // (Back to the frame as these tests go on with it.)
  world.answer = { ...world.answer, looks: { natural: sample("a", "ready"), vivid: sample("b", "ready") } };
  card.frame = { ...card.frame, handed: handed(), upcoming: coming() };
  await api.askSamples(card);
  card.samples.askedAt = NOW;
  assert.equal(api.samplesDue(card, NOW + 30_000), false);
  // The crop of the photo the frame shows was edited on the page: what the frame was handed and what comes are as
  // they were, today's render of that photo is another.
  data.render.frames["living-room"].showing = { guid: "AAAA-1", previewKey: "edited" };
  assert.equal(api.samplesDue(card, NOW + 30_000), true, "an edited crop: asked again");
  await api.askSamples(card);
  card.samples.askedAt = NOW;
  assert.equal(api.samplesDue(card, NOW + 30_000), false);
  // Fine-tune unfolded: what is asked for changed, and the methods come with it.
  fine.open = true;
  assert.equal(api.samplesDue(card, NOW), true);
  world.answer = { ...world.answer, methods: { feedback: sample("f", "queued") } };
  await api.askSamples(card);
  assert.deepEqual(requests.at(-1), ["GET", "/api/v2/frames/clients/living-room/samples?consumer=page-0123abcd&methods=1"]);
  assert.deepEqual([boxes[2].getAttribute("data-state"), boxes[2].getAttribute("title")], ["queued", "It is rendered when the renderer is free"]);
  // Other settings: the render is another one. Until it is ready no picture of the old setting stays.
  card.frame = { ...card.frame, settingsRev: 8, photoLooks: { "AAAA-1": "bw" } };
  assert.equal(api.samplesDue(card, NOW), true);
  world.answer = { ...world.answer, looks: { natural: sample("z", "missing"), vivid: sample("b", "ready") } };
  await api.askSamples(card);
  assert.deepEqual([boxes[0].imgs[0].getAttribute("src"), boxes[0].hasAttribute("data-loaded"), boxes[0].wait.textContent], [null, false, "Waiting"]);
  assert.equal(line.textContent, "Samples: the photo taken 14 Aug 2026. It has its own look (Black and white); the frame's look applies to the other photos.");
  // A sample that was not rendered says so with pixdcon's reason, in sight (not only for the pointer), and is asked
  // for again only after a while.
  world.answer = { ...world.answer, looks: { natural: sample("z", "failed", { error: "Render timed out" }), vivid: sample("b", "ready") }, methods: { feedback: sample("f", "ready") } };
  await api.askSamples(card);
  assert.deepEqual([boxes[0].wait.textContent, boxes[0].getAttribute("title"), boxes[0].getAttribute("data-state")], ["Not rendered: Render timed out", "pixdcon tries again by itself after a pause", "failed"]);
  card.samples.askedAt = NOW;
  assert.deepEqual([api.samplesDue(card, NOW + 59_000), api.samplesDue(card, NOW + 60_000)], [false, true]);
  // The answer could not be had: for the same settings the last one stays; for other ones nothing is shown as theirs.
  world.answer = new Error("No photos for this frame");
  await api.askSamples(card);
  assert.equal(card.samples.error, "No photos for this frame");
  assert.ok(card.samples.answer, "the same question: the last answer stays on screen");
  card.frame = { ...card.frame, settingsRev: 9 };
  await api.askSamples(card);
  assert.equal(card.samples.answer, null);
  assert.deepEqual([boxes[1].imgs[0].getAttribute("src"), boxes[1].wait.textContent, boxes[1].getAttribute("title"), line.textContent], [null, "No sample", "No photos for this frame", "No samples: No photos for this frame"]);
  // A question that runs is not asked twice; the picture listener hands a sample's picture on.
  card.samples.asking = true;
  assert.equal(api.samplesDue(card, NOW + 600_000), false);
  assert.match(functionSource(source, "onPicture"), /else if \(img\.closest\("\[data-sample\]"\)\) samplePicture\(img, failed\);/);
  assert.match(functionSource(source, "tick"), /if \(data && !document\.hidden && samplesDue\(card, now\)\) void askSamples\(card\);/);
  // Who the page is: made once per page load, and nothing but letters, digits and dashes (what pixdcon takes).
  assert.match(source, /^const CONSUMER = typeof crypto\?\.randomUUID === "function" \? crypto\.randomUUID\(\) : `page-\$\{Date\.now\(\)\.toString\(36\)\}-\$\{Math\.random\(\)\.toString\(36\)\.slice\(2, 10\)\}`;$/m);
  // A rebuilt form keeps the samples' elements (and the two sections), so nothing is loaded anew.
  assert.match(functionSource(source, "buildForm"), /for \(const element of host\.querySelectorAll\("\[data-keep\]"\)\) kept\.set\(element\.getAttribute\("data-keep"\) \?\? "", element\);[\s\S]*?const old = kept\.get\(element\.getAttribute\("data-keep"\) \?\? ""\);\s*if \(old\) element\.replaceWith\(old\);/);
  assert.match(functionSource(source, "buildForm"), /fineOpen: fine instanceof HTMLDetailsElement \? fine\.open : null,/);
});

test("page wiring (OpenPaper, B3): a mixing method's row says how its sample stands while it is not there, as a look's card does", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const { api, card, world, fine, slot, sample } = sampleRig(source);
  fine.open = true;
  const [natural, feedback, balance, print, atkinson] = [slot("look:natural"), slot("dither:feedback"), slot("dither:balance"), slot("dither:print"), slot("dither:atkinson")];
  world.answer = {
    guid: "AAAA-1", taken: "2026-08-14", turn: 0,
    looks: { natural: sample("a", "ready") },
    methods: { feedback: sample("f", "queued"), balance: sample("g", "rendering", { progress: 0.4 }), print: sample("h", "failed", { error: "Not enough memory" }), atkinson: sample("i", "ready") },
  };
  await api.askSamples(card);
  // The words a look's card would carry, under the method's sentence; the row is marked for its colour.
  assert.deepEqual([feedback, balance, print].map((box) => [box.said.textContent, box.row.getAttribute("data-sample-state"), box.getAttribute("data-state")]), [
    ["Queued", "queued", "queued"],
    ["Rendering… 40 %", "rendering", "rendering"],
    ["Not rendered: Not enough memory", "failed", "failed"],
  ]);
  assert.deepEqual([atkinson.said.textContent, atkinson.row.getAttribute("data-sample-state"), atkinson.imgs[0].getAttribute("src")], ["", null, `/api/v2/frames/renders/${KEY("i")}.webp?turn=0`], "a sample that is there says nothing: its pictures do");
  assert.equal(natural.wait.textContent, "");
  // Deferred (the first minutes after a start, or held back after a failure): not rendered yet, said too.
  world.answer = { ...world.answer, methods: { ...world.answer.methods, feedback: sample("f", "missing") } };
  await api.askSamples(card);
  assert.deepEqual([feedback.said.textContent, feedback.row.getAttribute("data-sample-state")], ["Waiting", "missing"]);
  // Once it is there the line is empty again (and takes no room: frames.css).
  world.answer = { ...world.answer, methods: { ...world.answer.methods, print: sample("h", "ready") } };
  await api.askSamples(card);
  assert.deepEqual([print.said.textContent, print.row.getAttribute("data-sample-state")], ["", null]);
  // The row has the line (looks.js), and the stylesheet shows it only when it says something.
  assert.match(settings.formHtml(paper(), "fx1", undefined, { looks: PRESETS, fineOpen: true }), /<span class="mx-d">[^<]+<\/span><span class="mx-st"><\/span><\/span>/);
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.p-frames \.mx-st:empty\{display:none\}/);
  assert.match(css, /\.p-frames \.mx-o:is\(\[data-sample-state="failed"\],\[data-sample-state="nopic"\]\) \.mx-st\{color:var\(--bad\)\}/);
});

test("page wiring (OpenPaper, A8): a sample's small picture that could not be loaded is said as that, asked about at once, and tried again while in sight", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const { api, card, world, requests, grid, slot, sample } = sampleRig(source);
  const natural = slot("look:natural");
  const [view, dots] = natural.imgs;
  const address = `/api/v2/frames/renders/${KEY("a")}.webp?turn=0`;
  world.answer = { guid: "AAAA-1", taken: "2026-08-14", turn: 0, looks: { natural: sample("a", "ready") } };
  await api.askSamples(card);
  api.samplePicture(dots, false);
  assert.equal(api.samplesDue(card, world.now + 86_400_000), false, "all ready: nothing to ask, as before");
  // The view's request fails (a busy renderer, a render that left the cache, the network).
  api.samplePicture(view, true);
  // Nothing broken stays on screen, the card says what is so, and nothing shimmers as if it were on its way.
  assert.deepEqual([view.getAttribute("src"), natural.hasAttribute("data-loaded"), natural.getAttribute("data-state"), natural.wait.textContent, natural.getAttribute("title")], [null, false, "nopic", "Picture not loaded", "Its small picture could not be loaded; it is tried again"]);
  assert.equal(natural.hasAttribute("data-dots"), true, "the other picture of the sample is not taken down with it");
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.lk-sw:is\(\[data-state="wait"\],\[data-state="ready"\],\[data-state="queued"\],\[data-state="rendering"\]\):not\(\[data-loaded\]\)\{animation:fx-shimmer/, "no shimmer for nopic or failed");
  // pixdcon is asked at once whether the render is still there …
  assert.equal(api.samplesDue(card, world.now), true);
  const asked = requests.length;
  await api.askSamples(card);
  assert.equal(requests.length, asked + 1);
  assert.equal(view.getAttribute("src"), null, "still there: the picture waits for its pause, no request in between");
  assert.deepEqual([api.samplesDue(card, world.now + 1999), api.samplesDue(card, world.now + 2000)], [false, true], "2 s after the first failure");
  // … and when the pause is over the picture is asked for again, under an address of its own.
  world.now += 2000;
  await api.askSamples(card);
  assert.equal(view.getAttribute("src"), `${address}&t=1`);
  assert.equal(api.samplesDue(card, world.now + 30_000), false, "one try at a time");
  // It fails again: the pause doubles, up to a minute; it is never given up while the looks are in sight.
  api.samplePicture(view, true);
  await api.askSamples(card);
  assert.deepEqual([api.samplesDue(card, world.now + 3999), api.samplesDue(card, world.now + 4000)], [false, true]);
  for (let fails = 2; fails < 9; fails++) {
    world.now += 120_000;
    await api.askSamples(card);
    assert.equal(view.getAttribute("src"), `${address}&t=${fails}`);
    api.samplePicture(view, true);
  }
  const bad = card.samples.pics.get(address);
  assert.deepEqual([bad.fails, bad.retryAt - world.now], [9, 60_000], "the pause is a minute at most");
  // Out of sight nothing is asked and nothing is tried.
  await api.askSamples(card);
  grid.offsetParent = null;
  assert.equal(api.samplesDue(card, world.now + 600_000), false);
  grid.offsetParent = {};
  // A try goes through: the picture shows, its address stays (nothing is loaded anew), and nothing more is asked.
  world.now += 60_000;
  await api.askSamples(card);
  api.samplePicture(view, false);
  assert.deepEqual([natural.hasAttribute("data-loaded"), natural.getAttribute("data-state"), natural.wait.textContent, view.getAttribute("src")], [true, "ready", "", `${address}&t=9`]);
  await api.askSamples(card);
  assert.deepEqual([view.getAttribute("src"), natural.hasAttribute("data-loaded")], [`${address}&t=9`, true]);
  card.samples.askedAt = world.now;
  assert.equal(api.samplesDue(card, world.now + 86_400_000), false);

  // The render left the cache (the picture's 404): pixdcon's answer says "not rendered yet", the sample says so and
  // is rendered again; the picture that failed is forgotten with the render it was of.
  const vivid = slot("look:vivid");
  world.answer = { ...world.answer, looks: { natural: sample("a", "ready"), vivid: sample("b", "ready") } };
  await api.askSamples(card);
  api.samplePicture(vivid.imgs[0], true);
  world.answer = { ...world.answer, looks: { natural: sample("a", "ready"), vivid: sample("b", "missing") } };
  assert.equal(api.samplesDue(card, world.now), true);
  await api.askSamples(card);
  assert.deepEqual([vivid.getAttribute("data-state"), vivid.wait.textContent, vivid.imgs[0].getAttribute("src")], ["missing", "Waiting", null]);
  assert.equal(card.samples.pics.has(`/api/v2/frames/renders/${KEY("b")}.webp?turn=0`), false);
  card.samples.askedAt = world.now;
  assert.equal(api.samplesDue(card, world.now + 2000), true, "it is on its way again: asked with the busy rhythm");
  // A picture's load that is not a sample's own (no address: the slot was emptied meanwhile) marks nothing.
  const empty = slot("look:bw");
  api.samplePicture(empty.imgs[0], true);
  assert.deepEqual([empty.hasAttribute("data-loaded"), card.samples.pics.size], [false, 1]);
});

test("page wiring (OpenPaper): the comparison's steps, a render tried again and the cache's deletions send the declared requests, once, and say how they went", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  /** @param {Record<string, unknown>} [more] */
  const rig = (more = {}) => {
    /** @type {Array<[string, string, unknown]>} */
    const requests = [];
    /** @type {string[]} */
    const said = [];
    /** @type {any[]} */
    const sent = [];
    const buttons = [fakeEl(), fakeEl()];
    const opener = fakeEl();
    const cancel = fakeEl();
    /** @type {any} */
    const renderState = { stats: { bytes: 64 * 960_630, entries: 64 }, list: cacheList(), listSig: "x", error: "", asking: false, askedAt: 0, many: false, ask: "", askOn: "", pin: null, busy: "", note: null };
    /** What pixdcon holds, as far as these steps go: the frame's method, the compared photo's own look, and whether a
     * comparison is up. What the photo gets is the look's method while it has one (every look here sets JJN). */
    const world = { dither: "jarvis-judice-ninke", own: /** @type {string|null} */ (null), up: true, render: /** @type {any} */ (null) };
    /** @type {any} */
    const card = {
      frame: comparing({ state: "ready", offered: true, current: "jarvis-judice-ninke" }),
      picking: false, removing: false, cpNote: null,
      samples: { sig: "", answer: null, asking: false, askedAt: 0, error: "", again: false, pics: new Map() },
      el: fakeEl({ querySelectorAll: () => buttons, querySelector: () => opener, contains: () => false }),
      form: { querySelector: (/** @type {string} */ selector) => (selector === '[data-act="rc-no"]' ? cancel : opener) },
      saver: { busy: false, note: /** @type {string|null} */ (null), flushNow: async () => {}, resend: async (/** @type {any} */ body) => {
        sent.push(body);
        if (typeof body.settings?.dither === "string") world.dither = body.settings.dither;
      } },
    };
    let fail = /** @type {string} */ ("");
    const seen = { refreshed: 0, asked: 0, painted: 0, samples: 0 };
    const names = ["sendSettings", "sendPhotoLook", "compareAction", "retryRender", "resetLook", "closeCacheAsk", "cacheAction"];
    const api = runInNewContext(`${names.map((name) => functionSource(source, name)).join("\n")}\n({${names.join(",")}})`, {
      renders: renderState, cards: new Map([["living-room", card]]), document: { activeElement: null }, CSS: { escape: (/** @type {string} */ value) => value },
      methodOf: looks.methodOf, lookOf: looks.lookOf, compareCurrent: renders.compareCurrent, plural: parts.plural, bytes: parts.bytes, reason: (/** @type {Error} */ error) => error.message,
      say: (/** @type {string} */ words, /** @type {string} */ tone) => void said.push(`${tone}: ${words}`),
      refresh: async () => void (seen.refreshed += 1),
      askRenders: async () => void (seen.asked += 1),
      paintAllRenders: () => void (seen.painted += 1),
      samplesDue: () => true,
      askSamples: async () => void (seen.samples += 1),
      call: async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body) => {
        requests.push([method, path, body === undefined ? undefined : JSON.parse(JSON.stringify(body))]);
        if (fail && path.includes(fail)) throw new Error("pixdcon answered 500");
        if (method === "PATCH" && path.endsWith("/look")) {
          world.own = body.look;
          return { guid: "AAAA-1", look: body.look };
        }
        if (method === "GET" && path === "/api/v2/frames")
          return { clients: [{ name: "living-room", render: world.render, comparison: world.up ? { guid: "AAAA-1", current: world.own ? "jarvis-judice-ninke" : world.dither } : null }] };
        return method === "DELETE" && path.endsWith("/comparison-card") ? { ok: true, ended: true } : method === "DELETE" ? { deleted: path.endsWith("render-cache") ? 64 : 5 } : { ok: true };
      },
      ...more,
    });
    return { api, card, requests, said, sent, buttons, opener, cancel, seen, world, renders: renderState, failOn: (/** @type {string} */ part) => void (fail = part) };
  };
  const button = (/** @type {Record<string, string>} */ dataset) => fakeEl({ dataset });
  const routes = routesOf();
  const declared = (/** @type {Array<[string, string, unknown]>} */ requests) => requests.every(([method, path]) => routes.some((route) => route.method === method && route.regex.test(path)));

  // The winner: its method goes through the settings' save queue; pixdcon is asked what the photo gets now; only then
  // the comparison ends and the block says what was chosen.
  const use = rig();
  await use.api.compareAction("cp-use", use.card, button({ method: "balance" }));
  assert.deepEqual(here(use.sent), [{ settings: { dither: "balance" } }]);
  assert.deepEqual(use.requests, [["GET", "/api/v2/frames", undefined], ["DELETE", "/api/v2/frames/clients/living-room/comparison-card", undefined]]);
  assert.ok(declared(use.requests));
  assert.deepEqual([use.card.cpNote.text, use.card.cpNote.tone, use.card.picking, use.seen.refreshed], ["Balance it is. The photo returns in it on the frame's next fetch.", "ok", false, 1]);
  assert.deepEqual(use.buttons.map((each) => each.getAttribute("aria-disabled")), [null, null], "marked while it ran, not after");
  assert.equal(use.opener.focused, 1, "the keyboard goes to the button that sends a comparison");
  // Keeping the photo's own method changes no setting.
  const keep = rig();
  await keep.api.compareAction("cp-use", keep.card, button({ method: "jarvis-judice-ninke" }));
  assert.deepEqual([keep.sent, keep.requests.length, keep.card.cpNote.text], [[], 1, "Jarvis–Judice–Ninke it is. The photo returns on the frame's next fetch."]);

  // A5: the compared photo has a look of its own (Vivid, which sets JJN for it whatever the frame's method is). The
  // frame's method alone would leave the photo as it is while the block said "Balance". So the look is taken off the
  // photo, pixdcon confirms what the photo gets, and the block says all of it.
  const vivid = (/** @type {Record<string, unknown>} */ more = {}) => {
    const own = rig();
    own.world.own = "vivid";
    own.card.frame = { ...own.card.frame, photoLooks: { "AAAA-1": "vivid" }, ...more };
    return own;
  };
  const taken = vivid();
  await taken.api.compareAction("cp-use", taken.card, button({ method: "balance" }));
  assert.deepEqual(here(taken.sent), [{ settings: { dither: "balance" } }]);
  assert.deepEqual(taken.requests, [
    ["PATCH", "/api/v2/frames/clients/living-room/photos/AAAA-1/look", { look: null }],
    ["GET", "/api/v2/frames", undefined],
    ["DELETE", "/api/v2/frames/clients/living-room/comparison-card", undefined],
  ]);
  assert.ok(declared(taken.requests));
  assert.deepEqual([taken.card.cpNote.text, taken.card.cpNote.tone, taken.world.own], ["Balance it is. The photo returns in it on the frame's next fetch. Its own look (Vivid) was removed.", "ok", null]);
  // The look could not be taken off: nothing is claimed, the comparison stays up, and the block says what is so.
  const stuck = vivid();
  stuck.failOn("/look");
  await stuck.api.compareAction("cp-use", stuck.card, button({ method: "balance" }));
  assert.deepEqual(stuck.requests.map(([method]) => method), ["PATCH"], "no question, and the comparison is not ended");
  assert.deepEqual([stuck.card.cpNote.text, stuck.card.cpNote.tone, stuck.card.picking], ["Balance is the frame's method now, but this photo keeps its own look (Vivid) and the method that sets: pixdcon answered 500", "bad", false]);
  // pixdcon says the photo gets another method than the one taken (here: its look is still on it, as when another
  // page put it back): that is said, and the comparison stays up.
  const other = rig();
  other.world.own = "vivid";
  await other.api.compareAction("cp-use", other.card, button({ method: "balance" }));
  assert.deepEqual(other.requests, [["GET", "/api/v2/frames", undefined]]);
  assert.deepEqual([other.card.cpNote.text, other.card.cpNote.tone], ["Balance was not taken for this photo: pixdcon renders it with Jarvis–Judice–Ninke.", "bad"]);
  // The frame's method is the winner already and only the photo's look stood before it: no setting is sent, the look goes.
  const already = vivid({ settings: { ...paper().settings, dither: "balance" } });
  already.world.dither = "balance";
  await already.api.compareAction("cp-use", already.card, button({ method: "balance" }));
  assert.deepEqual([already.sent, already.requests.map(([method, path]) => `${method} ${path.split("/").at(-1)}`)], [[], ["PATCH look", "GET frames", "DELETE comparison-card"]]);
  assert.match(already.card.cpNote.text, /^Balance it is\. The photo returns in it/);
  // What the photo gets could not be asked: nothing is claimed and the comparison stays up.
  const mute = rig();
  mute.failOn("/api/v2/frames");
  await mute.api.compareAction("cp-use", mute.card, button({ method: "print" }));
  assert.deepEqual([mute.requests.length, mute.card.cpNote.tone, mute.card.cpNote.text], [1, "bad", "pixdcon answered 500"]);
  // The comparison ended by itself meanwhile (a button at the frame): pixdcon's word for the photo is its next
  // picture's render when that is this photo; when it is not, only what is known is said.
  const gone = rig();
  gone.world.up = false;
  gone.world.render = { guid: "AAAA-1", mixing: "print" };
  await gone.api.compareAction("cp-use", gone.card, button({ method: "print" }));
  assert.equal(gone.card.cpNote.text, "Print it is. The photo returns in it on the frame's next fetch.");
  const unknown = rig();
  unknown.world.up = false;
  unknown.world.render = { guid: "AAAA-7", mixing: "jarvis-judice-ninke" };
  await unknown.api.compareAction("cp-use", unknown.card, button({ method: "print" }));
  assert.deepEqual([unknown.card.cpNote.text, unknown.card.cpNote.tone], ["Print is the frame's method now.", "ok"]);
  // Back to the photos, and Cancel while it renders: the comparison ends, nothing else.
  const back = rig();
  await back.api.compareAction("cp-back", back.card, button({}));
  assert.deepEqual([back.sent, back.requests, back.card.cpNote], [[], [["DELETE", "/api/v2/frames/clients/living-room/comparison-card", undefined]], null]);
  // The method was not saved: the comparison stays up, and the block says why.
  const unsaved = rig();
  unsaved.card.saver.resend = async () => void (unsaved.card.saver.note = "pixdcon did not answer in time");
  await unsaved.api.compareAction("cp-use", unsaved.card, button({ method: "print" }));
  assert.deepEqual([unsaved.requests, unsaved.card.cpNote.text, unsaved.card.cpNote.tone], [[], "Print was not set: pixdcon did not answer in time", "bad"]);
  const saving = rig();
  saving.card.saver.busy = true;
  await saving.api.compareAction("cp-use", saving.card, button({ method: "print" }));
  assert.deepEqual([saving.sent, saving.requests, saving.card.cpNote.text], [[], [], "Print was not set: another change is still being saved"]);
  // Ending it failed: said in the block. One request about the frame's picture at a time; none for a frame being removed.
  const failing = rig();
  failing.failOn("comparison-card");
  await failing.api.compareAction("cp-back", failing.card, button({}));
  assert.deepEqual([failing.card.cpNote.text, failing.card.cpNote.tone, failing.card.picking], ["pixdcon answered 500", "bad", false]);
  for (const state of [{ picking: true }, { removing: true }]) {
    const held = rig();
    Object.assign(held.card, state);
    await held.api.compareAction("cp-use", held.card, button({ method: "print" }));
    assert.deepEqual([held.sent, held.requests], [[], []]);
  }
  const nothing = rig();
  await nothing.api.compareAction("cp-use", nothing.card, button({}));
  assert.deepEqual(nothing.requests, [], "a cell without a method takes nothing");

  // Try again: the render's key; then both answers are asked for anew. Why it did not go through is the page's line.
  const retry = rig();
  await retry.api.retryRender(retry.card, KEY("4"));
  assert.deepEqual(retry.requests, [["POST", `/api/v2/frames/renders/${KEY("4")}/retry`, undefined]]);
  assert.ok(declared(retry.requests));
  assert.deepEqual([retry.seen.asked, retry.seen.refreshed, retry.said, retry.card.picking], [1, 1, [], false]);
  assert.equal(retry.seen.samples, 0, "no sample of this card: its samples are not asked for (PIXD-192 item 4 has its own test)");
  retry.failOn("retry");
  await retry.api.retryRender(retry.card, KEY("4"));
  assert.deepEqual(retry.said, ["bad: Not tried again: pixdcon answered 500"]);
  await retry.api.retryRender(retry.card, "");
  assert.equal(retry.requests.length, 2, "no key, no request");

  // Fine-tune's reset: the look again with the two-tone colour as it is, through the queue.
  const reset = rig();
  reset.card.frame = paper({ settings: { ...paper().settings, look: "vivid", accent: "green" } });
  await reset.api.resetLook(reset.card);
  assert.deepEqual([here(reset.sent), reset.requests, reset.card.picking], [[{ settings: { look: "vivid", accent: "green" } }], [], false]);

  // The cache: a deletion asks first, in place, with the keyboard on Cancel; Cancel takes it back to the button that asked.
  const cache = rig();
  await cache.api.cacheAction("rc-ask", cache.card, button({ guid: "AAAA-1" }));
  assert.deepEqual([cache.renders.ask, cache.renders.askOn, cache.requests, cache.cancel.focused], ["AAAA-1", "living-room", [], 1]);
  await cache.api.cacheAction("rc-no", cache.card, button({}));
  assert.deepEqual([cache.renders.ask, cache.renders.askOn, cache.opener.focused, cache.requests], ["", "", 1, []]);
  assert.equal(cache.api.closeCacheAsk(), false, "nothing open: Escape is someone else's");
  // Only the open question's own button deletes, and once; the outcome is one line with what was freed.
  await cache.api.cacheAction("rc-yes", cache.card, button({ guid: "AAAA-1" }));
  assert.deepEqual(cache.requests, [], "no question open: nothing is deleted");
  await cache.api.cacheAction("rc-ask", cache.card, button({ guid: "AAAA-1" }));
  await cache.api.cacheAction("rc-yes", cache.card, button({ guid: "AAAA-2" }));
  assert.deepEqual(cache.requests, [], "another photo's button: nothing is deleted");
  await cache.api.cacheAction("rc-yes", cache.card, button({ guid: "AAAA-1" }));
  assert.deepEqual(cache.requests, [["DELETE", "/api/v2/frames/photos/AAAA-1/renders", undefined]]);
  assert.ok(declared(cache.requests));
  assert.deepEqual([cache.renders.note.text, cache.renders.note.tone, cache.renders.busy, cache.renders.ask, cache.renders.listSig], ["Deleted 5 renders · 4.6 MB freed", "ok", "", "", ""]);
  assert.deepEqual([cache.seen.asked, cache.seen.refreshed], [1, 1], "the cache and the frames are asked for anew");
  await cache.api.cacheAction("rc-yes", cache.card, button({ guid: "AAAA-1" }));
  assert.equal(cache.requests.length, 1, "the question is used up");
  // All of them.
  await cache.api.cacheAction("rc-all-ask", cache.card, button({}));
  assert.equal(cache.renders.ask, "all");
  assert.equal(cache.api.closeCacheAsk(), true);
  await cache.api.cacheAction("rc-all-yes", cache.card, button({}));
  assert.equal(cache.requests.length, 1);
  await cache.api.cacheAction("rc-all-ask", cache.card, button({}));
  await cache.api.cacheAction("rc-all-yes", cache.card, button({}));
  assert.deepEqual(cache.requests.at(-1), ["DELETE", "/api/v2/frames/render-cache", undefined]);
  assert.equal(cache.renders.note.text, "Deleted 64 renders · 58.6 MB freed");
  // It did not go through: said in the same line.
  cache.failOn("render-cache");
  await cache.api.cacheAction("rc-all-ask", cache.card, button({}));
  await cache.api.cacheAction("rc-all-yes", cache.card, button({}));
  assert.deepEqual([cache.renders.note.text, cache.renders.note.tone, cache.renders.busy], ["Not deleted: pixdcon answered 500", "bad", ""]);
  // While a deletion runs nothing else of the cache is taken; the long list is asked for at once.
  cache.renders.busy = "all";
  await cache.api.cacheAction("rc-more", cache.card, button({}));
  assert.equal(cache.renders.many, false);
  cache.renders.busy = "";
  const asked = cache.seen.asked;
  await cache.api.cacheAction("rc-more", cache.card, button({}));
  assert.deepEqual([cache.renders.many, cache.seen.asked], [true, asked + 1]);

  // The click handler hands each action to its function; Escape takes back the cache's question first.
  const onClick = functionSource(source, "onClick");
  for (const wiring of [
    /else if \(act === "cp-back" \|\| act === "cp-use"\) await compareAction\(act, card, button\);/,
    /else if \(act === "rq-retry"\) await retryRender\(card, button\.dataset\.id \?\? ""\);/,
    /else if \(act === "rq-show"\) showRendering\(card\);/,
    /else if \(act\?\.startsWith\("rc-"\)\) await cacheAction\(act, card, button\);/,
    /else if \(act === "ft-reset"\) await resetLook\(card\);/,
  ])
    assert.match(onClick, wiring);
  assert.match(functionSource(source, "onKeydown"), /key === "Escape" && \(closeCacheAsk\(\) \|\| closeAlbumMenu\(\) \|\| closeOpen\(\)\)/);
  // The renders of all frames are asked for only while a card shows them, with the overview's rhythm; one question at a time.
  const due = functionSource(source, "rendersDue");
  assert.match(due, /if \(renders\.asking \|\| !data\) return false;/);
  assert.match(due, /inSight\(card, '\[data-group="rendering"\]'\)/);
  assert.match(due, /return now - renders\.askedAt >= \(busy \? POLL_BUSY_MS : POLL_MS\);/);
  const ask = functionSource(source, "askRenders");
  assert.match(ask, /const stats = await call\("GET", "\/api\/v2\/frames\/render-cache"\);/);
  // PIXD-192 r2 (2): the answer is held back until the kept row is there for it; the two are shown together.
  assert.match(ask, /if \(sig !== renders\.listSig \|\| !renders\.list\) \{\s*const list = renders\.many\s*\? await call\("GET", `\/api\/v2\/frames\/render-cache\/photos\?limit=\$\{CACHE_MANY\}`\)\s*: await call\("GET", `\/api\/v2\/frames\/render-cache\/photos\?limit=\$\{CACHE_FEW\}`\);\s*const pin = await repin\(list\);\s*renders\.list = list;\s*renders\.pin = pin;\s*renders\.listSig = sig;\s*\}/);
  assert.match(functionSource(source, "tick"), /if \(!document\.hidden && rendersDue\(now\)\) void askRenders\(\);/);
  // The frames are polled faster while a comparison is on its way, like a picture that is being rendered.
  assert.match(functionSource(source, "pollEvery"), /\["rendering","queued"\]\.includes\(c\.comparison\?\.state\)/);
});

test("page wiring (OpenPaper): the card's painter writes the caption, the alert, the comparison, the quarter marks and each method's time", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  /** @type {Record<string, any>} */
  const slots = {};
  const pointer = fakeEl();
  const fill = fakeEl();
  const title = fakeEl();
  const marks = ["feedback", "balance", "print", "jarvis-judice-ninke", "atkinson"].map((method) => {
    const mark = fakeEl({ querySelector: (/** @type {string} */ selector) => (selector === "title" ? title : fill) });
    mark.setAttribute("data-m", method);
    mark.setAttribute("hidden", "");
    return mark;
  });
  const times = ["feedback", "jarvis-judice-ninke", "balance"].map((method) => {
    const ms = fakeEl();
    const row = fakeEl({ ms, querySelector: () => ms });
    row.setAttribute("data-m", method);
    return row;
  });
  const form = { querySelector: (/** @type {string} */ selector) => (selector === ".ft-cp" ? pointer : null), querySelectorAll: (/** @type {string} */ selector) => (selector === ".mx-q" ? marks : selector === ".mx-o" ? times : []) };
  /** @type {string[]} */
  const painted = [];
  /** The cards whose "Look for this photo" was painted (PIXD-193): outside the form, under the caption. @type {string[]} */
  const looked = [];
  /** @type {any} */
  const data = { album: { photos: 24 }, render: { frames: { "living-room": { showing: { guid: "AAAA-1", taken: "2026-08-14" }, next: null } } }, types: { openpaper: { looks: PRESETS } } };
  const paintPaper = runInNewContext(`${functionSource(source, "looksOf")}\n${functionSource(source, "paintPointer")}\n${functionSource(source, "paintPaper")}\npaintPaper`, {
    data, renders: { stats: busyStats() },
    ...renders,
    setAttr, setHtml,
    cq: (/** @type {any} */ _card, /** @type {string} */ selector) => (slots[selector] ??= fakeEl()),
    keepFocus: (/** @type {unknown} */ _scope, /** @type {() => void} */ paint) => paint(),
    paintSamples: () => void painted.push("samples"),
    paintRenders: () => void painted.push("renders"),
    paintLook: (/** @type {any} */ of) => void looked.push(of.frame.name),
    inSight: () => null,
    showRendering: () => void painted.push("show"),
  });
  /** @type {any} */
  const card = { frame: paper(), form, cpNote: null, cpSaid: null, tryNote: null, el: fakeEl() };
  paintPaper(card, NOW);
  assert.equal(".cp-live" in slots, false, "how the card appears is not news");
  assert.equal(text(slots[".dv-cap"].innerHTML), "On the frame now · taken 14 Aug 2026 as the frame · Natural");
  assert.deepEqual(looked, ["living-room"], "and the look field of the photo the caption is about");
  assert.deepEqual([slots[".fc-ralert"].innerHTML, slots[".fc-ralert"].hidden], ["", true]);
  assert.match(slots[".cp"].innerHTML, /data-act="op-comparison" data-name="living-room">Send the comparison</);
  assert.match(text(slots[".cp"].innerHTML), /^Compare on the frame The frame's photo in four quarters/, "the block names the photo a comparison would be of");
  assert.match(pointer.innerHTML, /Compare on the frame<\/button>$/);
  assert.ok(marks.every((mark) => mark.hasAttribute("hidden")), "no comparison: no quarter marks");
  // The time per method comes from the last renders; a method none of them used says nothing.
  assert.deepEqual(times.map((row) => row.ms.textContent), ["~13 s", "~2 s", ""]);
  assert.deepEqual(painted, ["samples", "renders"]);
  // A photo chosen to come is the one pixdcon compares: the block says so, and marks that photo's method.
  data.render.frames["living-room"].next = { guid: "AAAA-2", taken: "2026-08-03", chosen: true };
  card.frame = paper({ pictureActions: [{ kind: "Choose photo", status: "pending" }], photoLooks: { "AAAA-2": "bw" }, upcoming: coming("choice") });
  paintPaper(card, NOW);
  assert.match(text(slots[".cp"].innerHTML), /^Compare on the frame The chosen photo \(taken 3 Aug 2026\) in four quarters/);
  assert.equal(here(renders.compareCurrent(card.frame, PRESETS.bw.dither)), PRESETS.bw.dither);
  data.render.frames["living-room"].next = null;
  card.frame = paper();
  // Why a comparison asked for from Fine-tune did not go through stands beside its button; one asked for under
  // "Try out" is said there alone.
  card.tryNote = { text: "No photo to compare", tone: "bad", until: 0, at: "fine-tune" };
  paintPaper(card, NOW);
  assert.match(pointer.innerHTML, /Compare on the frame<\/button><span class="ft-cp-n">.*<span>No photo to compare<\/span><\/span>$/);
  card.tryNote = { text: "No photo to compare", tone: "bad", until: 0 };
  paintPaper(card, NOW);
  assert.doesNotMatch(pointer.innerHTML, /ft-cp-n/);
  card.tryNote = null;
  paintPaper(card, NOW);
  // A comparison on the frame: the block takes the winner, and each compared method's row shows its quarter.
  card.frame = { ...comparing({ state: "ready", offered: true, deliveredAt: NOW - 1000 }), handed: { ...COMPARISON_ON, confirmedAt: NOW - 1000 } };
  card.cpNote = null;
  paintPaper(card, NOW);
  assert.match(slots[".cp"].innerHTML, /data-act="cp-use"/);
  assert.match(text(slots[".dv-cap"].innerHTML), /^On the frame now · comparison · taken 14 Aug 2026/);
  assert.deepEqual(marks.map((mark) => mark.hasAttribute("hidden")), [false, false, false, false, true]);
  assert.deepEqual([fill.getAttribute("x"), fill.getAttribute("y"), title.textContent], ["7", "7", "The bottom right quarter of the comparison"], "the last one painted: the fourth quarter");
  assert.match(pointer.innerHTML, /Comparison on the frame/);
  // What the screen reader hears: nothing for the state the card appeared with, then each change of the state, once.
  assert.equal(slots[".cp-live"].textContent, "The comparison is on the frame. Choose the method that wins.");
  slots[".cp-live"].textContent = "";
  paintPaper(card, NOW + 2000);
  assert.equal(slots[".cp-live"].textContent, "", "the same state: not said again");
  // A choice's note gives way to a comparison that is up; why a step failed stays in sight.
  card.cpNote = { text: "Feedback it is.", tone: "ok", until: 0 };
  paintPaper(card, NOW);
  assert.doesNotMatch(slots[".cp"].innerHTML, /Feedback it is/);
  card.cpNote = { text: "pixdcon did not answer in time", tone: "bad", until: 0 };
  paintPaper(card, NOW);
  assert.match(slots[".cp"].innerHTML, /pixdcon did not answer in time/);
  assert.equal(slots[".cp-live"].textContent, "pixdcon did not answer in time");
  card.cpNote = null;
  // The next picture was not rendered: the alert shows, with what to do.
  card.frame = paper({ render: { ...paper().render, state: "failed", error: "Render timed out" } });
  paintPaper(card, NOW);
  assert.equal(slots[".fc-ralert"].hidden, false);
  assert.match(slots[".fc-ralert"].innerHTML, /data-act="rq-retry"/);
  // A card without its form yet paints what is outside the form and stops there.
  painted.length = 0;
  looked.length = 0;
  paintPaper({ ...card, form: null }, NOW);
  assert.deepEqual(painted, []);
  assert.deepEqual(looked, ["living-room"], "the look field is outside the form");
  // It runs last in the card's update, for OpenPaper only; the plain caption is the other frames'.
  const update = functionSource(source, "updateCard");
  assert.match(update, /paintStatus\(card\);\s*(?:\/\/[^\n]*\n\s*)*if \(frame\.type === "openpaper"\) paintPaper\(card, now\);\s*\}$/);
  assert.match(update, /if \(frame\.type !== "openpaper"\)\s*setHtml\(\s*cq\(card, "\.dv-cap"\),/);
  // "See Rendering" brings the section into view; from another tab of the Display Admin its Settings tab opens first.
  const show = functionSource(source, "showRendering");
  assert.match(show, /window\.location\.hash = `#\/displays\/\$\{encodeURIComponent\(`~\$\{card\.frame\.name\}`\)\.replace\("%7E", "~"\)\}\/settings`;/);
  assert.match(show, /section\.scrollIntoView\(\{ block: "start", behavior: window\.matchMedia\?\.\("\(prefers-reduced-motion: reduce\)"\)\.matches \? "auto" : "smooth" \}\);/);
});

test("stylesheet and sprite: every class the new parts write has a rule, every icon they use is in the sprite, their markup is well formed", async () => {
  const css = `${await readFile(resolve(webRoot, "frames/frames.css"), "utf8")}\n${await readFile(resolve(webRoot, "app.css"), "utf8")}\n${await readFile(resolve(webRoot, "admin.css"), "utf8")}`;
  const index = await readFile(resolve(webRoot, "index.html"), "utf8");
  const stats = busyStats();
  const list = cacheList();
  const view = { name: "living-room", clients: CLIENTS, looks: PRESETS };
  // A form whose Fine-tune differs from the look (Natural's own method is Feedback since PIXD-193: the classic one).
  const changed = classicPaper();
  const inkplate = { name: "inkplate6", type: "inkplate", capabilities: ["images", "battery"], settings: { sync_at: "03:30" }, state: {}, lastSeenAt: NOW - 1000 };
  /** Everything the new parts can write, in every state. @type {Record<string, string>} */
  const pieces = {
    form: settings.formHtml(changed, "fx1", "Europe/Vienna", { looks: PRESETS }),
    compareIdle: renders.compareHtml(paper(), NOW),
    compareRendering: renders.compareHtml(comparing(), NOW),
    compareFailed: renders.compareHtml(comparing({ state: "failed", error: "x" }), NOW),
    compareWaiting: renders.compareHtml(comparing({ state: "ready" }), NOW),
    compareShown: renders.compareHtml(comparing({ state: "ready", offered: true }), NOW, { note: { text: "x", tone: "ok" } }),
    pointer: renders.comparePointerHtml(paper()) + renders.comparePointerHtml(comparing({ state: "ready" })),
    caption: `<p>${renders.paperCaptionHtml(paper(), { showing: { guid: "a", taken: "2026-08-14", index: 4 }, next: { guid: "b", taken: "2026-08-03", index: 2 } }, { looks: PRESETS, total: 9, now: NOW })}</p>`,
    // "Up next" (PIXD-219): a photo chosen to come, the next one of its order while it is rendered, a pause, a
    // comparison on its way; and its when, as an OpenPaper frame and as the others say it.
    next: [
      renders.paperNext(paper({ photoLooks: { b: "vivid" } }), { showing: { guid: "a", taken: "2026-08-14" }, next: { guid: "b", taken: "2026-08-03", index: 2, previewKey: "k" } }, { looks: PRESETS, total: 9, now: NOW }),
      renders.paperNext(paper({ render: { ...paper().render, guid: "b", state: "rendering", progress: 0.4, etaMs: 9000 } }), { showing: { guid: "a", taken: "2026-08-14" }, next: null }, { looks: PRESETS, total: 9, now: NOW }),
      renders.paperNext(paper({ paused: true, pauseTaken: true }), { showing: { guid: "a", taken: "2026-08-14" }, next: null }, { looks: PRESETS, total: 9, now: NOW }),
      renders.paperNext(comparing(), { showing: { guid: "a", taken: "2026-08-14" } }, { looks: PRESETS, total: 9, now: NOW }),
      parts.frameNext({ ...inkplate, capabilities: ["images"] }, { showing: { guid: "a", nextChangeAt: NOW + 90_000_000 }, next: { guid: "b", previewKey: "k", taken: "2026-08-03", index: 2, handed: true } }, NOW, 9),
    ].map((one) => `<div>${one.html}</div>`).join("") + `<div>${openpaper.openPaperWhenHtml(paper(), NOW)}${openpaper.openPaperWhenHtml(paper({ nextFetchAt: NOW - 1 }), NOW)}${openpaper.openPaperWhenHtml(paper({ nextFetchAt: null }), NOW)}${parts.whenHtml(NOW + 90_000_000, NOW)}</div>`,
    alert: `<p>${renders.renderAlertHtml(paper({ render: { ...paper().render, state: "failed", error: "x" } }), PRESETS)}</p>`,
    status: openpaper.openPaperStatusHtml(paper({ render: { ...paper().render, state: "rendering", progress: 0.4, etaMs: 9000 } }), NOW) + openpaper.nextPictureItem({ state: "failed" }),
    // What waits for the frame and what was sent to it, a line each (PIXD-191).
    changes: `<div>${openpaper.openPaperStatusHtml(paper({ pictureActions: [{ kind: "Next photo", status: "sent", sentAt: NOW }, { kind: "Test card", status: "pending", sentAt: null }] }), NOW)}</div>`,
    recent: `<ul>${renders.recentHtml(stats, view).rows}</ul>`,
    placeholders: ["queued", "missing", "failed", "rendering", "ready"].map((state) => `<div>${parts.deviceEmptyHtml(paper({ render: { ...paper().render, state, error: state === "failed" ? "x" : null } }), { set: true, photos: 3 }, "failed", { showing: { guid: "AAAA-1" } })}</div>`).join(""),
    chips: parts.chipsHtml(paper({ render: { state: "rendering", progress: 0.4 }, testMode: { until: NOW + 9 } }), {}, NOW) + parts.chipsHtml(paper({ render: { state: "failed" } }), {}, NOW),
    queue: renders.queueHtml(stats, view) + renders.queueHtml({ ...stats, queue: [], failures: Array.from({ length: 5 }, () => stats.failures[0]), recent: [] }, view),
    queueIdle: renders.queueHtml({ ...stats, queue: [], failures: [], recent: [] }, view) + renders.queueHtml(null, view) + renders.queueHtml(null, { ...view, error: "x" }),
    cache: renders.cacheHtml({ ...stats, bytes: 951 * 1_048_576 }, list, { ...view, note: { text: "x", tone: "bad" } }),
    cacheAsk: renders.cacheHtml(stats, list, { ...view, ask: "AAAA-1" }) + renders.cacheHtml(stats, list, { ...view, ask: "all" }),
    cacheEmpty: renders.cacheHtml({ ...stats, bytes: 0, entries: 0, photos: 0 }, { total: 0, photos: [] }, view),
    tiles: renders.tileRenders([{ look: "natural", mixing: "feedback", kind: "photo", fits: true }, { look: "vivid", mixing: "none", kind: "photo" }], PRESETS).html + renders.tileRenders([], PRESETS).html,
    // PIXD-193: a paused slideshow's chip and status items (taken, and on its way to an Inkplate), "Look for this
    // photo" under the picture, and the caption of a photo with its own look.
    paused:
      parts.chipsHtml(paper({ paused: true, pauseTaken: true }), {}, NOW) +
      parts.chipsHtml({ ...inkplate, paused: true, pauseTaken: false }, {}, NOW) +
      `<div>${openpaper.openPaperStatusHtml(paper({ paused: true, pauseTaken: true }), NOW)}${parts.statusHtml({ ...inkplate, paused: false, pauseTaken: false })}</div>`,
    lookField: looks.lookFieldHtml(paper(), "fp-look-s"),
    ownLook: `<p>${renders.paperCaptionHtml(paper({ photoLooks: { a: "vivid" } }), { showing: { guid: "a", taken: "2026-08-14" } }, { looks: PRESETS, total: 9, now: NOW })}</p>`,
  };
  const all = Object.values(pieces).join("\n");
  // Classes: each one the markup carries is named by a rule of the page's stylesheets, or is a hook the page's scripts and
  // tests use and no rule needs (said here, one by one).
  // (dv-wait is the drawing's own waiting line, there since PIXD-136: its look is the drawing's, .dv-empty.)
  // (fp-look-s: the same field under the picture, PIXD-193; the page's input handler tells the two apart by it.)
  const hooks = new Set(["fp-look-s", "rg-live", "rq-recent-n", "dv-wait"]);
  const classes = new Set([...all.matchAll(/class="([^"]+)"/g)].flatMap(([, names]) => names.split(/\s+/).filter(Boolean)));
  const missing = [...classes].filter((name) => !new RegExp(`\\.${name.replace(/[-]/g, "\\-")}(?![\\w-])`).test(css) && !hooks.has(name));
  assert.deepEqual(missing, [], "a class without a rule");
  for (const name of ["lk-grid", "lk-sw", "lk-loupe", "lk-wait", "lk-tick", "lk-ink", "ft", "mx-o", "mx-pv", "mx-q", "mx-st", "tag-new", "cp", "cp-c", "cp-s", "cap-act", "fp-next", "rg", "rq-now", "rq-row", "rq-fail", "rq-idle", "rq-recent", "rq-more", "rc", "rc-meter", "rc-row", "rc-foot", "rc-empty", "rc-warn", "rk", "rk", "lk-photo", "fc-ralert"])
    assert.ok(classes.has(name) || ["cp", "fc-ralert"].includes(name), `${name} is written`);
  // (The comparison's block and the render alert are slots of the card's skeleton, frames.js cardHtml.)
  const page = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  assert.match(page, /<p class="fc-alert fc-ralert" role="alert" hidden><\/p>/);
  assert.match(page, /<div class="cp" role="group" aria-label="Compare on the frame"><\/div><p class="vh cp-live" aria-live="polite"><\/p>/);
  assert.match(css, /\.p-frames \.cp\{display:grid;/);
  assert.match(css, /\.p-frames \.fc-ralert\{grid-column:1 \/ -1;margin:0\}/);
  // B2: the status line's row for the next picture keeps its name on one line; what it says goes under the name where
  // the panel (320 px) has no room beside it. Without these the name is a flex item that shrinks and breaks in two.
  assert.match(css, /\.p-frames \.fp-next\{flex-wrap:wrap;row-gap:0\}/);
  assert.match(css, /\.p-frames \.fp-next b\{flex:none;white-space:nowrap;overflow-wrap:normal\}/);
  assert.match(css, /\.p-frames \.fp-next > span:not\(\.chip-m\)\{min-width:0\}/);
  for (const state of ["rendering", "queued", "failed"]) assert.match(openpaper.nextPictureItem({ state, mixing: "balance" }), /^<span class="fp-s fp-change fp-next (?:wait|bad)">.*<b>Next picture<\/b><span>/, state);
  assert.match(openpaper.nextPictureItem({ state: "failed", mixing: "balance", fallback: true }), /^<span class="fp-s fp-change fp-next bad">/);
  // B5: a caption's action stands beside its words, apart by a gap, in the open card and in the closed one.
  assert.match(css, /\.p-frames \.dv-cap > \.cap-act\{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:center;gap:0 10px\}/);
  assert.match(css, /\.p-frames \.fx-card:not\(\[data-open\]\) \.dv-cap > \.cap-act\{justify-content:flex-start\}/);
  // States the scripts set as attributes have their rules too.
  for (const selector of ['.lk-sw[data-loaded] .lk-img', '.lk-sw[data-loaded][data-dots] .lk-loupe', '.mx-pv[data-loaded] .mx-view img', '.rc[data-level="warn"] .rc-meter i', '.rc[data-level="none"] .rc-meter i', ".fs-row.off .fs-c", ".fp-change.bad", ".rk.use::before", ".lk:has(.lk-pick input:checked)", ".mx-o input:checked + .mx-r"])
    assert.ok(css.includes(selector), selector);
  // Wide or narrow, the page holds, by the room its card has (PIXD-219; test/frames/admin.test.js has the whole of
  // it): two columns from 760 px of card, the frame beside its own lines above the rest down to 480 px.
  assert.match(css, /@container fxc \(min-width:760px\)\{\s*\.p-frames \.fx-card\[data-open\] \.fc-body\{grid-template-columns:320px minmax\(0,1fr\)\}/);
  assert.match(css, /@container fxc \(min-width:480px\) and \(max-width:759\.98px\)\{\s*\.p-frames \.fx-card\[data-open\] \.fc-device\{display:grid;grid-template-columns:minmax\(0,200px\) minmax\(0,1fr\);/);
  const own = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.doesNotMatch(own.slice(own.indexOf("PIXD-190; looks.js")), /\border\s*:|!important/, "no flex order and nothing forced in the new rules");
  // Icons: all from the sprite; the one this design adds sits on the same grid, centred.
  const icons = new Set([...all.matchAll(/<use href="#i-([a-z]+)"\/>/g)].map(([, name]) => name));
  for (const name of icons) assert.ok(index.includes(`<symbol id="i-${name}" viewBox="0 0 24 24">`), `icon ${name}`);
  assert.ok(["quarters", "check", "alert", "spinner", "clock", "reload", "trash", "down", "undo"].every((name) => icons.has(name)), [...icons].join());
  assert.match(index, /<symbol id="i-quarters" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="1\.5"\/><path d="M12 4v16M4 12h16"\/><\/symbol>/);
  // Nothing unfinished reaches the page, and every piece parses as HTML.
  assert.doesNotMatch(all, /undefined|NaN|\[object Object\]|>null<|="null"/);
  const prettier = await import("prettier");
  for (const [name, html] of Object.entries(pieces)) await assert.doesNotReject(prettier.format(`<div>${html}</div>`, { parser: "html" }), name);
  // Buttons are buttons: typed, and none is disabled except the two that say so by design (a reset with nothing to reset).
  for (const [tag] of all.matchAll(/<button [^>]*>/g)) assert.match(tag, / type="button"/, tag);
  assert.deepEqual([...all.matchAll(/<button [^>]* disabled>/g)].map(([tag]) => /data-act="([^"]+)"/.exec(tag)?.[1]), []);
  assert.match(settings.formHtml(paper(), "fx1", undefined, { looks: PRESETS }), /data-act="ft-reset" data-name="living-room" disabled>/);
  // Every live region is a status with a text of its own; decorations are hidden from a screen reader.
  for (const [tag] of all.matchAll(/<svg class="i[^>]*>/g)) assert.match(tag, /aria-hidden="true"/);
  assert.equal(esc("<"), "&lt;");
  assert.equal(typeof icon("quarters"), "string");
  assert.equal(typeof setClass, "function");
});

/**
 * Elements as far as a repaint and the keyboard's place need them: a tree whose children leave the document when
 * their parent's content is written anew (as `innerHTML =` does it), and a document that knows which one has the
 * focus. Enough to run the page's own `keepFocus` and `setHtml`, which the other painter tests stand in for.
 */
function miniDom() {
  /** @type {any} */
  const document = { activeElement: null };
  /** @param {string} [selectorName] the selector it answers to @param {Record<string, unknown>} [extra] @returns {any} */
  const element = (selectorName = "", extra = {}) => {
    const attrs = new Map();
    let html = "";
    /** @type {any} */
    const self = {
      selectorName,
      parent: null,
      children: /** @type {any[]} */ ([]),
      dataset: {},
      id: "",
      textContent: "",
      focused: 0,
      isElement: true,
      get isConnected() {
        for (let at = self; at; at = at.parent) if (at.detached) return false;
        return true;
      },
      get innerHTML() {
        return html;
      },
      set innerHTML(value) {
        html = value;
        for (const child of self.children) child.detached = true;
        self.children = [];
      },
      append(/** @type {any} */ child) {
        child.parent = self;
        self.children.push(child);
        return child;
      },
      contains: (/** @type {any} */ other) => {
        for (let at = other; at; at = at.parent) if (at === self) return true;
        return false;
      },
      querySelector: (/** @type {string} */ selector) => {
        /** @type {any[]} */
        const queue = [...self.children];
        while (queue.length) {
          const at = queue.shift();
          if (at.selectorName === selector) return at;
          queue.push(...at.children);
        }
        return null;
      },
      getAttribute: (/** @type {string} */ name) => attrs.get(name) ?? null,
      hasAttribute: (/** @type {string} */ name) => attrs.has(name),
      setAttribute: (/** @type {string} */ name, /** @type {unknown} */ value) => void attrs.set(name, String(value)),
      removeAttribute: (/** @type {string} */ name) => void attrs.delete(name),
      focus() {
        self.focused += 1;
        if (self.isConnected) document.activeElement = self;
      },
      ...extra,
    };
    return self;
  };
  class Html {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value?.isElement === true;
    }
  }
  return { document, element, HTMLElement: Html };
}

test("page wiring (OpenPaper): the two sections are painted from what the page knows of the renders; the cache's question shows on the card that asked; a deletion's outcome is announced once", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const dom = miniDom();
  class Details {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value?.details === true;
    }
  }
  // The Rendering section as settings.js writes it once: the queue's slot, and "Last renders" beside it.
  const rendering = dom.element('[data-group="rendering"]');
  const queueSum = rendering.append(dom.element(".rg-sum"));
  const queueSlot = rendering.append(dom.element(".rq"));
  const recent = rendering.append(dom.element("details.rq-recent", { details: true, open: false }));
  recent.setAttribute("hidden", "");
  const summary = recent.append(dom.element("summary"));
  const count = summary.append(dom.element(".rq-recent-n"));
  const rows = recent.append(dom.element("ul"));
  const cache = dom.element('[data-group="cache"]');
  const cacheSum = cache.append(dom.element(".rg-sum"));
  const cacheSlot = cache.append(dom.element(".rc-slot"));
  const live = cache.append(dom.element(".rg-live"));
  const form = dom.element("form");
  form.append(rendering);
  form.append(cache);
  /** @type {any} */
  const state = { stats: null, list: null, error: "", ask: "", askOn: "", many: false, busy: "", note: null };
  const data = { clients: CLIENTS, types: { openpaper: { looks: PRESETS } } };
  // The page's own keepFocus and setHtml: no stand-in (A7).
  const paintRenders = runInNewContext(`${functionSource(source, "keepFocus")}\n${functionSource(source, "looksOf")}\n${functionSource(source, "paintRenders")}\npaintRenders`, {
    data, renders: state, HTMLDetailsElement: Details, HTMLElement: dom.HTMLElement, document: dom.document, CSS: { escape: (/** @type {string} */ value) => value }, setHtml, setAttr,
    queueHtml: renders.queueHtml, queueSummary: renders.queueSummary, recentHtml: renders.recentHtml, cacheHtml: renders.cacheHtml,
  });
  const card = { frame: paper(), form };
  // Before the first answer both sections say so; nothing is announced, and "Last renders" is out of sight.
  paintRenders(card);
  assert.deepEqual([text(queueSlot.innerHTML), text(cacheSlot.innerHTML), queueSum.textContent, cacheSum.textContent, live.textContent, recent.hasAttribute("hidden")], ["Loading…", "Loading…", "", "Shared by all frames", "", true]);
  // With the answers: the summary in the section's line, the queue and the cache in their slots, for this card's frame.
  state.stats = busyStats();
  state.list = cacheList();
  paintRenders(card);
  assert.equal(queueSum.textContent, "All frames · 1 rendering · 2 waiting · 1 not rendered");
  assert.match(queueSlot.innerHTML, /data-act="rq-retry" data-name="living-room"/);
  assert.match(cacheSlot.innerHTML, /data-act="rc-ask" data-name="living-room" data-guid="AAAA-1"/);
  // "Last renders": its rows and its count, in the element that was there; it comes into sight with the first one.
  assert.deepEqual([recent.hasAttribute("hidden"), count.textContent, (rows.innerHTML.match(/<li/g) ?? []).length], [false, "5", 5]);
  assert.doesNotMatch(queueSlot.innerHTML, /<details|<summary/);

  // A7: the keyboard is on "Last renders" while a render runs. Every answer writes the queue anew (the percent
  // moved); the summary is no part of that, so it stays in the document, keeps the focus without being given it
  // again, and the list stays folded or unfolded as it was left.
  summary.focus();
  recent.open = true;
  const focusedBefore = summary.focused;
  const running = queueSlot.innerHTML;
  for (const progress of [0.6, 0.8]) {
    state.stats = { ...busyStats(), queue: busyStats().queue.map((/** @type {any} */ job, /** @type {number} */ i) => (i === 0 ? { ...job, progress, etaMs: 4000 } : job)) };
    paintRenders(card);
  }
  assert.notEqual(queueSlot.innerHTML, running, "the queue was written anew");
  assert.match(queueSlot.innerHTML, /80 %<\/span> rendered/);
  assert.deepEqual([dom.document.activeElement === summary, summary.isConnected, summary.focused - focusedBefore, recent.open, rows.isConnected], [true, true, 0, true, true]);
  // … also when a render went through meanwhile and the list got a new row: its rows change, its summary does not.
  const done = busyStats();
  state.stats = { ...done, queue: [], recent: [{ ...done.recent[1], id: KEY("9"), at: NOW }, ...done.recent] };
  paintRenders(card);
  assert.deepEqual([count.textContent, (rows.innerHTML.match(/<li/g) ?? []).length, dom.document.activeElement === summary, summary.isConnected, recent.open], ["6", 6, true, true, true]);
  // (What this guards against, in the same stand-ins: an element inside the queue's slot does leave the document when
  // the slot is written anew. Round 1 had the summary there, with nothing keepFocus could find it by again.)
  const inside = queueSlot.append(dom.element("summary"));
  inside.focus();
  state.stats = busyStats();
  paintRenders(card);
  assert.deepEqual([inside.isConnected, dom.document.activeElement === inside], [false, true], "gone from the page, the focus with it");
  summary.focus();
  // No renders remembered any more (a restart): the list goes out of sight, empty.
  state.stats = { ...busyStats(), recent: [] };
  paintRenders(card);
  assert.deepEqual([recent.hasAttribute("hidden"), rows.innerHTML], [true, ""]);
  state.stats = busyStats();
  paintRenders(card);
  // The question before a deletion shows on the card that asked, not on another frame's.
  state.ask = "AAAA-1";
  state.askOn = "hallway";
  paintRenders(card);
  assert.doesNotMatch(cacheSlot.innerHTML, /rc-row ask/);
  state.askOn = "living-room";
  paintRenders(card);
  assert.match(cacheSlot.innerHTML, /<li class="rc-row ask">/);
  // How the deletion went: in the foot's line, and once in the section's live line (an element that stays).
  state.ask = "";
  state.note = { text: "Deleted 5 renders · 4.6 MB freed", tone: "ok", until: 0 };
  paintRenders(card);
  assert.match(cacheSlot.innerHTML, /<span>Deleted 5 renders · 4\.6 MB freed<\/span>/);
  assert.equal(live.textContent, "Deleted 5 renders · 4.6 MB freed");
  state.note = null;
  paintRenders(card);
  assert.equal(live.textContent, "");
  // The answer could not be had before a first one: said in both sections.
  state.stats = null;
  state.error = "pixdcon did not answer in time";
  paintRenders(card);
  assert.match(text(queueSlot.innerHTML), /^How the renders stand could not be loaded: pixdcon did not answer in time$/);
  assert.match(text(cacheSlot.innerHTML), /^The render cache could not be loaded: pixdcon did not answer in time$/);
  // A card without its form has nothing to paint.
  assert.doesNotThrow(() => paintRenders({ frame: paper(), form: null }));
  // The section's element is carried over when the form is built anew (data-keep), "Last renders" with it.
  assert.match(settings.formHtml(paper(), "fx1", undefined, { looks: PRESETS }), /data-group="rendering" data-keep="rendering"[^>]*>.*?<div class="rq"><\/div><details class="rq-recent" hidden><summary id="fx1-rq-recent">/);
});

test("frame drawing (OpenPaper, B7): the drawing is the picture the frame has, as pixdcon handed it; how the next picture's render stands is said beside \"Up next\", never in the drawing", async () => {
  const { deviceEmptyHtml } = parts;
  const album = { set: true, photos: 24 };
  const showing = { showing: { guid: "AAAA-1" }, next: null };
  const drawn = (/** @type {Record<string, unknown>} */ render, /** @type {string} */ state = "failed", /** @type {any} */ rendering = showing, /** @type {Record<string, unknown>} */ more = {}) =>
    text(deviceEmptyHtml(paper({ render: { ...paper().render, ...render }, ...more }), album, state, rendering));
  // What the frame has is a render that exists: nothing here is ever "rendering", "queued" or "not rendered".
  for (const state of ["failed", "queued", "missing", "rendering", "ready"]) {
    assert.equal(drawn({ state, error: "Not enough memory", progress: 0.4 }), "No preview This picture could not be loaded. Trying again shortly.", state);
    assert.equal(drawn({ state, error: "Not enough memory", progress: 0.4 }, "loading"), "Loading the picture…", state);
    assert.equal(drawn({ state }, "ready"), "", state);
  }
  // … whichever picture pixdcon renders: the frame's photo anew, the next one, a card that is on its way.
  assert.equal(drawn({ state: "queued", guid: "AAAA-2" }, "failed", { showing: { guid: "AAAA-1" }, next: { guid: "AAAA-2" } }), "No preview This picture could not be loaded. Trying again shortly.");
  assert.equal(drawn({ state: "missing", guid: "AAAA-3" }, "failed", showing, { testCard: true, comparison: { guid: "AAAA-3" } }), "No preview This picture could not be loaded. Trying again shortly.");
  assert.equal(drawn({ state: "failed", error: "Render timed out", guid: "test-card" }, "loading", showing, { testCard: true, comparison: null }), "Loading the picture…");
  // How that render stands is the next picture's matter, said where that picture is (frame status, frame caption
  // and up next above): the same words for a chosen photo as for the one that follows by itself.
  const next = renders.paperNext(paper({ render: { ...paper().render, id: KEY("b"), guid: "AAAA-2", state: "failed", error: "Not enough memory" }, upcoming: coming("step", { key: KEY("b") }) }), showing, { looks: PRESETS, now: NOW });
  assert.equal(text(next.html), "The next photo by date Next picture not rendered · the frame keeps its picture");
  // A frame that has no picture yet (before its first fetch) says so; what it gets then is beside it, "Up next".
  assert.equal(drawn({ state: "ready", guid: "AAAA-2" }, "empty", { showing: null, next: { guid: "AAAA-2" } }, { handed: null }), "Nothing on it yet The frame gets its first picture at its first fetch.");
  assert.equal(text(deviceEmptyHtml(paper({ handed: null }), { set: false }, "empty", { showing: null, next: null })), "No album yet Set the album link on the Photos page and this frame gets its pictures.");
  assert.equal(text(deviceEmptyHtml(paper({ handed: null }), { set: true, photos: 0, syncing: true, progress: { done: 3, total: 24 } }, "empty", { showing: null, next: null })), "First pictures on their way 3 of 24 photos downloaded.");
  assert.equal(text(deviceEmptyHtml(paper({ handed: null }), { set: true, photos: 0 }, "empty", { showing: null, next: null })), "No pictures yet The album has no photos so far.");
  // The other frames' drawings say what they said.
  const ink = { name: "inkplate6", type: "inkplate", capabilities: ["images"], render: { guid: "AAAA-1", state: "failed" } };
  assert.equal(text(deviceEmptyHtml(ink, album, "failed", showing)), "Preview not ready pixdcon is still rendering this picture. Trying again shortly.");
  assert.equal(text(deviceEmptyHtml(ink, album, "loading", showing)), "Rendering the preview…");
  // The page hands the drawing what it knows, and asks for the small picture of what comes again once its render is there.
  const page = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const paint = functionSource(page, "paintDevice");
  assert.match(paint, /setHtml\(cq\(card, "\.dv-empty"\), deviceEmptyHtml\(frame, data\.album, card\.imgState, data\.render\?\.frames\?\.\[frame\.name\]\)\);/);
  assert.match(functionSource(page, "paintNext"), /const renderNow = paper \? String\(comingRender\(frame\)\?\.state \?\? ""\) : "";\s*if \(renderNow === "ready" && card\.imgRender !== "ready" && state\.state === "failed"\) state\.retryAt = 0;/, "the render of what comes, not any render job");
  assert.match(functionSource(page, "pictureOf"), /if \(frame\.type === "openpaper"\) return openPaperPreview\(frame\);/);
});

/**
 * A document that reads the page's own markup (PIXD-192): what is written to an element's `innerHTML` becomes its
 * elements, with their attributes; they are found by the selectors the page's form code uses (a tag, classes, an
 * id and attributes, in one compound); what is written over leaves the document, and the focus goes with it, as
 * in a browser; an element put back (`replaceWith`) is in the document again, without the focus.
 */
function parsedDom() {
  /** @type {{activeElement: any}} */
  const document = { activeElement: null };
  const VOID = new Set(["input", "img", "br", "hr", "use", "rect", "path", "circle", "line", "polyline", "polygon", "ellipse"]);
  /** @param {any} element */
  const blurWithin = (element) => {
    if (document.activeElement && element.contains(document.activeElement)) document.activeElement = null;
  };
  /** @param {string} selector one compound: tag, .class, #id, [attr], [attr="value"] */
  const matcher = (selector) => {
    const parts = [...selector.matchAll(/^[a-zA-Z][\w-]*|\.[\w-]+|#[\w-]+|\[[\w-]+(?:="[^"]*")?\]/g)].map(([part]) => part);
    assert.equal(parts.join(""), selector, `a selector this document reads: ${selector}`);
    return (/** @type {any} */ el) =>
      parts.every((part) => {
        if (part.startsWith(".")) return (el.getAttribute("class") ?? "").split(/\s+/).includes(part.slice(1));
        if (part.startsWith("#")) return el.getAttribute("id") === part.slice(1);
        if (part.startsWith("[")) {
          const [, name, value] = /** @type {RegExpExecArray} */ (/^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part));
          return value === undefined ? el.hasAttribute(name) : el.getAttribute(name) === value;
        }
        return el.tagName === part;
      });
  };
  /** @param {string} tagName @param {Map<string, string>} [attrs] @returns {any} */
  const element = (tagName, attrs = new Map()) => {
    /** @type {any} */
    const self = {
      tagName,
      isElement: true,
      parent: null,
      root: false,
      children: /** @type {any[]} */ ([]),
      focused: 0,
      get id() {
        return attrs.get("id") ?? "";
      },
      get dataset() {
        return Object.fromEntries([...attrs].filter(([name]) => name.startsWith("data-")).map(([name, value]) => [name.slice(5), value]));
      },
      get open() {
        return attrs.has("open");
      },
      set open(value) {
        if (value) attrs.set("open", "");
        else attrs.delete("open");
      },
      get isConnected() {
        for (let at = self; at; at = at.parent) if (at.root) return true;
        return false;
      },
      getAttribute: (/** @type {string} */ name) => attrs.get(name) ?? null,
      hasAttribute: (/** @type {string} */ name) => attrs.has(name),
      setAttribute: (/** @type {string} */ name, /** @type {unknown} */ value) => void attrs.set(name, String(value)),
      removeAttribute: (/** @type {string} */ name) => void attrs.delete(name),
      contains: (/** @type {any} */ other) => {
        for (let at = other; at; at = at.parent) if (at === self) return true;
        return false;
      },
      querySelectorAll: (/** @type {string} */ selector) => {
        const matches = matcher(selector);
        /** @type {any[]} */
        const found = [];
        const walk = (/** @type {any} */ at) => {
          for (const child of at.children) {
            if (matches(child)) found.push(child);
            walk(child);
          }
        };
        walk(self);
        return found;
      },
      querySelector: (/** @type {string} */ selector) => self.querySelectorAll(selector)[0] ?? null,
      set innerHTML(/** @type {string} */ html) {
        blurWithin(self);
        for (const child of self.children) child.parent = null;
        self.children = [];
        /** @type {any[]} */
        const open = [self];
        for (const [, closing, tag, rest] of String(html).matchAll(/<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*\/?>|[^<]+/g)) {
          if (closing) {
            assert.equal(open.at(-1).tagName, closing, "well-formed markup");
            open.pop();
          } else if (tag) {
            const child = element(tag, new Map([...rest.matchAll(/([^\s=>/]+)(?:="([^"]*)")?/g)].map(([, name, value]) => [name, value ?? ""])));
            child.parent = open.at(-1);
            open.at(-1).children.push(child);
            if (!VOID.has(tag)) open.push(child);
          }
        }
        assert.equal(open.length, 1, "every element was closed");
      },
      replaceWith(/** @type {any} */ other) {
        const at = self.parent.children.indexOf(self);
        blurWithin(self);
        other.parent = self.parent;
        self.parent.children[at] = other;
        self.parent = null;
      },
      focus() {
        self.focused += 1;
        if (self.isConnected) document.activeElement = self;
      },
    };
    return self;
  };
  class Html {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value?.isElement === true;
    }
  }
  class Details {
    /** @param {any} value */
    static [Symbol.hasInstance](value) {
      return value?.isElement === true && value.tagName === "details";
    }
  }
  return { document, element, HTMLElement: Html, HTMLDetailsElement: Details };
}

test("PIXD-192 (2): a full rebuild of the settings form keeps the keyboard on \"Fine-tune\" and on \"Last renders\"", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const dom = parsedDom();
  const body = dom.element("body");
  body.root = true;
  body.innerHTML = '<div class="fc" data-frame="living-room"><div class="fc-settings"></div></div>';
  /** @type {any} */
  const card = { frame: paper(), uid: "fx1", el: body.querySelector(".fc"), form: null, sig: "", saver: { rebased: 0, rebase() { this.rebased += 1; } } };
  const data = { zone: "Europe/Vienna", types: { openpaper: { looks: PRESETS } } };
  // The page's own form builder, focus keeper and markup; nothing stands in for them.
  const buildForm = runInNewContext(`${functionSource(source, "cq")}\n${functionSource(source, "keepFocus")}\n${functionSource(source, "buildForm")}\nbuildForm`, {
    data, document: dom.document, HTMLElement: dom.HTMLElement, HTMLDetailsElement: dom.HTMLDetailsElement, CSS: { escape: (/** @type {string} */ value) => value },
    formHtml: settings.formHtml, readForm: () => ({}), sigOf: (/** @type {any} */ frame) => JSON.stringify(frame.settings),
  });
  const host = card.el.querySelector(".fc-settings");
  buildForm(card);
  assert.equal(card.form, host.querySelector("form"));
  // Both summaries have a name of their own, one per card: what the keyboard stands on can be found again.
  const fineSummary = host.querySelector("#fx1-ft-sum");
  const recentSummary = host.querySelector("#fx1-rq-recent");
  assert.deepEqual([fineSummary?.tagName, fineSummary?.parent.getAttribute("class"), recentSummary?.tagName, recentSummary?.parent.getAttribute("class")], ["summary", "ft", "summary", "rq-recent"]);
  assert.equal(host.querySelectorAll("summary").filter((/** @type {any} */ summary) => !summary.id && !summary.dataset.act).length, 0, "no summary of the form without a name");

  // A setting was changed and its save is on its way; the keyboard moves on to "Fine-tune" (unfolded by the person).
  // The answer arrives: the frame's settings differ, and the whole form is built anew.
  fineSummary.parent.open = true;
  fineSummary.focus();
  card.frame = paper({ settings: { ...paper().settings, contrast: 1.2 }, settingsRev: 8 });
  buildForm(card);
  const fineAfter = host.querySelector("#fx1-ft-sum");
  assert.deepEqual([fineSummary.isConnected, fineAfter !== fineSummary, fineAfter.isConnected], [false, true, true], "Fine-tune is written anew with the form");
  assert.equal(dom.document.activeElement, fineAfter, "the keyboard is on the new \"Fine-tune\"");
  assert.deepEqual([fineAfter.parent.open, fineAfter.parent.querySelector(".ft-sum").getAttribute("class")], [true, "ft-sum chg"], "unfolded as it was left, and it says the change");

  // The same with the keyboard on "Last renders" (unfolded). Its section is carried over into the new form: the same
  // element, taken out of the page and put back, which took its focus. It has the focus again, and stays unfolded.
  const recent = recentSummary.parent;
  recent.removeAttribute("hidden");
  recent.open = true;
  recentSummary.focus();
  const before = recentSummary.focused;
  card.frame = paper({ settings: { ...paper().settings, contrast: 1.3 }, settingsRev: 9 });
  buildForm(card);
  assert.equal(host.querySelector("#fx1-rq-recent"), recentSummary, "the same element: nothing in it is loaded or written anew");
  assert.deepEqual([recentSummary.isConnected, dom.document.activeElement === recentSummary, recentSummary.focused - before, recent.open], [true, true, 1, true]);
  // An element that was carried over needs no name to be given the focus back: it is there. (A summary without an
  // id, as both were, lost the keyboard here: keepFocus stopped where it had nothing to search by.)
  recentSummary.removeAttribute("id");
  card.frame = paper({ settings: { ...paper().settings, contrast: 1.4 }, settingsRev: 10 });
  buildForm(card);
  assert.deepEqual([recentSummary.isConnected, dom.document.activeElement === recentSummary], [true, true], "moved, nameless, focused again");
  // And the other way: what was written anew and has no successor loses the focus quietly; nothing else is given it.
  const lost = host.querySelector(".ft-b");
  lost.focus();
  card.frame = paper({ settings: { ...paper().settings, contrast: 1.5 }, settingsRev: 11 });
  buildForm(card);
  assert.equal(dom.document.activeElement, null);
  assert.equal(card.saver.rebased, 5);
});

test("PIXD-192 (3): an open question to delete one photo's renders stays when the cache's ranking moves that photo off the list", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const render = (/** @type {string} */ key, /** @type {number} */ size) => ({ key, look: "natural", mixing: "feedback", kind: "photo", bytes: size, at: NOW, frames: [] });
  /** The cache as pixdcon has it: photos with their renders. The list's answer is its six largest. @type {Array<{guid: string, taken: string, renders: any[]}>} */
  let cache = [9, 8, 7, 6, 5, 4, 3, 2].map((n) => ({ guid: `P-${n}`, taken: `2026-08-0${n}`, renders: [render(`a${n}`, n * 100_000), render(`b${n}`, n * 100_000)] }));
  const sized = () => cache.map((photo) => ({ ...photo, bytes: photo.renders.reduce((sum, row) => sum + row.bytes, 0) })).sort((a, b) => b.bytes - a.bytes);
  /** @type {Array<[string, string]>} */
  const requests = [];
  /** @type {{fail: string, hold: PromiseWithResolvers<void>|null}} */
  const world = { fail: "", hold: null };
  /** @type {any} */
  const state = { stats: null, list: null, listSig: "", error: "", asking: false, askedAt: 0, many: false, ask: "", askOn: "", pin: null, busy: "", note: null };
  const cancel = fakeEl();
  const opener = fakeEl();
  /** @type {any} */
  const card = { frame: paper(), form: { querySelector: (/** @type {string} */ selector) => (selector === '[data-act="rc-no"]' ? cancel : opener) } };
  const names = ["askRenders", "askedPhoto", "repin", "closeCacheAsk", "cacheAction"];
  const api = runInNewContext(`const CACHE_FEW = ${renders.CACHE_FEW}; const CACHE_MANY = ${renders.CACHE_MANY};\n${names.map((name) => functionSource(source, name)).join("\n")}\n({${names.join(",")}})`, {
    renders: state, data: { clients: CLIENTS }, cards: new Map([["living-room", card]]), CSS: { escape: (/** @type {string} */ value) => value },
    plural: parts.plural, bytes: parts.bytes, reason: (/** @type {Error} */ error) => error.message, paintAllRenders: () => {}, refresh: async () => {},
    call: async (/** @type {string} */ method, /** @type {string} */ path) => {
      requests.push([method, path]);
      if (world.fail && path.includes(world.fail)) throw new Error("pixdcon answered 500");
      const all = sized();
      if (path === "/api/v2/frames/render-cache") return { bytes: all.reduce((sum, photo) => sum + photo.bytes, 0), limitBytes: 1024 ** 3, entries: cache.reduce((sum, photo) => sum + photo.renders.length, 0), photos: cache.length };
      if (path.startsWith("/api/v2/frames/render-cache/photos")) {
        if (world.hold) await world.hold.promise;
        return { total: all.length, offset: 0, limit: 6, photos: all.slice(0, Number(/limit=(\d+)/.exec(path)?.[1])) };
      }
      const guid = decodeURIComponent(/\/photos\/([^/]+)\/renders$/.exec(path)?.[1] ?? "");
      if (method === "DELETE") {
        const gone = cache.find((photo) => photo.guid === guid)?.renders.length ?? 0;
        cache = cache.filter((photo) => photo.guid !== guid);
        return { deleted: gone };
      }
      return cache.find((photo) => photo.guid === guid)?.renders ?? [];
    },
  });
  /** The section as the card shows it now (frames.js paintRenders hands these on). */
  const html = () => renders.cacheHtml(state.stats, state.list, { name: "living-room", clients: CLIENTS, looks: PRESETS, ask: state.askOn === "living-room" ? state.ask : "", many: state.many, busy: state.busy, note: state.note, pin: state.pin });
  const rows = () => [...html().matchAll(/<li class="rc-row( ask)?">.*?<\/li>/gs)].map(([row, ask]) => `${/data-guid="([^"]+)"/.exec(row)?.[1]}${ask ? "?" : ""}`);
  const question = () => /<li class="rc-row ask">.*?<\/li>/s.exec(html())?.[0] ?? "";
  const button = (/** @type {string} */ guid) => /** @type {any} */ ({ dataset: { guid } });
  /** The six largest as pixdcon ranks them now: what the list's answer holds. */
  const six = () => sized().slice(0, 6).map((photo) => photo.guid);

  await api.askRenders();
  assert.deepEqual(rows(), ["P-9", "P-8", "P-7", "P-6", "P-5", "P-4"]);
  // The question for the sixth-largest photo: in its row, with Cancel and the button that deletes.
  await api.cacheAction("rc-ask", card, button("P-4"));
  assert.deepEqual([rows(), cancel.focused], [["P-9", "P-8", "P-7", "P-6", "P-5", "P-4?"], 1]);
  assert.match(text(question()), /^Delete the 2 renders of the photo taken 4 Aug 2026 \(781 kB\)\? It is rendered again when a frame needs it\. Cancel Delete renders$/);
  // Meanwhile another photo gains renders and is larger now: the six largest no longer have the asked photo.
  /** @type {any} */ (cache.find((photo) => photo.guid === "P-3")).renders.push(render("c3", 900_000));
  await api.askRenders();
  assert.equal(state.list.photos.some((/** @type {any} */ photo) => photo.guid === "P-4"), false, "the list as answered: without it");
  // The question is still there, on its photo, after the list's own six; and the heading counts the list's.
  assert.deepEqual([six(), rows()], [["P-9", "P-8", "P-3", "P-7", "P-6", "P-5"], ["P-9", "P-8", "P-3", "P-7", "P-6", "P-5", "P-4?"]]);
  assert.match(question(), /<button class="btn" type="button" data-act="rc-no" data-name="living-room">Cancel<\/button><button class="btn danger" type="button" data-act="rc-yes" data-name="living-room" data-guid="P-4">/);
  assert.match(html(), /<span>The 6 largest of 8 photos<\/span>/);
  assert.deepEqual([state.ask, state.askOn, state.pin?.guid], ["P-4", "living-room", "P-4"]);
  // It names what would be deleted now: the photo got a third render since the question was asked.
  /** @type {any} */ (cache.find((photo) => photo.guid === "P-4")).renders.push(render("c4", 50_000));
  await api.askRenders();
  assert.match(text(question()), /^Delete the 3 renders of the photo taken 4 Aug 2026 \(830 kB\)\?/);
  // Answered with yes: that photo's renders are deleted, once, and the outcome says what was freed.
  requests.length = 0;
  await api.cacheAction("rc-yes", card, button("P-4"));
  assert.deepEqual(requests.filter(([method]) => method === "DELETE"), [["DELETE", "/api/v2/frames/photos/P-4/renders"]]);
  assert.deepEqual([state.ask, state.busy, state.pin, state.note?.text, rows()], ["", "", null, "Deleted 3 renders · 830 kB freed", ["P-9", "P-8", "P-3", "P-7", "P-6", "P-5"]]);

  // Taken back instead: the row goes with the question, and the list is the six largest again.
  await api.cacheAction("rc-ask", card, button("P-5"));
  /** @type {any} */ (cache.find((photo) => photo.guid === "P-2")).renders.push(render("c2", 900_000));
  await api.askRenders();
  assert.deepEqual([six().includes("P-5"), rows()], [false, [...six(), "P-5?"]]);
  assert.equal(api.closeCacheAsk(), true);
  assert.deepEqual([state.ask, state.pin, rows()], ["", null, six()]);
  // While it is being deleted the row stays as well ("Deleting…"), whatever the list says.
  state.busy = "P-5";
  state.pin = { guid: "P-5", taken: "2026-08-05", bytes: 1_000_000, renders: [render("a5", 500_000), render("b5", 500_000)] };
  assert.match(question(), /Deleting…/);
  state.busy = "";
  state.pin = null;

  // A list that was on its way when the question was asked, and comes back without the photo: the question stays.
  /** @type {any} */ (cache.find((photo) => photo.guid === "P-5")).renders.push(render("c5", 900_000));
  world.hold = Promise.withResolvers();
  const asking = api.askRenders();
  await new Promise((done) => setImmediate(done));
  await api.cacheAction("rc-ask", card, button("P-6"));
  world.hold.resolve();
  world.hold = null;
  await asking;
  assert.deepEqual([six().includes("P-6"), rows(), state.pin?.guid], [false, [...six(), "P-6?"], "P-6"]);
  // Its renders cannot be asked for (pixdcon does not answer): the row stays as it was known; the question is not lost.
  world.fail = "/photos/P-6/renders";
  /** @type {any} */ (cache.find((photo) => photo.guid === "P-7")).renders.push(render("c7", 10_000));
  await api.askRenders();
  assert.deepEqual([rows().at(-1), state.error], ["P-6?", ""]);
  world.fail = "";
  // The photo has no renders any more (the limit took them): there is nothing to ask about. The question closes, and
  // the section says why; it is not left open on a row that is not there.
  cache = cache.filter((photo) => photo.guid !== "P-6");
  await api.askRenders();
  assert.deepEqual([state.ask, state.askOn, state.pin, state.note?.text], ["", "", null, "Nothing to delete: that photo has no renders any more"]);
  assert.deepEqual([rows(), question()], [six(), ""]);
  // "Delete all" has no row to keep.
  await api.cacheAction("rc-all-ask", card, button(""));
  assert.deepEqual([state.ask, state.pin], ["all", null]);
});

test("PIXD-192 r2 (2): a question asked on a row of the list still shown, while the kept row of another question is brought up to date for a new list, keeps its row: the list and the kept row change together", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const render = (/** @type {string} */ key, /** @type {number} */ size) => ({ key, look: "natural", mixing: "feedback", kind: "photo", bytes: size, at: NOW, frames: [] });
  /** The cache as pixdcon has it: photos with their renders. The list's answer is its six largest. @type {Array<{guid: string, taken: string, renders: any[]}>} */
  let cache = [9, 8, 7, 6, 5, 4, 3, 2].map((n) => ({ guid: `P-${n}`, taken: `2026-08-0${n}`, renders: [render(`a${n}`, n * 100_000), render(`b${n}`, n * 100_000)] }));
  const sized = () => cache.map((photo) => ({ ...photo, bytes: photo.renders.reduce((sum, row) => sum + row.bytes, 0) })).sort((a, b) => b.bytes - a.bytes);
  /** @type {Array<[string, string]>} */
  const requests = [];
  /** Answers pixdcon holds back, by a part of their address. @type {Map<string, PromiseWithResolvers<void>>} */
  const held = new Map();
  /** @type {any} */
  const state = { stats: null, list: null, listSig: "", error: "", asking: false, askedAt: 0, many: false, ask: "", askOn: "", pin: null, busy: "", note: null };
  const cancel = fakeEl();
  /** @type {any} */
  const card = { frame: paper(), form: { querySelector: () => cancel } };
  const html = () => renders.cacheHtml(state.stats, state.list, { name: "living-room", clients: CLIENTS, looks: PRESETS, ask: state.askOn === "living-room" ? state.ask : "", many: state.many, busy: state.busy, note: state.note, pin: state.pin });
  // The section as it stands on the page: written when the page paints, not whenever its state changes.
  let shown = "";
  let paints = 0;
  const names = ["askRenders", "askedPhoto", "repin", "closeCacheAsk", "cacheAction"];
  const api = runInNewContext(`const CACHE_FEW = ${renders.CACHE_FEW}; const CACHE_MANY = ${renders.CACHE_MANY};\n${names.map((name) => functionSource(source, name)).join("\n")}\n({${names.join(",")}})`, {
    renders: state, data: { clients: CLIENTS }, cards: new Map([["living-room", card]]), CSS: { escape: (/** @type {string} */ value) => value },
    plural: parts.plural, bytes: parts.bytes, reason: (/** @type {Error} */ error) => error.message, refresh: async () => {},
    paintAllRenders: () => {
      paints += 1;
      shown = html();
    },
    call: async (/** @type {string} */ method, /** @type {string} */ path) => {
      requests.push([method, path]);
      for (const [part, hold] of held) if (path.includes(part)) await hold.promise;
      const all = sized();
      if (path === "/api/v2/frames/render-cache") return { bytes: all.reduce((sum, photo) => sum + photo.bytes, 0), limitBytes: 1024 ** 3, entries: cache.reduce((sum, photo) => sum + photo.renders.length, 0), photos: cache.length };
      if (path.startsWith("/api/v2/frames/render-cache/photos")) return { total: all.length, offset: 0, limit: 6, photos: all.slice(0, Number(/limit=(\d+)/.exec(path)?.[1])) };
      const guid = decodeURIComponent(/\/photos\/([^/]+)\/renders$/.exec(path)?.[1] ?? "");
      if (method === "DELETE") {
        const gone = cache.find((photo) => photo.guid === guid)?.renders.length ?? 0;
        cache = cache.filter((photo) => photo.guid !== guid);
        return { deleted: gone };
      }
      return cache.find((photo) => photo.guid === guid)?.renders ?? [];
    },
  });
  const rows = () => [...shown.matchAll(/<li class="rc-row( ask)?">.*?<\/li>/gs)].map(([row, ask]) => `${/data-guid="([^"]+)"/.exec(row)?.[1]}${ask ? "?" : ""}`);
  const question = () => /<li class="rc-row ask">.*?<\/li>/s.exec(shown)?.[0] ?? "";
  /** A button of the section as it is shown: one that is not there cannot be pressed. @param {string} act @param {string} guid */
  const press = (act, guid) => {
    assert.match(shown, new RegExp(`data-act="${act}" data-name="living-room" data-guid="${guid}"`), `${act} of ${guid} is on the page`);
    return api.cacheAction(act, card, /** @type {any} */ ({ dataset: { guid } }));
  };
  const turn = () => new Promise((done) => setImmediate(done));
  const asked = async (/** @type {string} */ part) => {
    for (let round = 0; round < 200 && !requests.some(([, path]) => path.includes(part)); round++) await turn();
    assert.ok(requests.some(([, path]) => path.includes(part)), `${part} was asked for`);
  };
  const listed = () => state.list.photos.map((/** @type {any} */ photo) => photo.guid);

  await api.askRenders();
  assert.deepEqual(rows(), ["P-9", "P-8", "P-7", "P-6", "P-5", "P-4"]);
  // B: the question for the sixth-largest photo.
  await press("rc-ask", "P-4");
  assert.deepEqual(rows(), ["P-9", "P-8", "P-7", "P-6", "P-5", "P-4?"]);
  // Two other photos grow past the fifth and the sixth: the six largest have neither P-4 (B) nor P-5 (A) any more.
  for (const guid of ["P-3", "P-2"]) /** @type {any} */ (cache.find((photo) => photo.guid === guid)).renders.push(render(`c${guid}`, 900_000));
  assert.deepEqual(sized().slice(0, 6).map((photo) => photo.guid), ["P-9", "P-8", "P-3", "P-7", "P-2", "P-6"]);
  // The page asks again. The new list is there; B's row is being brought up to date for it, and pixdcon takes its time.
  held.set("/photos/P-4/renders", Promise.withResolvers());
  requests.length = 0;
  const painted = paints;
  const asking = api.askRenders();
  await asked("/photos/P-4/renders");
  // Nothing was painted meanwhile: the page still shows the list it showed, and that is the list the page goes by.
  assert.deepEqual([paints - painted, rows(), listed()], [0, ["P-9", "P-8", "P-7", "P-6", "P-5", "P-4?"], ["P-9", "P-8", "P-7", "P-6", "P-5", "P-4"]], "shown and known are the same list");
  // A: the delete button of a row that is on the page, and not on the new list.
  await press("rc-ask", "P-5");
  assert.deepEqual([state.ask, state.askOn, state.pin?.guid, rows(), cancel.focused], ["P-5", "living-room", "P-5", ["P-9", "P-8", "P-7", "P-6", "P-5?", "P-4"], 2], "A's question is open in its row");
  assert.match(question(), /<button class="btn" type="button" data-act="rc-no" data-name="living-room">Cancel<\/button><button class="btn danger" type="button" data-act="rc-yes" data-name="living-room" data-guid="P-5">/);
  // B's answer arrives. It is not A's row: A's is worked out against the new list, and the two are shown together.
  /** @type {PromiseWithResolvers<void>} */ (held.get("/photos/P-4/renders")).resolve();
  held.clear();
  await asking;
  assert.deepEqual(requests.map(([method, path]) => `${method} ${path.replace("/api/v2/frames", "")}`), ["GET /render-cache", "GET /render-cache/photos?limit=6", "GET /photos/P-4/renders", "GET /photos/P-5/renders"]);
  assert.deepEqual([state.ask, state.askOn, state.pin?.guid, listed()], ["P-5", "living-room", "P-5", ["P-9", "P-8", "P-3", "P-7", "P-2", "P-6"]]);
  assert.deepEqual(rows(), ["P-9", "P-8", "P-3", "P-7", "P-2", "P-6", "P-5?"], "the new list, and A's question after it");
  assert.match(text(question()), /^Delete the 2 renders of the photo taken 5 Aug 2026 \(977 kB\)\? It is rendered again when a frame needs it\. Cancel Delete renders$/);
  // Answered with yes: A's renders are deleted, once; B's are not.
  requests.length = 0;
  await press("rc-yes", "P-5");
  assert.deepEqual(requests.filter(([method]) => method === "DELETE"), [["DELETE", "/api/v2/frames/photos/P-5/renders"]]);
  assert.deepEqual([state.ask, state.busy, state.pin, state.note?.text, cache.some((photo) => photo.guid === "P-4"), rows()], ["", "", null, "Deleted 2 renders · 977 kB freed", true, ["P-9", "P-8", "P-3", "P-7", "P-2", "P-6"]]);

  // The question changes while its own answer is on its way, and back: the row is the last question's.
  await press("rc-ask", "P-6");
  /** @type {any} */ (cache.find((photo) => photo.guid === "P-4")).renders.push(render("d4", 2_000_000));
  held.set("/photos/P-6/renders", Promise.withResolvers());
  const again = api.askRenders();
  await asked("/photos/P-6/renders");
  assert.equal(api.closeCacheAsk(), true);
  assert.deepEqual([state.ask, state.pin, rows()], ["", null, ["P-9", "P-8", "P-3", "P-7", "P-2", "P-6"]], "taken back while the new list waits");
  /** @type {PromiseWithResolvers<void>} */ (held.get("/photos/P-6/renders")).resolve();
  held.clear();
  await again;
  assert.deepEqual([state.ask, state.pin, rows()], ["", null, ["P-4", "P-9", "P-8", "P-3", "P-7", "P-2"]], "no row is kept for a question that was taken back");

  // A question never opens without its row (the page and its state apart, however that came): the section is
  // written anew and nothing is asked.
  const before = paints;
  await api.cacheAction("rc-ask", card, /** @type {any} */ ({ dataset: { guid: "P-0" } }));
  assert.deepEqual([state.ask, state.askOn, state.pin, paints - before, question()], ["", "", null, 1, ""]);
});

test("PIXD-192 (4): \"Try again\" on a failed sample asks for that card's samples anew at once; a render that is no sample of the card does not", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const { api, card, world, requests, said, fine, grid, slot, sample } = sampleRig(source);
  // The frame is on Jarvis–Judice–Ninke; Fine-tune is unfolded and Balance's sample was not rendered.
  fine.open = true;
  const [, balance] = [slot("look:natural"), slot("dither:balance")];
  const answer = (/** @type {any} */ of) => ({ guid: "AAAA-1", taken: "2026-08-14", turn: 0, looks: { natural: sample("a", "ready") }, methods: { balance: of } });
  world.answer = answer(sample("g", "failed", { error: "Render failed" }));
  await api.askSamples(card);
  assert.deepEqual([balance.said.textContent, balance.getAttribute("data-state")], ["Not rendered: Render failed", "failed"]);
  card.samples.askedAt = world.now;
  assert.equal(api.samplesDue(card, world.now + 59_000), false, "a failed sample is asked about again after a minute");
  // "Try again" in the Rendering section, on that render. pixdcon starts it; the sample's answer is asked for at once
  // and says how the sample stands now. (It said "Not rendered" for up to a minute more.)
  world.answer = answer(sample("g", "queued"));
  requests.length = 0;
  await api.retryRender(card, KEY("g"));
  assert.deepEqual(requests, [["POST", `/api/v2/frames/renders/${KEY("g")}/retry`], ["GET", "/api/v2/frames/clients/living-room/samples?consumer=page-0123abcd&methods=1"]]);
  assert.deepEqual([balance.said.textContent, balance.getAttribute("data-state"), card.samples.again, card.picking, said], ["Queued", "queued", false, false, []]);
  card.samples.askedAt = world.now;
  assert.equal(api.samplesDue(card, world.now + 2000), true, "on its way: asked with the busy rhythm from here on");
  // A render that is no sample of this card (a frame's own picture): the samples are not asked for.
  requests.length = 0;
  await api.retryRender(card, KEY("9"));
  assert.deepEqual([requests, card.samples.again], [[["POST", `/api/v2/frames/renders/${KEY("9")}/retry`]], false]);
  // pixdcon refused the retry: nothing changed for the sample, nothing is asked anew.
  world.fail = "/retry";
  requests.length = 0;
  await api.retryRender(card, KEY("g"));
  assert.deepEqual([requests.length, card.samples.again, said], [1, false, ["bad: Not tried again: pixdcon answered 500"]]);
  world.fail = "";
  // The looks are out of sight (the card is closed, another tab of it): asked as soon as they are in sight again.
  grid.offsetParent = null;
  requests.length = 0;
  await api.retryRender(card, KEY("g"));
  assert.deepEqual([requests.length, card.samples.again, api.samplesDue(card, world.now)], [1, true, false]);
  grid.offsetParent = {};
  assert.equal(api.samplesDue(card, world.now), true);
  // A question for the samples is on its way (sent before the retry): not asked twice; asked again right after it.
  card.samples.again = false;
  card.samples.asking = true;
  requests.length = 0;
  await api.retryRender(card, KEY("g"));
  assert.deepEqual([requests.length, card.samples.again], [1, true]);
  card.samples.asking = false;
  assert.equal(api.samplesDue(card, world.now), true);
  // The page is in the background: like every question of the page, it waits until the page is looked at.
  world.hidden = true;
  requests.length = 0;
  await api.retryRender(card, KEY("g"));
  assert.equal(requests.length, 1);
});

test("PIXD-192 (5): a sample's small picture that failed is not tried again while its card's looks are out of sight", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const { api, card, world, grid, slot, sample } = sampleRig(source);
  const natural = slot("look:natural");
  const [view] = natural.imgs;
  const address = `/api/v2/frames/renders/${KEY("a")}.webp?turn=0`;
  world.answer = { guid: "AAAA-1", taken: "2026-08-14", turn: 0, looks: { natural: sample("a", "ready") } };
  await api.askSamples(card);
  api.samplePicture(view, true);
  assert.equal(view.getAttribute("src"), null);
  // The person switches away from this frame's settings. The overview is still refreshed, and every refresh paints
  // every card's samples (paintPaper). The pause runs out: nothing is asked of pixdcon, however often it is painted.
  grid.offsetParent = null;
  for (const later of [2000, 4000, 60_000, 600_000]) {
    world.now += later;
    api.paintSamples(card);
    assert.deepEqual([view.getAttribute("src"), card.samples.pics.get(address).trying, api.samplesDue(card, world.now)], [null, "", false], `${later} ms on, out of sight`);
  }
  assert.deepEqual([natural.getAttribute("data-state"), natural.wait.textContent], ["nopic", "Picture not loaded"], "what it says stays true");
  // In sight again: the try that was due starts with the next paint, under its own address.
  grid.offsetParent = {};
  assert.equal(api.samplesDue(card, world.now), true);
  api.paintSamples(card);
  assert.equal(view.getAttribute("src"), `${address}&t=1`);
  // A try that runs when the looks go out of sight is not taken back (its picture may be on its way), and no new one starts.
  grid.offsetParent = null;
  api.samplePicture(view, true);
  world.now += 600_000;
  api.paintSamples(card);
  assert.deepEqual([view.getAttribute("src"), card.samples.pics.get(address).fails], [null, 2]);
  // The overview's painter is where this runs with every answer.
  assert.match(functionSource(source, "paintPaper"), /\n {2}paintSamples\(card\);\n/);
});

test("PIXD-192 r2 (LOW 1): a method's small picture that failed is not tried again while its own box is out of sight, though the looks are in sight", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  const { api, card, world, requests, fine, slot, sample } = sampleRig(source);
  // Fine-tune is unfolded: the methods are asked for too. The looks' grid stays in sight throughout (the rig's grid).
  fine.open = true;
  const natural = slot("look:natural");
  const feedback = slot("dither:feedback");
  const [look] = natural.imgs;
  const [view, dots] = feedback.imgs;
  const address = `/api/v2/frames/renders/${KEY("m")}.webp?turn=0`;
  world.answer = { guid: "AAAA-1", taken: "2026-08-14", turn: 0, looks: { natural: sample("a", "ready") }, methods: { feedback: sample("m", "ready") } };
  await api.askSamples(card);
  assert.equal(view.getAttribute("src"), address);
  // The form is narrow: below 340 px the stylesheet hides the methods' pictures and their column heads, not the looks.
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /@container \(width < 340px\)\{\s*\.p-frames \.mx-r\{grid-template-columns:16px minmax\(0,1fr\)\}\s*\.p-frames \.mx-pv,\.p-frames \.mx-cols\{display:none\}\s*\}/);
  feedback.offsetParent = null;
  // Its picture cannot be loaded. pixdcon is asked once, at once (the render may be gone); that is all.
  api.samplePicture(view, true);
  assert.deepEqual([view.getAttribute("src"), card.samples.pics.get(address).away, feedback.getAttribute("data-state"), feedback.said.textContent], [null, true, "nopic", "Picture not loaded"]);
  assert.equal(api.samplesDue(card, world.now), true, "asked at once whether the render is still there");
  await api.askSamples(card);
  const asked = requests.length;
  // The pause runs out, again and again, and every answer of the overview paints the samples: no try starts for a
  // picture nobody sees, and nothing is asked of pixdcon for its sake (a due try that never starts would otherwise
  // be a question with every tick).
  for (const later of [2000, 4000, 60_000, 600_000]) {
    world.now += later;
    api.paintSamples(card);
    assert.deepEqual([view.getAttribute("src"), card.samples.pics.get(address).trying, api.samplesDue(card, world.now)], [null, "", false], `${later} ms on, its box out of sight`);
  }
  assert.equal(requests.length, asked);
  // A look's picture fails meanwhile: its box is in sight, so it is tried again as before; the hidden one still is not.
  const lookAddress = `/api/v2/frames/renders/${KEY("a")}.webp?turn=0`;
  api.samplePicture(look, true);
  await api.askSamples(card);
  world.now += 2000;
  assert.equal(api.samplesDue(card, world.now), true);
  api.paintSamples(card);
  assert.deepEqual([look.getAttribute("src"), view.getAttribute("src")], [`${lookAddress}&t=1`, null]);
  api.samplePicture(look, false);
  // The other picture of the hidden box (the dots) is not touched by any of this.
  assert.equal(dots.getAttribute("src"), `/api/v2/frames/renders/${KEY("m")}.png?turn=0`);
  // The form is wide again: the try that was due starts with the next paint, under its own address, and counts on.
  feedback.offsetParent = {};
  world.now += 600_000;
  api.paintSamples(card);
  assert.deepEqual([view.getAttribute("src"), card.samples.pics.get(address).away], [`${address}&t=1`, false]);
  api.samplePicture(view, true);
  assert.equal(card.samples.pics.get(address).fails, 2);
  // Must-fail: with only the looks' grid checked (the code before this fix) the hidden picture is tried again. (That
  // code also handed every box whatever try there was; PIXD-191 r3 gives a box out of sight none, so both lines are
  // put back.)
  const handed = 'src = (seen || img.getAttribute("src") === bad.trying) && bad.trying ? bad.trying : null;';
  const before = source.replace("if (seen && !bad.ok && !bad.trying && now >= bad.retryAt)", "if (shown && !bad.ok && !bad.trying && now >= bad.retryAt)").replace(handed, "src = bad.trying || null;");
  assert.equal(before.includes("if (shown && !bad.ok") && source.includes(handed) && !before.includes(handed), true, "the anchors of the must-fail are in the source");
  const old = sampleRig(before);
  old.fine.open = true;
  const hidden = old.slot("dither:feedback");
  old.world.answer = { guid: "AAAA-1", taken: "2026-08-14", turn: 0, looks: {}, methods: { feedback: old.sample("m", "ready") } };
  await old.api.askSamples(old.card);
  hidden.offsetParent = null;
  old.api.samplePicture(hidden.imgs[0], true);
  old.world.now += 2000;
  old.api.paintSamples(old.card);
  assert.equal(hidden.imgs[0].getAttribute("src"), `${address}&t=1`, "the old check retried it out of sight");
});

test("PIXD-191 r3 (LOW): a render that is the sample of a look in sight and of a method out of sight is tried again in the look's box alone, and for the look's sake", async () => {
  const source = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
  // Natural's own method is Feedback (PIXD-193): the look's sample and the method's are one render, under one address.
  assert.equal(preset("natural").dither, "feedback");
  const address = `/api/v2/frames/renders/${KEY("a")}.webp?turn=0`;
  const answer = { guid: "AAAA-1", taken: "2026-08-14", turn: 0, looks: { natural: { id: KEY("a"), state: "ready" } }, methods: { feedback: { id: KEY("a"), state: "ready" } } };
  /** A card with the two boxes in the form's order or the other way round, Fine-tune unfolded, both pictures asked for. @param {string} src @param {boolean} [methodFirst] */
  const shared = async (src, methodFirst = false) => {
    const rig = sampleRig(src);
    rig.fine.open = true;
    const [first, second] = (methodFirst ? ["dither:feedback", "look:natural"] : ["look:natural", "dither:feedback"]).map((name) => rig.slot(name));
    const [natural, feedback] = methodFirst ? [second, first] : [first, second];
    rig.world.answer = answer;
    await rig.api.askSamples(rig.card);
    const [look] = natural.imgs;
    const [view] = feedback.imgs;
    assert.deepEqual([look.getAttribute("src"), view.getAttribute("src")], [address, address]);
    return { ...rig, natural, feedback, look, view, bad: () => rig.card.samples.pics.get(address) };
  };
  for (const methodFirst of [false, true]) {
    const { api, card, world, requests, grid, natural, feedback, look, view, bad } = await shared(source, methodFirst);
    const where = methodFirst ? "the method's box before the look's" : "the look's box before the method's";
    // The form is narrow: the methods' pictures are hidden (frames.css, below 340 px), the looks are not.
    feedback.offsetParent = null;
    // The picture cannot be loaded, in either box. Nothing broken shows; it is in sight, through the look's box.
    api.samplePicture(look, true);
    api.samplePicture(view, true);
    assert.deepEqual([look.getAttribute("src"), view.getAttribute("src"), bad().fails, bad().away], [null, null, 1, false], where);
    assert.deepEqual([natural.getAttribute("data-state"), natural.wait.textContent, feedback.said.textContent], ["nopic", "Picture not loaded", "Picture not loaded"]);
    await api.askSamples(card);
    // Its pause runs out: pixdcon is asked for the look's sake (the hidden box does not stand in its way) …
    assert.deepEqual([api.samplesDue(card, world.now + 1999), api.samplesDue(card, world.now + 2000)], [false, true], where);
    world.now += 2000;
    // … and the try starts in the look's box, with any paint, however often it is painted. The hidden box gets none.
    for (const paint of [1, 2, 3]) {
      api.paintSamples(card);
      assert.deepEqual([look.getAttribute("src"), view.getAttribute("src"), bad().away], [`${address}&t=1`, null, false], `${where}, paint ${paint}`);
    }
    assert.equal(api.samplesDue(card, world.now + 30_000), false, "one try at a time");
    // It fails again: counted once, and the next try is the look's again.
    api.samplePicture(look, true);
    assert.deepEqual([look.getAttribute("src"), view.getAttribute("src"), bad().fails, bad().away], [null, null, 2, false]);
    await api.askSamples(card);
    world.now += 4000;
    assert.equal(api.samplesDue(card, world.now), true);
    await api.askSamples(card);
    assert.deepEqual([look.getAttribute("src"), view.getAttribute("src")], [`${address}&t=2`, null]);
    // It goes through: the look shows it, and the hidden box is still given nothing to load.
    api.samplePicture(look, false);
    api.paintSamples(card);
    assert.deepEqual([natural.hasAttribute("data-loaded"), natural.getAttribute("data-state"), look.getAttribute("src"), view.getAttribute("src")], [true, "ready", `${address}&t=2`, null]);
    card.samples.askedAt = world.now;
    assert.equal(api.samplesDue(card, world.now + 86_400_000), false);
    // The form is wide again: the method's box takes the address that is the picture's now, and its picture shows.
    const asked = requests.length;
    feedback.offsetParent = {};
    api.paintSamples(card);
    assert.equal(view.getAttribute("src"), `${address}&t=2`);
    api.samplePicture(view, false);
    assert.deepEqual([feedback.hasAttribute("data-loaded"), feedback.getAttribute("data-state"), look.getAttribute("src"), requests.length], [true, "ready", `${address}&t=2`, asked]);
    // Neither box in sight (another tab): the address is out of sight, as for a picture of one box.
    api.samplePicture(look, true);
    grid.offsetParent = null;
    world.now += 600_000;
    api.paintSamples(card);
    assert.deepEqual([look.getAttribute("src"), view.getAttribute("src"), bad().trying, bad().away, api.samplesDue(card, world.now)], [null, null, "", true, false]);
  }

  // Both boxes in sight share the try. One that runs when the method's box goes out of sight is not taken back (its
  // picture may be on its way); after it failed, the next one is the look's alone.
  const wide = await shared(source);
  wide.api.samplePicture(wide.look, true);
  wide.api.samplePicture(wide.view, true);
  assert.equal(wide.bad().fails, 1, "one picture, counted once");
  wide.world.now += 2000;
  wide.api.paintSamples(wide.card);
  assert.deepEqual([wide.look.getAttribute("src"), wide.view.getAttribute("src")], [`${address}&t=1`, `${address}&t=1`]);
  wide.feedback.offsetParent = null;
  wide.api.paintSamples(wide.card);
  assert.deepEqual([wide.look.getAttribute("src"), wide.view.getAttribute("src"), wide.bad().away], [`${address}&t=1`, `${address}&t=1`, false]);
  wide.api.samplePicture(wide.view, true);
  wide.api.samplePicture(wide.look, true);
  assert.deepEqual([wide.look.getAttribute("src"), wide.view.getAttribute("src"), wide.bad().fails], [null, null, 2]);
  wide.world.now += 4000;
  wide.api.paintSamples(wide.card);
  assert.deepEqual([wide.look.getAttribute("src"), wide.view.getAttribute("src")], [`${address}&t=2`, null]);

  // Must-fail: as it was (each box wrote `away` for the address and took whatever try there was), the hidden box
  // hid the address from the question and was given the look's try.
  const before = source
    .replace("        if (seen) bad.away = false;\n", "        bad.away = !seen;\n")
    .replace('src = (seen || img.getAttribute("src") === bad.trying) && bad.trying ? bad.trying : null;', "src = bad.trying || null;");
  assert.equal(before.includes("bad.away = !seen;") && before.includes("src = bad.trying || null;"), true, "the anchors of the must-fail are in the source");
  const old = await shared(before);
  old.feedback.offsetParent = null;
  old.api.samplePicture(old.look, true);
  await old.api.askSamples(old.card);
  old.world.now += 2000;
  assert.deepEqual([old.bad().away, old.api.samplesDue(old.card, old.world.now)], [true, false], "the old code did not ask for the look's due try");
  old.api.paintSamples(old.card);
  assert.deepEqual([old.look.getAttribute("src"), old.view.getAttribute("src")], [`${address}&t=1`, `${address}&t=1`], "and gave the hidden box the try");
});

test("PIXD-192 (7): a comparison cell shows its method in full, its mark under it, whichever method is the photo's", async () => {
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  // The cell is a column: the method, then "New" or "Current" under it. Nothing is cut with an ellipsis; a name wider
  // than its cell wraps. (Beside each other, "Keep Feedback" and "Current" did not fit a 320 px panel's cell.)
  const cell = /\.p-frames \.cp-c\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(cell, /display:flex;flex-direction:column;align-items:flex-start;justify-content:center;/);
  assert.match(cell, /min-height:44px;padding:5px 8px;/);
  const label = /\.p-frames \.cp-c > span\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.equal(label, "max-width:100%;overflow-wrap:anywhere");
  for (const rule of css.matchAll(/\.p-frames [^{}]*\.cp-c[^{}]*\{([^}]*)\}/g))
    assert.doesNotMatch(rule[1], /text-overflow|white-space:nowrap|overflow:hidden|min-height:(?:32|40)px/, `no rule cuts a cell's words or makes it too low for two lines: ${rule[0]}`);
  // Two lines of 16 px and the padding fit the cell's least height, so cells with and without a mark are one row.
  assert.ok(16 + 16 + 5 + 5 <= 44);
  // The markup the rule is written for: the words, then the mark, both the cell's own children, in every state and
  // for every method a photo can have (the fourth quarter is the photo's own, or the method until now).
  for (const method of looks.METHODS) {
    const frame = paper({ settings: { ...paper().settings, dither: method.id } });
    const shown = { ...frame, testCard: true, comparison: { ...comparing().comparison, methods: SERVER_COMPARISON(method.id), current: method.id, state: "ready", offered: true } };
    const idle = [...renders.compareHtml(frame, NOW).matchAll(/<span class="cp-c"><span>([^<]+)<\/span>(?:<small>(New|Current)<\/small>)?<\/span>/g)];
    const winners = [...renders.compareHtml(shown, NOW).matchAll(/<button class="cp-c"[^>]*><span>((?:Use|Keep) [^<]+)<\/span>(?:<small>(New|Current)<\/small>)?<\/button>/g)];
    assert.deepEqual([idle.length, winners.length], [4, 4], method.id);
    assert.deepEqual(winners.filter(([, , mark]) => mark === "Current").map(([, words]) => words), [`Keep ${method.short}`], method.id);
    assert.deepEqual(idle.filter(([, , mark]) => mark === "Current").map(([, words]) => words), [method.short], method.id);
  }
});

test("settings form (OpenPaper, PIXD-194): Caption (Classic, Tiny, Small) and Edge (None, Shadow, Ring) stand with the date and the number; Edge is off for Classic and follows the choice before it is sent", async () => {
  const html = settings.formHtml(paper(), "fx1", undefined, { looks: PRESETS });
  const screen = html.slice(html.indexOf('data-group="screen"'), html.indexOf("</fieldset>", html.indexOf('data-group="screen"')));
  const keys = [...screen.matchAll(/class="[^"]*fs-row[^"]*" data-key="([^"]+)"/g)].map(([, key]) => key);
  assert.deepEqual(keys.slice(keys.indexOf("date"), keys.indexOf("date") + 4), ["date", "number", "caption_font", "caption_edge"], "beside the date and the number");
  /** The choices of a row: their words, the checked one starred. @param {string} source @param {string} key */
  const choices = (source, key) => {
    const row = source.slice(source.indexOf(`data-key="${key}"`), source.indexOf("</div>\n  </div>", source.indexOf(`data-key="${key}"`)));
    return [...row.matchAll(/<input( disabled)? class="vh" type="radio" id="fx1-[a-z_]+-\d" name="fx1-[a-z_]+" value="&quot;([a-z]+)&quot;"( checked)?><span>([^<]+)<\/span>/g)].map(([, off, value, checked, word]) => `${value}:${word}${checked ? "*" : ""}${off ? " (off)" : ""}`);
  };
  // The same segmented control as the date's and the number's; a new frame is on Tiny with a ring, and Edge applies.
  assert.match(screen, /<div class="fs-row" data-key="caption_font" data-kind="enum">\s*<div class="fs-k"><span class="fs-label" id="fx1-caption_font-l">Caption<\/span><span class="fs-hint">Tiny and Small are white pixel letters, 5 and 7 dots high\.<\/span><\/div>\s*<div class="fs-c"><div class="ch fs-seg" role="radiogroup" aria-labelledby="fx1-caption_font-l">/);
  assert.deepEqual(choices(screen, "caption_font"), ["classic:Classic", "tiny:Tiny*", "small:Small"]);
  assert.match(screen, /<div class="fs-row" data-key="caption_edge" data-kind="enum">\s*<div class="fs-k"><span class="fs-label" id="fx1-caption_edge-l">Edge<\/span><span class="fs-hint">Black dots round the letters: Shadow lower right, Ring all round\.<\/span>/);
  assert.deepEqual(choices(screen, "caption_edge"), ["none:None", "shadow:Shadow", "ring:Ring*"]);
  assert.match(settings.formHtml(paper(), "fx1", undefined, { looks: PRESETS }), /data-key="date" data-kind="enum">[\s\S]*class="ch fs-seg" role="radiogroup"/, "the date's control is the same kind");
  // Classic: Edge is dimmed, takes no input, and its hint says why; its value stays as stored.
  const classicForm = settings.formHtml(paper({ settings: { ...defaultsOf(CLIENT_TYPES.openpaper.settings), caption_font: "classic", caption_edge: "shadow" } }), "fx1", undefined, { looks: PRESETS });
  assert.match(classicForm, /<div class="fs-row off" data-key="caption_edge" data-kind="enum">\s*<div class="fs-k"><span class="fs-label" id="fx1-caption_edge-l">Edge<\/span><span class="fs-hint">Used with Tiny and Small\.<\/span>/);
  assert.deepEqual(choices(classicForm, "caption_edge"), ["none:None (off)", "shadow:Shadow* (off)", "ring:Ring (off)"]);
  assert.deepEqual(choices(classicForm, "caption_font"), ["classic:Classic*", "tiny:Tiny", "small:Small"]);
  // The words of a change on record (a stored frame from before gets one, PIXD-194).
  assert.equal(openpaper.pictureActionText("Settings: caption_font, caption_edge"), "Settings changed (Caption, Edge)");
  // Other frames have no such rows (the Inkplate's own date and number style stay).
  const ink6 = settings.formHtml({ name: "inkplate6", type: "inkplate", capabilities: ["images"], schema: CLIENT_TYPES.inkplate.settings, settings: defaultsOf(CLIENT_TYPES.inkplate.settings) }, "fx2", "Europe/Vienna", { looks: PRESETS });
  assert.doesNotMatch(ink6, /caption_font|caption_edge/);

  // Before the change is read and sent, syncPicture sets Edge's state from the chosen letters (frames.js onInput runs
  // it on every input of an OpenPaper form; pinned in the Fine-tune test above). Stand-ins for the two rows.
  const g = /** @type {any} */ (globalThis);
  const had = { select: g.HTMLSelectElement, button: g.HTMLButtonElement, input: g.HTMLInputElement };
  g.HTMLSelectElement = class {};
  g.HTMLButtonElement = class {};
  g.HTMLInputElement = class {};
  try {
    let font = '"classic"';
    const inputs = [{ disabled: false }, { disabled: false }, { disabled: false }];
    const hint = { textContent: "Black dots round the letters: Shadow lower right, Ring all round." };
    /** @type {Set<string>} */
    const classes = new Set();
    const rows = {
      caption_font: { dataset: { key: "caption_font", kind: "enum" }, querySelector: (/** @type {string} */ q) => (q === "input[type=radio]:checked" ? { value: font } : null), querySelectorAll: () => [] },
      caption_edge: {
        dataset: { key: "caption_edge", kind: "enum" },
        classList: { toggle: (/** @type {string} */ name, /** @type {boolean} */ on) => void (on ? classes.add(name) : classes.delete(name)) },
        querySelector: (/** @type {string} */ q) => (q === "input[type=radio]:checked" ? { value: '"ring"' } : q === ".fs-hint" ? hint : null),
        querySelectorAll: (/** @type {string} */ q) => (q === "input" ? inputs : []),
      },
    };
    const form = {
      querySelectorAll: () => Object.values(rows),
      querySelector: (/** @type {string} */ q) => {
        const key = /^\.fs-row\[data-key="([a-z_]+)"\]$/.exec(q)?.[1];
        return key && Object.hasOwn(rows, key) ? rows[/** @type {keyof typeof rows} */ (key)] : null;
      },
    };
    settings.syncPicture(form, PRESETS, "caption_font");
    assert.deepEqual([classes.has("off"), inputs.map((i) => i.disabled), hint.textContent], [true, [true, true, true], "Used with Tiny and Small."]);
    font = '"small"';
    settings.syncPicture(form, PRESETS, "caption_font");
    assert.deepEqual([classes.has("off"), inputs.map((i) => i.disabled), hint.textContent], [false, [false, false, false], "Black dots round the letters: Shadow lower right, Ring all round."]);
  } finally {
    for (const [name, value] of /** @type {const} */ ([["HTMLSelectElement", had.select], ["HTMLButtonElement", had.button], ["HTMLInputElement", had.input]]))
      if (value === undefined) delete g[name];
      else g[name] = value;
  }
});
