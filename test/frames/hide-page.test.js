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
const TOKEN_PAD = "ipad-token-0123456789abcdefghij";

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
  /** A second frame, an iPad, paired under its own name. */
  const ipad = async () => {
    await call("POST", "/api/v2/clients/ipad-wz/pair", { token: TOKEN_PAD, body: { type: "ipad", code: "482913", release: "1.0" } });
    assert.equal((await call("POST", "/api/v2/frames/pairing/ipad-wz/accept", { body: { code: "482913" } })).status, 200);
  };
  /** The left-out lists as pixdcon has them: "<guid> <all, or the frame>", sorted. */
  const hidden = async () => (await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ row) => `${row.guid} ${row.frame ?? "all"}`).sort();
  return { base, clock, frames, call, inkplate, ipad, hidden };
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
    requests.push({ line, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    await hooks.before(line);
    const response = await real(s.base + url, init);
    await hooks.answered(line);
    return response;
  });
  doc.activeElement = null;
  // The part: the frames' cards, the album's actions with "Hide photos", and the line that counts the hidden
  // photos. Above it the block that says how a frame's removal went (in the page: above the displays).
  const root = new El("root");
  root.innerHTML = `<section class="fx-pairing" hidden><p class="fx-msg fx-wall slot" role="status" aria-live="polite" hidden></p></section><div class="fx-list"></div><div class="fx-empty"></div><section class="fx-album"><div class="fa-acts"><button class="btn" type="button" data-act="hide" aria-haspopup="dialog">Hide photos</button></div><p class="fa-hidden"></p></section>`;
  /** @type {Map<string, any>} */
  const cards = new Map();
  const shelf = { uid: "fxa", el: root, frame: null, picker: /** @type {any} */ (null), picking: false, choosing: "" };
  let painted = 0;
  /** A frame's card as the page makes one, with the two buttons of its picture's rows that open the chooser. @param {any} frame */
  const newCard = (frame) => {
    const el = new El("article");
    el.setAttribute("class", "fx-card");
    el.setAttribute("data-frame", frame.name);
    el.innerHTML = `<div class="dv-cmds"><button class="btn primary fb fb-main" type="button" data-act="choose" data-name="${frame.name}" aria-haspopup="dialog"><span>Choose a photo</span></button></div><div class="fp-cmds2"><button class="btn fb" type="button" data-act="hide" data-name="${frame.name}" aria-haspopup="dialog"><span>Hide photos</span></button></div>`;
    return { uid: `fx${cards.size + 1}`, el, frame, picker: /** @type {any} */ (null), picking: false, choosing: "", cmdNote: /** @type {any} */ (null), lookNote: /** @type {any} */ (null), looks: new Map() };
  };
  /** @type {any} */
  const context = {
    ...picker,
    PICKER_PAGE: picker.PAGE,
    call: api.call, reason: api.reason, refused: api.refused,
    data: null, cards, shelf,
    // What refresh() counts.
    asked: 0, answered: 0, told: 0, asking: 0, lastAskedAt: 0, lastAnswerAt: 0, loadError: "", setFrames() {},
    // What the page's render does for the chooser: the album's line and view (paintAlbum), and the page's own list
    // of cards (paintCards: a frame that is gone loses its card; each card's update ends with its chooser's painter).
    render: () => {
      painted += 1;
      const line = root.querySelector(".fa-hidden");
      setHtml(line, parts.hiddenSummaryHtml(context.data?.hidden ?? []));
      context.paintCards(Date.now());
      context.paintPicker(shelf);
    },
    newCard,
    updateCard: (/** @type {any} */ card, /** @type {any} */ frame) => {
      card.frame = frame;
      context.paintPicker(card);
    },
    q: (/** @type {string} */ selector) => root.querySelector(selector),
    // The block above the displays, where the page says how a frame's removal went.
    ui: { wall: null }, pairing: root.querySelector(".fx-pairing"), pairingNote: root.querySelector(".fx-wall"),
    document: doc, Element: El, HTMLElement: El, CSS,
    esc, icon, setAttr, setClass, setHtml, fromHtml, grouped, taken, plural: parts.plural, Date,
    crypto: globalThis.crypto,
    say() {},
  };
  const names = [
    "refresh", "keepFocus", "pickerMarks", "paintPicker", "hiddenRows", "frameTitle", "listHidden", "loadHiding", "openHide", "paintHide", "hideStep", "hideClick", "focusPicked", "closePicker", "loadPicker", "pickerClick", "pickerKey", "showAgain", "onClick", "onKeydown",
    // The page's own list of cards with a frame's removal, the note above the displays, and Choose a photo's request.
    "paintCards", "leaveChooser", "sayWall", "paintWall", "openPicker", "choosePhoto", "pickerWhy",
    // A step's id, what a step without an answer comes to, and the hidden list taking in what became hidden.
    "stepId", "settleUnsure", "joinHidden",
    // A photo's own look, saved from the chooser (round 3: where its late failure is said).
    "setPhotoLook", "savePhotoLook", "sendPhotoLook", "noteOnCard",
    // … under the picture too, in a note of its own, and what the card says of both (PIXD-208).
    "setDrawnLook", "lookNoteOnCard", "cardNote",
    // The marks of a frame that reports its own photo, and the list's place kept while its tiles are written.
    "hideMarks", "keepInSight",
  ];
  runInNewContext(names.map(functionSource).join("\n"), context);
  t.after(() => {
    globalThis.fetch = real;
    doc.activeElement = null;
  });
  await context.refresh();

  /** A frame's card, as the page's list of cards made it. @param {string} name */
  const card = (name) => cards.get(name) ?? assert.fail(`a card of the frame ${name}`);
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
  /** The requests since the last look, without the page's own polls of the overview; a step's body without its id. */
  const sent = () =>
    requests.splice(0).filter(({ line }) => line !== "GET /api/v2/frames").map(({ line, body }) => {
      if (!body || typeof body !== "object" || !("step" in body)) return { line, body };
      const rest = { ...body };
      delete rest.step;
      return { line, body: rest };
    });
  /** What the block above the displays says, "" when it says nothing. */
  const wall = () => /** @type {El} */ (root.querySelector(".fx-wall")).shown;
  return { context, root, shelf, cards, card, click, press, view, hideButton, hooks, requests, sent, wall, painted: () => painted };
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
  // (Each with its time: pixdcon shows an entry again only while it still has that time, r2 finding 1.)
  assert.deepEqual(picker.undoEntries(changed), [{ photo: A, scope: "all", at: 30 }, { photo: A, scope: "frame", frame: "inkplate6", at: 20 }]);
  assert.equal(picker.photosOf(changed), 1, "one photo in two places is one photo");
  // The list after a change, from the change's answer: nothing twice, and only the entry that went is gone.
  const rows = [{ guid: A, scope: "all", frame: null, at: 3 }, { guid: A, scope: "frame", frame: "inkplate6", at: 2 }];
  assert.deepEqual(picker.applyChanged(rows, true, [{ guid: A, scope: "all", frame: null, at: 9 }, { guid: B, scope: "all", frame: null, at: 9 }]), [...rows, { guid: B, scope: "all", frame: null, at: 9 }]);
  assert.deepEqual(picker.applyChanged(rows, false, [{ guid: A, scope: "all", frame: null, at: 3 }]), [rows[1]]);
  // With what the photos still have by pixdcon's own answer, that is the list's word on them: an entry this list has
  // with an older time gives way to the one that is there now, one it did not know of joins, another photo's stays.
  const newer = { guid: A, scope: "all", frame: null, at: 60 };
  const other = { guid: B, scope: "all", frame: null, at: 1 };
  assert.deepEqual(picker.applyChanged([...rows, other], false, [], [newer, rows[1]]), [other, newer, rows[1]], "once, with the time it has now");
  assert.deepEqual(picker.applyChanged([...rows, other], false, [rows[1]], [newer]), [other, newer]);
  assert.deepEqual(picker.applyChanged([...rows, other], false, rows, []), [other]);
  // Was a request carried out whose answer got lost?
  assert.equal(picker.carriedOut(true, [{ photo: A, scope: "all" }, { photo: A, scope: "frame", frame: "inkplate6" }], rows), true);
  assert.equal(picker.carriedOut(true, [{ photo: A, scope: "all" }, { photo: B, scope: "all" }], rows), false);
  assert.equal(picker.carriedOut(false, [{ photo: B }], rows), true);
  assert.equal(picker.carriedOut(false, [{ photo: A }], rows), false);
  assert.equal(picker.carriedOut(false, [{ photo: A, scope: "frame", frame: "paper" }], rows), true);
  assert.equal(picker.carriedOut(true, [], rows), false);
  // An entry named with its time (Undo) is gone when another has its place; to hide, any entry there will do.
  assert.deepEqual([3, 9].map((at) => picker.carriedOut(false, [{ photo: A, scope: "all", at }], rows)), [false, true]);
  assert.equal(picker.carriedOut(true, [{ photo: A, scope: "all", at: 9 }], rows), true);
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
  assert.deepEqual(words(album), ['Show again everywhere | data-act="pp-unhide" | ', 'Hide for all frames * | data-act="pp-hide" data-scope="all" | ']);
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
  assert.deepEqual(words(frame), ['Show again everywhere | data-act="pp-unhide" | inkplate6', 'Hide for Kitchen &lt;e-paper&gt; * | data-act="pp-hide" data-scope="frame" | inkplate6', 'Hide for all frames | data-act="pp-hide" data-scope="all" | inkplate6']);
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
  assert.deepEqual(v.steps(), ["Show again everywhere (off)", "Hide for all frames (off)"]);
  assert.deepEqual([v.count(), v.said(), v.greyed()], ["", "", []]);
  assert.equal(v.tile(C).getAttribute("tabindex"), "0", "the first photo is the grid's tab stop");
  assert.equal(doc.activeElement, v.tile(C), "and the keyboard is on it");

  // Tick two photos here and one on the next page.
  await p.click(v.tile(A));
  await p.click(v.tile(D(69)));
  assert.deepEqual([v.ticked(), v.count()], [[A, D(69)], "2 selected"]);
  assert.deepEqual(v.steps(), ["Show again everywhere (off)", "Hide for all frames"], "nothing of them is hidden: there is nothing to show again");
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
  assert.deepEqual(p.sent(), [{ line: "POST /api/v2/frames/hidden/show", body: { entries: [{ photo: A, scope: "all", at: t0 + 90_000 }, { photo: C, scope: "all", at: t0 + 90_000 }] } }], "exactly the two entries the step added, each with the time it was hidden at");
  assert.deepEqual(await s.hidden(), [`${A} inkplate6`, `${B} all`], "what was there before is there still");
  assert.deepEqual((await s.call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ row) => row.at), [t0, t0], "with the times they had");
  // (A stays hidden for Kitchen, where it was hidden before the step: it is not said to be shown again; round 3.)
  assert.equal(v.said(), "Undone: 1 photo shown again, 1 photo still hidden where it was hidden before.");
  assert.equal(v.undo(), null, "an undo is not undone");
  assert.deepEqual([v.where(A), v.where(B), v.where(C)], ["Hidden for Kitchen", "Hidden for all frames", ""]);
  assert.deepEqual([v.ticked().sort(), v.count()], [[A, B, C].sort(), "3 selected"], "ticked as before the step");

  // Show again, and its Undo: what went is put back where it was, each with its time.
  await p.click(v.step("Show again everywhere"));
  assert.deepEqual(p.sent().map(({ line, body }) => [line, body]), [["POST /api/v2/frames/hidden/show", { entries: [{ photo: A }, { photo: B }] }]], "the hidden ones of the ticked photos, wherever they are hidden");
  assert.deepEqual(await s.hidden(), []);
  assert.equal(v.said(), "2 photos shown again everywhere. Undo");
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
  assert.deepEqual(v.steps(), ["Show again everywhere (off)", "Hide for Kitchen (off)", "Hide for all frames (off)"]);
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
  assert.deepEqual(v.steps(), ["Show again everywhere", "Hide for Kitchen (off)", "Hide for all frames"]);
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.where(D(5)), "Hidden for all frames + Kitchen");
  assert.deepEqual(await s.hidden(), [`${D(5)} all`, `${D(5)} inkplate6`, `${D(6)} inkplate6`]);
  // Show again: the photo is hidden nowhere afterwards, as the words say. D(6) was not ticked and stays hidden.
  await p.click(v.tile(D(5)));
  p.sent();
  await p.click(v.step("Show again everywhere"));
  assert.deepEqual(p.sent().map(({ body }) => body), [{ entries: [{ photo: D(5) }] }]);
  assert.equal(v.said(), "1 photo shown again everywhere. Undo");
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

test("hide photos: a request that does not reach pixdcon says so and nothing is shown as hidden; the ticks stay and the same step can be taken again; an Undo that fails keeps its Undo", async (t) => {
  const s = await server(t);
  await s.inkplate();
  // The frame shows a photo this test leaves alone.
  await s.call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN, body: { showing: `${D(0).replaceAll("-", "")}-abcdef` } });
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
  assert.deepEqual(v.steps(), ["Show again everywhere (off)", "Hide for Kitchen", "Hide for all frames"], "the same step can be taken again");
  assert.deepEqual(await s.hidden(), []);
  // Taken again with the connection back, it goes through.
  p.hooks.before = () => {};
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.said(), "2 photos hidden for all frames. Undo");
  assert.deepEqual([v.greyed(), v.ticked(), await s.hidden()], [[A, B], [], [`${A} all`, `${B} all`]]);

  // An Undo that fails keeps its Undo.
  p.hooks.before = (line) => {
    if (line.startsWith("POST")) throw new TypeError("no connection");
  };
  await p.click(v.undo());
  assert.equal(v.said(), "Not undone: no connection Undo");
  assert.deepEqual(await s.hidden(), [`${A} all`, `${B} all`]);
  p.hooks.before = () => {};
  await p.click(v.undo());
  assert.equal(v.said(), "Undone: 2 photos shown again.");
  assert.deepEqual(await s.hidden(), []);
  // (An answer that got lost, a step pixdcon refused, and a frame that is removed meanwhile: round 2 below.)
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
  await p.click(v.step("Show again everywhere"));
  assert.deepEqual([v.guids(), v.greyed(), v.where(D(40)), v.show("hidden").textContent], [[A, D(40), D(3)], [A, D(3)], "", "Hidden 2"]);
  assert.equal(v.said(), "1 photo shown again everywhere. Undo");
  // All photos and back: the list is asked for anew, and the photo is no longer in it. Ticks stay across both lists.
  await p.click(v.tile(A));
  await p.click(v.show("all"));
  assert.deepEqual([v.tiles().length, v.guids().slice(0, 3), v.ticked(), v.count(), v.said()], [60, [C, A, B], [A], "1 selected", "1 photo shown again everywhere. Undo"]);
  await p.click(v.show("hidden"));
  assert.deepEqual([v.guids(), v.ticked()], [[A, D(3)], [A]]);
  // The last ones shown again: the list is as it was; asked for anew, it says that nothing is hidden.
  await p.click(v.tile(D(3)));
  await p.click(v.step("Show again everywhere"));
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
  assert.deepEqual(v.steps(), ["Show again everywhere (off)", "Hide for all frames (off)"]);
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
  assert.deepEqual(v.steps(), ["Show again everywhere (off)", "Hide for all frames (off)"]);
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
  assert.match(functionSource("hideStep"), /const body = \{ entries, step: stepId\(\) \};\s*const ask = \(\) => \(hid \? call\("POST", "\/api\/v2\/frames\/hidden\/hide", body\) : call\("POST", "\/api\/v2\/frames\/hidden\/show", body\)\);/);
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
  // As high as the Undo link in it, so a step's answer moves nothing (seen in a browser: 4 px).
  assert.match(css, /\.pp-said\{flex:1 1 100%;min-width:0;min-height:24px;/);
  // Beside a tile with a longer line the dates of a row stay level (seen in a browser at 390 px).
  assert.match(css, /\.pp-hide \.pp-tile\{align-content:start\}/);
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

// --- round 2: what the review found --------------------------------------------------------------------------------------

test("hide photos (r2, 1): Undo takes back only the entries its own step made: one that another window showed again and hid anew meanwhile stays hidden, and the line says so", async (t) => {
  const s = await server(t);
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  await p.click(v.tile(A));
  await p.click(v.tile(B));
  await p.click(v.step("Hide for all frames"));
  const t0 = s.clock.now();
  // Another window shows A again and, a minute later, hides it again: the same photo in the same place, another entry.
  await s.call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: A }] } });
  await s.clock.advance(60_000);
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }] } });
  p.sent();
  await p.click(v.undo());
  assert.deepEqual(p.sent(), [{ line: "POST /api/v2/frames/hidden/show", body: { entries: [{ photo: A, scope: "all", at: t0 }, { photo: B, scope: "all", at: t0 }] } }], "each entry with the time this step hid it at");
  assert.deepEqual((await s.call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ row) => [row.guid, row.at]), [[A, t0 + 60_000]], "the other window's entry is not this step's to take back");
  assert.equal(v.said(), "Undone: 1 photo shown again. 1 photo was hidden again from somewhere else meanwhile and stays hidden.");
  assert.deepEqual([v.greyed(), v.where(A), v.where(B)], [[A], "Hidden for all frames", ""]);
  assert.equal(v.undo(), null);
});

test("hide photos (r2, 3): Hidden takes in what became hidden meanwhile, from another window and through Undo; the tiles already listed keep their place, and the ticks, the keyboard and the scroll position stay", async (t) => {
  const s = await server(t);
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  const hide = (/** @type {string[]} */ ...photos) => s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: photos.map((photo) => ({ photo, scope: "all" })) } });
  // Nothing is hidden: the list says so.
  await p.click(v.show("hidden"));
  assert.deepEqual([v.tiles().length, v.button(".pp-none").shown, v.show("hidden").textContent], [0, "No photo is hidden.", "Hidden"]);
  // Another window hides a photo. The count and the list agree: the photo is in it.
  await hide(B);
  await p.context.refresh();
  assert.deepEqual([v.show("hidden").textContent, v.guids(), v.dialog.getAttribute("data-state")], ["Hidden 1", [B], "ready"]);
  assert.deepEqual([v.button(".pp-grid").hidden, v.button(".pp-none").hidden, v.button(".pp-none").shown], [false, true, ""]);
  // The keyboard is on that photo, it is ticked, and the list is scrolled. Two more become hidden, one of them newer.
  await p.click(v.tile(B));
  const body = v.button(".pp-body");
  body.scrollTop = 120;
  await hide(C, D(1));
  await p.context.refresh();
  assert.deepEqual([v.guids(), v.show("hidden").textContent], [[B, C, D(1)], "Hidden 3"], "they join after it: the photo that was there keeps its place");
  assert.deepEqual([v.ticked(), doc.activeElement === v.tile(B), v.tile(B).getAttribute("tabindex"), body.scrollTop], [[B], true, "0", 120]);
  // Through Undo: B is shown again and the list asked for anew, so B is not in it. Undo hides it again: it is back.
  await p.click(v.button('[data-act="pp-unhide"]'));
  await p.click(v.show("all"));
  await p.click(v.show("hidden"));
  assert.deepEqual([v.guids(), v.show("hidden").textContent], [[C, D(1)], "Hidden 2"]);
  await p.click(v.undo());
  assert.deepEqual([v.guids(), v.greyed(), v.show("hidden").textContent], [[C, D(1), B], [C, D(1), B], "Hidden 3"]);
  // And from an empty list: everything shown again, the list asked for anew, then Undo.
  for (const guid of [B, C, D(1)]) if (!v.ticked().includes(guid)) await p.click(v.tile(guid));
  await p.click(v.button('[data-act="pp-unhide"]'));
  await p.click(v.show("all"));
  await p.click(v.show("hidden"));
  assert.deepEqual([v.tiles().length, v.button(".pp-none").shown], [0, "No photo is hidden."]);
  await p.click(v.undo());
  assert.deepEqual([v.guids().sort(), v.button(".pp-none").hidden, v.show("hidden").textContent], [[B, C, D(1)].sort(), true, "Hidden 3"]);
});

test("hide photos (r2, 4): a frame that is removed while its view is open: the page takes its card away; the view is closed first, the note above the displays says why, and the keyboard is on that note", async (t) => {
  const s = await server(t);
  await s.inkplate();
  const p = await page(t, s);
  const card = p.card("inkplate6");
  assert.equal(card.el.parent, p.root.querySelector(".fx-list"), "the card is in the page's list, put there by the page");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  await p.click(v.tile(A));
  assert.equal(p.wall(), "");
  // Another window removes the frame. The page's next overview is without it, and its own list of cards drops the card.
  assert.equal((await s.call("DELETE", "/api/v2/frames/clients/inkplate6")).status, 200);
  await p.context.refresh();
  assert.deepEqual([p.cards.has("inkplate6"), card.el.parent], [false, null], "the card is gone");
  assert.deepEqual([card.picker, v.dialog.open, v.dialog.parent], [null, false, null], "its view was closed, not left open inside a card that is gone");
  assert.equal(p.wall(), "Kitchen was removed. Hide photos for it was closed.");
  const note = /** @type {El} */ (p.root.querySelector(".fx-wall"));
  assert.match(note.className, / bad$/);
  assert.deepEqual([note.hidden, p.root.querySelector(".fx-pairing").hidden, note.isConnected], [false, false, true], "said where it stays in sight");
  assert.deepEqual([doc.activeElement === note, note.getAttribute("tabindex")], [true, "-1"], "the keyboard is on the note, which is still there");
  // Nothing was sent for the ticked photo, and the album's own view is still to be had.
  assert.deepEqual(await s.hidden(), []);
  await p.click(p.hideButton);
  assert.equal(p.view(p.shelf).dialog.open, true);

  // The same for Choose a photo: its chooser is closed and named in the note.
  const s2 = await server(t);
  await s2.inkplate();
  const p2 = await page(t, s2);
  const card2 = p2.card("inkplate6");
  await p2.click(card2.el.querySelector('[data-act="choose"]'));
  const chooser = /** @type {El} */ (card2.picker.dialog);
  await s2.call("DELETE", "/api/v2/frames/clients/inkplate6");
  await p2.context.refresh();
  assert.deepEqual([card2.picker, chooser.open, chooser.parent, p2.wall()], [null, false, null, "Kitchen was removed. Choose a photo for it was closed."]);
});

test("hide photos (r2, 5): the step that shows photos again says how far it reaches: Show again everywhere, on the button and in what it did", async (t) => {
  const s = await server(t);
  await s.inkplate();
  await s.ipad();
  // A is hidden for all frames, for Kitchen and for the iPad.
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }, { photo: A, scope: "frame", frame: "inkplate6" }, { photo: A, scope: "frame", frame: "ipad-wz" }] } });
  const p = await page(t, s);
  const card = p.card("inkplate6");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  assert.equal(v.where(A), "Hidden for all frames + Kitchen + ipad-wz");
  assert.deepEqual(v.steps(), ["Show again everywhere (off)", "Hide for Kitchen (off)", "Hide for all frames (off)"]);
  const button = v.step("Show again everywhere");
  assert.equal(button.getAttribute("aria-label"), null, "its name for a screen reader is the words on it");
  await p.click(v.tile(A));
  await p.click(button);
  assert.deepEqual(await s.hidden(), [], "every place, the other frame's too: what the button said");
  assert.equal(v.said(), "1 photo shown again everywhere. Undo");
  // The album's own view has the same words.
  assert.match(picker.pickerHtml(null, "fxa", "hide"), /data-act="pp-unhide" data-name="" aria-disabled="true">Show again everywhere<\/button>/);
});

test("hide photos (r2, 6): an answer that got lost: the page asks for the same step again under its id and gets the first answer, so the step is taken once and Undo is kept", async (t) => {
  const s = await server(t);
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  await p.click(v.tile(A));
  await p.click(v.tile(B));
  let lost = 0;
  p.hooks.answered = (line) => {
    if (line.startsWith("POST") && lost++ === 0) throw new TypeError("connection lost");
  };
  p.requests.length = 0;
  await p.click(v.step("Hide for all frames"));
  const posts = p.requests.filter(({ line }) => line === "POST /api/v2/frames/hidden/hide");
  assert.equal(posts.length, 2, "asked for again");
  assert.match(String(posts[0].body.step), /^[A-Za-z0-9-]{8,64}$/);
  assert.deepEqual(posts[1].body, posts[0].body, "the same step, word for word");
  assert.equal(s.frames.clients.hidden.rev, 1, "carried out once");
  assert.equal(v.said(), "2 photos hidden for all frames. Undo");
  assert.deepEqual([v.greyed(), v.ticked()], [[A, B], []]);
  // Undo is the step's own, and a step of its own with another id.
  p.requests.length = 0;
  await p.click(v.undo());
  assert.deepEqual(await s.hidden(), []);
  assert.equal(v.said(), "Undone: 2 photos shown again.");
  const undo = p.requests.find(({ line }) => line === "POST /api/v2/frames/hidden/show");
  assert.ok(undo && typeof undo.body.step === "string" && undo.body.step !== posts[0].body.step);
});

test("hide photos (r2, 6): when pixdcon cannot be reached for the step again either, the failure is said until an overview shows that the step was carried out after all; a step pixdcon refused is not asked for again", async (t) => {
  const s = await server(t);
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  await p.click(v.tile(A));
  await p.click(v.tile(B));
  // Every answer is lost for a while, the overview's too: pixdcon hides the photos, and the page cannot know.
  let down = true;
  p.hooks.answered = () => {
    if (down) throw new TypeError("connection lost");
  };
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.said(), "Not hidden: connection lost");
  assert.match(v.button(".pp-said").className, / bad$/);
  assert.deepEqual([v.greyed(), v.ticked(), v.undo()], [[], [A, B], null], "nothing is shown as hidden");
  // The connection is back. The next overview shows the photos hidden: the line no longer says they are not.
  down = false;
  assert.deepEqual([await s.hidden(), s.frames.clients.hidden.rev], [[`${A} all`, `${B} all`], 1]);
  await p.context.refresh();
  assert.equal(v.said(), "pixdcon did not answer, but the photos are hidden now.");
  assert.doesNotMatch(v.button(".pp-said").className, / bad$/);
  assert.deepEqual([v.greyed(), v.ticked()], [[A, B], [A, B]], "marked from pixdcon's own list; still ticked, to show them again");

  // A step that never reaches pixdcon: asked for twice, said, and later overviews change nothing about it.
  await p.click(v.tile(A));
  await p.click(v.tile(B));
  await p.click(v.tile(C));
  p.hooks.before = (line) => {
    if (line.startsWith("POST")) throw new TypeError("no connection");
  };
  p.requests.length = 0;
  await p.click(v.step("Hide for all frames"));
  assert.equal(p.requests.filter(({ line }) => line.startsWith("POST")).length, 2);
  assert.equal(v.said(), "Not hidden: no connection");
  p.hooks.before = () => {};
  await p.context.refresh();
  await p.context.refresh();
  assert.deepEqual([v.said(), v.greyed(), v.ticked(), await s.hidden()], ["Not hidden: no connection", [A, B], [C], [`${A} all`, `${B} all`]]);

  // pixdcon refuses a step (here: a tick that is no photo): that is its answer. Asked once, nothing of it is hidden.
  p.shelf.picker.marked.add("not a photo!");
  p.requests.length = 0;
  await p.click(v.step("Hide for all frames"));
  assert.equal(p.requests.filter(({ line }) => line.startsWith("POST")).length, 1, "an answer is an answer");
  assert.equal(v.said(), "Not hidden: photo is a photoGuid");
  assert.deepEqual([v.greyed(), await s.hidden()], [[A, B], [`${A} all`, `${B} all`]], "C, in the same step, is not hidden either");
  // How the page tells the two apart: pixdcon's refusal carries its status; no answer, or a cut one, does not.
  const failure = async (/** @type {() => Promise<unknown>} */ ask) => ask().then(() => assert.fail("it fails"), (error) => [api.refused(error), api.reason(error)]);
  assert.deepEqual(await failure(() => api.call("POST", "/api/v2/frames/hidden/hide", { entries: [] })), [true, "entries is a list of 1 to 1000 photos"]);
  p.hooks.before = () => {
    throw new TypeError("no connection");
  };
  assert.deepEqual(await failure(() => api.call("POST", "/api/v2/frames/hidden/hide", { entries: [] })), [false, "no connection"]);
});

test("hide photos (r2, 8): where a photo is hidden can be read without a pointer: on a narrow window and on a screen that has no hover the line wraps and is not cut", async () => {
  const css = await readFile(resolve(webRoot, "frames/frames.css"), "utf8");
  const rule = "@media (hover:none),(max-width:560px){.pp-where{white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere;min-height:36px}}";
  assert.ok(css.includes(rule), "the line wraps where its tooltip cannot be had");
  assert.ok(css.indexOf(".pp-where{display:block;") < css.indexOf(rule), "after the line's own rule, so it is the one that counts there");
  // Wide and with a pointer the line is one line of a fixed height, whole in its tooltip.
  assert.match(css, /\.pp-where\{display:block;min-height:18px;[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis\}/);
  assert.match(functionSource("paintHide"), /setAttr\(where, "title", mine\.where \|\| null\);/);
});

test("hide photos (r2, 9): a choice of Choose a photo that fails after its chooser was closed and Hide photos opened is said on the card, where a choice's outcome is said, not put into the hiding view", async (t) => {
  const s = await server(t);
  await s.inkplate();
  const p = await page(t, s);
  const card = p.card("inkplate6");
  // Choose a photo: pick one, choose it. Its request is on its way.
  await p.click(card.el.querySelector('[data-act="choose"]'));
  const chooser = /** @type {El} */ (card.picker.dialog);
  assert.equal(chooser.getAttribute("data-purpose"), null, "the chooser, to choose");
  await p.click(chooser.querySelectorAll("button.pp-tile")[1]);
  /** @type {any} */
  const gate = Promise.withResolvers();
  p.hooks.before = (line) => (line.endsWith("/next") ? gate.promise : undefined);
  const choosing = p.click(chooser.querySelector('[data-act="pp-choose"]'));
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(card.picking, true);
  // The chooser is closed and Hide photos opened on the same frame.
  await p.click(chooser.querySelector('[data-act="pp-close"]'));
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  assert.equal(card.picker.purpose, "hide");
  // The choice fails.
  gate.reject(new TypeError("no connection"));
  await choosing;
  assert.deepEqual([card.cmdNote?.text, card.cmdNote?.tone], ["Not chosen: no connection", "bad"], "on the card");
  assert.deepEqual([card.picker.error, v.said(), v.dialog.open], ["", "", true], "the hiding view has nothing of it, and stays as it was");
  assert.equal(card.picking, false);
});

// --- round 3: what the second review found -------------------------------------------------------------------------------

test("hide photos (r3, 1): what Undo and a step say is true for each photo: one that stays hidden somewhere else is not said to be shown again, in both directions of two scopes", async (t) => {
  const s = await server(t);
  await s.inkplate();
  await s.call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN, body: { showing: `${D(0).replaceAll("-", "")}-abcdef` } });
  // B is hidden for all frames, A for Kitchen.
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: B, scope: "all" }, { photo: A, scope: "frame", frame: "inkplate6" }] } });
  const p = await page(t, s);
  const card = p.card("inkplate6");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  // Hidden for all frames already, hidden for Kitchen too: said as that. Undone, no frame shows it: not "shown again".
  await p.click(v.tile(B));
  await p.click(v.step("Hide for Kitchen"));
  assert.equal(v.said(), "1 photo hidden for Kitchen. Undo");
  assert.equal(v.where(B), "Hidden for all frames + Kitchen");
  await p.click(v.undo());
  assert.equal(v.said(), "Undone: 1 photo still hidden where it was hidden before.");
  assert.deepEqual([v.where(B), await s.hidden()], ["Hidden for all frames", [`${A} inkplate6`, `${B} all`]]);
  // The other direction: hidden for Kitchen already, hidden for all frames too, and undone.
  await p.click(v.tile(B));
  await p.click(v.tile(A));
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.said(), "1 photo hidden for all frames. Undo");
  assert.equal(v.where(A), "Hidden for all frames + Kitchen");
  await p.click(v.undo());
  assert.equal(v.said(), "Undone: 1 photo still hidden where it was hidden before.");
  assert.deepEqual([v.where(A), await s.hidden()], ["Hidden for Kitchen", [`${A} inkplate6`, `${B} all`]]);
  // Both kinds in one step: each photo is counted for what is true of it.
  await p.click(v.tile(C));
  assert.deepEqual(v.ticked().sort(), [A, C].sort());
  await p.click(v.step("Hide for all frames"));
  assert.equal(v.said(), "2 photos hidden for all frames. Undo");
  await p.click(v.undo());
  assert.equal(v.said(), "Undone: 1 photo shown again, 1 photo still hidden where it was hidden before.");
  assert.deepEqual([v.where(C), v.where(A), await s.hidden()], ["", "Hidden for Kitchen", [`${A} inkplate6`, `${B} all`]]);
  // Nothing of a step's photos stays hidden: as before.
  await p.click(v.tile(A));
  await p.click(v.step("Hide for Kitchen"));
  await p.click(v.undo());
  assert.equal(v.said(), "Undone: 1 photo shown again.");
});

test("hide photos (r3, 3): an entry pixdcon kept at Undo is on its tile at once, before any overview", async (t) => {
  const s = await server(t);
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  await p.click(v.tile(A));
  await p.click(v.tile(B));
  await p.click(v.step("Hide for all frames"));
  // Another window shows A again, and this page sees that. Then the other window hides A anew.
  await s.call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: A }] } });
  await p.context.refresh();
  assert.deepEqual(v.greyed(), [B]);
  await s.clock.advance(60_000);
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }] } });
  // No overview reaches the page from now on: what it shows after Undo is the step's own answer.
  p.hooks.before = (line) => {
    if (line === "GET /api/v2/frames") throw new TypeError("no connection");
  };
  await p.click(v.undo());
  assert.equal(v.said(), "Undone: 1 photo shown again. 1 photo was hidden again from somewhere else meanwhile and stays hidden.");
  assert.deepEqual([v.greyed(), v.where(A), v.where(B)], [[A], "Hidden for all frames", ""], "the kept entry is marked, as the line says");
});

test("hide photos (r3, 3; PIXD-208): an entry pixdcon kept at Undo takes the place of the older one this page still has: the same photo is listed once, with the time it has now", async (t) => {
  const s = await server(t);
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  await p.click(v.tile(A));
  await p.click(v.tile(B));
  await p.click(v.step("Hide for all frames"));
  const t0 = s.clock.now();
  // Another window shows A again and hides it anew. This page sees none of it: its list has A with the first time.
  await s.call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: A }] } });
  await s.clock.advance(60_000);
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }] } });
  const list = () => plain(p.context.hiddenRows(p.shelf.picker)).map((/** @type {any} */ row) => [row.guid, row.scope, row.at]).sort();
  assert.deepEqual(list(), [[A, "all", t0], [B, "all", t0]]);
  p.hooks.before = (line) => {
    if (line === "GET /api/v2/frames") throw new TypeError("no connection");
  };
  await p.click(v.undo());
  assert.deepEqual(list(), [[A, "all", t0 + 60_000]], "replaced, not added beside it and not left with the old time");
});

test("hide photos (r3, 4): when the page of tiles is written anew the keyboard goes back to its photo without scrolling to it; when rows above get taller, what is in sight stays in sight", async (t) => {
  const s = await server(t, { photos: 70 });
  await s.inkplate();
  await s.ipad();
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  const body = v.button(".pp-body");
  const hide = (/** @type {any[]} */ entries) => s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries } });
  // Hidden with 43 photos, eight rows, more than the list's window (400 px) and the way it is scrolled hold; the
  // keyboard is on the first one, and the list is scrolled so that it is out of sight.
  const many = Array.from({ length: 42 }, (_, i) => D(69 - i));
  await hide([B, ...many].map((photo) => ({ photo, scope: "all" })));
  await p.context.refresh();
  await p.click(v.show("hidden"));
  await p.click(v.tile(B));
  body.scrollTop = 700;
  assert.ok((v.tiles().at(-1)?.offsetTop ?? 0) + 180 >= 700 + 400, "a list that can be scrolled that far");
  const inSight = v.tile(D(40));
  const at = inSight.getBoundingClientRect().top;
  assert.ok(at > 0 && at < 400);
  // Another window hides a photo, which joins the list: the page of tiles is written anew.
  await hide([{ photo: D(1), scope: "all" }]);
  await p.context.refresh();
  assert.deepEqual(v.guids(), [B, ...many, D(1)]);
  assert.notEqual(v.tile(D(40)), inSight, "written anew");
  assert.equal(v.tile(D(40)).getBoundingClientRect().top, at, "and where it was");
  assert.deepEqual([doc.activeElement === v.tile(B), v.tile(B).focusOptions, body.scrollTop], [true, { preventScroll: true }, 700], "the keyboard is on its photo again, and nothing was scrolled for it");

  // All photos, scrolled to the sixth row. A photo of the first row becomes hidden in three places: its line is long
  // and its row taller (in this document: 18 px). The photo at the top of the list's window stays there.
  await p.click(v.show("all"));
  body.scrollTop = 5 * 180;
  const top = v.tiles()[30];
  assert.equal(top.getBoundingClientRect().top, 0);
  await hide([{ photo: C, scope: "all" }, { photo: C, scope: "frame", frame: "inkplate6" }, { photo: C, scope: "frame", frame: "ipad-wz" }]);
  await p.context.refresh();
  assert.equal(v.where(C), "Hidden for all frames + Kitchen + ipad-wz");
  assert.equal(v.tiles()[30], top, "the same tiles: only the line of one of them changed");
  assert.deepEqual([top.getBoundingClientRect().top, body.scrollTop], [0, 5 * 180 + 18], "scrolled by what the rows above grew");
  // And back when the line goes.
  await s.call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: C }] } });
  await p.context.refresh();
  assert.deepEqual([top.getBoundingClientRect().top, body.scrollTop], [0, 5 * 180]);
});

test("hide photos (r3, 5): the pages' date range is the real one of the photos on the page, whatever their order; newest first is said only while the list is in that order", async (t) => {
  // By itself: a page whose photos are not in order (a hidden photo joined at the end).
  const mixed = [{ guid: "b", taken: "2021-02-14" }, { guid: "d", taken: "2010-01-02" }, { guid: "c", taken: "2024-05-17" }];
  assert.equal(picker.pageText(mixed, 0), "3 photos · 17 May 2024 – 2 Jan 2010");
  assert.equal(picker.pageText([{ guid: "c", taken: "2024-05-17" }, { guid: "b", taken: "2021-02-14" }, { guid: "d", taken: "2010-01-02" }], 0), "3 photos · 17 May 2024 – 2 Jan 2010", "in order: as it was");
  assert.equal(picker.pageText([{ guid: "x", taken: "" }, { guid: "b", taken: "2021-02-14" }], 0), "2 photos · 14 Feb 2021", "a photo without a date has none to add");
  // In the page: Hidden lists B; C, newer, becomes hidden and joins after it.
  const s = await server(t);
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: B, scope: "all" }, { photo: D(1), scope: "all" }] } });
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  const grid = v.button(".pp-grid");
  assert.deepEqual([v.button(".pp-sub").shown, grid.getAttribute("aria-label")], ["6 photos, newest first", "Photos, newest first"]);
  await p.click(v.show("hidden"));
  assert.deepEqual([v.guids(), v.button(".pp-range").textContent, v.button(".pp-sub").shown, grid.getAttribute("aria-label")], [[B, D(1)], "2 photos · 14 Feb 2021 – 2 Jan 2010", "6 photos, newest first", "Photos, newest first"]);
  await s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: C, scope: "all" }] } });
  await p.context.refresh();
  assert.deepEqual(v.guids(), [B, D(1), C]);
  assert.equal(v.button(".pp-range").textContent, "3 photos · 17 May 2024 – 2 Jan 2010", "the newest photo is on the page, so it is in the range");
  assert.deepEqual([v.button(".pp-sub").shown, grid.getAttribute("aria-label")], ["6 photos", "Photos"], "not in order any more: not said to be");
  // Asked for anew, the list is in order again, and says so.
  await p.click(v.show("all"));
  await p.click(v.show("hidden"));
  assert.deepEqual([v.guids(), v.button(".pp-sub").shown, grid.getAttribute("aria-label")], [[C, B, D(1)], "6 photos, newest first", "Photos, newest first"]);
});

test("hide photos (r3, 6): an iPad says itself which photo it shows: its view opens on that photo and marks it Now, and hiding it says that the iPad may still show it", async (t) => {
  const s = await server(t, { photos: 70 });
  await s.ipad();
  // The iPad reports the photo it shows, in its own spelling of the id.
  assert.equal((await s.call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_PAD, body: { playing: true, photo: { id: D(5).toLowerCase() } } })).status, 200);
  const p = await page(t, s);
  assert.equal(p.context.data.render.frames["ipad-wz"], undefined, "pixdcon renders nothing for it and has no estimate of its photo");
  const card = p.card("ipad-wz");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  // The second page, where that photo is: marked, and the keyboard on it.
  assert.equal(v.button(".pp-range").textContent, "61–73 of 73 · 13 Jan 2010 – 1 Jan 2010");
  assert.deepEqual([v.tile(D(5)).getAttribute("data-mark"), v.tile(D(5)).querySelector(".pp-badge").textContent, doc.activeElement === v.tile(D(5))], ["now", "Now", true]);
  assert.equal(v.tile(D(5)).getAttribute("aria-label"), "Photo taken 6 Jan 2010, on the frame now");
  await p.click(v.tile(D(5)));
  await p.click(v.step("Hide for ipad-wz"));
  assert.equal(v.said(), "1 photo hidden for ipad-wz. ipad-wz may still show it until its next sync. Undo");
  // For all frames, from the album's own view, the same is said of it.
  await p.click(v.undo());
  await p.click(v.button('[data-act="pp-close"]'));
  await p.click(p.hideButton);
  const album = p.view(p.shelf);
  await p.click(album.button('.pp-page[data-step="1"]'));
  assert.equal(album.tile(D(5)).getAttribute("data-mark"), null, "the album's view is no frame's: no mark");
  await p.click(album.tile(D(5)));
  await p.click(album.step("Hide for all frames"));
  assert.equal(album.said(), "1 photo hidden for all frames. ipad-wz may still show it until its next sync. Undo");
});

test("hide photos (r3, 7): a choice or a photo's look that fails while the hiding view covers the card stays on the card until that view is closed, and then for the time a note has", async (t) => {
  const s = await server(t);
  await s.inkplate();
  const p = await page(t, s);
  const card = p.card("inkplate6");
  const open = async () => {
    await p.click(card.el.querySelector('[data-act="choose"]'));
    const chooser = /** @type {El} */ (card.picker.dialog);
    await p.click(chooser.querySelectorAll("button.pp-tile")[1]);
    return chooser;
  };
  /** A request of the chooser is on its way, the chooser is closed and Hide photos opened; then the request fails. @param {string} tail @param {(chooser: El) => Promise<unknown>} ask */
  const late = async (tail, ask) => {
    const chooser = await open();
    /** @type {any} */
    const gate = Promise.withResolvers();
    p.hooks.before = (line) => (line.endsWith(tail) ? gate.promise : undefined);
    const asking = ask(chooser);
    await new Promise((done) => setTimeout(done, 10));
    await p.click(chooser.querySelector('[data-act="pp-close"]'));
    await p.click(card.el.querySelector('[data-act="hide"]'));
    gate.reject(new TypeError("no connection"));
    await asking;
    p.hooks.before = () => {};
    return p.view(card);
  };
  // A choice.
  let v = await late("/next", (chooser) => p.click(chooser.querySelector('[data-act="pp-choose"]')));
  assert.deepEqual([card.cmdNote?.text, card.cmdNote?.tone, card.cmdNote?.until], ["Not chosen: no connection", "bad", Infinity], "kept while the view covers the card: no clock takes it away");
  assert.equal(v.dialog.open, true);
  let before = Date.now();
  await p.click(v.button('[data-act="pp-close"]'));
  assert.equal(card.picker, null);
  assert.equal(card.cmdNote?.text, "Not chosen: no connection");
  assert.ok(card.cmdNote.until >= before + 10_000 && card.cmdNote.until <= Date.now() + 10_000, "from now on it has a note's ten seconds");
  // A photo's look, in a note of its own (PIXD-208).
  card.cmdNote = null;
  v = await late("/look", () => p.context.setPhotoLook(card, { value: "natural" }));
  assert.deepEqual([card.lookNote?.text, card.lookNote?.tone, card.lookNote?.until], ["The look was not saved: no connection", "bad", Infinity]);
  assert.equal(card.picker.error, "", "nothing of it in the hiding view");
  before = Date.now();
  p.press("Escape", v.tiles()[0]);
  assert.ok(card.picker === null && card.lookNote.until >= before + 10_000 && card.lookNote.until < Infinity);
  // With no view over the card a late failure has a note's time from the start, as before.
  card.cmdNote = null;
  const chooser = await open();
  /** @type {any} */
  const gate = Promise.withResolvers();
  p.hooks.before = (line) => (line.endsWith("/next") ? gate.promise : undefined);
  const choosing = p.click(chooser.querySelector('[data-act="pp-choose"]'));
  await new Promise((done) => setTimeout(done, 10));
  await p.click(chooser.querySelector('[data-act="pp-close"]'));
  gate.reject(new TypeError("no connection"));
  await choosing;
  assert.ok(card.cmdNote.text === "Not chosen: no connection" && card.cmdNote.until < Infinity);
});

// --- PIXD-208: what was left over ------------------------------------------------------------------------------------------

test("hide photos (PIXD-208, 1): what Undo says goes by pixdcon's own word on the photos: one that another window hid in another place meanwhile is not said to be shown again", async (t) => {
  const s = await server(t);
  await s.inkplate();
  const p = await page(t, s);
  const card = p.card("inkplate6");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  const other = (/** @type {string} */ what, /** @type {any[]} */ ...entries) => s.call("POST", `/api/v2/frames/hidden/${what}`, { body: { entries } });
  // B is hidden for all frames before, and this page knows it. A, B and C are hidden for Kitchen.
  await other("hide", { photo: B, scope: "all" });
  await p.context.refresh();
  await s.clock.advance(1000);
  for (const guid of [A, B, C]) await p.click(v.tile(guid));
  await p.click(v.step("Hide for Kitchen"));
  // Another window hides A for all frames. This page has not heard of it, and no overview reaches it from now on.
  await s.clock.advance(60_000);
  await other("hide", { photo: A, scope: "all" });
  let down = true;
  p.hooks.before = (line) => {
    if (down && line === "GET /api/v2/frames") throw new TypeError("no connection");
  };
  assert.equal(v.where(A), "Hidden for Kitchen");
  await p.click(v.undo());
  assert.equal(v.said(), "Undone: 1 photo shown again, 1 photo still hidden where it was hidden before. 1 photo was hidden again from somewhere else meanwhile and stays hidden.");
  assert.deepEqual([v.where(A), v.where(B), v.where(C)], ["Hidden for all frames", "Hidden for all frames", ""], "the tiles say the same, at once");
  assert.deepEqual(await s.hidden(), [`${A} all`, `${B} all`]);
  // Every photo of the step hidden elsewhere: the step is undone, and nothing is said to be shown again.
  down = false;
  await p.context.refresh();
  for (const guid of v.ticked()) await p.click(v.tile(String(guid)));
  await p.click(v.tile(C));
  await p.click(v.step("Hide for Kitchen"));
  await s.clock.advance(60_000);
  await other("hide", { photo: C, scope: "all" });
  await p.click(v.undo());
  assert.equal(v.said(), "Undone. 1 photo was hidden again from somewhere else meanwhile and stays hidden.");
  // The other window took the step's own entry away itself and hid the photo elsewhere: nothing was undone.
  await other("show", { photo: C });
  await p.context.refresh();
  await p.click(v.step("Hide for Kitchen"));
  await s.clock.advance(60_000);
  await other("show", { photo: C });
  await p.context.refresh();
  await other("hide", { photo: C, scope: "all" });
  await p.click(v.undo());
  assert.equal(v.said(), "Not undone. 1 photo was hidden again from somewhere else meanwhile and stays hidden.");
  // … or took it away and hid nothing: this page still lists it, and the line does not go by that.
  await other("show", { photo: C });
  await p.context.refresh();
  await p.click(v.step("Hide for Kitchen"));
  await other("show", { photo: C });
  await p.click(v.undo());
  assert.equal(v.said(), "Nothing was left to undo.");
});

test("hide photos (PIXD-208, 2): an Undo whose answers were both lost is said in the same words once an overview shows it: per photo, what is shown again and what is still hidden", async (t) => {
  const s = await server(t);
  await s.inkplate();
  const other = (/** @type {string} */ what, /** @type {any[]} */ ...entries) => s.call("POST", `/api/v2/frames/hidden/${what}`, { body: { entries } });
  await other("hide", { photo: A, scope: "all" });
  await s.clock.advance(1000);
  const p = await page(t, s);
  const card = p.card("inkplate6");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  /** Undo with every answer lost for a while, the overview's too; then the next overview. */
  const lostUndo = async (/** @type {() => Promise<unknown>} */ meanwhile = async () => {}) => {
    p.hooks.answered = () => {
      throw new TypeError("connection lost");
    };
    await p.click(v.undo());
    assert.equal(v.said(), "Not undone: connection lost Undo");
    p.hooks.answered = () => {};
    await meanwhile();
    await p.context.refresh();
  };
  // A is hidden for all frames already: hidden for Kitchen too, and that undone, it is still hidden.
  await p.click(v.tile(A));
  await p.click(v.step("Hide for Kitchen"));
  await lostUndo();
  assert.deepEqual(await s.hidden(), [`${A} all`]);
  assert.equal(v.said(), "pixdcon did not answer, but it is undone now: 1 photo still hidden where it was hidden before.");
  assert.doesNotMatch(v.button(".pp-said").className, / bad$/);
  assert.equal(v.undo(), null);
  // A and C in one step, each for what is true of it.
  await p.click(v.tile(A));
  await p.click(v.tile(C));
  await p.click(v.step("Hide for Kitchen"));
  await lostUndo();
  assert.equal(v.said(), "pixdcon did not answer, but it is undone now: 1 photo shown again, 1 photo still hidden where it was hidden before.");
  // C hidden again by another window in the very place, before the overview: the step's entry is gone, another is there.
  await p.click(v.tile(B));
  await p.click(v.tile(C));
  await p.click(v.step("Hide for Kitchen"));
  await lostUndo(async () => {
    await s.clock.advance(60_000);
    await other("hide", { photo: C, scope: "frame", frame: "inkplate6" });
  });
  assert.equal(v.said(), "pixdcon did not answer, but it is undone now: 1 photo shown again. 1 photo was hidden again from somewhere else meanwhile and stays hidden.");
});

test("hide photos (PIXD-208, 3): the pager's buttons promise newer and older photos only while the list is in that order; in Hidden with a newer photo at its end they say Previous page and Next page", async (t) => {
  const s = await server(t, { photos: 70 });
  const hide = (/** @type {string[]} */ ...photos) => s.call("POST", "/api/v2/frames/hidden/hide", { body: { entries: photos.map((photo) => ({ photo, scope: "all" })) } });
  await hide(...Array.from({ length: 60 }, (_, i) => D(i)));
  const p = await page(t, s);
  await p.click(p.hideButton);
  const v = p.view(p.shelf);
  const names = () => [-1, 1].flatMap((step) => ["aria-label", "title"].map((name) => v.button(`.pp-page[data-step="${step}"]`).getAttribute(name)));
  const byDate = ["Newer photos", "Newer photos", "Older photos", "Older photos"];
  const byPage = ["Previous page", "Previous page", "Next page", "Next page"];
  assert.deepEqual(names(), byDate, "all photos, newest first");
  await p.click(v.show("hidden"));
  assert.equal(v.button(".pp-pager").hidden, true, "60 photos are one page");
  // Another window hides the newest photo: it joins as the 61st, on a page of its own after the older ones.
  await hide(C);
  await p.context.refresh();
  assert.deepEqual([v.button(".pp-pager").hidden, names()], [false, byPage]);
  await p.click(v.button('.pp-page[data-step="1"]'));
  assert.deepEqual([v.guids(), names()], [[C], byPage]);
  // The list asked for anew is in order again, and so is what the buttons say.
  await p.click(v.show("all"));
  assert.deepEqual(names(), byDate);
  await p.click(v.show("hidden"));
  assert.deepEqual([v.guids()[0], names()], [C, byDate]);
});

test("hide photos (PIXD-208, 4): an iPad that still reports a photo by the id it had before the album changed its source: its view opens on that photo, marks it Now, and hiding it warns", async (t) => {
  const s = await server(t, { photos: 70 });
  await s.ipad();
  // The album has the photo by its new id, and pixdcon knows which one it was (clients.js migrateHidden).
  const NEW = "0123456789ABCDEF0123456789ABCDEF";
  const photo = /** @type {any} */ (s.frames.deps.album.photo(D(5)));
  photo.guid = NEW;
  s.frames.clients.migrateHidden(new Map([[D(5), NEW]]));
  assert.equal((await s.call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_PAD, body: { playing: true, photo: { id: D(5) } } })).status, 200);
  const p = await page(t, s);
  assert.equal(p.context.data.clients[0].state.photo.id, D(5), "what the iPad said stays as it said it");
  const card = p.card("ipad-wz");
  await p.click(card.el.querySelector('[data-act="hide"]'));
  const v = p.view(card);
  assert.equal(v.button(".pp-range").textContent, "61–73 of 73 · 13 Jan 2010 – 1 Jan 2010");
  assert.deepEqual([v.tile(NEW).getAttribute("data-mark"), doc.activeElement === v.tile(NEW)], ["now", true]);
  await p.click(v.tile(NEW));
  await p.click(v.step("Hide for ipad-wz"));
  assert.equal(v.said(), "1 photo hidden for ipad-wz. ipad-wz may still show it until its next sync. Undo");
});

test("hide photos (PIXD-208, 5): a photo's look that was not saved is said on the card also when no view is open any more, and the success of another request does not take it away", async (t) => {
  const s = await server(t);
  await s.inkplate();
  const p = await page(t, s);
  const card = p.card("inkplate6");
  const settled = () => new Promise((done) => setTimeout(done, 10));
  /** Requests that wait, by the end of their address. @type {Map<string, any>} */
  const gates = new Map();
  p.hooks.before = (line) => [...gates].find(([tail]) => line.endsWith(tail))?.[1].promise;
  const choose = async () => {
    await p.click(card.el.querySelector('[data-act="choose"]'));
    const chooser = /** @type {El} */ (card.picker.dialog);
    await p.click(chooser.querySelectorAll("button.pp-tile")[1]);
    return chooser;
  };
  const LOOK = "The look was not saved: no connection";

  // Choose is closed, Hide photos opened and closed too; then the look fails: no view is open.
  gates.set("/look", Promise.withResolvers());
  let chooser = await choose();
  let look = p.context.setPhotoLook(card, { value: "natural" });
  await settled();
  await p.click(chooser.querySelector('[data-act="pp-close"]'));
  await p.click(card.el.querySelector('[data-act="hide"]'));
  await p.click(p.view(card).button('[data-act="pp-close"]'));
  assert.equal(card.picker, null);
  gates.get("/look").reject(new TypeError("no connection"));
  await look;
  assert.deepEqual([p.context.cardNote(card)?.text, p.context.cardNote(card)?.tone], [LOOK, "bad"]);
  assert.ok(card.lookNote.until < Infinity, "for the time a note has");

  // A look and a choice are on their way, Hide photos is open. The look fails, then the choice goes through.
  const both = async (/** @type {() => Promise<unknown>} */ between) => {
    [card.cmdNote, card.lookNote] = [null, null];
    gates.set("/look", Promise.withResolvers()).set("/next", Promise.withResolvers());
    chooser = await choose();
    look = p.context.setPhotoLook(card, { value: "natural" });
    await settled();
    const choice = p.click(chooser.querySelector('[data-act="pp-choose"]'));
    await settled();
    await between();
    gates.get("/look").reject(new TypeError("no connection"));
    await look;
    return { choice, next: gates.get("/next") };
  };
  let on = await both(async () => {
    await p.click(chooser.querySelector('[data-act="pp-close"]'));
    await p.click(card.el.querySelector('[data-act="hide"]'));
  });
  on.next.resolve();
  await on.choice;
  assert.deepEqual([p.context.cardNote(card)?.text, card.lookNote.until], [LOOK, Infinity], "the choice's success left it, and it waits for the view to close");
  await p.click(p.view(card).button('[data-act="pp-close"]'));
  assert.ok(p.context.cardNote(card)?.text === LOOK && card.lookNote.until < Infinity);

  // The same with the chooser still open: it says it, and closes with the choice that went through. The card has it.
  on = await both(async () => {});
  assert.equal(card.picker.error, LOOK);
  on.next.resolve();
  await on.choice;
  assert.deepEqual([card.picker, p.context.cardNote(card)?.text], [null, LOOK]);

  // The choice fails as well: both are said.
  on = await both(async () => {
    await p.click(chooser.querySelector('[data-act="pp-close"]'));
  });
  on.next.reject(new TypeError("no connection"));
  await on.choice;
  assert.equal(p.context.cardNote(card)?.text, `${LOOK} · Not chosen: no connection`);

  // The look under the picture: on its way, a view opens over the card, it fails. It waits there too.
  [card.cmdNote, card.lookNote] = [null, null];
  gates.set("/look", Promise.withResolvers());
  look = p.context.setDrawnLook(card, A, "natural");
  await settled();
  await p.click(card.el.querySelector('[data-act="hide"]'));
  gates.get("/look").reject(new TypeError("no connection"));
  await look;
  assert.deepEqual([p.context.cardNote(card)?.text, card.lookNote.until], [LOOK, Infinity]);
  await p.click(p.view(card).button('[data-act="pp-close"]'));

  // Choose is open again and its list could not be loaded: that is what it says, and the look is the card's alone.
  [card.cmdNote, card.lookNote] = [null, null];
  gates.set("/look", Promise.withResolvers());
  chooser = await choose();
  look = p.context.setPhotoLook(card, { value: "natural" });
  await settled();
  await p.click(chooser.querySelector('[data-act="pp-close"]'));
  gates.set("/inkplate6/photos", { promise: Promise.reject(new TypeError("no list")) });
  await p.click(card.el.querySelector('[data-act="choose"]'));
  gates.get("/look").reject(new TypeError("no connection"));
  await look;
  assert.deepEqual([card.picker.state, card.picker.error, p.context.cardNote(card)?.text], ["failed", "no list", LOOK]);
  await p.click(card.picker.dialog.querySelector('[data-act="pp-close"]'));
  card.lookNote.guid = A;

  // Another photo's look saved leaves it; its own takes it away.
  gates.clear();
  p.context.sendPhotoLook = async (/** @type {string} */ _name, /** @type {string} */ guid, /** @type {string} */ want) => ({ guid, look: want });
  await p.context.savePhotoLook(card, B, "natural");
  assert.equal(p.context.cardNote(card)?.text, LOOK);
  await p.context.savePhotoLook(card, A, "natural");
  assert.equal(p.context.cardNote(card), null);

  // The page paints that note and takes it away when its time is over.
  assert.match(functionSource("paintCommands"), /const note = cardNote\(card\);\n\s*paintNote\(slotNote, note\);/);
  assert.match(functionSource("tick"), /if \(card\.lookNote && now >= card\.lookNote\.until\) \[card\.lookNote, stale\] = \[null, true\];/);
});
