/**
 * PIXD-212: the Photos page's gallery. Its model (web/frames/gallery-model.js) with lists in and words and changes
 * out, and the gallery itself (gallery.js) against the real in-process server, in a document just large enough for it
 * (test/helpers/page-dom.js). The album and the renderer are stand-ins with synthetic photos; nothing is drawn, so
 * what the page looks like is not tested here.
 *
 * Owner: UI worker.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HttpServer } from "../../src/api/http-server.js";
import { manualClock } from "../../src/core/clock.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";
import { FramesService } from "../../src/frames/service.js";
import { requireNetGuard } from "../helpers/harness.js";
import { wholePhoto } from "../helpers/openpaper-frame.js";
import { El, doc, install } from "../helpers/page-dom.js";

install();
/** @type {any} */ const model = await import(new URL("../../web/frames/gallery-model.js", import.meta.url).href);
/** @type {any} */ const { createGallery } = await import(new URL("../../web/frames/gallery.js", import.meta.url).href);
const webRoot = resolve(fileURLToPath(new URL("../../web", import.meta.url)));
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002", C = "33333333-CCCC-4000-8000-000000000003", D = "44444444-DDDD-4000-8000-000000000004";
/** Newest first: C and A of July 2026, B of June, D without a date. */
const ALBUM = [{ guid: C, taken: "2026-07-20" }, { guid: A, taken: "2026-07-02" }, { guid: B, taken: "2026-06-14" }, { guid: D, taken: "" }];

// --- the model -----------------------------------------------------------------------------------------------------

const NAMES = ["paper", "ink", "pad"];
const titleOf = (/** @type {string} */ name) => ({ paper: "Hall", ink: "Kitchen", pad: "Attic" })[name] ?? name;
/** @param {...[string, string|null]} rows guid and the frame it is hidden on, null for every frame */
const placesOf = (...rows) => model.hiddenPlaces(rows.map(([guid, frame]) => ({ guid, scope: frame === null ? "all" : "frame", frame, at: 1 })));

test("gallery model: a photo is shown, hidden or different on the frames chosen, and a tile says which, in the shorter way", () => {
  const places = placesOf([A, null], [B, "ink"], [C, "ink"], [C, "pad"]);
  const states = (/** @type {string[]} */ scope) => [A, B, C, D].map((guid) => model.stateOf(places.get(guid), scope));
  assert.deepEqual(states(NAMES), ["hidden", "mixed", "mixed", "shown"]);
  assert.deepEqual(states(["ink"]), ["hidden", "hidden", "hidden", "shown"]);
  assert.deepEqual(states(["paper", "pad"]), ["hidden", "shown", "mixed", "shown"]);
  assert.deepEqual(states([]), ["hidden", "shown", "shown", "shown"], "no frame paired: the list for the frames to come");
  assert.deepEqual([A, B, C, D].map((guid) => model.badgeOf(places.get(guid), NAMES, titleOf)), ["Hidden", "Not Kitchen", "Only Hall", ""]);
  assert.deepEqual([model.onText(NAMES, NAMES, titleOf), model.onText(["ink"], NAMES, titleOf), model.onText(["paper", "pad"], NAMES, titleOf), model.onText(["ink"], ["ink"], titleOf), model.onText([], [], titleOf)], [" on all frames", " on Kitchen", " on Hall and Attic", "", ""], "with one frame or none nothing says where");
});

test("gallery model: a step says how the photos are to be on the frames chosen, also where this page thinks they are so already; for every frame it says all", () => {
  const at = { scope: NAMES, names: NAMES };
  const every = [A, B, C];
  assert.deepEqual(model.changesTo(every, at, () => true), [{ hide: true, frames: "all", photos: every }]);
  assert.deepEqual(model.changesTo(every, { ...at, scope: ["ink"] }, (/** @type {string} */ guid) => guid !== B), [{ hide: true, frames: ["ink"], photos: [A, C] }, { hide: false, frames: ["ink"], photos: [B] }]);
  // Swap, frame by frame: what is hidden is shown and the other way round.
  const places = placesOf([A, null], [B, "ink"]);
  assert.deepEqual(model.changesTo([A, B], at, (/** @type {string} */ guid, /** @type {string} */ name) => !model.hiddenOn(places.get(guid), name)), [{ hide: false, frames: "all", photos: [A] }, { hide: true, frames: ["paper", "pad"], photos: [B] }, { hide: false, frames: ["ink"], photos: [B] }]);
  // One frame is every frame there is; none at all, the list for those to come.
  assert.deepEqual(model.changesTo([C], { scope: ["ink"], names: ["ink"] }, () => true), [{ hide: true, frames: "all", photos: [C] }]);
  assert.deepEqual(model.changesTo(every, { scope: [], names: [] }, () => true), [{ hide: true, frames: "all", photos: every }]);
  assert.deepEqual(model.copyCounts(every, placesOf([A, "ink"], [B, "pad"], [C, null]), "ink", "pad"), { hide: 1, show: 1 });
});

test("gallery model: photos are listed newest first by month; the keys move by rows, over short ones and from month to month", () => {
  assert.deepEqual(model.photosOf([...ALBUM].reverse().concat(/** @type {any} */ ([null, { taken: "2020-01-01" }, ALBUM[0]]))), ALBUM);
  assert.deepEqual(model.photosOf(undefined), []);
  assert.deepEqual(model.monthsOf(ALBUM).map((/** @type {any} */ month) => [month.label, month.photos.length]), [["July 2026", 2], ["June 2026", 1], ["No date", 1]]);
  // Months of 6, 1 and 5 photos in rows of four: 0-3, 4-5 | 6 | 7-10, 11.
  const go = (/** @type {number} */ from, /** @type {string} */ key, ctrl = false) => model.stepIndex([6, 1, 5], from, key, 4, ctrl);
  assert.deepEqual([go(0, "ArrowRight"), go(0, "ArrowLeft"), go(11, "ArrowRight")], [1, 0, 11]);
  assert.deepEqual([go(1, "ArrowDown"), go(3, "ArrowDown"), go(5, "ArrowDown"), go(6, "ArrowDown"), go(9, "ArrowDown"), go(11, "ArrowDown")], [5, 5, 6, 7, 11, 11]);
  assert.deepEqual([go(11, "ArrowUp"), go(9, "ArrowUp"), go(6, "ArrowUp"), go(5, "ArrowUp"), go(2, "ArrowUp")], [7, 6, 4, 1, 2]);
  assert.deepEqual([go(4, "Home"), go(4, "End"), go(4, "Home", true), go(4, "End", true), go(0, "PageDown"), go(11, "PageUp")], [0, 5, 0, 11, 11, 0]);
  assert.deepEqual([go(0, "x"), model.stepIndex([], 0, "ArrowDown", 4)], [null, null]);
});

test("gallery model: what hiding does beyond the list is said: a choice taken back, a frame that may still show it, one with nothing left to show", () => {
  const clients = [{ name: "paper", type: "openpaper" }, { name: "ink", type: "inkplate" }, { name: "pad", type: "ipad", photoGuid: C }];
  const rendering = { paper: { showing: { guid: A }, next: { guid: B } }, ink: { showing: { guid: D }, next: null } };
  const said = (/** @type {any} */ before, /** @type {any} */ after, frames = clients) => model.effectsOf({ before, after, photos: ALBUM, clients: frames, rendering, titleOf });
  assert.deepEqual(said(new Map(), placesOf([A, null], [B, null])), ["The photo that was up next on Hall is hidden now: that choice is taken back.", "Hall may still show a hidden photo until its next fetch."]);
  assert.deepEqual(said(new Map(), placesOf([D, null], [C, "pad"])), ["Kitchen may still show a hidden photo until its next sync.", "Attic may still show a hidden photo until its next sync."]);
  const all = placesOf([A, "ink"], [B, "ink"], [C, "ink"], [D, "ink"]);
  assert.deepEqual(said(placesOf([A, "ink"]), all), ["Kitchen has no photo left to show until you show one again."]);
  assert.deepEqual(said(all, new Map()), [], "shown again: nothing to say");
  assert.deepEqual(said(new Map(), placesOf([A, null], [B, null], [C, null], [D, null]), []), ["No photo is left for a frame to show until you show one again."]);
});

// --- the gallery, over the real server --------------------------------------------------------------------------------

const TOKENS = { ink: "inkplate-token-0123456789abcdef", pad: "ipad-token-0123456789abcdefghij" };

/**
 * The gallery on a real server: `paper` (OpenPaper, Hall), `ink` (Inkplate, Kitchen) and `pad` (iPad, Attic) are paired as asked.
 * @param {import("node:test").TestContext} t @param {Array<"paper"|"ink"|"pad">} [pairs] @param {string} [frame] the frame whose card led here
 * @param {(line: string, go: () => Promise<Response>) => Promise<Response>} [rule] what answers instead of the server, from the start
 */
async function open(t, pairs = [], frame = "", rule) {
  requireNetGuard();
  const dir = await mkdtemp(join(tmpdir(), "pixd212-"));
  const photos = ALBUM.map((photo) => ({ ...photo, width: 4032, height: 3024, file: `/nowhere/${photo.guid}.jpg`, bytes: 1 }));
  const album = {
    photos: () => photos, photo: (/** @type {string} */ guid) => photos.find((photo) => photo.guid === guid),
    setSource() {}, hasSource: () => true, syncNow: async () => ({ ok: true, photos: photos.length, added: 0, removed: 0 }), start() {}, stop() {},
    status: () => ({ set: true, photos: photos.length, lastSyncAt: null, lastOkAt: null, lastError: null, syncing: false }),
  };
  const render = { renderEink: async () => Buffer.from("PNG"), renderWedge: async () => Buffer.from("WEDGE"), thumbnail: async () => Buffer.from("JPEG"), focus: async (/** @type {string} */ _file, /** @type {number} */ width, /** @type {number} */ height) => ({ box: null, faces: 0, decisions: wholePhoto(width, height) }) };
  const frames = new FramesService({ dir, clock: manualClock(Date.parse("2026-12-20T10:00:00Z")), logger: quiet, album: /** @type {any} */ (album), render: /** @type {any} */ (render), zone: "Europe/Vienna" });
  await frames.start();
  const http = new HttpServer({ port: 0, host: "127.0.0.1", webRoot, logger: quiet, position: () => "e-0" });
  registerFrameRoutes(http, frames);
  const base = `http://127.0.0.1:${(await http.start()).port}`;
  /** What the page asks, as "METHOD path" with its body; `rule` may answer instead of the server, or lose its answer. */
  const asks = /** @type {Array<{line: string, body: any}>} */ ([]);
  const net = { rule: rule ?? null };
  const real = globalThis.fetch;
  /** Requests that are out, so a test waits for their answers and not for a time. */
  let out = 0;
  const go = async (/** @type {string} */ path, /** @type {any} */ init) => {
    out += 1;
    try {
      return await real(path.startsWith("/") ? base + path : path, init);
    } finally {
      out -= 1;
    }
  };
  globalThis.fetch = /** @type {any} */ (async (/** @type {string} */ path, /** @type {any} */ init = {}) => {
    if (!path.startsWith("/")) return go(path, init);
    const line = `${init.method ?? "GET"} ${path}`;
    asks.push({ line, body: init.body ? JSON.parse(init.body) : undefined });
    return net.rule ? net.rule(line, () => go(path, init)) : go(path, init);
  });
  t.after(async () => {
    globalThis.fetch = real;
    doc.activeElement = null;
    await frames.stop();
    await http.stop();
    await rm(dir, { recursive: true, force: true });
  });
  /** Another window, or a frame. @param {string} method @param {string} path @param {any} [body] @param {string} [token] */
  const call = async (method, path, body, token) => {
    const response = await go(`/api/v2${path}`, { method, headers: { ...(method === "GET" ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
    assert.ok(response.ok, `${method} ${path} ${response.status}`);
    return /** @type {Promise<any>} */ (response.json());
  };
  for (const name of pairs) {
    if (name === "paper") await call("POST", "/frames/openpaper", { name });
    else {
      await call("POST", `/clients/${name}/pair`, { type: name === "ink" ? "inkplate" : "ipad", code: "482913", release: "1.0" }, TOKENS[name]);
      await call("POST", `/frames/pairing/${name}/accept`, { code: "482913" });
    }
    await call("PATCH", `/frames/clients/${name}`, { displayName: titleOf(name) });
  }
  const root = new El("root");
  const el = new El("div");
  root.append(el);
  const state = { linking: false, data: /** @type {any} */ (null), asked: 0, told: 0, chosen: /** @type {string[]} */ ([]), looks: /** @type {any[]} */ ([]) };
  const page = {
    data: () => state.data,
    linking: () => state.linking,
    questions: () => ({ asked: state.asked, told: state.told }),
    refresh: async () => {
      const mine = ++state.asked;
      const answer = await call("GET", "/frames");
      [state.data, state.told] = [answer, mine];
      gallery.paint();
    },
    choose: async (/** @type {string} */ name, /** @type {string} */ guid) => {
      state.chosen.push(`${name} ${guid}`);
      await call("POST", `/frames/clients/${name}/next`, { photo: guid });
      await page.refresh();
      return { why: "" };
    },
    saveLook: async (/** @type {any[]} */ ...of) => (state.looks.push(of), ""),
    lookField: (/** @type {string} */ _name, /** @type {El} */ select, /** @type {string} */ _guid, /** @type {boolean} */ can) => select[can ? "removeAttribute" : "setAttribute"]("disabled", ""),
    comes: () => "comes with the next sync",
  };
  const gallery = createGallery(el, page);
  gallery.enter(frame);
  await page.refresh();
  /** Until what the page asked for is answered and painted. */
  const settle = async () => { for (let quiet = 0; quiet < 4; quiet = out ? 0 : quiet + 1) await new Promise((done) => setTimeout(done, 2)); };
  await settle();
  const part = (/** @type {string} */ selector) => /** @type {El} */ (el.querySelector(selector));
  const tile = (/** @type {string} */ guid) => part(`.ga-t[data-guid="${guid}"]`);
  const click = async (/** @type {El} */ target, more = {}) => {
    assert.ok(target, "the button is there");
    target.fire("click", more);
    await settle();
  };
  return {
    call, net, asks, page, state, gallery, el, part, tile, click, settle,
    press: (/** @type {string} */ what) => click(part(`[data-ga="${what}"]`)),
    pick: (/** @type {string} */ guid, more = {}) => click(/** @type {El} */ (tile(guid).querySelector(".ga-c")), more),
    chip: (/** @type {string} */ name) => click(part(`[data-ga="scope"][data-name="${name}"]`)),
    listed: () => el.querySelectorAll(".ga-t").map((/** @type {El} */ one) => one.dataset.guid),
    badges: () => Object.fromEntries(el.querySelectorAll(".ga-t").map((/** @type {El} */ one) => [one.dataset.guid.slice(0, 1), one.querySelector(".ga-b").textContent])),
    bar: () => part(".ga-bar").shown,
    steps: () => asks.filter(({ line }) => line === "POST /api/v2/frames/hidden/set").map(({ body }) => body),
    /** Where each photo is hidden, by pixdcon's word: "1 *" for every frame. */
    hidden: async () => (await call("GET", "/frames")).hidden.map((/** @type {any} */ row) => `${row.guid.slice(0, 1)} ${row.frame ?? "*"}`).sort(),
  };
}

test("gallery: with no frame paired every photo of the album is there without opening anything, nothing asks where, and hiding works for the frames to come", async (t) => {
  const g = await open(t);
  assert.deepEqual(g.listed(), [C, A, B, D]);
  assert.deepEqual([g.part(".ga-where").hidden, g.part(".ga-bar").hidden, g.part(".ga-none").hidden], [true, true, true]);
  assert.match(g.part(".ga-show").shown, /^All 4 Shown 4 Hidden 0$/, "nothing can differ");
  await g.pick(A);
  await g.pick(B);
  assert.equal(g.bar(), "2 selected Invert Clear Hide Show only these");
  await g.press("hide");
  assert.deepEqual([g.steps().length, g.steps()[0].changes], [1, [{ hide: true, frames: "all", photos: [A, B] }]]);
  assert.deepEqual([await g.hidden(), g.badges()], [["1 *", "2 *"], { 1: "Hidden", 2: "Hidden", 3: "", 4: "" }]);
  assert.match(g.bar(), /^2 photos hidden\. Undo$/);
  assert.equal(doc.activeElement, null, "the keyboard was not in the bar: it stays where it was");
  // Undo takes back exactly that, and what was selected for it is selected again.
  await g.press("undo");
  assert.deepEqual([await g.hidden(), g.bar()], [[], "2 selected Invert Clear Hide Show only these"]);
  assert.equal(g.steps()[1].undo, g.steps()[0].step);
  // A hidden photo the album no longer has is in no list: it is counted beside the hidden ones.
  await g.call("POST", "/frames/hidden/set", { step: "gone-0001", changes: [{ hide: true, frames: "all", photos: ["99999999-EEEE-4000-8000-000000000009"] }] });
  await g.page.refresh();
  await g.press("clear");
  await g.click(g.part('[data-ga="filter"][data-show="hidden"]'));
  assert.deepEqual([g.part(".ga-none").shown, g.part(".ga-why").shown], ["No photo is hidden.", "1 hidden photo is no longer in the album."]);
});

test("gallery: one line chooses the frames for what is seen and what every action changes; a photo hidden everywhere is shown on one frame in one step", async (t) => {
  const g = await open(t, ["paper", "ink", "pad"]);
  assert.match(g.part(".ga-chips").shown, /^All frames Hall Kitchen Attic$/);
  await g.pick(A);
  await g.press("hide");
  assert.match(g.bar(), /^1 photo hidden on all frames\./);
  await g.chip("ink");
  assert.deepEqual(g.el.querySelectorAll('.ga-chips [aria-pressed="true"]').map((/** @type {El} */ one) => one.shown), ["Kitchen"]);
  await g.pick(A);
  assert.equal(g.bar(), "1 selected Invert Clear Show on Kitchen Show only these on Kitchen", "hidden there: there is nothing to hide");
  await g.press("show");
  assert.deepEqual([g.steps().length, await g.hidden()], [2, ["1 pad", "1 paper"]]);
  // For all frames that photo is different now; it can be listed alone.
  await g.chip("");
  assert.deepEqual([g.badges()[1], g.tile(A).getAttribute("data-state"), g.part(".ga-show").shown], ["Only Kitchen", "mixed", "All 4 Shown 3 Hidden 0 Differs 1"]);
  await g.click(g.part('[data-ga="filter"][data-show="mixed"]'));
  assert.deepEqual(g.listed(), [A]);
  // With one frame nothing can differ, so all are listed; two are chosen by adding one: for these the photo is hidden.
  await g.chip("paper");
  await g.chip("pad");
  assert.deepEqual([g.listed().length, g.badges()[1]], [4, "Hidden"]);
  await g.pick(C);
  assert.equal(g.bar(), "1 selected Hall and Attic Invert Clear Hide on these 2 frames Show only these on these 2 frames", "their names stand once");
  await g.press("clear");
  await g.click(g.part('[data-ga="filter"][data-show="mixed"]'));
  assert.deepEqual([g.listed(), g.part(".ga-none").shown], [[], "Every photo is the same on these frames."]);
});

test("gallery: show only these, swap, copy to other frames and show everything again do in one step what the page said before", async (t) => {
  const g = await open(t, ["paper", "ink", "pad"]);
  await g.chip("ink");
  await g.pick(C);
  await g.pick(B);
  await g.press("only");
  assert.deepEqual([g.steps().length, await g.hidden()], [1, ["1 ink", "4 ink"]]);
  assert.match(g.bar(), /^Only 2 photos shown on Kitchen\./);
  await g.press("menu");
  assert.match(g.part(".ga-menu").shown, /Copy to other frames… Other frames get exactly what Kitchen shows Swap shown and hidden on Kitchen Show everything again 2 photos hidden now, on Kitchen/);
  await g.press("copy");
  const dialog = g.part(".gv-copy");
  assert.match(dialog.shown, /^Copy the choice of Kitchen to Hall 2 photos will be hidden Attic 2 photos will be hidden Cancel Copy$/);
  dialog.querySelectorAll("input")[1].checked = false;
  await g.press("copy-yes");
  assert.deepEqual([g.steps().length, await g.hidden(), g.part(".gv-copy") ?? null], [2, ["1 ink", "1 paper", "4 ink", "4 paper"], null]);
  await g.press("menu");
  await g.press("swap");
  assert.deepEqual([g.steps().length, await g.hidden()], [3, ["1 paper", "2 ink", "3 ink", "4 paper"]]);
  await g.press("undo");
  assert.deepEqual(await g.hidden(), ["1 ink", "1 paper", "4 ink", "4 paper"]);
  await g.chip("");
  await g.press("menu");
  assert.equal(g.part('[data-ga="copy"]').getAttribute("aria-disabled"), "true", "whose choice is copied is one frame's");
  await g.press("reset");
  assert.deepEqual([g.steps().length, await g.hidden()], [5, []]);
});

test("gallery: a step whose answer is lost is asked for once more under its id and carried out once; one that is refused or gets no answer says so and marks nothing", async (t) => {
  const g = await open(t, ["ink"]);
  let lose = 1;
  g.net.rule = async (line, go) => {
    const answer = await go();
    if (line.endsWith("/hidden/set") && lose-- > 0) throw new TypeError("connection lost");
    return answer;
  };
  await g.pick(A);
  await g.press("hide");
  assert.deepEqual([g.steps().length, g.steps()[0].step === g.steps()[1].step, await g.hidden()], [2, true, ["1 *"]], "one frame: hidden for those to come as well");
  assert.match(g.bar(), /^1 photo hidden\. .*Undo$/);
  await g.press("undo");
  assert.deepEqual(await g.hidden(), []);

  g.net.rule = async (line, go) => (line.endsWith("/hidden/set") ? new Response(JSON.stringify({ error: "Not today", code: "invalid_request" }), { status: 400, headers: { "Content-Type": "application/json" } }) : go());
  await g.press("hide");
  assert.equal(g.steps().length, 4, "a refusal is an answer: it is not asked again");
  assert.deepEqual([g.badges()[1], g.tile(A).hasAttribute("data-on")], ["", true]);
  assert.match(g.bar(), /^Not changed: Not today 1 selected Invert Clear Hide/, "said beside the selection, not behind it; nothing of it to undo");
  // The step before it stands, and can still be undone.
  g.net.rule = null;
  await g.press("hide");
  g.net.rule = async (line, go) => (line.endsWith("/hidden/set") ? new Response(JSON.stringify({ error: "Not today", code: "invalid_request" }), { status: 400, headers: { "Content-Type": "application/json" } }) : go());
  await g.click(g.tile(B).querySelector(".ga-o"));
  await g.click(g.part(".gv-row"));
  assert.match(g.part(".gv-note").shown, /^Not changed: Not today$/);
  g.part(".gv").close();
  assert.match(g.bar(), /^1 photo hidden\. .*Undo$/);
  g.net.rule = null;
  await g.press("undo");
  assert.deepEqual([await g.hidden(), g.tile(A).hasAttribute("data-on")], [[], true]);

  g.net.rule = async (line, go) => { if (line.endsWith("/hidden/set")) throw new TypeError("no route"); return go(); };
  await g.press("hide");
  assert.match(g.bar(), /^No answer from pixdcon \(no route\)/);
});

test("gallery: an overview asked for before a step and answered after it takes nothing back; a photo another window changed is kept at Undo, and that is said", async (t) => {
  const g = await open(t, ["ink", "pad"]);
  const old = g.state.data;
  await g.pick(A);
  const refresh = g.page.refresh;
  g.page.refresh = async () => {};
  await g.press("hide");
  g.state.data = old;
  g.gallery.paint();
  assert.equal(g.badges()[1], "Hidden");
  g.page.refresh = refresh;
  await g.call("POST", "/clients/pad/hide", { photo: A, scope: "device" }, TOKENS.pad);
  await g.press("undo");
  assert.match(g.bar(), /^Not undone: 1 photo was changed again meanwhile and stays as it is\./);
  assert.deepEqual(await g.hidden(), ["1 *", "1 pad"]);
});

test("gallery: a photo opened large has a switch for all frames and one per frame, and can be shown next where it is not hidden; stepping keeps the list it was opened from", async (t) => {
  const g = await open(t, ["paper", "ink", "pad"]);
  await g.click(g.tile(A).querySelector(".ga-o"));
  const dialog = () => g.part(".gv");
  const row = (/** @type {string} */ name) => dialog().querySelector(`.gv-row[data-name="${name}"]`);
  const line = (/** @type {string} */ name) => dialog().querySelector(`.gv-f[data-frame="${name}"]`);
  assert.equal(doc.activeElement, dialog().querySelector("h3"), "the keyboard is in the view, on what is always there");
  assert.deepEqual([dialog().open, dialog().querySelector("h3").textContent, dialog().querySelector("img").getAttribute("src")], [true, "2 Jul 2026", `/api/v2/frames/photos/${A}.jpg?size=large`]);
  assert.deepEqual(["", "paper", "ink", "pad"].map((name) => row(name).getAttribute("aria-checked")), ["true", "true", "true", "true"]);
  assert.deepEqual([line("paper") !== null, line("ink") !== null, line("pad")], [true, true, null], "an iPad steps through the album itself");
  assert.equal(dialog().querySelector(".gv-self").textContent, "Attic goes through the album by itself.");
  assert.ok(line("paper").querySelector("select") && !line("ink").querySelector("select"), "a look of its own, where a frame has looks");
  await g.click(row("ink"));
  assert.deepEqual([await g.hidden(), row("").getAttribute("aria-checked"), row("ink").getAttribute("aria-checked")], [["1 ink"], "mixed", "false"]);
  assert.match(dialog().querySelector(".gv-note").shown, /^Hidden on Kitchen\. .*Undo$/);
  assert.deepEqual([line("ink").querySelector("button").getAttribute("aria-disabled"), line("ink").querySelector("small").textContent], ["true", "Hidden on this frame"]);
  // Undo by the keyboard: its button goes, the keyboard stays in the view.
  const undo = dialog().querySelector('.gv-note [data-ga="undo"]');
  undo.focus();
  await g.click(undo);
  assert.deepEqual([await g.hidden(), doc.activeElement === dialog().querySelector("h3")], [[], true]);
  await g.click(row("ink"));
  await g.click(line("ink").querySelector("button"));
  assert.deepEqual(g.state.chosen, [], "it takes no click");
  await g.click(line("paper").querySelector("button"));
  assert.deepEqual([g.state.chosen, line("paper").querySelector("small").textContent, dialog().querySelector(".gv-note").shown], [[`paper ${A}`], "Up next", "Hall shows this photo next."]);
  const select = line("paper").querySelector("select");
  select.value = "vivid";
  select.fire("input");
  await g.settle();
  assert.deepEqual(g.state.looks, [["paper", A, "vivid"]]);
  // While the photos are not to be acted on neither is a look, also one that is still being saved.
  g.state.linking = true;
  g.gallery.paint();
  assert.equal(select.disabled, true);
  select.fire("input");
  await g.settle();
  assert.equal(g.state.looks.length, 1);
  g.state.linking = false;
  g.gallery.paint();
  // The arrow keys step; at the ends there is nowhere to go.
  const large = dialog().querySelector("img");
  dialog().fire("keydown", { key: "ArrowRight" });
  assert.equal(dialog().querySelector("h3").textContent, "14 Jun 2026");
  // The picture of the photo before is gone at once, however long the new one takes: its small one stands in.
  assert.deepEqual([large.isConnected, dialog().querySelectorAll("img").length, dialog().querySelector("img").getAttribute("src"), dialog().querySelector(".gv-pic").style.backgroundImage], [false, 1, `/api/v2/frames/photos/${B}.jpg?size=large`, `url("/api/v2/frames/photos/${B}.jpg")`]);
  dialog().querySelector('.gv-go[data-by="-1"]').focus();
  dialog().fire("keydown", { key: "ArrowLeft" });
  assert.equal(doc.activeElement?.getAttribute("data-by"), "-1");
  dialog().fire("keydown", { key: "ArrowLeft" });
  assert.equal(doc.activeElement, dialog().querySelector("h3"), "its button went with the end of the list");
  assert.deepEqual([dialog().querySelector("h3").textContent, dialog().querySelector('.gv-go[data-by="-1"]').hidden], ["20 Jul 2026", true]);
  dialog().close();
  assert.deepEqual([g.part(".gv") ?? null, doc.activeElement], [null, g.tile(C).querySelector(".ga-o")], "the keyboard is back on the photo it was at");
  // A photo that left the list in its own view takes the tab stop with it: another listed one has it.
  await g.chip("ink");
  await g.click(g.part('[data-ga="filter"][data-show="shown"]'));
  await g.click(g.tile(C).querySelector(".ga-o"));
  await g.click(row("ink"));
  dialog().fire("keydown", { key: "ArrowRight" });
  dialog().fire("keydown", { key: "ArrowLeft" });
  dialog().close();
  // One photo's view closed and another opened before the browser said that the first one closed.
  await g.click(g.tile(B).querySelector(".ga-o"));
  const old = dialog();
  old.open = false;
  await g.click(g.tile(D).querySelector(".ga-o"));
  const both = g.el.querySelectorAll(".gv");
  assert.deepEqual([both.length, both[1].open, both[1].querySelector("h3").textContent], [2, true, "No date"]);
  old.fire("close");
  assert.deepEqual([g.el.querySelectorAll(".gv").length, dialog().querySelector("h3").textContent], [1, "No date"]);
  dialog().close();
  assert.deepEqual([g.tile(C) ?? null, g.el.querySelectorAll('.ga-o[tabindex="0"]').length, doc.activeElement?.isConnected], [null, 1, true]);
});

test("gallery: only what is listed is selected: a photo that leaves the list with another choice of frames is not in the next step", async (t) => {
  const g = await open(t, ["paper", "ink"]);
  await g.call("POST", "/frames/hidden/set", { step: "before-01", changes: [{ hide: true, frames: ["paper"], photos: [A] }] });
  await g.page.refresh();
  await g.chip("ink");
  await g.click(g.part('[data-ga="filter"][data-show="shown"]'));
  await g.pick(A);
  await g.pick(B);
  await g.chip("");
  assert.deepEqual([g.listed().includes(A), g.bar()], [false, "1 selected Invert Clear Hide on all frames Show only these on all frames"]);
  await g.press("only");
  assert.deepEqual(await g.hidden(), ["1 *", "1 paper", "3 *", "4 *"], "A is hidden like every photo but B");
});

test("gallery: the last action counts also over what this page does not know yet: a frame changed a photo a moment ago", async (t) => {
  const g = await open(t, ["ink", "pad"]);
  await g.call("POST", "/clients/pad/hide", { photo: A, scope: "device" }, TOKENS.pad);
  await g.page.refresh();
  await g.call("POST", "/clients/pad/unhide", { photo: A, scope: "device" }, TOKENS.pad);
  await g.pick(A);
  await g.press("hide");
  assert.deepEqual([await g.hidden(), g.badges()[1]], [["1 *"], "Hidden"]);
});

test("gallery: Copy does what the question said or asks again: something hidden meanwhile on either frame is in the new question, never overwritten unasked; a large album goes to several frames in one step", async (t) => {
  const g = await open(t, ["paper", "ink", "pad"]);
  await g.call("POST", "/frames/hidden/set", { step: "before-01", changes: [{ hide: true, frames: ["ink"], photos: [A] }] });
  await g.page.refresh();
  await g.chip("ink");
  await g.press("menu");
  await g.press("copy");
  assert.match(g.part(".gv-copy").shown, /^Copy the choice of Kitchen to Hall 1 photo will be hidden Attic 1 photo will be hidden/);
  const ticks = () => g.part(".gv-copy").querySelectorAll("input").map((/** @type {El} */ box) => box.checked);
  g.part(".gv-copy").querySelectorAll("input")[0].checked = false;
  const first = g.part(".gv-copy");
  // The iPad hides B itself while the question is open.
  await g.call("POST", "/clients/pad/hide", { photo: B, scope: "device" }, TOKENS.pad);
  await g.press("copy-yes");
  assert.deepEqual(await g.hidden(), ["1 ink", "2 pad"], "nothing was changed");
  assert.match(g.part(".gv-copy").shown, /to Something was hidden or shown again meanwhile\. .* Hall 1 photo will be hidden Attic 1 photo will be hidden, 1 photo shown again/);
  assert.deepEqual([ticks(), g.bar()], [[false, true], ""], "the frame that was not to get it still is not; the question says why it is asked again");
  g.part(".gv-copy").querySelectorAll("input")[0].checked = true;
  // A dialog's word that it closed comes late in a browser: the one before says nothing of the one that is open.
  g.part(".gv-copy").listeners.forEach(({ type }) => assert.equal(type, "close"));
  first.fire("close");
  await g.press("copy-yes");
  assert.deepEqual([await g.hidden(), g.part(".gv-copy") ?? null], [["1 ink", "1 pad", "1 paper"], null]);
  assert.match(g.bar(), /^Hall and Attic now show the same photos as Kitchen\./);
  assert.deepEqual(g.steps().at(-1).changes, [{ hide: false, frames: ["paper", "pad"], photos: [C, B, D] }, { hide: true, frames: ["paper", "pad"], photos: [A] }], "each photo once, however many frames");
});

test("gallery: photos of an album that is being replaced are not acted on: nothing can be changed until the new album's are here, also when they cannot be had at first", async (t) => {
  const g = await open(t, ["ink", "pad"]);
  await g.chip("ink");
  await g.press("menu");
  await g.press("copy");
  /** @param {Record<string, unknown>} more */
  const album = async (more) => {
    g.state.data = { ...g.state.data, album: { ...g.state.data.album, ...more } };
    g.gallery.paint();
    await g.settle();
  };
  // The link is being changed: pixdcon may have the new album before this page hears of it.
  g.state.linking = true;
  g.gallery.paint();
  assert.equal(g.part(".gv-copy") ?? null, null, "the open question is about photos that go");
  await g.pick(A);
  assert.equal(g.part(".ga-bar").hidden, true);
  g.state.linking = false;
  g.gallery.paint();
  await g.press("menu");
  await g.press("copy");
  // The new album is on its way; until it is through pixdcon lists the photos of the one before, and says so.
  await album({ source: "photos-shared-album", url: "https://new.example/", transitioning: true });
  assert.equal(g.part(".gv-copy") ?? null, null, "the open question is about photos that go");
  assert.match(g.part(".ga-why").shown, /^The album is being replaced\./);
  await g.pick(A);
  assert.equal(g.part(".ga-bar").hidden, true);
  await g.click(g.tile(A).querySelector(".ga-o"));
  await g.click(g.part(".gv-row"));
  assert.deepEqual([g.steps().length, g.part('.gv-f[data-frame="ink"] button').getAttribute("aria-disabled")], [0, "true"]);
  g.part(".gv").close();
  // It is through, but its photos cannot be had.
  g.net.rule = async (line, go) => { if (line === "GET /api/v2/frames/photos") throw new TypeError("no route"); return go(); };
  await album({ transitioning: false, lastOkAt: 9 });
  assert.match(g.part(".ga-why").shown, /^The album is being replaced\./);
  await g.pick(A);
  assert.equal(g.part(".ga-bar").hidden, true);
  await g.press("menu");
  assert.deepEqual(["swap", "reset"].map((what) => g.part(`[data-ga="${what}"]`).getAttribute("aria-disabled")), ["true", "true"]);
  assert.equal(g.part('[data-ga="all"]').getAttribute("aria-disabled"), "true");
  await g.press("menu");
  // The album's link is removed while a question about its photos is open.
  g.net.rule = null;
  const other = await open(t, ["ink", "pad"]);
  await other.chip("ink");
  await other.press("menu");
  await other.press("copy");
  other.state.data = { ...other.state.data, album: { set: false, photos: 0 } };
  other.gallery.paint();
  assert.equal(other.part(".gv-copy") ?? null, null);
});

test("gallery: how a step went is said for the frames and the photo it was taken with, whatever is chosen or open when the answer comes", async (t) => {
  const g = await open(t, ["paper", "ink"]);
  /** @type {() => void} */
  let release = () => {};
  g.net.rule = (line, go) => (line.endsWith("/hidden/set") ? new Promise((done) => (release = () => done(go()))) : go());
  await g.chip("ink");
  await g.pick(A);
  await g.press("hide");
  assert.equal(g.bar(), "Saving…");
  assert.equal(g.part('[data-ga="month"]').getAttribute("aria-disabled"), "true", "nothing else is started meanwhile");
  await g.chip("");
  release();
  await g.settle();
  assert.match(g.bar(), /^1 photo hidden on Kitchen\./);
  // In a photo's own view: stepped on meanwhile, the next photo has no word of it; the page has, with Undo.
  await g.click(g.tile(C).querySelector(".ga-o"));
  const dialog = () => g.part(".gv");
  await g.click(dialog().querySelector('.gv-row[data-name="paper"]'));
  dialog().fire("keydown", { key: "ArrowRight" });
  release();
  await g.settle();
  assert.deepEqual([dialog().querySelector("h3").textContent, dialog().querySelector(".gv-note").shown], ["2 Jul 2026", ""]);
  assert.match(g.bar(), /^Hidden on Hall\. .*Undo$/);
  // A choice of the next photo that failed after the view moved on is not lost: the page names the photo.
  /** @type {(answer: any) => void} */
  let fail = () => {};
  g.page.choose = () => new Promise((done) => (fail = done));
  await g.click(dialog().querySelector('.gv-f[data-frame="paper"] button'));
  dialog().fire("keydown", { key: "ArrowRight" });
  fail({ why: "Not chosen: pixdcon did not answer in time" });
  await g.settle();
  assert.match(g.bar(), /^Photo taken 2 Jul 2026: Not chosen: pixdcon did not answer in time Hidden on Hall\. .*Undo$/, "beside the last step, whose Undo stays");
  await g.press("dismiss-trouble");
  assert.match(g.bar(), /^Hidden on Hall\. .*Undo$/);
});

test("gallery: shown again on one frame a photo can be shown next there at once; while a test card is up any photo can, also the one that would come anyway", async (t) => {
  const g = await open(t, ["paper", "ink"]);
  await g.call("POST", "/frames/hidden/set", { step: "before-01", changes: [{ hide: true, frames: "all", photos: [A] }] });
  await g.page.refresh();
  await g.click(g.tile(A).querySelector(".ga-o"));
  const button = () => g.part('.gv-f[data-frame="paper"]').querySelector("button");
  assert.equal(button().getAttribute("aria-disabled"), "true");
  await g.click(g.part('.gv-row[data-name="paper"]'));
  assert.deepEqual([await g.hidden(), button().getAttribute("aria-disabled")], [["1 ink"], null]);
  await g.click(button());
  assert.equal(button().getAttribute("aria-disabled"), "true", "it is up next");
  await g.call("POST", "/frames/clients/paper/test-card");
  await g.page.refresh();
  await g.settle();
  assert.equal(button().getAttribute("aria-disabled"), null);
  await g.click(button());
  assert.equal((await g.call("GET", "/frames")).clients.find((/** @type {any} */ one) => one.name === "paper").testCard, false, "choosing it ends the test card");
});

test("gallery: off the Photos page it asks for nothing and builds nothing, also when its part is shown with a frame's card", async (t) => {
  const g = await open(t, ["ink"]);
  g.gallery.leave();
  const before = g.asks.length;
  g.state.data = { ...g.state.data, album: { ...g.state.data.album, photos: 9, lastOkAt: 7 } };
  g.gallery.paint();
  await g.settle();
  assert.equal(g.asks.length, before);
  g.gallery.enter("");
  g.gallery.paint();
  await g.settle();
  assert.deepEqual(g.asks.slice(before).map(({ line }) => line).filter((/** @type {string} */ line) => line.endsWith("/frames/photos")), ["GET /api/v2/frames/photos"]);
});

test("gallery: opened from a frame's card that frame is chosen: what it shows now and next is marked, and what it would not show although nobody hid it, with why; a frame that is removed is no longer chosen", async (t) => {
  const g = await open(t, ["paper", "ink"], "paper");
  assert.deepEqual([g.part('.ga-chips [aria-pressed="true"]').shown, g.part(".ga-back").getAttribute("href"), g.part(".ga-back").shown], ["Hall", "#/displays/~paper", "Hall"]);
  await g.call("POST", "/frames/clients/paper/next", { photo: B });
  // The album's photos lie across; the frame hangs upright and takes only its own format: it says so on each.
  await g.page.refresh();
  assert.equal(g.badges()[2], "Up next");
  await g.call("PATCH", "/frames/clients/paper", { settings: { match_orientation: true } });
  await g.page.refresh();
  await g.settle();
  assert.match(g.part(".ga-why").shown, /^No photo matches the format of Hall, so it shows all of them\.$/);
  const offer = g.net;
  offer.rule = async (line, go) => (line === "GET /api/v2/frames/clients/paper/photos" ? new Response(JSON.stringify({ photos: [ALBUM[2]], renders: {}, excluded: { [A]: "format", [C]: "format", [D]: "unreadable" } }), { headers: { "Content-Type": "application/json" } }) : go());
  g.state.data = { ...g.state.data, clients: g.state.data.clients.map((/** @type {any} */ one) => (one.name === "paper" ? { ...one, orientationFallback: false, settingsRev: 99 } : one)) };
  g.gallery.paint();
  await g.settle();
  assert.deepEqual([g.badges(), g.part(".ga-why").shown], [{ 1: "Other format", 2: "Up next", 3: "Other format", 4: "Not readable" }, "Hall leaves out 2 in another format and 1 not readable."]);
  await g.call("DELETE", "/frames/clients/paper");
  await g.page.refresh();
  assert.deepEqual([g.part(".ga-where").hidden, g.part(".ga-back").hidden, g.badges()[1]], [true, true, ""], "one frame is left: nothing asks where");
});

test("gallery: the keyboard: one tab stop; the arrows move, Space selects, Enter is the button's own click, Escape takes the selection back; Shift selects up to there; a month and all of them are selected at once", async (t) => {
  const g = await open(t, ["ink"]);
  const opener = (/** @type {string} */ guid) => g.tile(guid).querySelector(".ga-o");
  const stops = () => g.el.querySelectorAll('.ga-o[tabindex="0"]').map((/** @type {El} */ one) => one.parent?.dataset.guid);
  assert.deepEqual(stops(), [C]);
  opener(C).focus();
  assert.equal(opener(C).fire("keydown", { key: "ArrowRight" }).prevented, true);
  assert.deepEqual([stops(), doc.activeElement === opener(A)], [[A], true]);
  assert.equal(opener(A).fire("keydown", { key: "Enter" }).prevented, false);
  opener(A).fire("keydown", { key: " " });
  assert.deepEqual([g.bar(), opener(A).getAttribute("aria-label")], ["1 selected Invert Clear Hide Show only these", "Photo taken 2 Jul 2026, selected"]);
  await g.pick(D, { shiftKey: true });
  assert.match(g.bar(), /^3 selected/);
  opener(D).fire("keydown", { key: "Escape" });
  assert.equal(g.part(".ga-bar").hidden, true);
  await g.press("month");
  assert.match(g.bar(), /^2 selected/);
  await g.press("invert");
  assert.deepEqual(g.el.querySelectorAll(".ga-t[data-on]").map((/** @type {El} */ one) => one.dataset.guid), [B, D]);
  await g.press("all");
  assert.match(g.bar(), /^4 selected/);
  await g.press("all");
  assert.equal(g.part(".ga-bar").hidden, true);
});

test("gallery: a tile is kept by its photo and its picture asked for once, small; the list that could not be loaded says so with Try again", async (t) => {
  const g = await open(t, ["ink"]);
  const before = g.tile(A);
  assert.equal(before.querySelector("img").getAttribute("src"), `/api/v2/frames/photos/${A}.jpg`);
  await g.pick(C);
  await g.press("hide");
  await g.click(g.part('[data-ga="filter"][data-show="shown"]'));
  assert.deepEqual([g.listed(), g.tile(A) === before], [[A, B, D], true]);
  // Its picture may arrive while it is not listed: it says so all the same when it is listed again.
  const away = g.tile(B);
  await g.click(g.part('[data-ga="filter"][data-show="hidden"]'));
  assert.equal(away.isConnected, false);
  /** @type {El} */ (away.querySelector("img")).fire("load");
  await g.click(g.part('[data-ga="filter"][data-show="all"]'));
  assert.deepEqual([g.tile(B) === away, away.hasAttribute("data-loaded")], [true, true]);
  // Tiles near the window alone are asked for where a browser can say which those are.
  const source = await readFile(resolve(webRoot, "frames/gallery.js"), "utf8");
  assert.match(source, /new IntersectionObserver\([\s\S]*?\{ rootMargin: NEAR \}\)/);

  // Not again and again: Try again asks at once, and the page by itself after a while.
  const lists = () => failing.asks.filter(({ line }) => line === "GET /api/v2/frames/photos").length;
  // What an album says of a photo is written as text.
  const odd = await open(t, [], "", async (line, go) => (line === "GET /api/v2/frames/photos" ? new Response(JSON.stringify({ photos: [{ guid: 'a"<b>', taken: "<i>x</i>" }] }), { headers: { "Content-Type": "application/json" } }) : go()));
  assert.deepEqual([odd.el.querySelector(".ga-d").textContent, odd.el.querySelectorAll(".ga-d i").length, odd.listed()], ["<i>x</i>", 0, ['a"<b>']]);

  const failing = await open(t, [], "", async (line, go) => { if (line === "GET /api/v2/frames/photos") throw new TypeError("no route"); return go(); });
  assert.deepEqual([failing.listed(), lists()], [[], 1]);
  assert.match(failing.part(".ga-none").shown, /^The photos could not be loaded: no route.*Try again$/);
  failing.net.rule = null;
  await failing.page.refresh();
  assert.equal(lists(), 1);
  await failing.press("retry");
  assert.deepEqual([failing.listed(), failing.part(".ga-none").hidden, lists()], [[C, A, B, D], true, 2]);
});

test("gallery: its stylesheet: loaded after the frames' own; a hidden photo is greyed; every class it writes has a rule; what moves stops under reduced motion", async () => {
  const [css, index, source] = await Promise.all(["frames/gallery.css", "index.html", "frames/gallery.js"].map((file) => readFile(resolve(webRoot, file), "utf8")));
  assert.ok(index.indexOf('href="/frames/frames.css"') < index.indexOf('href="/frames/gallery.css"'));
  assert.match(css, /\.ga-t\[data-state="hidden"\]\[data-loaded\] \.ga-o img\{opacity:\.3;filter:grayscale\(1\)\}/);
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)/);
  const classes = new Set([...source.matchAll(/class="((?:ga|gv)[^"$]*)/g)].flatMap(([, names]) => names.split(/\s+/)).filter((name) => /^g[av]-?\w/.test(name)));
  const hooks = new Set(["ga-choice", "ga-list", "ga-live", "ga-mn", "gv-on", "gv-next", "gv-nexts", "gv-look"]);
  assert.deepEqual([...classes].filter((name) => !new RegExp(`\\.${name}(?![\\w-])`).test(css) && !hooks.has(name)), []);
});
