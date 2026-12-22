/* global document, window, Element, HTMLElement, HTMLImageElement, HTMLSelectElement, IntersectionObserver */
/**
 * The Photos page's gallery (PIXD-212): every photo of the album, and everything that is done about photos.
 *
 * Markus, 2026-12-22: one gallery, and everything in it. So there is no second one behind a button:
 *  - The line "Frames" at the top says where: all frames, some, or one. It decides what is seen (a photo is shown,
 *    hidden, or different from frame to frame) and what every action changes, and every button names it. With no
 *    frame or one it is not there.
 *  - A click opens a photo large, with a switch for every frame at once and one per frame, and, for the frames
 *    pixdcon draws for, "Show it next on" with the photo's own look (openPhoto).
 *  - The circle on a tile selects; the bar at the bottom acts on what is selected: hide, show, show only these.
 *  - "This choice" acts on the whole choice of the frames at the top: copy it to other frames, swap shown and
 *    hidden, show everything again.
 *  - Every step can be undone, exactly, by the button beside what it did.
 *
 * A frame's card leads here with that frame chosen (#/photos/<name>).
 *
 * A step is one request (`POST /api/v2/frames/hidden/set`), all or nothing, under an id of its own: one that got no
 * answer is asked for once more under that id, and pixdcon carries it out once. Nothing is shown as done before
 * pixdcon said so. What the step's answer says is hidden is shown until an overview that was asked after it is in,
 * so an older overview that arrives late takes nothing back.
 *
 * How it stays light on a slow host: a tile's picture (320 px) is asked for when the tile comes near the window, not
 * before; tiles are kept by their photo and only moved, so a refresh loads nothing anew; and what changes on a tile
 * is set in place.
 *
 * The keyboard: the grid is one tab stop. The arrow keys, Home, End and the page keys move; Enter opens the photo,
 * Space selects it; Escape takes the selection back. The circle is for the pointer and for a screen reader.
 *
 * The page's data, its refresh and what it does to a frame (the choice of the next photo, a photo's look) are
 * frames.js's and come in as `page`. What is worked out from them is gallery-model.js.
 *
 * Owner: UI worker.
 */

import { fromHtml, icon, setAttr, setHtml } from "../js/dom.js";
import { esc, grouped } from "../js/format.js";
import { call, reason, refused } from "./api.js";
import { taken, tileDate } from "./dates.js";
import {
  badgeOf,
  changesTo,
  copyCounts,
  effectsOf,
  hiddenOn,
  hiddenPlaces,
  listed,
  marksOf,
  monthsOf,
  onText,
  photoCount,
  photoName,
  photosOf,
  stateOf,
  stepIndex,
  whyNot,
} from "./gallery-model.js";
import { lookFieldHtml, lookOf } from "./looks.js";
import { thumbSrc } from "./parts.js";
import { tileRenders } from "./renders.js";

/** @typedef {import("./gallery-model.js").Photo} Photo */
/** @typedef {import("./gallery-model.js").Change} Change */
/** @typedef {"all"|"shown"|"hidden"|"mixed"} Filter */

/**
 * @typedef {object} Page what the gallery needs of the frames page
 * @property {() => any} data the last overview
 * @property {() => {asked: number, told: number}} questions how many overviews were asked for, and the newest one that `data` is
 * @property {() => Promise<unknown>} refresh ask for a new overview
 * @property {(name: string, guid: string) => Promise<string>} choose show this photo next on a frame; "" or why not
 * @property {(name: string, guid: string, look: string|null) => Promise<string|null>} saveLook the photo's own look on a frame; "" or why not, null when it joined a request that runs
 * @property {(name: string, select: HTMLSelectElement, guid: string, can: boolean) => void} lookField set a look field in place
 * @property {(frame: any, renders: any[]|undefined) => string} comes when a photo chosen now comes to that frame, in words
 */

/** What a frame pixdcon draws for may show: asked for while the gallery needs it. */
const OFFER_AGE_MS = 30_000;
/** The album's photos could not be loaded: they are asked for again after this long, or by Try again. */
const RETRY_MS = 15_000;
/** A tile's picture is asked for this far outside the window. */
const NEAR = "800px 0px";

/** @returns {string} an id for one step */
function stepId() {
  return typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `step-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The gallery's own markup: its slots are filled by paint. */
export const GALLERY_HTML = `
  <div class="ga-tools">
    <a class="link ga-back" hidden></a>
    <div class="ga-where" hidden><span class="ga-lab" id="ga-where-l">Frames</span><div class="ga-chips" role="group" aria-labelledby="ga-where-l"></div></div>
    <div class="ga-line">
      <div class="seg ga-show" role="group" aria-label="Photos listed"></div>
      <button class="btn" type="button" data-ga="all">Select all</button>
      <span class="ga-more"><button class="btn ga-choice" type="button" data-ga="menu" aria-expanded="false" aria-controls="ga-menu">This choice${icon("down", "")}</button><div class="ga-menu" id="ga-menu" hidden></div></span>
    </div>
    <p class="ga-why" hidden></p>
  </div>
  <div class="ga-list" role="group" aria-label="Photos, newest first"></div>
  <div class="ga-none" role="status" hidden></div>
  <div class="ga-bar" role="group" aria-label="Selected photos" hidden></div>
  <p class="vh ga-live" role="status" aria-live="polite"></p>`;

/**
 * @param {HTMLElement} el where it is: it writes its markup and listens there
 * @param {Page} page
 */
export function createGallery(el, page) {
  el.innerHTML = GALLERY_HTML;
  const part = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (el.querySelector(selector));
  const list = part(".ga-list");

  /** Every photo of the album, newest first; null before the first answer. @type {Photo[]|null} */
  let photos = null;
  /** Why the photos could not be loaded, and when they are asked for again. */
  let failed = "";
  let retryAt = 0;
  let loading = false;
  /** What the photos were asked for: asked again when the album changed. */
  let albumSig = "";
  /** The frames chosen; null for all of them, also ones that come later. @type {string[]|null} */
  let chosen = null;
  /** The frame whose card led here: the way back to it. */
  let from = "";
  /** @type {Filter} */
  let show = "all";
  /** @type {Set<string>} */
  const selected = new Set();
  /** The tile that is the grid's tab stop, and the one a range starts from (Shift and a click). */
  let active = "";
  let anchor = "";
  /** The photos listed now, by month. @type {import("./gallery-model.js").Month[]} */
  let months = [];
  /** @type {Photo[]} */
  let listing = [];
  let listSig = "";
  /** @type {Map<string, HTMLElement>} */
  const tiles = new Map();
  /** The hidden list as this gallery's last step left it, until an overview asked after it is in. @type {{rows: any[], after: number}|null} */
  let own = null;
  let busy = false;
  /** How the last step went, and the step that Undo takes back. @type {{text: string, tone: "ok"|"bad"}|null} */
  let said = null;
  /** @type {{step: string, selected: string[]}|null} */
  let undo = null;
  /** What each frame pixdcon draws for may show, and the renders its photos have. @type {Map<string, {sig: string, at: number, guids: Set<string>|null, renders: Record<string, any[]>, asking: boolean}>} */
  const offers = new Map();
  /** The photo that is open, and the list it is stepped through: as it was when it was opened. @type {{dialog: HTMLDialogElement, guid: string, order: string[], note: {text: string, tone: "ok"|"bad"}|null, choosing: string}|null} */
  let open = null;
  /** @type {HTMLDialogElement|null} */
  let copying = null;

  // --- what is what --------------------------------------------------------------------------------------------------

  /** @returns {any[]} */
  const clients = () => page.data()?.clients ?? [];
  const names = () => /** @type {string[]} */ (clients().map((client) => client.name));
  const scope = () => {
    const every = names();
    return chosen ? every.filter((name) => chosen?.includes(name)) : every;
  };
  const frameOf = (/** @type {string} */ name) => clients().find((client) => client.name === name);
  const titleOf = (/** @type {string} */ name) => frameOf(name)?.displayName || name;
  const draws = (/** @type {any} */ frame) => Boolean(frame?.capabilities?.includes("images"));
  const rows = () => (own && page.questions().told <= own.after ? own.rows : (page.data()?.hidden ?? []));
  const places = () => hiddenPlaces(rows());
  const at = () => ({ scope: scope(), names: names(), places: places() });
  const all = () => photos ?? [];
  const guidsOf = (/** @type {Photo[]} */ of) => of.map((photo) => photo.guid);

  /** The one frame chosen, or the only one there is. */
  const single = () => {
    const mine = scope();
    return mine.length === 1 ? frameOf(mine[0]) : null;
  };

  // --- asking -------------------------------------------------------------------------------------------------------

  /** Ask for the album's photos when the album is not the one they were asked for. */
  async function load() {
    const album = page.data()?.album ?? {};
    const sig = JSON.stringify([album.set, album.photos, album.lastOkAt, album.source, album.recent?.[0]?.guid]);
    if (loading || (failed ? Date.now() < retryAt : sig === albumSig)) return;
    if (!album.set || !(Number(album.photos) > 0)) {
      albumSig = sig;
      photos = [];
      failed = "";
      return;
    }
    loading = true;
    try {
      const answer = await call("GET", "/api/v2/frames/photos");
      photos = photosOf(answer.photos);
      albumSig = sig;
      failed = "";
      // A selected photo that is no longer in the album is no longer selected.
      const known = new Set(guidsOf(photos));
      for (const guid of [...selected]) if (!known.has(guid)) selected.delete(guid);
    } catch (error) {
      failed = reason(error);
      retryAt = Date.now() + RETRY_MS;
    }
    loading = false;
    paint();
  }

  /** Ask which photos a frame may show, and how they are rendered, when that is needed and not known. @param {string} name */
  async function askOffer(name) {
    const frame = frameOf(name);
    if (!draws(frame)) return;
    const sig = JSON.stringify([albumSig, rows().length, rows()[0]?.at, frame.settingsRev, frame.photoLooks, frame.effectiveOrientation, frame.skippedPhotos?.length]);
    const known = offers.get(name);
    if (known?.asking || (known?.sig === sig && Date.now() - known.at < OFFER_AGE_MS)) return;
    const offer = { sig, at: Date.now(), guids: known?.guids ?? null, renders: known?.renders ?? {}, asking: true };
    offers.set(name, offer);
    try {
      const answer = await call("GET", `/api/v2/frames/clients/${encodeURIComponent(name)}/photos`);
      offer.guids = new Set((answer.photos ?? []).map((/** @type {any} */ photo) => photo.guid));
      offer.renders = answer.renders ?? {};
    } catch {
      // What was known stays; it is asked again when it is due.
    }
    offer.asking = false;
    paint();
  }

  /**
   * One step: the changes go to pixdcon in one request, and what it says is shown. Without an answer it is asked for
   * once more under the same id; still without one, the page shows what the next overview says.
   *
   * @param {{changes: Change[]}|{undo: string}} what
   * @param {(n: number, kept: number) => string} words how it went, for so many photos
   */
  async function step(what, words) {
    if (busy) return;
    if ("changes" in what && !what.changes.length) {
      [said, undo] = [{ text: "Nothing to change: it is like that already.", tone: "ok" }, null];
      selected.clear();
      paint();
      return;
    }
    const before = { places: places(), clients: clients(), rendering: { ...page.data()?.render?.frames } };
    const body = { step: stepId(), ...what };
    const picked = [...selected];
    const taking = "undo" in what ? undo : null;
    busy = true;
    paint();
    /** @type {any} */
    let answer = null;
    let why = "";
    try {
      answer = await call("POST", "/api/v2/frames/hidden/set", body).catch((error) => {
        if (refused(error)) throw error;
        return call("POST", "/api/v2/frames/hidden/set", body);
      });
    } catch (error) {
      why = refused(error) ? `Not changed: ${reason(error)}` : `No answer from pixdcon (${reason(error)}). The photos show how it stands once it answers.`;
    }
    busy = false;
    if (answer) {
      own = { rows: Array.isArray(answer.hidden) ? answer.hidden : [], after: page.questions().asked };
      const n = answer.changed?.length ?? 0;
      const effects = effectsOf({ before: before.places, after: places(), photos: all(), clients: before.clients, rendering: before.rendering, titleOf });
      const warning = typeof answer.warning === "string" ? answer.warning : "";
      said = { text: [words(n, answer.kept?.length ?? 0), ...effects, ...(warning ? [warning] : [])].join(" "), tone: warning ? "bad" : "ok" };
      undo = taking || !n ? null : { step: body.step, selected: picked };
      selected.clear();
      // Undone: what was selected for the step is selected again.
      for (const guid of taking?.selected ?? []) if (all().some((photo) => photo.guid === guid)) selected.add(guid);
      if (taking?.selected.length) part(".ga-live").textContent = said.text;
    } else said = { text: why, tone: "bad" };
    if (open) open.note = said;
    paint();
    await page.refresh();
  }

  /** Bring photos to where they are wanted on the frames chosen (or on `where`). @param {string[]} guids @param {(guid: string, name: string) => boolean} hide @param {(n: number) => string} words @param {string[]} [where] */
  const bring = (guids, hide, words, where) => step({ changes: changesTo(guids, { ...at(), ...(where ? { scope: where } : {}) }, hide) }, words);

  const whereText = (where = scope()) => onText(where, names(), titleOf);

  /** @param {string} act what a button of the bar or the menu does */
  async function act(act) {
    const guids = guidsOf(listing.filter((photo) => selected.has(photo.guid)));
    const every = guidsOf(all());
    const now = places();
    if (act === "hide") await bring(guids, () => true, (n) => `${photoCount(n)} hidden${whereText()}.`);
    else if (act === "show") await bring(guids, () => false, (n) => `${photoCount(n)} shown again${whereText()}.`);
    else if (act === "only") await bring(every, (guid) => !selected.has(guid), () => `Only ${photoCount(guids.length)} shown${whereText()}.`);
    else if (act === "swap") await bring(every, (guid, name) => (name ? !hiddenOn(now.get(guid), name) : !now.get(guid)?.all), () => `Shown and hidden swapped${whereText()}.`);
    else if (act === "reset") await bring(every, () => false, () => `Every photo is shown again${whereText()}.`);
    else if (act === "undo" && undo)
      await step({ undo: undo.step }, (n, kept) => (kept ? `${n ? "Undone in part" : "Not undone"}: ${photoCount(kept)} ${kept === 1 ? "was" : "were"} changed again meanwhile and ${kept === 1 ? "stays" : "stay"} as ${kept === 1 ? "it is" : "they are"}.` : "Undone."));
  }

  // --- painting -----------------------------------------------------------------------------------------------------

  /** Pictures of tiles that come near the window. */
  const near =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          for (const entry of entries) if (entry.isIntersecting) fetchPicture(/** @type {HTMLElement} */ (entry.target));
        }, { rootMargin: NEAR })
      : null;

  /** @param {HTMLElement} tile */
  function fetchPicture(tile) {
    near?.unobserve(tile);
    const img = tile.querySelector("img");
    if (img && !img.hasAttribute("src")) img.setAttribute("src", thumbSrc(tile.dataset.guid ?? ""));
  }

  /** @param {Photo} photo @returns {HTMLElement} */
  function newTile(photo) {
    const tile = fromHtml(
      `<div class="ga-t" data-guid="${esc(photo.guid)}"><button class="ga-o" type="button" data-ga="open" tabindex="-1" aria-keyshortcuts="Enter Space"><img alt="" decoding="async"><span class="ga-b"></span><span class="ga-r"></span><span class="ga-d">${esc(tileDate(photo.taken) || photo.taken || "No date")}</span></button><button class="ga-c" type="button" role="checkbox" data-ga="pick" tabindex="-1" aria-checked="false" aria-label="Select: ${esc(photoName(photo))}">${icon("check", "")}</button></div>`,
    );
    if (near) near.observe(tile);
    else fetchPicture(tile);
    return tile;
  }

  /** The photos listed: the ones the filter lets through, by month. Tiles are kept and only moved. */
  function paintList() {
    const mine = scope();
    const now = places();
    listing = all().filter((photo) => show === "all" || stateOf(now.get(photo.guid), mine) === show);
    const sig = JSON.stringify(listing.map((photo) => [photo.guid, photo.taken]));
    if (sig === listSig) return;
    listSig = sig;
    months = monthsOf(listing);
    const known = new Set(guidsOf(all()));
    for (const [guid, tile] of tiles)
      if (!known.has(guid)) {
        near?.unobserve(tile);
        tiles.delete(guid);
      }
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? document.activeElement : null;
    list.replaceChildren(
      ...months.map((month) => {
        const section = fromHtml(
          `<section class="ga-m"><h2><span>${esc(month.label)}</span><span class="ga-mn num">${grouped(month.photos.length)}</span><button class="link" type="button" data-ga="month" aria-label="Select ${esc(month.label)}">Select</button></h2><div class="ga-g"></div></section>`,
        );
        section.dataset.month = month.label;
        const grid = /** @type {HTMLElement} */ (section.querySelector(".ga-g"));
        for (const photo of month.photos) {
          let tile = tiles.get(photo.guid);
          if (!tile) tiles.set(photo.guid, (tile = newTile(photo)));
          grid.append(tile);
        }
        return section;
      }),
    );
    if (!listing.some((photo) => photo.guid === active)) active = listing[0]?.guid ?? "";
    // Moved, the tile in focus lost the keyboard; gone, its place in the list has it.
    if (focused) (focused.isConnected ? focused : tiles.get(active)?.querySelector("button"))?.focus({ preventScroll: true });
  }

  /** What changes on the tiles while they are there: hidden or not and where, selected, on the frame now or next. */
  function paintTiles() {
    const mine = scope();
    const now = places();
    const frame = single();
    const offer = frame ? offers.get(frame.name) : undefined;
    const marks = frame ? marksOf(frame, page.data()?.render?.frames?.[frame.name], all()) : { now: "", next: "" };
    const looks = page.data()?.types?.openpaper?.looks;
    for (const photo of listing) {
      const tile = /** @type {HTMLElement} */ (tiles.get(photo.guid));
      const state = stateOf(now.get(photo.guid), mine);
      const mark = photo.guid === marks.next ? "next" : photo.guid === marks.now ? "now" : "";
      const barred = frame && state === "shown" && offer?.guids && !offer.guids.has(photo.guid) ? whyNot(frame, photo.guid) : "";
      const badge = mark === "next" ? "Up next" : mark === "now" ? "Now" : badgeOf(now.get(photo.guid), mine, titleOf) || barred;
      const picked = selected.has(photo.guid);
      setAttr(tile, "data-state", state);
      setAttr(tile, "data-mark", mark || null);
      setAttr(tile, "data-barred", barred ? "" : null);
      setAttr(tile, "data-on", picked ? "" : null);
      const opener = tile.querySelector(".ga-o");
      const rendered = frame?.type === "openpaper" && state === "shown" && !barred && offer?.guids ? tileRenders(offer.renders[photo.guid], looks) : null;
      const ready = rendered && offer?.renders[photo.guid]?.length ? rendered.html : "";
      const look = rendered ? frame.photoLooks?.[photo.guid] : null;
      setAttr(opener, "tabindex", photo.guid === active ? "0" : "-1");
      setAttr(opener, "aria-label", [photoName(photo), badge && badge.toLowerCase(), look ? `its own look: ${lookOf(look).name}` : "", rendered?.label, picked ? "selected" : ""].filter(Boolean).join(", "));
      const slot = tile.querySelector(".ga-b");
      if (slot && slot.textContent !== badge) slot.textContent = badge;
      setAttr(slot, "title", state === "mixed" ? badge : null);
      setHtml(tile.querySelector(".ga-r"), ready);
      setAttr(tile.querySelector(".ga-c"), "aria-checked", String(picked));
    }
    setAttr(list, "data-selecting", selected.size ? "" : null);
  }

  function paintTools() {
    const every = names();
    const mine = scope();
    const whole = mine.length === every.length;
    const back = part(".ga-back");
    back.hidden = !every.includes(from);
    if (!back.hidden) {
      setAttr(back, "href", `#/displays/~${encodeURIComponent(from)}`);
      setHtml(back, `${icon("left", "")}<span>${esc(titleOf(from))}</span>`);
    }
    part(".ga-where").hidden = every.length < 2;
    const chips = part(".ga-chips");
    setHtml(chips, every.length < 2 ? "" : `<button type="button" data-ga="scope" data-name="">All frames</button>${every.map((name) => `<button type="button" data-ga="scope" data-name="${esc(name)}">${esc(titleOf(name))}</button>`).join("")}`);
    for (const chip of chips.querySelectorAll("button")) {
      const name = chip.getAttribute("data-name") ?? "";
      setAttr(chip, "aria-pressed", String(name ? !whole && mine.includes(name) : whole));
    }
    const now = places();
    const count = { all: all().length, shown: 0, hidden: 0, mixed: 0 };
    for (const photo of all()) count[stateOf(now.get(photo.guid), mine)] += 1;
    /** @type {Array<[Filter, string]>} */
    const filters = [["all", "All"], ["shown", "Shown"], ["hidden", "Hidden"], ...(mine.length > 1 ? [/** @type {[Filter, string]} */ (["mixed", "Differs"])] : [])];
    const seg = part(".ga-show");
    setHtml(seg, filters.map(([key, word]) => `<button type="button" data-ga="filter" data-show="${key}"><span>${word}</span><span class="ga-n num"></span></button>`).join(""));
    for (const button of seg.querySelectorAll("button")) {
      const key = /** @type {Filter} */ (button.getAttribute("data-show"));
      setAttr(button, "aria-pressed", String(key === show));
      const n = grouped(count[key]);
      const slot = button.querySelector(".ga-n");
      if (slot && slot.textContent !== n) slot.textContent = n;
    }
    setAttr(part('[data-ga="all"]'), "aria-disabled", listing.length && !busy ? null : "true");
    // Why a frame shows fewer photos than are not hidden on it.
    const frame = single();
    const offer = frame ? offers.get(frame.name) : undefined;
    const barred = offer?.guids ? all().filter((photo) => !hiddenOn(now.get(photo.guid), frame.name) && !offer.guids?.has(photo.guid)).map((photo) => whyNot(frame, photo.guid)) : [];
    const kinds = /** @type {Array<[string, string]>} */ ([["Other format", "in another format"], ["Not readable", "not readable"], ["Not available", "not available"]]).map(([kind, word]) => [barred.filter((why) => why === kind).length, word]).filter(([n]) => n);
    const why = kinds.length ? `${titleOf(frame.name)} leaves out ${kinds.map(([n, word]) => `${grouped(n)} ${word}`).join(" and ")}.` : frame?.settings?.match_orientation === true && frame.orientationFallback === true ? `No photo matches the format of ${titleOf(frame.name)}, so it shows all of them.` : "";
    // Hidden photos the album no longer has are in no list: they are counted where the hidden ones are listed.
    const known = new Set(guidsOf(all()));
    const gone = show === "hidden" ? [...now].filter(([guid, place]) => !known.has(guid) && stateOf(place, mine) !== "shown").length : 0;
    const words = [why, gone ? `${grouped(gone)} hidden ${gone === 1 ? "photo is" : "photos are"} no longer in the album.` : ""].filter(Boolean).join(" ");
    const line = part(".ga-why");
    line.hidden = !words;
    if (line.textContent !== words) line.textContent = words;
    const menu = part(".ga-menu");
    if (!menu.hidden) paintMenu();
  }

  function paintMenu() {
    const every = names();
    const mine = scope();
    const now = places();
    const hidden = all().filter((photo) => stateOf(now.get(photo.guid), mine) !== "shown").length;
    const where = whereText().trim();
    const row = (/** @type {string} */ key, /** @type {string} */ word, /** @type {string} */ note, off = false) =>
      `<button type="button" data-ga="${key}"${off ? ' aria-disabled="true"' : ""}><span>${word}</span><small>${esc(note)}</small></button>`;
    setHtml(
      part(".ga-menu"),
      `${every.length > 1 ? row("copy", "Copy to other frames…", mine.length === 1 ? `Other frames get exactly what ${titleOf(mine[0])} shows` : "Choose one frame at the top first", mine.length !== 1) : ""}${row("swap", "Swap shown and hidden", where || "for every photo")}${row("reset", "Show everything again", hidden ? `${photoCount(hidden)} hidden now${where ? `, ${where}` : ""}` : "nothing is hidden", !hidden)}`,
    );
  }

  /** The bar at the bottom: what can be done with what is selected, or how the last step went. */
  function paintBar() {
    const bar = part(".ga-bar");
    const now = places();
    const mine = scope();
    const guids = listing.filter((photo) => selected.has(photo.guid));
    const can = (/** @type {string} */ than) => guids.some((photo) => stateOf(now.get(photo.guid), mine) !== than);
    const key = (/** @type {string} */ what, /** @type {string} */ words, cls = "") => `<button class="btn${cls}" type="button" data-ga="${what}"${busy ? ' aria-disabled="true"' : ""}>${esc(words)}</button>`;
    let html = "";
    if (busy) html = `${icon("spinner")}<span class="ga-said">Saving…</span>`;
    else if (guids.length)
      html = `<b>${grouped(guids.length)} selected</b><span class="ga-sel">${key("invert", "Invert")}${key("clear", "Clear")}</span><span class="ga-do">${can("hidden") ? key("hide", `Hide${whereText()}`, " primary") : ""}${can("shown") ? key("show", `Show${whereText()}`, " primary") : ""}${key("only", "Show only these")}</span>`;
    else if (said)
      html = `${icon(said.tone === "bad" ? "alert" : "check")}<span class="ga-said">${esc(said.text)}</span>${undo ? key("undo", "Undo", " primary") : ""}<button class="btn ga-x" type="button" data-ga="dismiss" aria-label="Close">${icon("x", "")}</button>`;
    const focused = bar.contains(document.activeElement);
    if (setHtml(bar, html)) {
      setAttr(bar, "data-tone", said?.tone === "bad" && !guids.length && !busy ? "bad" : null);
      // The button that was pressed is gone: the keyboard goes to what can be done now, or back to the photos.
      if (focused && !open) (bar.querySelector('[data-ga="undo"]') ?? tiles.get(active)?.querySelector("button"))?.focus({ preventScroll: true });
      if (!busy && !guids.length && said) part(".ga-live").textContent = said.text;
    }
    bar.hidden = !html;
  }

  function paintNone() {
    const slot = part(".ga-none");
    const album = page.data()?.album ?? {};
    let html = "";
    if (failed && !photos?.length) html = `${icon("alert")}<span>The photos could not be loaded: ${esc(failed)}</span><button class="btn" type="button" data-ga="retry">${icon("reload")}Try again</button>`;
    else if (!photos) html = `${icon("spinner")}<span>Loading the photos…</span>`;
    else if (!photos.length) html = album.set ? `<span>${album.syncing ? "The photos appear here as they arrive." : "The album has no photos yet."}</span>` : "";
    else if (!listing.length)
      html = `<span>${esc(show === "hidden" ? `No photo is hidden${whereText()}.` : show === "mixed" ? "Every photo is the same on these frames." : `No photo is shown${whereText()}.`)}</span>`;
    setHtml(slot, html);
    slot.hidden = !html;
    part(".ga-tools").hidden = !photos?.length;
    list.hidden = !listing.length;
  }

  /** @returns {boolean} the gallery is on the page */
  const visible = () => el.isConnected && !el.closest("[hidden]");

  /** Everything, from the state. A poll writes only what changed. */
  function paint() {
    if (!page.data() || !visible()) return;
    // A frame that was removed is no longer chosen; with none left of the choice, all are.
    if (chosen && !scope().length) chosen = null;
    if (show === "mixed" && scope().length < 2) show = "all";
    void load();
    const frame = single();
    if (frame) void askOffer(frame.name);
    paintList();
    paintTiles();
    paintTools();
    paintBar();
    paintNone();
    paintOpen();
  }

  // --- one photo, large ---------------------------------------------------------------------------------------------

  /** @param {string} guid */
  function openPhoto(guid) {
    if (!open) {
      const dialog = /** @type {HTMLDialogElement} */ (
        fromHtml(`<dialog class="gv" aria-labelledby="gv-h"><div class="gv-pic"><img alt="" decoding="async"><button class="gv-go" type="button" data-ga="go" data-by="-1" aria-label="Newer photo">${icon("left", "")}</button><button class="gv-go" type="button" data-ga="go" data-by="1" aria-label="Older photo">${icon("right", "")}</button></div>
          <div class="gv-side"><header><h3 id="gv-h" tabindex="-1"></h3><button class="btn gv-x" type="button" data-ga="close" aria-label="Close" title="Close">${icon("x", "")}</button></header>
          <section><h4 class="gv-l">Show this photo on</h4><div class="gv-on"></div></section>
          <section class="gv-nexts"><h4 class="gv-l">Show it next on</h4><div class="gv-next"></div></section>
          <div class="gv-note" role="status" aria-live="polite"></div></div></dialog>`)
      );
      open = { dialog, guid, order: guidsOf(listing), note: null, choosing: "" };
      el.append(dialog);
      dialog.addEventListener("close", closed);
      dialog.showModal();
    }
    open.guid = guid;
    open.note = null;
    active = guid;
    paint();
  }

  /** The photo's own view is closed: the keyboard is back on its tile. */
  function closed() {
    if (!open) return;
    const { dialog, guid } = open;
    open = null;
    dialog.remove();
    paint();
    const tile = tiles.get(guid)?.isConnected ? tiles.get(guid) : tiles.get(active);
    tile?.querySelector("button")?.focus({ preventScroll: true });
    tile?.scrollIntoView({ block: "nearest" });
  }

  function paintOpen() {
    if (!open) return;
    const { dialog, guid, order } = open;
    const photo = all().find((one) => one.guid === guid);
    if (!photo) return void dialog.close();
    const slot = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (dialog.querySelector(selector));
    const img = /** @type {HTMLImageElement} */ (slot(".gv-pic img"));
    if (img.getAttribute("src") !== thumbSrc(guid, true)) {
      // The small picture is there already: it stands in until the large one is.
      slot(".gv-pic").style.backgroundImage = `url("${thumbSrc(guid)}")`;
      img.setAttribute("src", thumbSrc(guid, true));
      setAttr(img, "alt", photoName(photo));
    }
    slot("h3").textContent = taken(photo.taken) || photo.taken || "No date";
    const i = order.indexOf(guid);
    for (const button of dialog.querySelectorAll(".gv-go")) /** @type {HTMLElement} */ (button).hidden = !order[i + Number(button.getAttribute("data-by"))];

    // Where it is shown: a switch for all frames at once, and one per frame.
    const every = names();
    const place = places().get(guid);
    const state = stateOf(place, every);
    const row = (/** @type {string} */ name, /** @type {string} */ words, sub = false) => `<button class="gv-row${sub ? " sub" : ""}" type="button" data-ga="switch" data-name="${esc(name)}"><span>${esc(words)}</span><span class="gv-sw" aria-hidden="true"></span></button>`;
    slot(".gv-l").hidden = every.length < 2;
    setHtml(slot(".gv-on"), every.length < 2 ? row("", every.length ? `Show this photo` : "Show this photo on the frames to come") : `${row("", "All frames")}${every.map((name) => row(name, titleOf(name), true)).join("")}`);
    for (const button of dialog.querySelectorAll(".gv-row")) {
      const name = button.getAttribute("data-name") ?? "";
      const value = name ? String(!hiddenOn(place, name)) : state === "mixed" ? "mixed" : String(state === "shown");
      setAttr(button, "role", name || every.length < 2 ? "switch" : "checkbox");
      setAttr(button, "aria-checked", value);
      setAttr(button, "aria-disabled", busy ? "true" : null);
    }

    // Which photo comes next on the frames pixdcon draws for, and this photo's own look where a frame has looks.
    const paper = clients().filter(draws);
    slot(".gv-nexts").hidden = !paper.length;
    const holder = slot(".gv-next");
    setHtml(
      holder,
      paper.map((frame) => `<div class="gv-f" data-frame="${esc(frame.name)}"><div class="gv-ft"><span>${esc(titleOf(frame.name))}</span><small></small></div><button class="btn" type="button" data-ga="next" data-name="${esc(frame.name)}">Show next</button>${lookFieldHtml(frame, "gv-look")}</div>`).join(""),
    );
    for (const frame of paper) {
      void askOffer(frame.name);
      const line = [...holder.querySelectorAll(".gv-f")].find((one) => one.getAttribute("data-frame") === frame.name);
      if (!line) continue;
      const offer = offers.get(frame.name);
      const { now, next } = marksOf(frame, page.data()?.render?.frames?.[frame.name], all());
      const barred = hiddenOn(place, frame.name) ? "Hidden on this frame" : offer?.guids && !offer.guids.has(guid) ? whyNot(frame, guid) : "";
      const button = line.querySelector("button");
      const words = barred || (guid === next ? "Up next" : guid === now && !next ? "On the frame now" : offer?.guids ? page.comes(frame, offer.renders[guid]) : "");
      const small = line.querySelector("small");
      if (small && small.textContent !== words) small.textContent = words;
      setAttr(button, "aria-disabled", barred || guid === next || (guid === now && !next) || !offer?.guids || open.choosing ? "true" : null);
      setAttr(button, "aria-label", `Show next on ${titleOf(frame.name)}`);
      const select = line.querySelector("select");
      if (select instanceof HTMLSelectElement) {
        setAttr(select, "data-guid", guid);
        page.lookField(frame.name, select, guid, !barred);
      }
    }
    const note = busy ? null : open.note;
    const text = slot(".gv-note");
    setAttr(text, "data-tone", note?.tone ?? null);
    setHtml(text, note ? `${icon(note.tone === "bad" ? "alert" : "check")}<span>${esc(note.text)}</span>${note === said && undo ? '<button class="link" type="button" data-ga="undo">Undo</button>' : ""}` : "");
  }

  /** @param {string} name */
  async function chooseNext(name) {
    if (!open || open.choosing) return;
    const mine = open;
    const { guid } = open;
    open.choosing = name;
    open.note = null;
    paint();
    const why = await page.choose(name, guid);
    mine.choosing = "";
    if (mine.guid === guid) mine.note = why ? { text: why, tone: "bad" } : { text: `${titleOf(name)} shows this photo next.`, tone: "ok" };
    paint();
  }

  /** @param {HTMLSelectElement} select */
  async function saveLook(select) {
    const mine = open;
    const guid = select.dataset.guid ?? "";
    const name = select.dataset.name ?? "";
    const look = select.value || null;
    const why = await page.saveLook(name, guid, look);
    if (why === null || !mine) return;
    offers.delete(name);
    if (mine.guid === guid) mine.note = why ? { text: `The look was not saved: ${why}`, tone: "bad" } : { text: `Look saved for this photo on ${titleOf(name)}.`, tone: "ok" };
    paint();
  }

  // --- copying one frame's choice -----------------------------------------------------------------------------------

  function openCopy() {
    const [from] = scope();
    const others = names().filter((name) => name !== from);
    const now = places();
    const dialog = /** @type {HTMLDialogElement} */ (
      fromHtml(`<dialog class="gv-copy" aria-labelledby="gv-copy-h"><form method="dialog"><h3 id="gv-copy-h">Copy the choice of ${esc(titleOf(from))} to</h3>${others
        .map((name) => {
          const { hide, show: back } = copyCounts(guidsOf(all()), now, from, name);
          const words = [hide ? `${photoCount(hide)} will be hidden` : "", back ? `${photoCount(back)} shown again` : ""].filter(Boolean).join(", ");
          return `<label class="gv-row"><span>${esc(titleOf(name))}<small>${esc(words || "Shows the same already")}</small></span><input type="checkbox" value="${esc(name)}"${words ? " checked" : " disabled"}></label>`;
        })
        .join("")}<div class="gv-acts"><button class="btn" type="button" data-ga="copy-no">Cancel</button><button class="btn primary" type="button" data-ga="copy-yes">Copy</button></div></form></dialog>`)
    );
    copying = dialog;
    dialog.dataset.from = from;
    el.append(dialog);
    dialog.addEventListener("close", () => {
      copying = null;
      dialog.remove();
      part('[data-ga="menu"]').focus();
    });
    dialog.showModal();
  }

  async function copy() {
    if (!copying) return;
    const from = copying.dataset.from ?? "";
    const to = /** @type {HTMLInputElement[]} */ ([...copying.querySelectorAll("input")]).filter((box) => box.checked).map((box) => box.value);
    copying.close();
    if (!to.length) return;
    const now = places();
    await bring(guidsOf(all()), (guid) => hiddenOn(now.get(guid), from), () => `${listed(to.map(titleOf))} now ${to.length === 1 ? "shows" : "show"} the same photos as ${titleOf(from)}.`, to);
  }

  // --- the pointer and the keyboard -----------------------------------------------------------------------------------

  /** @param {boolean} shown */
  function menu(shown) {
    const box = part(".ga-menu");
    if (box.hidden === !shown) return;
    box.hidden = !shown;
    setAttr(part('[data-ga="menu"]'), "aria-expanded", String(shown));
    if (shown) paintMenu();
  }

  /** Select a photo or take its selection back; with Shift, everything from the last one to it. @param {string} guid @param {boolean} [range] */
  function pick(guid, range = false) {
    if (busy) return;
    const order = guidsOf(listing);
    const [from, to] = [order.indexOf(anchor), order.indexOf(guid)];
    if (range && from >= 0) for (const one of order.slice(Math.min(from, to), Math.max(from, to) + 1)) selected.add(one);
    else if (!selected.delete(guid)) selected.add(guid);
    anchor = active = guid;
    paint();
  }

  /** @param {string[]} guids select these; when they all are, none of them */
  function pickAll(guids) {
    const every = guids.every((guid) => selected.has(guid));
    for (const guid of guids) if (every) selected.delete(guid);
      else selected.add(guid);
    paint();
  }

  /** @param {string} name the chip pressed, "" for all frames */
  function choose(name) {
    const every = names();
    const mine = scope();
    if (!name) chosen = null;
    else if (mine.length === every.length) chosen = [name];
    else chosen = every.filter((one) => (one === name) !== mine.includes(one));
    if (!chosen?.length || chosen.length === every.length) chosen = null;
    paint();
  }

  /** @param {MouseEvent} event */
  async function onClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (open && target === open.dialog) return open.dialog.close();
    if (copying && target === copying) return copying.close();
    const button = /** @type {HTMLElement|null} */ (target?.closest("[data-ga]") ?? null);
    if (!button) return;
    const what = button.dataset.ga ?? "";
    if (button.getAttribute("aria-disabled") === "true") return;
    const guid = /** @type {HTMLElement|null} */ (button.closest(".ga-t"))?.dataset.guid ?? "";
    if (what === "menu") return menu(part(".ga-menu").hidden);
    if (button.closest(".ga-menu")) menu(false);
    if (what === "open") selected.size || event.shiftKey ? pick(guid, event.shiftKey) : openPhoto(guid);
    else if (what === "pick") pick(guid, event.shiftKey);
    else if (what === "scope") choose(button.dataset.name ?? "");
    else if (what === "filter") {
      show = /** @type {Filter} */ (button.dataset.show ?? "all");
      selected.clear();
      paint();
    } else if (what === "all") pickAll(guidsOf(listing));
    else if (what === "month") {
      const label = /** @type {HTMLElement|null} */ (button.closest("[data-month]"))?.dataset.month;
      pickAll(guidsOf(months.find((month) => month.label === label)?.photos ?? []));
    } else if (what === "invert") {
      for (const photo of listing) if (!selected.delete(photo.guid)) selected.add(photo.guid);
      paint();
    } else if (what === "clear") {
      selected.clear();
      paint();
    } else if (what === "dismiss") {
      [said, undo] = [null, null];
      paint();
    } else if (what === "retry") {
      retryAt = 0;
      paint();
    } else if (what === "copy") openCopy();
    else if (what === "copy-no") copying?.close();
    else if (what === "copy-yes") await copy();
    else if (what === "close") open?.dialog.close();
    else if (what === "go") go(Number(button.dataset.by));
    else if (what === "next") await chooseNext(button.dataset.name ?? "");
    else if (what === "switch" && open) {
      const name = button.dataset.name ?? "";
      const where = name ? [name] : names();
      const hide = button.getAttribute("aria-checked") === "true";
      await bring([open.guid], () => hide, () => `${hide ? "Hidden" : "Shown again"}${whereText(where)}.`, where);
    } else await act(what);
  }

  /** @param {number} by the photo before or after the open one */
  function go(by) {
    const to = open?.order[open.order.indexOf(open.guid) + by];
    if (to) openPhoto(to);
  }

  /** @returns {number} how many tiles share a row */
  function columns() {
    const grid = list.querySelector(".ga-g");
    return Math.max(1, grid ? window.getComputedStyle(grid).gridTemplateColumns.split(" ").length : 1);
  }

  /** @param {KeyboardEvent} event */
  function onKeydown(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (open?.dialog.contains(target)) {
      const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (by && !(target instanceof HTMLSelectElement)) {
        event.preventDefault();
        go(by);
      }
      event.stopPropagation();
      return;
    }
    if (copying?.contains(target)) return event.stopPropagation();
    if (event.key === "Escape") {
      if (!part(".ga-menu").hidden) {
        menu(false);
        part('[data-ga="menu"]').focus();
      } else if (selected.size && !busy) {
        selected.clear();
        paint();
      } else return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!target?.matches(".ga-o")) return;
    if (event.key === " ") {
      event.preventDefault();
      pick(active, event.shiftKey);
      return;
    }
    const to = stepIndex(months.map((month) => month.photos.length), listing.findIndex((photo) => photo.guid === active), event.key, columns(), event.ctrlKey || event.metaKey);
    if (to === null) return;
    event.preventDefault();
    active = listing[to].guid;
    paintTiles();
    const tile = tiles.get(active);
    tile?.querySelector("button")?.focus({ preventScroll: true });
    tile?.scrollIntoView({ block: "nearest" });
  }

  el.addEventListener("click", (event) => void onClick(event));
  el.addEventListener("keydown", onKeydown);
  // The keyboard's tab stop is the tile that has it, however it came there.
  el.addEventListener("focusin", (event) => {
    const guid = event.target instanceof Element ? /** @type {HTMLElement|null} */ (event.target.closest(".ga-t"))?.dataset.guid : "";
    if (!guid || guid === active) return;
    active = guid;
    paintTiles();
  });
  el.addEventListener("input", (event) => {
    if (!(event.target instanceof HTMLSelectElement) || !event.target.classList.contains("gv-look")) return;
    event.stopPropagation();
    void saveLook(event.target);
  });
  for (const kind of ["load", "error"])
    el.addEventListener(kind, (event) => {
      if (event.target instanceof HTMLImageElement) event.target.closest(".ga-t, .gv-pic")?.setAttribute(kind === "load" ? "data-loaded" : "data-failed", "");
    }, true);
  // A click beside the open menu closes it.
  document.addEventListener("click", (event) => {
    if (event.target instanceof Element && !event.target.closest(".ga-more")) menu(false);
  });

  return {
    paint,
    /** Opened anew, or for another frame: that frame is chosen, or all are. @param {string} name "" for all */
    enter(name) {
      chosen = name ? [name] : null;
      from = name;
      show = "all";
      selected.clear();
      [said, undo] = [null, null];
    },
    /** The page is left: what is open closes. */
    leave() {
      open?.dialog.close();
      copying?.close();
      menu(false);
    },
  };
}
