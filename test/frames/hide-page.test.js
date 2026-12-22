/**
 * PIXD-200: hiding photos and showing them again on the page, in the photo chooser. The page's own code (picker.js,
 * and from frames.js's source the chooser's hiding view with the page's click and key handlers and its refresh)
 * against the real in-process server, in a document just large enough for it (test/helpers/page-dom.js). The album
 * and the renderer are stand-ins with synthetic photos; nothing is drawn, so what the view looks like is not tested
 * here.
 *
 * Owner: UI worker.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { HttpServer } from "../../src/api/http-server.js";
import { manualClock } from "../../src/core/clock.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";
import { FramesService } from "../../src/frames/service.js";
import { decodeSent } from "../../src/frames/sent-photos.js";
import { esc, grouped } from "../../web/js/format.js";
import { taken } from "../../web/frames/dates.js";
import { requireNetGuard } from "../helpers/harness.js";
import { wholePhoto } from "../helpers/openpaper-frame.js";
import { CSS, El, doc, fromHtml } from "../helpers/page-dom.js";

/** @type {any} */ const { icon, setAttr, setClass, setHtml } = await import(new URL("../../web/js/dom.js", import.meta.url).href);
/** @type {any} */ const picker = await import(new URL("../../web/frames/picker.js", import.meta.url).href);
/** @type {any} */ const parts = await import(new URL("../../web/frames/parts.js", import.meta.url).href);
/** @type {any} */ const api = await import(new URL("../../web/frames/api.js", import.meta.url).href);
const webRoot = resolve(fileURLToPath(new URL("../../web", import.meta.url)));
const framesSource = await readFile(resolve(webRoot, "frames/frames.js"), "utf8");
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const TOKEN = "inkplate-token-0123456789abcdef";

const A = "11111111-AAAA-4000-8000-000000000001";
const B = "22222222-BBBB-4000-8000-000000000002";
const C = "33333333-CCCC-4000-8000-000000000003";
/** The n-th of the album's other photos, taken in 2010. @param {number} n */
const D = (n) => `${String(n).padStart(8, "0")}-DDDD-4000-8000-000000000000`;

/** @param {string} name @returns {string} the source of a top-level function of frames.js */
function functionSource(name) {
  const start = framesSource.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `function ${name}`);
  return framesSource.slice(start, framesSource.indexOf("\n}\n", start) + 2);
}

// --- the server: the real frames service and routes, an album of synthetic photos -------------------------------------

/**
 * A (2023), B (2021), C (2024) and `extra` more, taken a day apart from 2010-01-01 on. Newest first that is C, A,
 * B, then D(extra - 1) … D(0).
 * @param {number} extra
 */
function fakeAlbum(extra) {
  const photos = [
    { guid: A, taken: "2023-07-01" },
    { guid: B, taken: "2021-02-14" },
    { guid: C, taken: "2024-05-17" },
    ...Array.from({ length: extra }, (_, i) => ({ guid: D(i), taken: new Date(Date.UTC(2010, 0, 1 + i)).toISOString().slice(0, 10) })),
  ].map((photo) => ({ ...photo, width: 4032, height: 3024, file: `/nowhere/${photo.guid}.jpg`, bytes: 1 }));
  return {
    photos: () => photos,
    photo: (/** @type {string} */ guid) => photos.find((photo) => photo.guid === guid),
    setSource() {},
    hasSource: () => true,
    syncNow: async () => ({ ok: true, photos: photos.length, added: 0, removed: 0 }),
    start() {},
    stop() {},
    status: () => ({ set: true, photos: photos.length, lastSyncAt: null, lastOkAt: null, lastError: null, syncing: false, url: "https://www.icloud.com/sharedalbum/#synthetic" }),
  };
}

const fakeRender = () => ({
  renderEink: async () => Buffer.from("PNG"),
  renderWedge: async () => Buffer.from("WEDGE"),
  sentPhoto: decodeSent,
  focus: async (/** @type {string} */ _file, /** @type {number} */ width, /** @type {number} */ height) => ({ box: null, faces: 0, decisions: wholePhoto(width, height) }),
  thumbnail: async () => Buffer.from("JPEG"),
});

/** @param {import("node:test").TestContext} t @param {{photos?: number}} [options] how many photos beside A, B and C */
async function server(t, options = {}) {
  requireNetGuard();
  const dir = await mkdtemp(join(tmpdir(), "pixd200-"));
  const clock = manualClock(Date.parse("2026-12-20T10:00:00Z"));
  const frames = new FramesService({ dir, clock, logger: quiet, album: /** @type {any} */ (fakeAlbum(options.photos ?? 3)), render: /** @type {any} */ (fakeRender()), zone: "Europe/Vienna" });
  await frames.start();
  const http = new HttpServer({ port: 0, host: "127.0.0.1", webRoot, logger: quiet, position: () => "e-0" });
  registerFrameRoutes(http, frames);
  const base = `http://127.0.0.1:${(await http.start()).port}`;
  t.after(async () => {
    await frames.stop();
    await http.stop();
    await rm(dir, { recursive: true, force: true });
  });
  /** Another browser tab, or a frame: straight to pixdcon. @param {string} method @param {string} path @param {{token?: string, body?: unknown}} [more] */
  const call = async (method, path, more = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(more.token ? { Authorization: `Bearer ${more.token}` } : {}), ...(method === "GET" ? {} : { "Content-Type": "application/json" }) },
      body: method === "GET" ? undefined : JSON.stringify(more.body ?? {}),
    });
    return { status: response.status, body: /** @type {any} */ (await response.json()) };
  };
  /** An Inkplate, paired, called Kitchen. */
  const inkplate = async () => {
    await call("POST", "/api/v2/clients/inkplate6/pair", { token: TOKEN, body: { type: "inkplate", code: "482913", release: "1.0" } });
    assert.equal((await call("POST", "/api/v2/frames/pairing/inkplate6/accept", { body: { code: "482913" } })).status, 200);
    assert.equal((await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { displayName: "Kitchen" } })).status, 200);
  };
  /** The left-out lists as pixdcon has them: "<guid> <all, or the frame>", sorted. */
  const hidden = async () => (await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ row) => `${row.guid} ${row.frame ?? "all"}`).sort();
  return { base, clock, frames, call, inkplate, hidden };
}

// --- the page: frames.js's own chooser code over that server ------------------------------------------------------------

/**
 * The page on that server: its requests go there and are listed; its hiding view is opened by the buttons the page
 * has for it (the album's, and one on a frame's card), and clicked and typed in through the page's own handlers.
 *
 * @param {import("node:test").TestContext} t @param {Awaited<ReturnType<typeof server>>} s
 */
async function page(t, s) {
  const real = globalThis.fetch;
  /** @type {Array<{line: string, body: any}>} */
  const requests = [];
  const hooks = {
    /** Before a request goes out: throws when it never reaches pixdcon. @type {(line: string) => unknown} */ before: () => {},
    /** Before its answer reaches the page: throws when the answer is lost, waits when it is late. @type {(line: string) => unknown} */ answered: () => {},
  };
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => {
    if (!String(url).startsWith("/")) return real(url, init);
    const line = `${init.method} ${url}`;
    requests.push({ line, body: init.body ? JSON.parse(init.body) : undefined });
    await hooks.before(line);
    const response = await real(s.base + url, init);
    await hooks.answered(line);
    return response;
  });
  doc.activeElement = null;
  // The part: the album's actions with "Hide photos", and the line that counts the hidden photos.
  const root = new El("root");
  root.innerHTML = `<div class="fx-list"></div><section class="fx-album"><div class="fa-acts"><button class="btn" type="button" data-act="hide" aria-haspopup="dialog">Hide photos</button></div><p class="fa-hidden"></p></section>`;
  /** @type {Map<string, any>} */
  const cards = new Map();
  const shelf = { uid: "fxa", el: root, frame: null, picker: /** @type {any} */ (null), picking: false, choosing: "" };
  let painted = 0;
  /** @type {any} */
  const context = {
    ...picker,
    PICKER_PAGE: picker.PAGE,
    call: api.call, reason: api.reason,
    data: null, cards, shelf,
    // What refresh() counts.
    asked: 0, answered: 0, told: 0, asking: 0, lastAskedAt: 0, lastAnswerAt: 0, loadError: "", setFrames() {},
    // What the page's render does for the chooser: the album's line and view (paintAlbum), each card's view (paintPanel).
    render: () => {
      painted += 1;
      const line = root.querySelector(".fa-hidden");
      setHtml(line, parts.hiddenSummaryHtml(context.data?.hidden ?? []));
      for (const card of cards.values()) card.frame = context.data.clients.find((/** @type {any} */ frame) => frame.name === card.frame.name) ?? card.frame;
      context.paintPicker(shelf);
      for (const card of cards.values()) context.paintPicker(card);
    },
    document: doc, Element: El, HTMLElement: El, CSS,
    esc, icon, setAttr, setClass, setHtml, fromHtml, grouped, taken, plural: parts.plural, Date,
  };
  const names = ["refresh", "keepFocus", "pickerMarks", "paintPicker", "hiddenRows", "frameTitle", "listHidden", "loadHiding", "openHide", "paintHide", "hideStep", "hideClick", "focusPicked", "closePicker", "loadPicker", "pickerClick", "pickerKey", "showAgain", "onClick", "onKeydown"];
  runInNewContext(names.map(functionSource).join("\n"), context);
  t.after(() => {
    globalThis.fetch = real;
    doc.activeElement = null;
  });
  await context.refresh();

  /** A frame's card, with its "Hide photos" button as the page writes it. @param {string} name */
  const card = (name) => {
    const el = new El("article");
    el.setAttribute("class", "fx-card");
    root.querySelector(".fx-list").append(el);
    el.innerHTML = `<div class="fp-cmds2"><button class="btn fb" type="button" data-act="hide" data-name="${name}" aria-haspopup="dialog"><span>Hide photos</span></button></div>`;
    const one = { uid: `fx${cards.size + 1}`, el, frame: context.data.clients.find((/** @type {any} */ frame) => frame.name === name), picker: /** @type {any} */ (null), picking: false, choosing: "" };
    assert.ok(one.frame, `the frame ${name}`);
    cards.set(name, one);
    return one;
  };
  /** A click, as the page's listener gets it. @param {any} target */
  const click = (target) => context.onClick({ target, detail: 1 });
  /** A key, as the page's listener gets it. @param {string} key @param {any} target @param {Record<string, unknown>} [more] */
  const press = (key, target, more = {}) => {
    const event = { key, target, isComposing: false, keyCode: 0, ctrlKey: false, metaKey: false, prevented: 0, preventDefault() { this.prevented += 1; }, ...more };
    context.onKeydown(event);
    return event;
  };
  /**
   * What a person sees of an open hiding view.
   * @param {any} host the album's (`shelf`) or a card
   */
  const view = (host) => {
    const dialog = /** @type {El} */ (host.picker.dialog);
    const tiles = () => /** @type {El[]} */ (dialog.querySelectorAll("button.pp-tile"));
    /** @param {string} guid @returns {El} */
    const tile = (guid) => /** @type {El} */ (tiles().find((one) => one.getAttribute("data-guid") === guid) ?? assert.fail(`a tile of ${guid} on this page`));
    const button = (/** @type {string} */ selector) => /** @type {El} */ (dialog.querySelector(selector) ?? assert.fail(selector));
    return {
      dialog, tiles, tile, button,
      guids: () => tiles().map((one) => one.getAttribute("data-guid")),
      /** The line under a photo's date: where it is hidden. @param {string} guid */
      where: (guid) => tile(guid).querySelector(".pp-where").textContent,
      /** The ticked photos on this page. */
      ticked: () => tiles().filter((one) => one.getAttribute("aria-checked") === "true").map((one) => one.getAttribute("data-guid")),
      greyed: () => tiles().filter((one) => one.hasAttribute("data-hidden")).map((one) => one.getAttribute("data-guid")),
      said: () => button(".pp-said").shown,
      undo: () => /** @type {El|null} */ (dialog.querySelector('[data-act="pp-undo"]')),
      count: () => button(".pp-n").textContent,
      /** Which of the foot's steps take a click, by the words on them. */
      steps: () => /** @type {El[]} */ (dialog.querySelectorAll(".pp-acts .btn")).map((one) => `${one.textContent}${one.getAttribute("aria-disabled") === "true" ? " (off)" : ""}`),
      step: (/** @type {string} */ words) => /** @type {El} */ (/** @type {El[]} */ (dialog.querySelectorAll(".pp-acts .btn")).find((one) => one.textContent === words) ?? assert.fail(`the button ${words}`)),
      show: (/** @type {string} */ which) => button(`[data-show="${which}"]`),
    };
  };
  const hideButton = /** @type {El} */ (root.querySelector('.fa-acts [data-act="hide"]'));
  /** The requests since the last look, without the page's own polls of the overview. */
  const sent = () => requests.splice(0).filter(({ line }) => line !== "GET /api/v2/frames");
  return { context, root, shelf, cards, card, click, press, view, hideButton, hooks, requests, sent, painted: () => painted };
}

/** @param {unknown} value @returns {any} a value of the page's realm as one of this file's (the VM has its own Array and Object) */
const plain = (value) => JSON.parse(JSON.stringify(value));

// --- picker.js: what the hiding view is made of ------------------------------------------------------------------------

test("hide photos: a tile of the hiding view is a checkbox with a box for its tick and a line for where it is hidden; the chooser's own tile is as it was", () => {
  const photos = [{ guid: A, taken: "2023-07-01" }, { guid: B, taken: "" }];
  const html = picker.tilesHtml(photos, 0, "", "hide");
  const tiles = [...html.matchAll(/<button class="pp-tile"[\s\S]*?<\/button>/g)].map(([tile]) => tile);
  assert.equal(tiles.length, 2);
  assert.match(tiles[0], new RegExp(`^<button class="pp-tile" type="button" role="checkbox" aria-checked="false" tabindex="-1" data-act="pp-pick" data-name="" data-guid="${A}" data-i="0">`));
  // The picture is the album's thumbnail, as in the chooser; then the tick's box, the date, and the line.
  assert.match(tiles[0], new RegExp(`<span class="pp-img"><img alt="" loading="lazy" decoding="async" src="/api/v2/frames/photos/${A}\\.jpg"></span><span class="pp-check"><svg class="i " aria-hidden="true"><use href="#i-check"/></svg></span><span class="pp-cap"><span class="pp-date">1 Jul 2023</span><span class="pp-badge"></span></span><span class="pp-where"></span></button>$`));
  assert.match(tiles[1], /<span class="pp-date">No date<\/span>/);
  // To choose a photo the tile is the radio button it was: no tick box, no line. Not a character of it changed.
  const chosen = picker.tilesHtml([{ guid: A, taken: "2023-07-01" }], 0, "paper");
  assert.equal(chosen, `<button class="pp-tile" type="button" role="radio" aria-checked="false" tabindex="-1" data-act="pp-pick" data-name="paper" data-guid="${A}" data-i="0"><span class="pp-img"><img alt="" loading="lazy" decoding="async" src="/api/v2/frames/photos/${A}.jpg"></span><span class="pp-cap"><span class="pp-date">1 Jul 2023</span><span class="pp-badge"></span></span></button>`);
  assert.equal(picker.tilesHtml([{ guid: A, taken: "2023-07-01" }], 0, "paper", "choose"), chosen);
  // An OpenPaper photo's renders are the chooser's matter, not the hiding view's.
  assert.doesNotMatch(picker.tilesHtml([{ guid: A, taken: "2023-07-01", renders: [] }], 0, "paper", "hide"), /pp-rk|pp-own/);
});

test("hide photos: where a photo is hidden is said in words: for all frames, for a frame by its name, or both; a screen reader hears it with the photo", () => {
  const rows = [
    { guid: A, scope: "all", frame: null, at: 3 },
    { guid: A, scope: "frame", frame: "inkplate6", at: 2 },
    { guid: B, scope: "frame", frame: "paper", at: 1 },
    { guid: B, scope: "frame", frame: "inkplate6", at: 1 },
    // What is no entry is left out.
    { guid: C, scope: "frame", frame: null, at: 1 }, null, { scope: "all" },
  ];
  const places = picker.hiddenPlaces(rows);
  assert.deepEqual([...places], [[A, { all: true, frames: ["inkplate6"] }], [B, { all: false, frames: ["inkplate6", "paper"] }]]);
  assert.equal(picker.hiddenPlaces(undefined).size, 0);
  const titleOf = (/** @type {string} */ name) => ({ inkplate6: "Kitchen", paper: "Hall <1>" })[name] ?? name;
  assert.deepEqual(picker.whereHidden(places.get(A), titleOf), { line: "Hidden for all frames + Kitchen", label: "hidden for all frames and for Kitchen" });
  assert.deepEqual(picker.whereHidden(places.get(B), titleOf), { line: "Hidden for Kitchen + Hall <1>", label: "hidden for Kitchen and for Hall <1>" });
  assert.deepEqual(picker.whereHidden({ all: true, frames: [] }, titleOf), { line: "Hidden for all frames", label: "hidden for all frames" });
  assert.deepEqual(picker.whereHidden(undefined, titleOf), { line: "", label: "" });
  // A tile: ticked or not, hidden or not, and the marks of the frame the view was opened from.
  const photo = { guid: A, taken: "2023-07-01" };
  const base = { marked: new Set([A]), active: 4, titleOf };
  assert.deepEqual(picker.hideTileState(photo, 4, { ...base, now: A, place: places.get(A) }), {
    mark: "now", badge: "Now", label: "Photo taken 1 Jul 2023, on the frame now, hidden for all frames and for Kitchen", checked: true, tabindex: "0", hidden: true, where: "Hidden for all frames + Kitchen",
  });
  assert.deepEqual(picker.hideTileState(photo, 5, { ...base, marked: new Set(), next: A }), { mark: "next", badge: "Up next", label: "Photo taken 1 Jul 2023, up next", checked: false, tabindex: "-1", hidden: false, where: "" });
});

test("hide photos: a step asks only for what it would change; Undo takes back exactly what a step changed, entry by entry, with the times", () => {
  const places = picker.hiddenPlaces([{ guid: A, scope: "all", frame: null, at: 3 }, { guid: B, scope: "frame", frame: "inkplate6", at: 1 }]);
  // For all frames: A is hidden there already. For a frame: B is. Show again: the photo alone, wherever it is hidden.
  assert.deepEqual(picker.hideEntries("hide", [A, B, C], places), [{ photo: B, scope: "all" }, { photo: C, scope: "all" }]);
  assert.deepEqual(picker.hideEntries("hide", [A, B, C], places, "inkplate6"), [{ photo: A, scope: "frame", frame: "inkplate6" }, { photo: C, scope: "frame", frame: "inkplate6" }]);
  assert.deepEqual(picker.hideEntries("show", [A, B, C], places), [{ photo: A }, { photo: B }]);
  assert.deepEqual(picker.hideEntries("hide", [A], places), [], "nothing to ask for: the button takes no click");
  assert.deepEqual(picker.hideEntries("show", [C], places), []);
  // What a step that hid added is shown again in its own place; what one that showed again took is put back with its time.
  const changed = [{ guid: A, scope: "all", frame: null, at: 30, taken: "2023-07-01" }, { guid: A, scope: "frame", frame: "inkplate6", at: 20, taken: "2023-07-01" }];
  assert.deepEqual(picker.undoEntries(true, changed), [{ photo: A, scope: "all" }, { photo: A, scope: "frame", frame: "inkplate6" }]);
  assert.deepEqual(picker.undoEntries(false, changed), [{ photo: A, scope: "all", at: 30 }, { photo: A, scope: "frame", frame: "inkplate6", at: 20 }]);
  assert.equal(picker.photosOf(changed), 1, "one photo in two places is one photo");
  // The list after a change, from the change's answer: nothing twice, and only the entry that went is gone.
  const rows = [{ guid: A, scope: "all", frame: null, at: 3 }, { guid: A, scope: "frame", frame: "inkplate6", at: 2 }];
  assert.deepEqual(picker.applyChanged(rows, true, [{ guid: A, scope: "all", frame: null, at: 9 }, { guid: B, scope: "all", frame: null, at: 9 }]), [...rows, { guid: B, scope: "all", frame: null, at: 9 }]);
  assert.deepEqual(picker.applyChanged(rows, false, [{ guid: A, scope: "all", frame: null, at: 3 }]), [rows[1]]);
  // Was a request carried out whose answer got lost?
  assert.equal(picker.carriedOut(true, [{ photo: A, scope: "all" }, { photo: A, scope: "frame", frame: "inkplate6" }], rows), true);
  assert.equal(picker.carriedOut(true, [{ photo: A, scope: "all" }, { photo: B, scope: "all" }], rows), false);
  assert.equal(picker.carriedOut(false, [{ photo: B }], rows), true);
  assert.equal(picker.carriedOut(false, [{ photo: A }], rows), false);
  assert.equal(picker.carriedOut(false, [{ photo: A, scope: "frame", frame: "paper" }], rows), true);
  assert.equal(picker.carriedOut(true, [], rows), false);
});

test("hide photos: what hiding does beyond the list is said in plain words: a frame that still shows the photo, a choice that is taken back, and a frame with nothing left to show", () => {
  const photos = [{ guid: A }, { guid: B }, { guid: C }];
  const clients = [{ name: "inkplate6", displayName: "Kitchen", type: "inkplate" }, { name: "paper", displayName: "", type: "openpaper" }];
  const all = (/** @type {string[]} */ ...guids) => guids.map((guid) => ({ guid, scope: "all", frame: null, at: 1 }));
  const own = (/** @type {string} */ frame, /** @type {string[]} */ ...guids) => guids.map((guid) => ({ guid, scope: "frame", frame, at: 1 }));
  const effects = (/** @type {any[]} */ changed, /** @type {any} */ more = {}) => picker.hideEffects({ changed, photos, rows: changed, clients, ...more });
  // Nothing of it applies: nothing is said.
  assert.deepEqual(effects(all(A)), []);
  assert.deepEqual(picker.hideEffects({ changed: [], photos, rows: all(A, B, C), clients }), [], "a step that changed nothing says nothing");
  // The photo a frame shows: each frame in its own words (an OpenPaper frame fetches, an Inkplate syncs).
  const rendering = { inkplate6: { showing: { guid: A }, next: { guid: B } }, paper: { showing: { guid: A }, next: null } };
  assert.deepEqual(effects(all(A), { rendering }), ["Kitchen may still show it until its next sync.", "paper may still show it until its next fetch."]);
  assert.deepEqual(effects(own("paper", A), { rendering }), ["paper may still show it until its next fetch."], "hidden for one frame: the other is not spoken of");
  // The photo chosen to come next: pixdcon takes the choice back.
  assert.deepEqual(effects(all(B), { rendering }), ["It was up next on Kitchen: that choice is taken back."]);
  assert.deepEqual(effects(all(A, B), { rendering }), ["One of them was up next on Kitchen: that choice is taken back.", "Kitchen may still show one of them until its next sync.", "paper may still show one of them until its next fetch."]);
  // Nothing left for a frame, counting what was hidden before; then nothing else is said of that frame.
  const before = own("inkplate6", A, B);
  assert.deepEqual(picker.hideEffects({ changed: own("inkplate6", C), photos, rows: [...before, ...own("inkplate6", C)], clients, rendering: { inkplate6: { showing: { guid: C } } } }), ["Kitchen has no photo left to show until you show one again."]);
  assert.deepEqual(effects(all(A, B, C), { rendering }), ["The frames have no photo left to show until you show one again."]);
  assert.deepEqual(picker.hideEffects({ changed: all(A, B, C), photos, rows: all(A, B, C), clients: [clients[0]] }), ["Kitchen has no photo left to show until you show one again."]);
  // No frame is paired: the same is said of the frames to come.
  assert.deepEqual(picker.hideEffects({ changed: all(A, B, C), photos, rows: all(A, B, C), clients: [] }), ["No photo is left for a frame to show until you show one again."]);
  assert.deepEqual(picker.hideEffects({ changed: all(A, B), photos, rows: all(A, B), clients: [] }), []);
});

test("hide photos: the dialog is the chooser's, with its own words: the album's view hides for all frames; a frame's view also for that frame, by its name; no Cancel, no question", () => {
  const album = picker.pickerHtml(null, "fxa", "hide");
  const words = (/** @type {string} */ html) => [...html.matchAll(/<button class="btn( primary)?" type="button" (data-act="[^"]+"(?: data-scope="\w+")?) data-name="([^"]*)" aria-disabled="true">([^<]+)<\/button>/g)].map(([, primary, act, name, text]) => `${text}${primary ? " *" : ""} | ${act} | ${name}`);
  assert.match(album, /^<dialog class="pp pp-hide" aria-labelledby="fxa-pp-h" data-name="" data-purpose="hide" data-state="loading">/);
  assert.match(album, /<h3 id="fxa-pp-h">Hide photos<\/h3>/);
  assert.deepEqual(words(album), ['Show again | data-act="pp-unhide" | ', 'Hide for all frames * | data-act="pp-hide" data-scope="all" | ']);
  // All photos, or the hidden ones.
  assert.match(album, /<div class="seg pp-show" role="group" aria-label="Photos listed"><button type="button" data-act="pp-show" data-show="all" data-name="" aria-pressed="true">All photos<\/button><button type="button" data-act="pp-show" data-show="hidden" data-name="" aria-pressed="false">Hidden<span class="pp-show-n num"><\/span><\/button><\/div>/);
  // The photos are a group of checkboxes; how a step went and how many are ticked are said to a screen reader.
  assert.match(album, /<div class="pp-grid" role="group" aria-label="Photos, newest first"><\/div>/);
  assert.match(album, /<p class="pp-said slot" role="status" aria-live="polite"><\/p>/);
  assert.match(album, /<span class="pp-n num" role="status"><\/span>/);
  // The chooser's close button and pages; nothing to cancel (a step is taken at once and can be undone), no look.
  assert.match(album, /<button class="btn pp-x" type="button" data-act="pp-close" data-name="" aria-label="Close" title="Close">/);
  assert.deepEqual([...album.matchAll(/aria-label="(Newer|Older) photos"/g)].map(([, which]) => which), ["Newer", "Older"]);
  assert.doesNotMatch(album, /Cancel|pp-choose|pp-look|Choose photo/);
  const frame = picker.pickerHtml({ name: "inkplate6", displayName: "Kitchen <e-paper>", type: "inkplate" }, "fx1", "hide");
  assert.deepEqual(words(frame), ['Show again | data-act="pp-unhide" | inkplate6', 'Hide for Kitchen &lt;e-paper&gt; * | data-act="pp-hide" data-scope="frame" | inkplate6', 'Hide for all frames | data-act="pp-hide" data-scope="all" | inkplate6']);
  assert.match(picker.pickerHtml({ name: "paper", displayName: "" }, "fx2", "hide"), />Hide for paper<\/button>/);
  // To choose a photo the dialog is what it was.
  const choose = picker.pickerHtml({ name: "paper" }, "fx1");
  assert.equal(picker.pickerHtml({ name: "paper" }, "fx1", "choose"), choose);
  assert.match(choose, /<h3 id="fx1-pp-h">Choose a photo<\/h3>/);
  assert.match(choose, /role="radiogroup"[\s\S]*data-act="pp-close" data-name="paper">Cancel<\/button>\s*<button class="btn primary pp-go" type="button" data-act="pp-choose"/);
  assert.doesNotMatch(choose, /pp-hide|pp-show|pp-said|Hide for/);
});

// --- the page against pixdcon -------------------------------------------------------------------------------------------

test("hide photos: with an album and no frame paired, Hide photos on the album lists every photo; several are ticked, across pages, and hidden for all frames with one request; they stay in place, marked", async (t) => {
  const s = await server(t, { photos: 70 });
  const p = await page(t, s);
  assert.deepEqual(p.context.data.clients, [], "no frame is paired");
  await p.click(p.hideButton);
  assert.deepEqual(p.sent().map(({ line }) => line), ["GET /api/v2/frames/photos"], "the album's photos, asked for without a frame");
  const v = p.view(p.shelf);
  assert.equal(v.dialog.open, true);
  assert.equal(v.dialog.parent, p.root, "in the part itself, so its clicks and keys are the page's");
  assert.equal(v.button(".pp-sub").shown, "73 photos, newest first");
  // Newest first, a page of 60 with the pages' range under it; nothing is ticked, so no step takes a click.
  assert.equal(v.tiles().length, 60);
  assert.deepEqual(v.guids().slice(0, 4), [C, A, B, D(69)]);
  assert.equal(v.button(".pp-range").textContent, "1–60 of 73 · 17 May 2024 – 14 Jan 2010");
  assert.deepEqual(v.steps(), ["Show again (off)", "Hide for all frames (off)"]);
  assert.deepEqual([v.count(), v.said(), v.greyed()], ["", "", []]);
  assert.equal(v.tile(C).getAttribute("tabindex"), "0", "the first photo is the grid's tab stop");
  assert.equal(doc.activeElement, v.tile(C), "and the keyboard is on it");

  // Tick two photos here and one on the next page.
  await p.click(v.tile(A));
  await p.click(v.tile(D(69)));
  assert.deepEqual([v.ticked(), v.count()], [[A, D(69)], "2 selected"]);
  assert.deepEqual(v.steps(), ["Show again (off)", "Hide for all frames"], "nothing of them is hidden: there is nothing to show again");
  await p.click(v.button('.pp-page[data-step="1"]'));
  assert.equal(v.tiles().length, 13);
  assert.equal(v.button(".pp-range").textContent, "61–73 of 73 · 13 Jan 2010 – 1 Jan 2010");
  await p.click(v.tile(D(3)));
  assert.deepEqual([v.ticked(), v.count()], [[D(3)], "3 selected"], "the ticks of the other page count too");
  // A second click takes a tick away again.
  await p.click(v.tile(D(2)));
  await p.click(v.tile(D(2)));
  assert.equal(v.count(), "3 selected");
  assert.deepEqual(p.sent(), [], "ticking asks pixdcon for nothing");

  // One request with the three photos; then the outcome with Undo, and the photos marked where they are.
  await p.click(v.step("Hide for all frames"));
  assert.deepEqual(p.sent(), [{ line: "POST /api/v2/frames/hidden/hide", body: { entries: [{ photo: A, scope: "all" }, { photo: D(69), scope: "all" }, { photo: D(3), scope: "all" }] } }]);
  assert.deepEqual(await s.hidden(), [`${D(3)} all`, `${D(69)} all`, `${A} all`]);
  assert.equal(s.frames.clients.hidden.rev, 1, "the lists changed once for the three");
  assert.equal(v.said(), "3 photos hidden for all frames. Undo");
  assert.ok(v.undo());
  assert.deepEqual([v.ticked(), v.count()], [[], ""], "the step is taken: nothing is ticked any more");
  assert.deepEqual([v.guids().length, v.greyed(), v.where(D(3)), v.where(D(2))], [13, [D(3)], "Hidden for all frames", ""], "the photo kept its place");
  assert.equal(v.tile(D(3)).getAttribute("aria-label"), "Photo taken 4 Jan 2010, hidden for all frames");
  assert.equal(v.show("hidden").textContent, "Hidden 3");
  await p.click(v.button('.pp-page[data-step="-1"]'));
  assert.deepEqual([v.greyed(), v.where(A)], [[A, D(69)], "Hidden for all frames"]);
  // The album's line on the page counts them.
  assert.equal(p.root.querySelector(".fa-hidden").shown, "3 photos hidden Show again…");
});

test("hide photos: Undo right after hiding restores exactly what was before: an entry that was there already stays, with its time, and the same photos are ticked again", async (t) => {
  const s = await server(t);
  await s.inkplate();
  // The frame shows a photo this test leaves alone (what hiding the photo on a frame says has its own test).
  await s.call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN, body: { showing: `${D(0).replaceAll("-", "")}-abcdef` } });
  // B is hidden for all frames already, and A by the frame itself.
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: B, scope: "all" }] } });
  await s.call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN, body: { photo: A, scope: "device" } });
  const t0 = s.clock.now();
  await s.clock.advance(90_000);
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  assert.deepEqual([v.where(B), v.where(A), v.where(C)], ["Hidden for all frames", "Hidden for Kitchen", ""]);
  for (const guid of [A, B, C]) await p.click(v.tile(guid));
  p.sent();
  await p.click(v.step("Hide for all frames"));
  // B is not asked for again; A, hidden for one frame, is hidden for all frames as well.
  assert.deepEqual(p.sent().map(({ body }) => body), [{ entries: [{ photo: A, scope: "all" }, { photo: C, scope: "all" }] }]);
  assert.equal(v.said(), "2 photos hidden for all frames. Undo");
  assert.equal(v.where(A), "Hidden for all frames + Kitchen");
  assert.deepEqual(await s.hidden(), [`${A} all`, `${A} inkplate6`, `${B} all`, `${C} all`]);

  await p.click(v.undo());
  assert.deepEqual(p.sent(), [{ line: "POST /api/v2/frames/hidden/show", body: { entries: [{ photo: A, scope: "all" }, { photo: C, scope: "all" }] } }], "exactly the two entries the step added");
  assert.deepEqual(await s.hidden(), [`${A} inkplate6`, `${B} all`], "what was there before is there still");
  assert.deepEqual((await s.call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ row) => row.at), [t0, t0], "with the times they had");
  assert.equal(v.said(), "Undone: 2 photos shown again.");
  assert.equal(v.undo(), null, "an undo is not undone");
  assert.deepEqual([v.where(A), v.where(B), v.where(C)], ["Hidden for Kitchen", "Hidden for all frames", ""]);
  assert.deepEqual([v.ticked().sort(), v.count()], [[A, B, C].sort(), "3 selected"], "ticked as before the step");

  // Show again, and its Undo: what went is put back where it was, each with its time.
  await p.click(v.step("Show again"));
  assert.deepEqual(p.sent().map(({ line, body }) => [line, body]), [["POST /api/v2/frames/hidden/show", { entries: [{ photo: A }, { photo: B }] }]], "the hidden ones of the ticked photos, wherever they are hidden");
  assert.deepEqual(await s.hidden(), []);
  assert.equal(v.said(), "2 photos shown again. Undo");
  assert.deepEqual([v.greyed(), v.ticked()], [[], []]);
  await s.clock.advance(60_000);
  await p.click(v.undo());
  assert.deepEqual(p.sent().map(({ line, body }) => [line, body]), [["POST /api/v2/frames/hidden/hide", { entries: [{ photo: A, scope: "frame", frame: "inkplate6", at: t0 }, { photo: B, scope: "all", at: t0 }] }]]);
  assert.deepEqual(await s.hidden(), [`${A} inkplate6`, `${B} all`]);
  assert.deepEqual((await s.call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ row) => row.at), [t0, t0]);
  assert.equal(v.said(), "Undone: 2 photos hidden again.");
});

test("hide photos: from a frame's card the view opens on the photo that frame shows and hides for that frame or for all; hidden in both places, Show again shows the photo again on every frame", async (t) => {
  const s = await server(t, { photos: 70 });
  await s.inkplate();
  // The frame shows D(5), far down the list; D(6) is chosen to come next.
  await s.call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN, body: { showing: `${D(5).replaceAll("-", "")}-abcdef` } });
  await s.call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: D(6) } });
  const p = await page(t, s);
  const card = p.card("inkplate6");
  const opener = card.el.querySelector('[data-act="hide"]');
  await p.click(opener);
  const v = p.view(card);
  assert.equal(v.dialog.parent, card.el);
  assert.equal(v.button(".pp-sub").shown, "Kitchen · 73 photos, newest first");
  assert.deepEqual(v.steps(), ["Show again (off)", "Hide for Kitchen (off)", "Hide for all frames (off)"]);
  // The second page, where the frame's photo is: marked as in the chooser, and the keyboard is on it.
  assert.equal(v.button(".pp-range").textContent, "61–73 of 73 · 13 Jan 2010 – 1 Jan 2010");
  assert.deepEqual([v.tile(D(5)).getAttribute("data-mark"), v.tile(D(5)).querySelector(".pp-badge").textContent, v.tile(D(6)).querySelector(".pp-badge").textContent], ["now", "Now", "Up next"]);
  assert.equal(doc.activeElement, v.tile(D(5)));
  assert.deepEqual(v.tile(D(5)).scrolled.at(-1), { block: "nearest", inline: "nearest" });

  // Hidden for this frame: the photo it shows and the one chosen to come. What that does is said.
  await p.click(v.tile(D(5)));
  await p.click(v.tile(D(6)));
  p.sent();
  await p.click(v.step("Hide for Kitchen"));
  assert.deepEqual(p.sent().map(({ body }) => body), [{ entries: [{ photo: D(5), scope: "frame", frame: "inkplate6" }, { photo: D(6), scope: "frame", frame: "inkplate6" }] }]);
  assert.equal(v.said(), "2 photos hidden for Kitchen. One of them was up next on Kitchen: that choice is taken back. Kitchen may still show one of them until its next sync. Undo");
  assert.deepEqual([v.where(D(5)), v.where(D(6))], ["Hidden for Kitchen", "Hidden for Kitchen"]);
  assert.equal((await s.call("GET", "/api/v2/frames")).body.render.frames.inkplate6.next ?? null, null, "pixdcon took the choice back");
  assert.equal(v.tile(D(6)).querySelector(".pp-badge").textContent, "", "so it is no longer up next");
  assert.equal(v.tile(D(5)).getAttribute("aria-label"), "Photo taken 6 Jan 2010, on the frame now, hidden for Kitchen");

  // The same photo for all frames too: both are said on its tile, and both steps are used up for it.
  await p.click(v.tile(D(5)));
  assert.deepEqual(v.steps(), ["Show again", "Hide for Kitchen (off)", "Hide for all frames"]);
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.where(D(5)), "Hidden for all frames + Kitchen");
  assert.deepEqual(await s.hidden(), [`${D(5)} all`, `${D(5)} inkplate6`, `${D(6)} inkplate6`]);
  // Show again: the photo is hidden nowhere afterwards, as the words say. D(6) was not ticked and stays hidden.
  await p.click(v.tile(D(5)));
  p.sent();
  await p.click(v.step("Show again"));
  assert.deepEqual(p.sent().map(({ body }) => body), [{ entries: [{ photo: D(5) }] }]);
  assert.equal(v.said(), "1 photo shown again. Undo");
  assert.deepEqual([v.where(D(5)), v.greyed()], ["", [D(6)]]);
  assert.deepEqual(await s.hidden(), [`${D(6)} inkplate6`]);
  // Undo puts both entries back.
  await p.click(v.undo());
  assert.deepEqual(await s.hidden(), [`${D(5)} all`, `${D(5)} inkplate6`, `${D(6)} inkplate6`]);
  assert.equal(v.where(D(5)), "Hidden for all frames + Kitchen");

  // Escape closes it and the keyboard is back on the button that opened it.
  const before = opener.focused;
  const escape = p.press("Escape", v.tile(D(5)));
  assert.deepEqual([escape.prevented, card.picker, v.dialog.open, v.dialog.parent, opener.focused], [1, null, false, null, before + 1]);
});

test("hide photos: every photo hidden for a frame: the page says that it has nothing left to show, and how to change that", async (t) => {
  const s = await server(t, { photos: 0 });
  await s.inkplate();
  const p = await page(t, s);
  const card = p.card("inkplate6");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  for (const guid of [A, B, C]) await p.click(v.tile(guid));
  await p.click(v.step("Hide for Kitchen"));
  assert.equal(v.said(), "3 photos hidden for Kitchen. Kitchen has no photo left to show until you show one again. Undo");
  assert.deepEqual((await s.call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN })).body.images, [], "its next list is empty");
  await p.click(v.undo());
  assert.equal((await s.call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN })).body.images.length, 3);
});

test("hide photos: a request that failed says so and nothing is shown as hidden; the ticks stay for another try; an answer that got lost is told from one that was refused", async (t) => {
  const s = await server(t);
  await s.inkplate();
  const p = await page(t, s);
  const card = p.card("inkplate6");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  await p.click(v.tile(A));
  await p.click(v.tile(B));

  // It never reaches pixdcon.
  p.hooks.before = (line) => {
    if (line.startsWith("POST")) throw new TypeError("no connection");
  };
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.said(), "Not hidden: no connection");
  assert.match(v.button(".pp-said").className, / bad$/);
  assert.deepEqual([v.undo(), v.greyed(), v.ticked(), v.count()], [null, [], [A, B], "2 selected"]);
  assert.deepEqual(v.steps(), ["Show again (off)", "Hide for Kitchen", "Hide for all frames"], "the same step can be taken again");
  assert.deepEqual(await s.hidden(), []);
  p.hooks.before = () => {};

  // pixdcon refuses it: the frame was removed in another tab meanwhile. Nothing of the request is carried out.
  await s.call("DELETE", "/api/v2/frames/clients/inkplate6");
  p.sent();
  await p.click(v.step("Hide for Kitchen"));
  assert.deepEqual(p.sent().map(({ line }) => line), ["POST /api/v2/frames/hidden/hide"]);
  assert.equal(v.said(), "Not hidden: No frame named inkplate6");
  assert.deepEqual([v.greyed(), v.ticked()], [[], [A, B]]);
  assert.deepEqual(await s.hidden(), []);

  // pixdcon carries it out, and its answer is lost: the overview after it shows the photos hidden, and the line says so.
  p.hooks.answered = (line) => {
    if (line.startsWith("POST")) throw new TypeError("connection lost");
  };
  await p.click(v.step("Hide for all frames"));
  assert.deepEqual(await s.hidden(), [`${A} all`, `${B} all`]);
  assert.equal(v.said(), "pixdcon did not answer, but the photos are hidden now.");
  assert.doesNotMatch(v.button(".pp-said").className, / bad$/);
  assert.deepEqual([v.greyed(), v.ticked()], [[A, B], [A, B]], "marked from pixdcon's own list; still ticked, to show them again");
  assert.deepEqual(v.steps().slice(0, 1), ["Show again"]);

  // An Undo that fails keeps its Undo.
  p.hooks.answered = () => {};
  await p.click(v.tile(A));
  await p.click(v.tile(B));
  await p.click(v.tile(C));
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.said(), "1 photo hidden for all frames. Undo");
  p.hooks.before = (line) => {
    if (line.startsWith("POST")) throw new TypeError("no connection");
  };
  await p.click(v.undo());
  assert.equal(v.said(), "Not undone: no connection Undo");
  assert.deepEqual(await s.hidden(), [`${A} all`, `${B} all`, `${C} all`]);
  p.hooks.before = () => {};
  await p.click(v.undo());
  assert.equal(v.said(), "Undone: 1 photo shown again.");
  assert.deepEqual(await s.hidden(), [`${A} all`, `${B} all`]);
});

test("hide photos: the page's refresh takes nothing away: the ticks, the page, the tab stop, the keyboard, the scroll position and Undo stay, and no tile is written anew", async (t) => {
  const s = await server(t, { photos: 70 });
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  await p.click(v.tile(A));
  await p.click(v.button('.pp-page[data-step="1"]'));
  await p.click(v.tile(D(3)));
  await p.click(v.tile(D(1)));
  const body = v.button(".pp-body");
  body.scrollTop = 240;
  const tiles = v.tiles();
  const focused = v.tile(D(1)).focused;
  assert.equal(doc.activeElement, v.tile(D(1)));
  // The poll, twice; then another tab hides a photo of this page, and the poll again.
  const painted = p.painted();
  await p.context.refresh();
  await p.context.refresh();
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: D(2), scope: "all" }] } });
  await p.context.refresh();
  assert.equal(p.painted(), painted + 3, "each refresh painted the view");
  assert.deepEqual(v.tiles().map((tile, i) => tile === tiles[i]), tiles.map(() => true), "the same tiles: no picture is loaded anew");
  assert.deepEqual([v.ticked(), v.count(), v.button(".pp-range").textContent], [[D(3), D(1)], "3 selected", "61–73 of 73 · 13 Jan 2010 – 1 Jan 2010"]);
  assert.deepEqual([doc.activeElement === v.tile(D(1)), v.tile(D(1)).focused, v.tile(D(1)).getAttribute("tabindex"), body.scrollTop], [true, focused, "0", 240]);
  // What the other tab did shows; the ticks are not touched by it.
  assert.deepEqual([v.greyed(), v.where(D(2))], [[D(2)], "Hidden for all frames"]);

  // A step, then the poll: Undo is still there, the same button, and it still works. The keyboard stays on it.
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.said(), "3 photos hidden for all frames. Undo");
  const undo = /** @type {El} */ (v.undo());
  undo.focus();
  await p.context.refresh();
  await p.context.refresh();
  assert.equal(v.undo(), undo);
  assert.equal(doc.activeElement, undo);
  assert.equal(body.scrollTop, 240);
  await p.click(undo);
  assert.equal(v.said(), "Undone: 3 photos shown again.");
  assert.deepEqual(await s.hidden(), [`${D(2)} all`], "the other tab's photo is not this step's to take back");
  assert.equal(doc.activeElement?.getAttribute("class"), "pp-tile", "Undo is gone: the keyboard is on the photos");
  assert.equal(body.scrollTop, 240);
});

test("hide photos: an overview that was asked before a step and arrives after it takes no mark away; the next one is pixdcon's word again", async (t) => {
  const s = await server(t);
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  await p.click(v.tile(A));
  // A poll's answer is on its way while the step is taken, and so is the answer of the refresh after the step.
  /** @type {Array<{promise: Promise<void>, resolve: () => void}>} */
  const late = [];
  p.hooks.answered = (line) => {
    if (line !== "GET /api/v2/frames") return;
    const gate = /** @type {any} */ (Promise.withResolvers());
    late.push(gate);
    return gate.promise;
  };
  const older = p.context.refresh();
  await new Promise((done) => setTimeout(done, 20));
  const step = p.click(v.step("Hide for all frames"));
  for (let i = 0; i < 200 && late.length < 2; i += 1) await new Promise((done) => setTimeout(done, 10));
  assert.equal(late.length, 2, "the poll from before the step, and the refresh after it");
  assert.deepEqual([v.said(), v.greyed()], ["1 photo hidden for all frames. Undo", [A]], "pixdcon answered the step: it is shown");
  // The older overview arrives: it knows nothing of the step. The mark stays.
  late[0].resolve();
  await older;
  assert.deepEqual(plain(p.context.data.hidden), [], "the page's overview is the older one now");
  assert.deepEqual([v.greyed(), v.where(A), v.said()], [[A], "Hidden for all frames", "1 photo hidden for all frames. Undo"]);
  // The newer one arrives; another tab shows the photo again; the page follows pixdcon.
  late[1].resolve();
  await step;
  assert.deepEqual(v.greyed(), [A]);
  p.hooks.answered = () => {};
  await s.call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: A }] } });
  await p.context.refresh();
  assert.deepEqual([v.greyed(), v.where(A)], [[], ""]);
});

test("hide photos: Hidden lists the hidden photos alone; one that is shown again keeps its place there until the list is asked for anew; the album's line opens the view on them", async (t) => {
  const s = await server(t, { photos: 70 });
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }, { photo: D(3), scope: "all" }, { photo: D(40), scope: "all" }, { photo: "99999999-EEEE-4000-8000-000000000009", scope: "all" }] } });
  const p = await page(t, s);
  // The album's line: three photos (one that the album no longer has is not counted), and the way to them.
  const line = p.root.querySelector(".fa-hidden");
  assert.equal(line.shown, "3 photos hidden Show again…");
  const link = line.querySelector('[data-act="show-again"]');
  await p.click(link);
  const v = p.view(p.shelf);
  assert.deepEqual([v.show("all").getAttribute("aria-pressed"), v.show("hidden").getAttribute("aria-pressed"), v.show("hidden").textContent], ["false", "true", "Hidden 3"]);
  assert.deepEqual(v.guids(), [A, D(40), D(3)], "newest first, across what would be two pages of the album");
  assert.equal(v.button(".pp-pager").hidden, true);
  assert.equal(v.button(".pp-sub").shown, "73 photos, newest first 1 hidden photo no longer in the album");
  // One is shown again: it keeps its place, without its mark, so Undo has it in sight.
  await p.click(v.tile(D(40)));
  await p.click(v.step("Show again"));
  assert.deepEqual([v.guids(), v.greyed(), v.where(D(40)), v.show("hidden").textContent], [[A, D(40), D(3)], [A, D(3)], "", "Hidden 2"]);
  assert.equal(v.said(), "1 photo shown again. Undo");
  // All photos and back: the list is asked for anew, and the photo is no longer in it. Ticks stay across both lists.
  await p.click(v.tile(A));
  await p.click(v.show("all"));
  assert.deepEqual([v.tiles().length, v.guids().slice(0, 3), v.ticked(), v.count(), v.said()], [60, [C, A, B], [A], "1 selected", "1 photo shown again. Undo"]);
  await p.click(v.show("hidden"));
  assert.deepEqual([v.guids(), v.ticked()], [[A, D(3)], [A]]);
  // The last ones shown again: the list is as it was; asked for anew, it says that nothing is hidden.
  await p.click(v.tile(D(3)));
  await p.click(v.step("Show again"));
  assert.deepEqual([v.guids(), v.greyed(), v.show("hidden").textContent], [[A, D(3)], [], "Hidden"]);
  await p.click(v.show("all"));
  await p.click(v.show("hidden"));
  assert.deepEqual([v.tiles().length, v.button(".pp-grid").hidden, v.button(".pp-none").shown], [0, true, "No photo is hidden."]);
  // Closed with its button: the keyboard goes back to what opened it, or, when the page took that away, to Hide photos.
  assert.equal(line.shown, "", "the album's line went with the last hidden photo");
  const back = p.hideButton.focused;
  await p.click(v.button('[data-act="pp-close"]'));
  assert.deepEqual([p.shelf.picker, p.hideButton.focused], [null, back + 1]);
});

test("hide photos: the keyboard: the arrow keys move through the photos and across pages without ticking; Space and Enter tick the photo in focus; Escape closes and asks for nothing", async (t) => {
  const s = await server(t, { photos: 70 });
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  p.sent();
  const at = () => v.tiles().find((tile) => tile.getAttribute("tabindex") === "0")?.getAttribute("data-guid");
  assert.equal(at(), C);
  // Right, down a row of six, End, then on to the next page: the tab stop and the keyboard move, nothing is ticked.
  assert.equal(p.press("ArrowRight", v.tile(C)).prevented, 1);
  assert.equal(at(), A);
  p.press("ArrowDown", v.tile(A));
  assert.equal(at(), D(65));
  assert.equal(doc.activeElement, v.tile(D(65)));
  assert.deepEqual(v.tile(D(65)).focusOptions, { preventScroll: true });
  p.press("End", v.tile(D(65)));
  assert.equal(at(), D(13));
  p.press("ArrowRight", v.tile(D(13)));
  assert.deepEqual([at(), v.tiles().length, doc.activeElement === v.tile(D(12))], [D(12), 13, true]);
  p.press("Home", v.tile(D(12)), { ctrlKey: true });
  assert.deepEqual([at(), v.tiles().length], [C, 60]);
  assert.deepEqual([v.ticked(), v.count()], [[], ""], "moving ticks nothing");
  // Space and Enter are the tile's own click (it is a button): the handler leaves them to the browser.
  for (const key of [" ", "Enter"]) assert.equal(p.press(key, v.tile(C)).prevented, 0, key);
  await p.click(v.tile(C));
  assert.deepEqual([v.ticked(), v.tile(C).getAttribute("role"), v.tile(C).getAttribute("aria-checked")], [[C], "checkbox", "true"]);
  // A key that moves nothing is left alone; with nothing in focus the moving keys move from the tab stop.
  assert.equal(p.press("a", v.tile(C)).prevented, 0);
  p.press("ArrowRight", v.dialog);
  assert.equal(at(), A);
  // Escape: closed, nothing sent, the keyboard back on Hide photos.
  const back = p.hideButton.focused;
  p.press("Escape", v.tile(A));
  assert.deepEqual([p.shelf.picker, p.hideButton.focused, p.sent()], [null, back + 1, []]);
  assert.deepEqual(await s.hidden(), []);
});

test("hide photos: the list that could not be loaded says so with Try again; while a step runs the ticks stand still and no second request goes out", async (t) => {
  const s = await server(t);
  const p = await page(t, s);
  p.hooks.before = (line) => {
    if (line === "GET /api/v2/frames/photos") throw new TypeError("no connection");
  };
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  assert.deepEqual([v.dialog.getAttribute("data-state"), v.button(".pp-grid").hidden, v.button(".pp-none").shown], ["failed", true, "The photos could not be loaded: no connection Try again"]);
  assert.deepEqual(v.steps(), ["Show again (off)", "Hide for all frames (off)"]);
  p.hooks.before = () => {};
  await p.click(v.button('[data-act="pp-retry"]'));
  assert.deepEqual([v.dialog.getAttribute("data-state"), v.tiles().length], ["ready", 6]);
  // A step is on its way: the line says so, no step takes a click, and a tile's click changes no tick.
  await p.click(v.tile(A));
  /** @type {any} */
  const gate = Promise.withResolvers();
  p.hooks.before = (line) => (line.startsWith("POST") ? gate.promise : undefined);
  const step = p.click(v.step("Hide for all frames"));
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(v.said(), "Hiding…");
  assert.deepEqual(v.steps(), ["Show again (off)", "Hide for all frames (off)"]);
  await p.click(v.tile(B));
  assert.deepEqual(v.ticked(), [A]);
  // A second click on the step while it runs sends nothing more.
  await p.click(v.step("Hide for all frames"));
  gate.resolve();
  await step;
  assert.deepEqual(p.requests.filter(({ line }) => line.startsWith("POST")).length, 1);
  assert.equal(v.said(), "1 photo hidden for all frames. Undo");
});

test("hide photos: the page's wiring: Hide photos on the album and on every frame's card, the album's line, one request per step, and nothing of the old list", async () => {
  // The album's actions and its one line; the list with a button per photo is gone.
  assert.match(framesSource, /<div class="fa-acts" hidden>\s*<button class="btn" type="button" data-act="album-sync"><\/button>\s*<button class="btn" type="button" data-act="hide" aria-haspopup="dialog">Hide photos<\/button>[\s\S]{0,400}?<\/div>\s*<p class="fa-hidden" hidden><\/p>/);
  assert.doesNotMatch(framesSource, /fa-hidden-list|Left out of the frames|hiddenHtml\(|ui\.showing/);
  assert.match(functionSource("paintAlbum"), /const summary = hiddenSummaryHtml\(Array\.isArray\(data\?\.hidden\) \? data\.hidden : \[\]\);/);
  assert.match(functionSource("paintAlbum"), /paintMosaic\(album, photos\);\s*\/\/[^\n]*\n\s*paintPicker\(shelf\);\n\}$/, "the album's view is repainted with every overview");
  assert.match(functionSource("paintPanel"), /paintPicker\(card\);\n\}$/, "and a frame's with its card");
  // Every frame's card, while the album has photos.
  assert.match(functionSource("paintCommands"), /const hides = Boolean\(data\.album\?\.set\) && photos > 0;/);
  assert.match(functionSource("paintCommands"), /if \(hides\) rest \+= `<button class="btn fb" type="button" data-act="hide" data-name="\$\{name\}" aria-haspopup="dialog"><span>Hide photos<\/span><\/button>`;/);
  // The clicks: the album's view needs no frame; "Show again…" opens it on the hidden photos.
  const onClick = functionSource("onClick");
  assert.match(onClick, /else if \(act === "hide"\) \{\s*if \(!name \|\| card\) await openHide\(card \?\? shelf, button\);\s*\} else if \(act\?\.startsWith\("pp-"\) && !name\) await pickerClick\(shelf, button, /);
  assert.match(functionSource("showAgain"), /await openHide\(shelf, button, "hidden"\);/);
  // One request per step, whatever the number of photos: the two routes, each called in one place.
  const calls = [...framesSource.matchAll(/call\("POST", "(\/api\/v2\/frames\/hidden\/\w+)"/g)].map(([, path]) => path);
  assert.deepEqual(calls, ["/api/v2/frames/hidden/hide", "/api/v2/frames/hidden/show"]);
  assert.match(functionSource("hideStep"), /answer = hid \? await call\("POST", "\/api\/v2\/frames\/hidden\/hide", \{ entries \}\) : await call\("POST", "\/api\/v2\/frames\/hidden\/show", \{ entries \}\);/);
  assert.equal((framesSource.match(/call\("GET", "\/api\/v2\/frames\/photos"\)/g) ?? []).length, 1);
  // The page leaving closes the album's view like a frame's.
  assert.match(functionSource("place"), /for \(const card of cards\.values\(\)\) closePicker\(card\);\s*closePicker\(shelf\);/);
  // picker.js stays pure: it asks for nothing and listens to nothing.
  assert.doesNotMatch(await readFile(resolve(webRoot, "frames/picker.js"), "utf8"), /\bcall\(|\bfetch\(|addEventListener/);
});

test("hide photos: the stylesheet: a hidden photo is greyed, its line and the foot's line keep their height, the tick's box is a square with the tick lifted to its middle; no rule reorders anything", async () => {
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  assert.match(css, /\.pp-tile\[data-hidden\] \.pp-img\[data-loaded\] img\{opacity:\.32;filter:grayscale\(1\)\}/);
  assert.match(css, /\.pp-where\{display:block;min-height:18px;[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis\}/);
  assert.match(css, /\.pp-said\{flex:1 1 100%;/);
  assert.match(css, /\.pp-check\{position:absolute;top:6px;right:6px;display:grid;place-items:center;width:20px;height:20px;border-radius:6px;/);
  assert.match(css, /\.pp-tile\[aria-checked="true"\] \.pp-check\{background:var\(--accent\);box-shadow:none;color:var\(--accent-text\)\}/);
  // The tick: its box is centred on the 24 grid to a quarter unit; its ink sits about one unit low, which is 0.6 px
  // of the 14 px it is drawn at. So it is lifted half a pixel.
  const index = await readFile(resolve(webRoot, "index.html"), "utf8");
  const d = /<symbol id="i-check" viewBox="0 0 24 24"><path d="m([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)"\/><\/symbol>/.exec(index);
  assert.ok(d, "the tick is two straight strokes");
  const [x0, y0, dx, dy, x2, y2] = d.slice(1).map(Number);
  const [x1, y1] = [x0 + dx, y0 + dy];
  const [l1, l2] = [Math.hypot(x1 - x0, y1 - y0), Math.hypot(x2 - x1, y2 - y1)];
  const ink = [(l1 * (x0 + x1) + l2 * (x1 + x2)) / 2 / (l1 + l2), (l1 * (y0 + y1) + l2 * (y1 + y2)) / 2 / (l1 + l2)];
  assert.ok(Math.abs((Math.min(x0, x1, x2) + Math.max(x0, x1, x2)) / 2 - 12) <= 0.25 && Math.abs(ink[0] - 12) <= 0.25, `across: ${ink[0]}`);
  const low = ((ink[1] - 12) / 24) * 14;
  assert.ok(low > 0.4 && low < 0.8, `the ink sits ${low} px low`);
  assert.match(css, /\.pp-check \.i\{width:14px;height:14px;stroke-width:2\.4;transform:translateY\(-\.5px\)\}/);
  assert.ok(Math.abs(low - 0.5) <= 0.25, "lifted to within a quarter pixel of the middle");
  // The old list's rules are gone; the album's line has its own.
  assert.doesNotMatch(css, /\.fh-row|\.fa-hidden-list|\.fh-img/);
  assert.match(css, /\.fa-hidden\{display:flex;/);
  assert.doesNotMatch(css, /\border\s*:/);
});
