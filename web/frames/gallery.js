/* global document, window, Element, HTMLElement, HTMLSelectElement, IntersectionObserver */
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
  REASONS,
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
} from "./gallery-model.js";
import { lookFieldHtml, lookOf } from "./looks.js";
import { thumbSrc } from "./parts.js";
import { tileRenders } from "./renders.js";

/** @typedef {import("./gallery-model.js").Photo} Photo */
/** @typedef {import("./gallery-model.js").Change} Change */
/** @typedef {"all"|"shown"|"hidden"|"mixed"} Filter */
/** `keep`: said beside a selection too. @typedef {{text: string, tone: "ok"|"bad", keep?: boolean, undo?: {step: string, selected: string[]}|null}} Said */

/**
 * @typedef {object} Page what the gallery needs of the frames page
 * @property {() => any} data the last overview
 * @property {() => {asked: number, told: number}} questions how many overviews were asked for, and the newest one that `data` is
 * @property {() => Promise<unknown>} refresh ask for a new overview
 * @property {() => boolean} linking the album's link is being changed, and no overview from after that is in yet
 * @property {(name: string, guid: string) => Promise<{why: string, now?: boolean}>} choose show this photo next on a frame: why it was not chosen, "" when it was; `now`: the frame shows it already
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
  /** Which album the photos are of. When the page shows another one, they are not to be acted on until its photos are here. */
  let albumOf = "";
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
  /** The hidden list as this gallery's last step left it, until an overview asked after it is in. @type {{rows: any[], rev: number, after: number}|null} */
  let own = null;
  let busy = false;
  /** How the last step went, with the step Undo takes back and what was selected for it. `keep`: it is said beside a
   * selection too, since something did not go as asked. @type {Said|null} */
  let said = null;
  /** What did not go through last: said beside how the last step went that did, so its Undo stays. */
  let trouble = "";
  /** The gallery is on the page (enter, leave): the part it sits in serves the Display Admin too. */
  let awake = false;
  /** What each frame pixdcon draws for may show, and the renders its photos have. @type {Map<string, {sig: string, at: number, guids: Set<string>|null, excluded: Record<string, string>, renders: Record<string, any[]>, failed: string, asking: boolean}>} */
  const offers = new Map();
  /** The photo that is open, and the list it is stepped through: as it was when it was opened. `note`: how the last thing
   * done here went, and for which photo. @type {{dialog: HTMLDialogElement, guid: string, order: string[], note: {of: string, said: Said}|null, choosing: boolean}|null} */
  let open = null;
  /** The question which frames get one frame's choice, with what that choice was when it was asked, and its number.
   * @type {{dialog: HTMLDialogElement, from: string, guids: string[], hide: (guid: string) => boolean, rev: number, of: string}|null} */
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
  /** @type {{rows: any, places: import("./gallery-model.js").Places}} */
  let known = { rows: null, places: new Map() };
  const places = () => {
    const now = rows();
    if (known.rows !== now) known = { rows: now, places: hiddenPlaces(now) };
    return known.places;
  };
  /** The number of the hidden list `rows` is. */
  const hiddenRev = () => (own && page.questions().told <= own.after ? own.rev : (page.data()?.hiddenRev ?? 0));
  const all = () => photos ?? [];
  const guidsOf = (/** @type {Photo[]} */ of) => of.map((photo) => photo.guid);

  /** The one frame chosen, or the only one there is. */
  const single = () => {
    const mine = scope();
    return mine.length === 1 ? frameOf(mine[0]) : null;
  };

  /** @returns {string} which album the overview is about */
  const albumNow = () => {
    const album = page.data()?.album ?? {};
    return JSON.stringify([album.set === true, album.source, album.url]);
  };
  /** The photos listed are those of an album that is being replaced, or was. */
  const stale = () => page.linking() || page.data()?.album?.transitioning === true || (Boolean(photos?.length) && albumOf !== albumNow());
  /** Nothing is to be started: a step runs, or the photos are not the album's any more. */
  const held = () => busy || stale();

  // --- asking -------------------------------------------------------------------------------------------------------

  /** Ask for the album's photos when the album is not the one they were asked for. */
  async function load() {
    const album = page.data()?.album ?? {};
    const sig = JSON.stringify([album.set, album.photos, album.lastOkAt, album.source, album.transitioning, album.recent?.[0]?.guid]);
    if (loading || (failed ? Date.now() < retryAt : sig === albumSig)) return;
    if (!album.set || !(Number(album.photos) > 0)) {
      albumSig = sig;
      albumOf = albumNow();
      photos = [];
      failed = "";
      return;
    }
    loading = true;
    // While an album is being replaced pixdcon lists the photos of the one before: they are not the new one's.
    const of = album.transitioning === true ? "" : albumNow();
    try {
      const answer = await call("GET", "/api/v2/frames/photos");
      photos = photosOf(answer.photos);
      albumSig = sig;
      albumOf = of;
      failed = "";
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
    const sig = JSON.stringify([albumSig, hiddenRev(), frame.settingsRev, frame.photoLooks, frame.effectiveOrientation, frame.skippedPhotos?.length, frame.unreadablePhotos]);
    const last = offers.get(name);
    if (last?.sig === sig && (last.asking || Date.now() - last.at < OFFER_AGE_MS)) return;
    // Asked for the same state before: what was said then stands until the answer. For another state it says nothing.
    const still = last?.sig === sig ? last : null;
    /** @type {{sig: string, at: number, guids: Set<string>|null, excluded: Record<string, string>, renders: Record<string, any[]>, failed: string, asking: boolean}} */
    const offer = { sig, at: Date.now(), guids: still?.guids ?? null, excluded: still?.excluded ?? {}, renders: still?.renders ?? last?.renders ?? {}, failed: "", asking: true };
    offers.set(name, offer);
    try {
      const answer = await call("GET", `/api/v2/frames/clients/${encodeURIComponent(name)}/photos`);
      offer.guids = new Set((answer.photos ?? []).map((/** @type {any} */ photo) => photo.guid));
      offer.excluded = answer.excluded ?? {};
      offer.renders = answer.renders ?? {};
    } catch (error) {
      // What was known stays; it is asked again when it is due.
      offer.failed = reason(error);
    }
    offer.asking = false;
    // A newer question is out: this answer is about what was.
    if (offers.get(name) === offer) paint();
  }

  /**
   * One step: the changes go to pixdcon in one request, and what it says is shown. Without an answer it is asked for
   * once more under the same id; still without one, the page shows what the next overview says.
   *
   * @param {{changes: Change[], rev?: number}|{undo: string}} what `rev`: for changes worked out from what is hidden now:
   *   pixdcon takes them only while that is still so
   * @param {(n: number, kept: number) => string} words how it went, for so many photos; asked for with the names the
   *   step was taken with, whatever is chosen when the answer comes
   * @param {string} [of] the photo it is about, when it was taken in the photo's own view
   * @returns {Promise<string>} pixdcon's word for why it refused the step, "" when it did not
   */
  async function step(what, words, of = "") {
    if (held()) return "";
    const before = { places: places(), clients: clients(), rendering: { ...page.data()?.render?.frames } };
    const body = { step: stepId(), ...what };
    const taking = "undo" in what ? (said?.undo ?? null) : null;
    const picked = [...selected];
    busy = true;
    paint();
    /** @type {any} */
    let answer = null;
    let why = "";
    let code = "";
    try {
      answer = await call("POST", "/api/v2/frames/hidden/set", body).catch((error) => {
        if (refused(error)) throw error;
        return call("POST", "/api/v2/frames/hidden/set", body);
      });
    } catch (error) {
      code = /** @type {any} */ (error).code ?? "";
      why = refused(error) ? `Not changed: ${reason(error)}` : `No answer from pixdcon (${reason(error)}). The photos show how it stands once it answers.`;
    }
    busy = false;
    if (answer) {
      own = { rows: Array.isArray(answer.hidden) ? answer.hidden : [], rev: Number(answer.rev) || 0, after: page.questions().asked };
      const [n, kept] = [answer.changed?.length ?? 0, answer.kept?.length ?? 0];
      const effects = effectsOf({ before: before.places, after: places(), photos: all(), clients: before.clients, rendering: before.rendering, titleOf });
      const warning = typeof answer.warning === "string" ? answer.warning : "";
      said = {
        text: [n || taking ? words(n, kept) : "Nothing to change: it is like that already.", ...effects, ...(warning ? [warning] : [])].join(" "),
        tone: warning ? "bad" : "ok",
        keep: Boolean(warning || kept),
        undo: taking || !n ? null : { step: body.step, selected: of ? [] : picked },
      };
      if (!of) selected.clear();
      // Undone: what was selected for the step is selected again.
      for (const guid of taking?.selected ?? []) selected.add(guid);
      trouble = "";
      if (open && of) open.note = { of, said };
      part(".ga-live").textContent = said.text;
      paint();
    } else if (of) sayOf(of, { text: why, tone: "bad" });
    else {
      // The step before this one stands, and so does its Undo.
      part(".ga-live").textContent = trouble = why;
      paint();
    }
    await page.refresh();
    return code;
  }

  /** @param {string[]} [where] @returns {string} where an action applies, in the words it ends with */
  const whereText = (where = scope()) => onText(where, names(), titleOf);

  /** @param {string} what a button of the bar or the menu @param {string} [of] the photo in whose own view it was pressed */
  async function act(what, of = "") {
    const at = { scope: scope(), names: names() };
    const guids = guidsOf(listing.filter((photo) => selected.has(photo.guid)));
    const every = guidsOf(all());
    const now = places();
    const where = whereText();
    if (what === "undo") {
      if (said?.undo)
        await step({ undo: said.undo.step }, (n, kept) => (kept ? `${n ? "Undone in part" : "Not undone"}: ${photoCount(kept)} ${kept === 1 ? "was" : "were"} changed again meanwhile and ${kept === 1 ? "stays" : "stay"} as ${kept === 1 ? "it is" : "they are"}.` : "Undone."), of);
    } else if (what === "hide" && guids.length) await step({ changes: changesTo(guids, at, () => true) }, (n) => `${photoCount(n)} hidden${where}.`);
    else if (what === "show" && guids.length) await step({ changes: changesTo(guids, at, () => false) }, (n) => `${photoCount(n)} shown again${where}.`);
    else if (what === "only" && guids.length) {
      const shown = new Set(guids);
      await step({ changes: changesTo(every, at, (guid) => !shown.has(guid)) }, () => `Only ${photoCount(guids.length)} shown${where}.`);
    } else if (what === "swap") await step({ rev: hiddenRev(), changes: changesTo(every, at, (guid, name) => (name ? !hiddenOn(now.get(guid), name) : !now.get(guid)?.all)) }, () => `Shown and hidden swapped${where}.`);
    else if (what === "reset") await step({ changes: changesTo(every, at, () => false) }, () => `Every photo is shown again${where}.`);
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

  /** A picture says itself when it arrived or could not be had: also while its tile is not listed and so not in the page.
   * @param {HTMLElement} img @param {HTMLElement} box what is marked for it */
  function heard(img, box) {
    img.addEventListener("load", () => {
      box.removeAttribute("data-failed");
      box.setAttribute("data-loaded", "");
    });
    img.addEventListener("error", () => box.setAttribute("data-failed", ""));
  }

  /** @param {Photo} photo @returns {HTMLElement} */
  function newTile(photo) {
    const tile = fromHtml(
      `<div class="ga-t" data-guid="${esc(photo.guid)}"><button class="ga-o" type="button" data-ga="open" tabindex="-1" aria-keyshortcuts="Enter Space"><img alt="" decoding="async"><span class="ga-b"></span><span class="ga-r"></span><span class="ga-d">${esc(tileDate(photo.taken) || photo.taken || "No date")}</span></button><button class="ga-c" type="button" role="checkbox" data-ga="pick" tabindex="-1" aria-checked="false" aria-label="Select: ${esc(photoName(photo))}">${icon("check", "")}</button></div>`,
    );
    heard(/** @type {HTMLElement} */ (tile.querySelector("img")), tile);
    if (near) near.observe(tile);
    else fetchPicture(tile);
    return tile;
  }

  /** The photos listed: the ones the filter lets through, by month. Tiles are kept and only moved. */
  function paintList() {
    const mine = scope();
    const now = places();
    listing = all().filter((photo) => show === "all" || stateOf(now.get(photo.guid), mine) === show);
    // Only what is listed is selected, and one listed photo is the tab stop: whatever changed the list, a choice of
    // frames, a filter or another window.
    const here = new Set(guidsOf(listing));
    for (const guid of [...selected]) if (!here.has(guid)) selected.delete(guid);
    if (!here.has(active)) active = listing[0]?.guid ?? "";
    const sig = JSON.stringify(listing.map((photo) => [photo.guid, photo.taken]));
    if (sig === listSig) return;
    listSig = sig;
    months = monthsOf(listing);
    const album = new Set(guidsOf(all()));
    for (const [guid, tile] of tiles)
      if (!album.has(guid)) {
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
    // Moved, the tile in focus lost the keyboard; gone, its place in the list has it.
    if (focused) (focused.isConnected ? focused : tiles.get(active)?.querySelector("button"))?.focus({ preventScroll: true });
  }

  /** Why a frame would not show a photo nobody hid on it, null when it would or that is not known.
   * @param {{guids: Set<string>|null, excluded: Record<string, string>}|undefined} offer @param {string} guid */
  function reasonOf(offer, guid) {
    if (!offer?.guids || offer.guids.has(guid)) return null;
    const why = offer.excluded[guid] ?? "";
    return Object.hasOwn(REASONS, why) ? REASONS[why] : { tile: "Not available", line: "not available" };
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
      const barred = frame && state === "shown" ? reasonOf(offer, photo.guid)?.tile ?? "" : "";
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
    for (const button of list.querySelectorAll('[data-ga="month"]')) setAttr(button, "aria-disabled", held() ? "true" : null);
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
    setAttr(part('[data-ga="all"]'), "aria-disabled", listing.length && !held() ? null : "true");
    // Why a frame shows fewer photos than are not hidden on it.
    const frame = single();
    const offer = frame ? offers.get(frame.name) : undefined;
    /** @type {Map<string, number>} */
    const barred = new Map();
    for (const photo of frame ? all() : []) {
      const line = hiddenOn(now.get(photo.guid), frame.name) ? undefined : reasonOf(offer, photo.guid)?.line;
      if (line) barred.set(line, (barred.get(line) ?? 0) + 1);
    }
    const why = barred.size ? `${titleOf(frame.name)} leaves out ${listed([...barred].map(([line, n]) => `${grouped(n)} ${line}`))}.` : frame?.settings?.match_orientation === true && frame.orientationFallback === true ? `No photo matches the format of ${titleOf(frame.name)}, so it shows all of them.` : "";
    // Hidden photos the album no longer has are in no list: they are counted where the hidden ones are listed.
    const album = new Set(guidsOf(all()));
    const gone = show === "hidden" ? [...now].filter(([guid, place]) => !album.has(guid) && stateOf(place, mine) !== "shown").length : 0;
    const words = [why, gone ? `${grouped(gone)} hidden ${gone === 1 ? "photo is" : "photos are"} no longer in the album.` : "", stale() ? "The album is being replaced. Until its photos are here nothing can be changed." : failed && photos?.length ? `The list of photos could not be refreshed (${failed}): it may not be the album as it is now.` : ""].filter(Boolean).join(" ");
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
      `<button type="button" data-ga="${key}"${off || held() ? ' aria-disabled="true"' : ""}><span>${word}</span><small>${esc(note)}</small></button>`;
    setHtml(
      part(".ga-menu"),
      `${every.length > 1 ? row("copy", "Copy to other frames…", mine.length === 1 ? `Other frames get exactly what ${titleOf(mine[0])} shows` : "Choose one frame at the top first", mine.length !== 1) : ""}${row("swap", "Swap shown and hidden", where || "for every photo")}${row("reset", "Show everything again", hidden ? `${photoCount(hidden)} hidden now${where ? `, ${where}` : ""}` : "nothing is hidden", !hidden)}`,
    );
  }

  /** The bar at the bottom: how the last step went, and what can be done with what is selected. A selection takes the
   * place of a step that went as asked; one that did not is said beside it. */
  function paintBar() {
    const bar = part(".ga-bar");
    const now = places();
    const mine = scope();
    const guids = listing.filter((photo) => selected.has(photo.guid));
    const can = (/** @type {string} */ than) => guids.some((photo) => stateOf(now.get(photo.guid), mine) !== than);
    const key = (/** @type {string} */ what, /** @type {string} */ words, cls = "") => `<button class="btn${cls}" type="button" data-ga="${what}"${held() && what !== "clear" ? ' aria-disabled="true"' : ""}>${esc(words)}</button>`;
    // Several frames, but not all: the buttons say how many, and which these are stands once beside the count.
    const several = mine.length > 1 && mine.length < names().length;
    const where = several ? ` on these ${mine.length} frames` : whereText();
    const close = (/** @type {string} */ what) => `<button class="btn ga-x" type="button" data-ga="${what}" aria-label="Close">${icon("x", "")}</button>`;
    const missed = trouble ? `<div class="ga-out" data-tone="bad">${icon("alert")}<span class="ga-said">${esc(trouble)}</span>${close("dismiss-trouble")}</div>` : "";
    const outcome = busy
      ? `<div class="ga-out">${icon("spinner")}<span class="ga-said">Saving…</span></div>`
      : said && (said.keep || !guids.length)
        ? `<div class="ga-out" data-tone="${said.tone}">${icon(said.tone === "bad" ? "alert" : "check")}<span class="ga-said">${esc(said.text)}</span>${said.undo ? key("undo", "Undo", guids.length ? "" : " primary") : ""}${close("dismiss")}</div>`
        : "";
    const choice = guids.length && !busy
      ? `<div class="ga-pick"><b>${grouped(guids.length)} selected</b>${several ? `<span class="ga-of">${esc(listed(mine.map(titleOf)))}</span>` : ""}<span class="ga-sel">${key("invert", "Invert")}${key("clear", "Clear")}</span><span class="ga-do">${can("hidden") ? key("hide", `Hide${where}`, " primary") : ""}${can("shown") ? key("show", `Show${where}`, " primary") : ""}${key("only", `Show only these${where}`)}</span></div>`
      : "";
    const focused = bar.contains(document.activeElement);
    // The button that was pressed is gone: the keyboard goes to what can be done now, or back to the photos.
    if (setHtml(bar, missed + outcome + choice) && focused && !open) (bar.querySelector('[data-ga="undo"]') ?? tiles.get(active)?.querySelector("button"))?.focus({ preventScroll: true });
    bar.hidden = !missed && !outcome && !choice;
    // The last photos can always be scrolled out from under it, however tall it is.
    const room = bar.hidden ? "" : `${bar.offsetHeight + 40}px`;
    if (el.style.paddingBottom !== room) el.style.paddingBottom = room;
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
  const visible = () => awake && el.isConnected;

  /** Everything, from the state. A poll writes only what changed. */
  function paint() {
    if (!page.data() || !visible()) return;
    // A frame that was removed is no longer chosen; with none left of the choice, all are.
    if (chosen && !scope().length) chosen = null;
    if (show === "mixed" && scope().length < 2) show = "all";
    void load();
    const frame = single();
    if (frame) void askOffer(frame.name);
    // A question about photos that are no longer the album's is not to be answered.
    if (copying && (stale() || copying.of !== albumNow())) copying.dialog.close();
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
    // (One that is closed is still told of for a moment, until its word of that comes.)
    if (!open?.dialog.open) {
      const dialog = /** @type {HTMLDialogElement} */ (
        fromHtml(`<dialog class="gv" aria-labelledby="gv-h"><div class="gv-pic"><button class="gv-go" type="button" data-ga="go" data-by="-1" aria-label="Newer photo">${icon("left", "")}</button><button class="gv-go" type="button" data-ga="go" data-by="1" aria-label="Older photo">${icon("right", "")}</button></div>
          <div class="gv-side"><header><h3 id="gv-h" tabindex="-1"></h3><button class="btn gv-x" type="button" data-ga="close" aria-label="Close" title="Close">${icon("x", "")}</button></header>
          <section><h4 class="gv-l">Show this photo on</h4><div class="gv-on"></div></section>
          <section class="gv-nexts"><h4 class="gv-l">Show it next on</h4><div class="gv-next"></div><p class="gv-self"></p></section>
          <div class="gv-note" role="status" aria-live="polite"></div></div></dialog>`)
      );
      open = { dialog, guid, order: guidsOf(listing), note: null, choosing: false };
      el.append(dialog);
      dialog.addEventListener("close", () => closed(dialog));
      dialog.showModal();
      // On the photo's name, not on a button that may not be there for this one.
      /** @type {HTMLElement} */ (dialog.querySelector("h3")).focus();
    }
    open.guid = guid;
    active = guid;
    paint();
  }

  /** The photo's own view is closed: the keyboard is back on its tile. @param {HTMLDialogElement} dialog */
  function closed(dialog) {
    dialog.remove();
    if (open?.dialog !== dialog) return;
    const { guid } = open;
    open = null;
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
    const pic = slot(".gv-pic");
    const shown = pic.querySelector("img");
    if (shown?.getAttribute("src") !== thumbSrc(guid, true)) {
      // The small picture is there already: it stands in until the large one is. An element of its own for each photo:
      // one that is given another address goes on showing the photo before until that one is here.
      pic.style.backgroundImage = `url("${thumbSrc(guid)}")`;
      const img = fromHtml('<img alt="" decoding="async">');
      heard(img, pic);
      img.setAttribute("src", thumbSrc(guid, true));
      setAttr(img, "alt", photoName(photo));
      pic.insertBefore(img, shown);
      shown?.remove();
    }
    slot("h3").textContent = taken(photo.taken) || photo.taken || "No date";
    const i = order.indexOf(guid);
    for (const button of dialog.querySelectorAll(".gv-go")) {
      /** @type {HTMLElement} */ (button).hidden = !order[i + Number(button.getAttribute("data-by"))];
      // At the end of the list the button that led here goes: the keyboard stays in this view.
      if (document.activeElement === button && /** @type {HTMLElement} */ (button).hidden) slot("h3").focus();
    }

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
      setAttr(button, "aria-disabled", held() ? "true" : null);
    }

    // Which photo comes next on the frames pixdcon draws for, and this photo's own look where a frame has looks.
    const paper = clients().filter(draws);
    slot(".gv-nexts").hidden = !paper.length;
    const holder = slot(".gv-next");
    setHtml(
      holder,
      paper.map((frame) => `<div class="gv-f" data-frame="${esc(frame.name)}"><div class="gv-ft"><span>${esc(titleOf(frame.name))}</span><small></small><span class="gv-rk"></span></div><button class="btn" type="button" data-ga="next" data-name="${esc(frame.name)}">Show next</button>${lookFieldHtml(frame, "gv-look")}</div>`).join(""),
    );
    for (const frame of paper) {
      void askOffer(frame.name);
      const line = [...holder.querySelectorAll(".gv-f")].find((one) => one.getAttribute("data-frame") === frame.name);
      if (!line) continue;
      const offer = offers.get(frame.name);
      const { now, next } = marksOf(frame, page.data()?.render?.frames?.[frame.name], all());
      const barred = hiddenOn(place, frame.name) ? "Hidden on this frame" : (reasonOf(offer, guid)?.tile ?? "");
      // While a test card or a comparison is up a photo is chosen to end that, also the one that would come anyway.
      const card = Boolean(frame.testCard || frame.comparison);
      const there = card ? "" : guid === next ? "Up next" : guid === now && !next ? "On the frame now" : "";
      const button = line.querySelector("button");
      const words = barred || there || (offer?.guids ? page.comes(frame, offer.renders[guid]) : offer?.failed ? `pixdcon does not say whether it can: ${offer.failed}` : "");
      const small = line.querySelector("small");
      if (small && small.textContent !== words) small.textContent = words;
      setHtml(line.querySelector(".gv-rk"), frame.type === "openpaper" && !barred && offer?.renders[guid]?.length ? tileRenders(offer.renders[guid], page.data()?.types?.openpaper?.looks).html : "");
      setAttr(button, "aria-disabled", barred || there || (!offer?.guids && !offer?.failed) || open.choosing || held() ? "true" : null);
      setAttr(button, "aria-label", `Show next on ${titleOf(frame.name)}`);
      const select = line.querySelector("select");
      if (select instanceof HTMLSelectElement) {
        setAttr(select, "data-guid", guid);
        page.lookField(frame.name, select, guid, !barred && !held());
        if (held()) select.disabled = true;
      }
    }
    const others = clients().filter((client) => !draws(client)).map((client) => titleOf(client.name));
    slot(".gv-self").textContent = paper.length && others.length ? `${listed(others)} ${others.length === 1 ? "goes" : "go"} through the album by ${others.length === 1 ? "itself" : "themselves"}.` : "";
    const note = !busy && open.note?.of === guid ? open.note.said : null;
    const text = slot(".gv-note");
    const inNote = text.contains(document.activeElement);
    setAttr(text, "data-tone", note?.tone ?? null);
    setHtml(text, note ? `${icon(note.tone === "bad" ? "alert" : "check")}<span>${esc(note.text)}</span>${note === said && note.undo ? '<button class="link" type="button" data-ga="undo">Undo</button>' : ""}` : "");
    // Undo goes with the step it takes back: the keyboard stays in this view.
    if (inNote && !text.contains(document.activeElement)) slot("h3").focus();
  }

  /** How something done in a photo's own view went: said there while that photo is open, else, when it did not go
   * through, on the page. @param {string} of the photo @param {Said} what */
  function sayOf(of, what) {
    if (open?.guid === of) open.note = { of, said: what };
    else if (what.tone === "bad") {
      const photo = all().find((one) => one.guid === of);
      trouble = `${photo ? photoName(photo) : "The photo"}: ${what.text}`;
      part(".ga-live").textContent = trouble;
    }
    paint();
  }

  /** @param {string} name */
  async function chooseNext(name) {
    if (!open || open.choosing || held()) return;
    const mine = open;
    const { guid } = open;
    mine.choosing = true;
    mine.note = null;
    paint();
    const { why, now } = await page.choose(name, guid);
    mine.choosing = false;
    sayOf(guid, why ? { text: why, tone: "bad" } : { text: now ? `${titleOf(name)} shows this photo now, and goes on in its own order.` : `${titleOf(name)} shows this photo next.`, tone: "ok" });
  }

  /** @param {HTMLSelectElement} select */
  async function saveLook(select) {
    if (held()) return paint();
    const guid = select.dataset.guid ?? "";
    const name = select.dataset.name ?? "";
    const why = await page.saveLook(name, guid, select.value || null);
    if (why === null) return;
    offers.delete(name);
    sayOf(guid, why ? { text: `The look was not saved: ${why}`, tone: "bad" } : { text: `Look saved for this photo on ${titleOf(name)}.`, tone: "ok" });
  }

  // --- copying one frame's choice -----------------------------------------------------------------------------------

  /** Ask which frames get one frame's choice. What is copied is what the question says: pixdcon takes it only while
   * nothing was hidden or shown again since; else it is asked again with the new counts.
   * @param {string} from @param {string[]} [again] asked again: the frames it was confirmed for, which stay the ones ticked */
  function openCopy(from, again) {
    const guids = guidsOf(all());
    const now = places();
    const hide = (/** @type {string} */ guid) => hiddenOn(now.get(guid), from);
    const lines = names().filter((name) => name !== from).map((name) => {
      const counts = copyCounts(guids, now, from, name);
      const words = [counts.hide ? `${photoCount(counts.hide)} will be hidden` : "", counts.show ? `${photoCount(counts.show)} shown again` : ""].filter(Boolean).join(", ");
      return `<label class="gv-row"><span>${esc(titleOf(name))}<small>${esc(words || "Shows the same already")}</small></span><input type="checkbox" value="${esc(name)}"${!words ? " disabled" : !again || again.includes(name) ? " checked" : ""}></label>`;
    });
    const dialog = /** @type {HTMLDialogElement} */ (
      fromHtml(`<dialog class="gv-copy" aria-labelledby="gv-copy-h"><form method="dialog"><h3 id="gv-copy-h">Copy the choice of ${esc(titleOf(from))} to</h3>${again ? '<p class="gv-again" role="status">Something was hidden or shown again meanwhile. This is what it would change now.</p>' : ""}${lines.join("")}<div class="gv-acts"><button class="btn" type="button" data-ga="copy-no">Cancel</button><button class="btn primary" type="button" data-ga="copy-yes">Copy</button></div></form></dialog>`)
    );
    copying = { dialog, from, guids, hide, rev: hiddenRev(), of: albumNow() };
    el.append(dialog);
    dialog.addEventListener("close", () => {
      dialog.remove();
      // (Its word comes a moment after it closed: another question may be open by then.)
      if (copying?.dialog !== dialog) return;
      copying = null;
      part('[data-ga="menu"]').focus();
    });
    dialog.showModal();
  }

  async function copy() {
    if (!copying) return;
    const { dialog, from, guids, hide, rev } = copying;
    const chosen = /** @type {HTMLInputElement[]} */ ([...dialog.querySelectorAll("input")]).filter((box) => box.checked).map((box) => box.value);
    dialog.close();
    if (!chosen.length) return;
    const [titles, source] = [listed(chosen.map(titleOf)), titleOf(from)];
    // (Its counts change with every step, so a refused one says nothing but the question again.)
    const code = await step({ rev, changes: changesTo(guids, { scope: chosen, names: names() }, hide) }, () => `${titles} now ${chosen.length === 1 ? "shows" : "show"} the same photos as ${source}.`);
    if (code !== "hidden_changed" || !awake || !names().includes(from)) return;
    trouble = "";
    openCopy(from, chosen);
    paint();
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
    if (held()) return;
    const order = guidsOf(listing);
    const [from, to] = [order.indexOf(anchor), order.indexOf(guid)];
    if (range && from >= 0) for (const one of order.slice(Math.min(from, to), Math.max(from, to) + 1)) selected.add(one);
    else if (!selected.delete(guid)) selected.add(guid);
    anchor = active = guid;
    paint();
  }

  /** @param {string[]} guids select these; when they all are, none of them */
  function pickAll(guids) {
    if (held()) return;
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
    if (copying && target === copying.dialog) return copying.dialog.close();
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
      said = null;
      paint();
    } else if (what === "dismiss-trouble") {
      trouble = "";
      paint();
    } else if (what === "retry") {
      retryAt = 0;
      paint();
    } else if (what === "copy") openCopy(scope()[0]);
    else if (what === "copy-no") copying?.dialog.close();
    else if (what === "copy-yes") await copy();
    else if (what === "close") open?.dialog.close();
    else if (what === "go") go(Number(button.dataset.by));
    else if (what === "next") await chooseNext(button.dataset.name ?? "");
    else if (what === "switch" && open) {
      const name = button.dataset.name ?? "";
      const where = name ? [name] : names();
      const hide = button.getAttribute("aria-checked") === "true";
      const words = `${hide ? "Hidden" : "Shown again"}${whereText(where)}.`;
      await step({ changes: changesTo([open.guid], { scope: where, names: names() }, () => hide) }, () => words, open.guid);
    } else await act(what, open?.dialog.contains(button) ? open.guid : "");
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
    if (copying?.dialog.contains(target)) return event.stopPropagation();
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
      [said, trouble] = [null, ""];
      awake = true;
    },
    /** The page is left: what is open closes. */
    leave() {
      awake = false;
      open?.dialog.close();
      copying?.dialog.close();
      menu(false);
    },
  };
}
