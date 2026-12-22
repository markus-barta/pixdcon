/**
 * The photo chooser of a frame (PIXD-186): a grid of the album's thumbnails
 * to pick the photo an e-paper frame shows next, in place of a dropdown of
 * dates.
 *
 * Pure: lists in, HTML and numbers out; no DOM, no calls, no listeners. The
 * frames part (frames.js) owns the dialog, its state and the two requests:
 * the photos this frame may show (`GET …/clients/<name>/photos`: the server
 * leaves out what the frame leaves out and, for OpenPaper, what does not
 * match its format) and the choice (`POST …/clients/<name>/next`).
 *
 * How it stays light on a slow host:
 *  - only thumbnails are asked for (`/api/v2/frames/photos/<guid>.jpg`,
 *    320 px), never a frame's rendered preview or a full photo;
 *  - one page of PAGE tiles is in the document at a time, so an album of
 *    300 photos is never 300 requests, whatever a browser makes of
 *    `loading="lazy"`; within the page the pictures load as they scroll in;
 *  - a tile's box is fixed (a square with a caption line), so a picture
 *    that arrives moves nothing;
 *  - the tiles of a page are written once: what changes while the chooser
 *    is open (the selection, the marks) is set on them as attributes.
 *
 * The keyboard: the grid is one tab stop (roving tabindex). The arrow keys
 * move through the photos, across pages too; Home and End go to the ends of
 * the page (with Ctrl: of the list), Page Up and Page Down a page on. Enter
 * chooses the photo in focus; Escape closes. The photo in focus is always
 * scrolled fully into view, on opening too (frames.js: focusPicked).
 *
 * A second purpose (PIXD-200): hiding. The same dialog, grid, pages and keys,
 * opened by "Hide photos" on the album and on a frame's card. It lists every
 * photo of the album (`GET /api/v2/frames/photos`), the hidden ones too: they
 * keep their place, greyed, with a line that says where they are hidden. Here
 * a photo is ticked, not picked: several at once, across pages (the tiles are
 * checkboxes; the arrow keys move without ticking, Space or Enter ticks the
 * photo in focus). The foot then hides the ticked photos for all frames, or
 * for the frame the view was opened from, or shows them again wherever they
 * are hidden: one request for all of them, and Undo beside what it did.
 * "Hidden" in the head lists the hidden photos alone; one that becomes
 * hidden while that list is open joins it at its end. What changes on a tile
 * (the tick, the grey, the line) is set in place, so the page's refresh
 * neither loads a picture anew nor moves the selection or the keyboard.
 *
 * Owner: UI worker.
 */

import { icon } from "../js/dom.js";
import { esc, grouped } from "../js/format.js";
import { taken } from "./dates.js";
import { lookOf } from "./looks.js";

/** Tiles of one page. Its column counts (6, 5, 4, 3: frames.css) all divide it, so a page ends on a full row. */
export const PAGE = 60;

/**
 * The photos a frame may show, as the chooser lists them: newest first (the
 * server lists them by the date taken, oldest first). A photo named twice
 * shows once; anything that is not a photo is left out.
 *
 * An OpenPaper frame's answer says which of them have renders (`renders`,
 * by guid; PIXD-190): then every photo carries its own (an empty list for
 * none), and its tile gets a line for them. Other frames' photos carry none.
 *
 * @param {unknown} photos the answer's `photos`
 * @param {unknown} [renders] the answer's `renders`, when it has them
 * @returns {Array<{guid: string, taken: string, renders?: any[]}>}
 */
export function pickerPhotos(photos, renders) {
  const cached = renders && typeof renders === "object" && !Array.isArray(renders) ? /** @type {Record<string, unknown>} */ (renders) : null;
  /** @type {Map<string, {guid: string, taken: string, renders?: any[]}>} */
  const byGuid = new Map();
  for (const photo of Array.isArray(photos) ? photos : []) {
    if (!photo || typeof photo.guid !== "string" || !photo.guid || byGuid.has(photo.guid)) continue;
    const own = cached && Object.hasOwn(cached, photo.guid) ? cached[photo.guid] : [];
    byGuid.set(photo.guid, { guid: photo.guid, taken: typeof photo.taken === "string" ? photo.taken : "", ...(cached ? { renders: Array.isArray(own) ? own : [] } : {}) });
  }
  return [...byGuid.values()].sort((a, b) => b.taken.localeCompare(a.taken) || b.guid.localeCompare(a.guid));
}

/** @param {number} total @returns {number} pages, at least one */
export function pageCount(total) {
  return Math.max(1, Math.ceil(total / PAGE));
}

/** @param {string} guid @returns {string} the address of a photo's thumbnail */
export function thumbSrc(guid) {
  return `/api/v2/frames/photos/${encodeURIComponent(guid)}.jpg`;
}

/**
 * What a tile says of its date: "5 Aug 2023"; a date pixdcon cannot read is
 * shown as it came.
 *
 * @param {string} text @returns {string}
 */
function dateOf(text) {
  return taken(text) || text;
}

/**
 * The tiles of one page. Nothing here depends on the selection or on what
 * the frame shows, so the grid is written once per page.
 *
 * A photo that carries its renders (OpenPaper, PIXD-190) has two more
 * slots, filled by frames.js like the marks: its own look beside its date,
 * and a line for the renders it has.
 *
 * For hiding (PIXD-200) a tile is a checkbox: a box for its tick in the
 * picture's corner, and under the date a line for where it is hidden.
 *
 * @param {Array<{guid: string, taken: string, renders?: unknown}>} photos the whole list
 * @param {number} page
 * @param {string} name the frame, "" for the album's own view
 * @param {"choose"|"hide"} [purpose]
 * @returns {string} HTML
 */
export function tilesHtml(photos, page, name, purpose = "choose") {
  const start = page * PAGE;
  const hide = purpose === "hide";
  return photos
    .slice(start, start + PAGE)
    .map((photo, k) => {
      const rendered = !hide && Array.isArray(photo.renders);
      return `<button class="pp-tile" type="button" role="${hide ? "checkbox" : "radio"}" aria-checked="false" tabindex="-1" data-act="pp-pick" data-name="${esc(name)}" data-guid="${esc(photo.guid)}" data-i="${start + k}"><span class="pp-img"><img alt="" loading="lazy" decoding="async" src="${esc(thumbSrc(photo.guid))}"></span>${hide ? `<span class="pp-check">${icon("check", "")}</span>` : ""}<span class="pp-cap"><span class="pp-date">${esc(dateOf(photo.taken)) || "No date"}</span>${rendered ? '<span class="pp-own"></span>' : ""}<span class="pp-badge"></span></span>${rendered ? '<span class="pp-rk"></span>' : ""}${hide ? '<span class="pp-where"></span>' : ""}</button>`;
    })
    .join("");
}

/** @param {number} [n] @returns {string} boxes that wait for the list, HTML */
export function waitingHtml(n = 18) {
  return `<span class="pp-tile ph" aria-hidden="true"><span class="pp-img sk"></span><span class="pp-cap"></span></span>`.repeat(n);
}

/**
 * What changes on a tile while the chooser is open: whether it is the
 * photo on the frame or the one chosen to come, whether it is selected,
 * and whether it is the grid's tab stop.
 *
 * @param {{guid: string, taken: string}} photo
 * @param {number} index its place in the whole list
 * @param {{now?: string, next?: string, selected?: string, active?: number}} view
 * @returns {{mark: ""|"now"|"next", badge: string, label: string, checked: boolean, tabindex: "0"|"-1"}}
 */
export function tileState(photo, index, view) {
  const mark = view.next && photo.guid === view.next ? "next" : view.now && photo.guid === view.now ? "now" : "";
  const date = dateOf(photo.taken);
  return {
    mark,
    badge: mark === "next" ? "Up next" : mark === "now" ? "Now" : "",
    label: `${date ? `Photo taken ${date}` : "Photo"}${mark === "next" ? ", up next" : mark === "now" ? ", on the frame now" : ""}`,
    checked: Boolean(view.selected) && photo.guid === view.selected,
    tabindex: index === view.active ? "0" : "-1",
  };
}

/**
 * How many tiles share the first row, from where the browser laid them out.
 *
 * @param {ArrayLike<{offsetTop: number}>} tiles the page's tiles, in order
 * @returns {number} at least 1
 */
export function columnsOf(tiles) {
  let n = 0;
  while (n < tiles.length && tiles[n].offsetTop === tiles[0].offsetTop) n += 1;
  return Math.max(1, n);
}

/**
 * Where a key moves the focus in the list.
 *
 * @param {number} index the photo in focus, in the whole list
 * @param {string} key KeyboardEvent.key
 * @param {{columns: number, total: number, ctrl?: boolean}} grid
 * @returns {number|null} the photo to go to (the same one at an edge); null when the key moves nothing here
 */
export function stepIndex(index, key, { columns, total, ctrl = false }) {
  if (total <= 0) return null;
  const last = total - 1;
  const start = Math.floor(index / PAGE) * PAGE;
  const end = Math.min(last, start + PAGE - 1);
  const col = (index - start) % columns;
  /** @param {number} from @param {number} to the first tile of the last row of a page */
  const lastRow = (from, to) => from + Math.floor((to - from) / columns) * columns;
  switch (key) {
    case "ArrowLeft":
      return Math.max(0, index - 1);
    case "ArrowRight":
      return Math.min(last, index + 1);
    case "ArrowDown":
      if (index + columns <= end) return index + columns;
      // The page's last full row, above a shorter one: its end. The last row: the next page, same column.
      if (index < lastRow(start, end)) return end;
      return end < last ? Math.min(last, end + 1 + col) : index;
    case "ArrowUp":
      if (index - columns >= start) return index - columns;
      return start > 0 ? Math.min(start - 1, lastRow(start - PAGE, start - 1) + col) : index;
    case "Home":
      return ctrl ? 0 : start;
    case "End":
      return ctrl ? last : end;
    case "PageDown":
      return Math.min(last, index + PAGE);
    case "PageUp":
      return Math.max(0, index - PAGE);
    default:
      return null;
  }
}

/**
 * The pager's words: which photos the page holds and from when they are, the newest of them first.
 *
 * @param {Array<{guid: string, taken: string}>} photos @param {number} page
 * @returns {string} "1–60 of 214 · 12 Dec 2026 – 3 Aug 2025"
 */
export function pageText(photos, page) {
  const total = photos.length;
  if (!total) return "";
  const start = page * PAGE;
  const end = Math.min(total, start + PAGE);
  // From the dates of the photos on the page, not from its first and last tile: the hiding view's list of hidden
  // photos is not always in order (a photo that becomes hidden joins at its end).
  const days = photos.slice(start, end).map((photo) => photo.taken ?? "").filter(Boolean).sort();
  const [first, last] = [dateOf(days.at(-1) ?? ""), dateOf(days[0] ?? "")];
  const range = first && last ? (first === last ? first : `${first} – ${last}`) : first || last;
  const count = total <= PAGE ? `${grouped(total)} ${total === 1 ? "photo" : "photos"}` : `${grouped(start + 1)}–${grouped(end)} of ${grouped(total)}`;
  return range ? `${count} · ${range}` : count;
}

/**
 * Why the grid holds fewer photos than the album: what is hidden for this
 * frame (for it alone, or for all frames; the page's one word for a photo a
 * frame leaves out, PIXD-200), what it could not read, and what does not
 * match its format. The server decides which photos those are; this only
 * counts them.
 *
 * @param {{album: number, offered: number, leftOut?: number, unreadable?: number, matching?: boolean, fallback?: boolean}} counts
 *   `matching`: the frame offers only photos of its own format; `fallback`: none matched, so it offers all otherwise eligible photos
 * @returns {string} fallback explanation and exclusions, or "" when every album photo is offered without fallback
 */
export function notOfferedText({ album, offered, leftOut = 0, unreadable = 0, matching = false, fallback = false }) {
  const explanation = fallback ? "No photo matches the frame's format, so all otherwise eligible photos are offered." : "";
  const missing = Math.max(0, album - offered);
  if (!missing) return explanation;
  const left = Math.min(missing, Math.max(0, leftOut));
  const bad = Math.min(missing - left, Math.max(0, unreadable));
  const rest = missing - left - bad;
  const parts = [];
  if (left) parts.push(`${grouped(left)} hidden for this frame`);
  if (bad) parts.push(`${grouped(bad)} not readable`);
  if (rest) parts.push(matching && !fallback ? `${grouped(rest)} in another format` : `${grouped(rest)} not available`);
  return `${explanation ? `${explanation} ` : ""}Not offered: ${parts.join(" · ")}.`;
}

/**
 * "Look for this photo": the field that gives one photo its own look, or the frame's again (its first choice;
 * frames.js names the frame's look on it and sets what is chosen). One control and one request
 * (`PATCH …/photos/<guid>/look`) wherever a single photo's look is set: in the chooser's foot for the picked photo,
 * and under an OpenPaper frame's picture for the photo drawn there (PIXD-193). It takes a choice once frames.js
 * says for which photo.
 *
 * @param {any} frame @param {string} cls the select's class, which says whose photo it is for
 * @returns {string} HTML, "" for a frame without looks
 */
export function lookFieldHtml(frame, cls) {
  if (frame.type !== "openpaper" || !Array.isArray(frame.schema?.look?.values)) return "";
  return `<label class="pp-look"><span>Look for this photo</span><span class="select"><select class="${cls}" data-name="${esc(frame.name)}" disabled><option value="">As the frame</option>${frame.schema.look.values
    .map((/** @type {string} */ look) => `<option value="${esc(look)}">${esc(lookOf(look).name)}</option>`)
    .join("")}</select>${icon("down", "")}</span></label>`;
}

/**
 * The chooser's dialog: a head that says whose photos these are, the grid,
 * and a foot with the pages, what is selected and the two buttons. Its
 * slots are filled by frames.js.
 *
 * @param {any} frame @param {string} uid the card's id prefix
 * @param {"choose"|"hide"} [purpose] "hide": the hiding view (hideHtml), of a frame or, without one, of the album
 * @returns {string} HTML of one <dialog>
 */
export function pickerHtml(frame, uid, purpose = "choose") {
  if (purpose === "hide") return hideHtml(frame, uid);
  const name = esc(frame.name);
  return `<dialog class="pp" aria-labelledby="${uid}-pp-h" data-name="${name}" data-state="loading">
    <header class="pp-head">
      <div class="pp-t"><h3 id="${uid}-pp-h">Choose a photo</h3><p class="pp-sub"></p></div>
      <button class="btn pp-x" type="button" data-act="pp-close" data-name="${name}" aria-label="Close" title="Close">${icon("x", "")}</button>
    </header>
    <div class="pp-body">
      <div class="pp-grid" role="radiogroup" aria-label="Photos, newest first"></div>
      <p class="pp-none" role="status" hidden></p>
    </div>
    <footer class="pp-foot">
      <div class="pp-pager" role="group" aria-label="Pages" hidden>
        <button class="btn pp-page" type="button" data-act="pp-page" data-step="-1" data-name="${name}" aria-label="Newer photos" title="Newer photos">${icon("left", "")}</button>
        <span class="pp-range num" aria-live="polite"></span>
        <button class="btn pp-page" type="button" data-act="pp-page" data-step="1" data-name="${name}" aria-label="Older photos" title="Older photos">${icon("right", "")}</button>
      </div>
      ${lookFieldHtml(frame, "pp-look-s")}
      <p class="pp-pick slot" role="status" aria-live="polite"></p>
      <div class="pp-acts">
        <button class="btn" type="button" data-act="pp-close" data-name="${name}">Cancel</button>
        <button class="btn primary pp-go" type="button" data-act="pp-choose" data-name="${name}" aria-disabled="true">Choose photo</button>
      </div>
    </footer>
  </dialog>`;
}

// --- hiding (PIXD-200): the same chooser with another purpose ------------------------------------------------------

/** A left-out photo as the overview lists it: where it is hidden (every frame, or one frame by its name) and since when.
 * @typedef {{guid: string, scope: "all"|"frame", frame: string|null, at: number, taken?: string|null}} HiddenRow */
/** Where one photo is hidden: for every frame, and for which frames by themselves.
 * @typedef {{all: boolean, frames: string[]}} Place */

/**
 * Where each photo is hidden, from the overview's list.
 *
 * @param {unknown} rows the overview's `hidden`
 * @returns {Map<string, Place>} by guid; a photo that is not hidden is not in it
 */
export function hiddenPlaces(rows) {
  /** @type {Map<string, Place>} */
  const places = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.guid !== "string") continue;
    const place = places.get(row.guid) ?? { all: false, frames: [] };
    if (row.scope === "all") place.all = true;
    else if (typeof row.frame === "string" && !place.frames.includes(row.frame)) place.frames.push(row.frame);
    else continue;
    places.set(row.guid, place);
  }
  for (const place of places.values()) place.frames.sort();
  return places;
}

/**
 * Where a photo is hidden, in words: the line under its date, and what a screen reader hears.
 *
 * @param {Place|undefined} place @param {(name: string) => string} titleOf what a frame is called
 * @returns {{line: string, label: string}} both "" for a photo that is not hidden
 */
export function whereHidden(place, titleOf) {
  if (!place) return { line: "", label: "" };
  const names = [...(place.all ? ["all frames"] : []), ...place.frames.map(titleOf)];
  return { line: `Hidden for ${names.join(" + ")}`, label: `hidden for ${names.join(" and for ")}` };
}

/**
 * What changes on a tile of the hiding view while it is open: its tick, whether it is hidden and where, the marks of
 * the frame it was opened from, and whether it is the grid's tab stop.
 *
 * @param {{guid: string, taken: string}} photo
 * @param {number} index its place in the list on screen
 * @param {{now?: string, next?: string, marked: Set<string>, active?: number, place?: Place, titleOf: (name: string) => string}} view
 * @returns {{mark: ""|"now"|"next", badge: string, label: string, checked: boolean, tabindex: "0"|"-1", hidden: boolean, where: string}}
 */
export function hideTileState(photo, index, view) {
  const shown = tileState(photo, index, { now: view.now, next: view.next, active: view.active });
  const where = whereHidden(view.place, view.titleOf);
  return { ...shown, label: `${shown.label}${where.label ? `, ${where.label}` : ""}`, checked: view.marked.has(photo.guid), hidden: Boolean(view.place), where: where.line };
}

/**
 * What a step asks of pixdcon, for the ticked photos: only what it would change, so a button with nothing to ask
 * for takes no click.
 *
 * @param {"hide"|"show"} what @param {Iterable<string>} guids the ticked photos @param {Map<string, Place>} places
 * @param {string} [frame] hide for this frame alone; without it, for all frames
 * @returns {Array<{photo: string, scope?: "all"|"frame", frame?: string}>} the request's `entries`; Show again names
 *   the photo alone: wherever it is hidden
 */
export function hideEntries(what, guids, places, frame = "") {
  const entries = [];
  for (const guid of guids) {
    const place = places.get(guid);
    if (what === "show") {
      if (place) entries.push({ photo: guid });
    } else if (frame) {
      if (!place?.frames.includes(frame)) entries.push({ photo: guid, scope: /** @type {const} */ ("frame"), frame });
    } else if (!place?.all) entries.push({ photo: guid, scope: /** @type {const} */ ("all") });
  }
  return entries;
}

/**
 * Undo: the request that takes back exactly what a step changed (its answer's `changed`), entry by entry and each
 * with its time. What the step hid is shown again only while it is still the entry the step made (pixdcon compares
 * the time): an entry that was there before stays, and so does one that another window showed again and hid anew
 * meanwhile. What the step showed again is hidden again where it was, with the time it had.
 *
 * @param {HiddenRow[]} changed
 * @returns {Array<{photo: string, scope: "all"|"frame", frame?: string, at: number}>}
 */
export function undoEntries(changed) {
  return changed.map((row) => ({ photo: row.guid, scope: row.scope, ...(row.scope === "frame" ? { frame: String(row.frame) } : {}), at: row.at }));
}

/** @param {HiddenRow} a @param {HiddenRow} b @returns {boolean} the same entry: the same photo in the same place */
const sameEntry = (a, b) => a.guid === b.guid && a.scope === b.scope && (a.frame ?? null) === (b.frame ?? null);

/**
 * The hidden list after a change, from the list before it and what the change's answer says: what it changed, and,
 * of a change that showed photos again, every entry those photos still have (`remaining`), whatever this list knew
 * of them. The view shows this until an overview that was asked after the change is in.
 *
 * @param {HiddenRow[]} rows @param {boolean} hid the change hid photos (else it showed them again) @param {HiddenRow[]} changed
 * @param {HiddenRow[]} [remaining]
 * @returns {HiddenRow[]}
 */
export function applyChanged(rows, hid, changed, remaining) {
  if (hid) return [...rows, ...changed.filter((added) => !rows.some((row) => sameEntry(row, added)))];
  if (!remaining) return rows.filter((row) => !changed.some((gone) => sameEntry(row, gone)));
  const told = new Set([...changed, ...remaining].map((row) => row.guid));
  return [...rows.filter((row) => !told.has(row.guid)), ...remaining];
}

/**
 * What Undo of a step that hid says, true for each photo (PIXD-200 r3, PIXD-208). A photo is shown again only when
 * it is hidden nowhere now. One that is hidden where it was before the step is still hidden there; one that was
 * hidden after the step, in any place, was hidden again meanwhile from somewhere else.
 *
 * @param {HiddenRow[]} step the entries the undone step made
 * @param {HiddenRow[]} gone those Undo took away
 * @param {HiddenRow[]} rows what is hidden after it, by pixdcon's own word (its answer, or an overview)
 * @param {boolean} [lost] the answer of Undo got lost: an overview shows that it was carried out
 * @returns {string}
 */
export function undoneText(step, gone, rows, lost = false) {
  const places = hiddenPlaces(rows);
  const later = new Set(step.filter((made) => rows.some((row) => row.guid === made.guid && (row.at > made.at || sameEntry(row, made)))).map((row) => row.guid));
  const guids = [...new Set(gone.map((row) => row.guid))].filter((guid) => !later.has(guid));
  const still = guids.filter((guid) => places.has(guid)).length;
  const back = guids.length - still;
  const count = (/** @type {number} */ n) => `${grouped(n)} ${n === 1 ? "photo" : "photos"}`;
  const did = [...(back ? [`${count(back)} shown again`] : []), ...(still ? [`${count(still)} still hidden where ${still === 1 ? "it was" : "they were"} hidden before`] : [])].join(", ");
  const undone = lost ? "pixdcon did not answer, but it is undone now" : "Undone";
  const text = gone.length ? `${undone}${did ? `: ${did}` : ""}.` : later.size ? "Not undone." : "Nothing was left to undo.";
  return later.size ? `${text} ${count(later.size)} ${later.size === 1 ? "was" : "were"} hidden again from somewhere else meanwhile and ${later.size === 1 ? "stays" : "stay"} hidden.` : text;
}

/**
 * The album photo a frame says it shows (the iPad reports its photo itself; pixdcon has no estimate of it). pixdcon
 * finds it by the reported id, in any spelling and also from before the album changed its source (`photoGuid`).
 *
 * @param {any} frame @param {Array<{guid: string}>} photos the album's
 * @returns {string} its guid as the album spells it, "" when the frame reports none of these photos
 */
export function reportedPhoto(frame, photos) {
  return photos.find((photo) => photo.guid === frame?.photoGuid)?.guid ?? "";
}

/**
 * Was a request carried out although its answer did not arrive? Yes when the list now holds everything it asked to
 * hide, or nothing of what it asked to show again (an entry named with its time is gone when another has its place).
 *
 * @param {boolean} hid @param {Array<{photo: string, scope?: string, frame?: string, at?: number}>} entries @param {HiddenRow[]} rows the list now
 */
export function carriedOut(hid, entries, rows) {
  const there = (/** @type {{photo: string, scope?: string, frame?: string, at?: number}} */ entry) =>
    rows.some((row) => row.guid === entry.photo && (entry.scope === undefined || (row.scope === entry.scope && (row.frame ?? null) === (entry.frame ?? null))) && (hid || entry.at === undefined || row.at === entry.at));
  return entries.length > 0 && (hid ? entries.every(there) : !entries.some(there));
}

/** @param {HiddenRow[]} changed @returns {number} how many photos a change was about (one hidden in two places is one) */
export function photosOf(changed) {
  return new Set(changed.map((row) => row.guid)).size;
}

/**
 * What hiding did beyond the list, in plain words: a frame that still shows one of the photos, a photo that was
 * chosen to come next (pixdcon takes that choice back), and a frame that has nothing left to show.
 *
 * @param {object} of
 * @param {HiddenRow[]} of.changed the entries the step added
 * @param {Array<{guid: string}>} of.photos every photo of the album
 * @param {HiddenRow[]} of.rows the hidden list after the step
 * @param {any[]} of.clients the frames, as the overview had them before the step
 * @param {Record<string, any>} [of.rendering] `render.frames` of that overview: what each e-paper frame shows and gets next
 * @returns {string[]} sentences, none when nothing of it applies
 */
export function hideEffects({ changed, photos, rows, clients, rendering = {} }) {
  if (!changed.length || !photos.length) return [];
  const places = hiddenPlaces(rows);
  /** @param {string} [name] @returns {boolean} every photo of the album is hidden for this frame (without a name: for all frames) */
  const noneLeft = (name) => photos.every((photo) => places.get(photo.guid)?.all || (name !== undefined && places.get(photo.guid)?.frames.includes(name)));
  if (!clients.length) return noneLeft() ? ["No photo is left for a frame to show until you show one again."] : [];
  const title = (/** @type {any} */ client) => client.displayName || client.name;
  /** The frames the step reached, each with the photos newly hidden for it. */
  const reached = clients
    .map((client) => ({ client, mine: new Set(changed.filter((row) => row.scope === "all" || row.frame === client.name).map((row) => row.guid)) }))
    .filter(({ mine }) => mine.size > 0);
  const empty = reached.filter(({ client }) => noneLeft(client.name));
  const said = [];
  if (empty.length > 1 && empty.length === clients.length) said.push("The frames have no photo left to show until you show one again.");
  else for (const { client } of empty) said.push(`${title(client)} has no photo left to show until you show one again.`);
  for (const { client, mine } of reached) {
    if (empty.some((one) => one.client === client)) continue;
    const it = mine.size === 1 ? "it" : "one of them";
    const frame = rendering[client.name];
    if (typeof frame?.next?.guid === "string" && mine.has(frame.next.guid))
      said.push(`${it === "it" ? "It" : "One of them"} was up next on ${title(client)}: that choice is taken back.`);
    if (typeof frame?.showing?.guid === "string" && mine.has(frame.showing.guid))
      said.push(`${title(client)} may still show ${it} until its next ${client.type === "openpaper" ? "fetch" : "sync"}.`);
  }
  return said;
}

/**
 * The hiding view's dialog (PIXD-200): the chooser's head, grid and pages; in the head the choice between all photos
 * and the hidden ones; in the foot a line for how the last step went (with Undo), how many photos are ticked, and
 * the steps: Show again everywhere (it shows a photo again wherever it is hidden, also where this view does not
 * name, so its words say how far it reaches), and Hide for all frames, between them Hide for the frame the view was
 * opened from.
 *
 * @param {any} frame the frame it was opened from, null for the album's own view
 * @param {string} uid the id prefix
 * @returns {string} HTML of one <dialog>
 */
export function hideHtml(frame, uid) {
  const name = esc(frame?.name ?? "");
  const show = (/** @type {string} */ which, /** @type {string} */ words) =>
    `<button type="button" data-act="pp-show" data-show="${which}" data-name="${name}" aria-pressed="${which === "all"}">${words}</button>`;
  const step = (/** @type {string} */ cls, /** @type {string} */ attrs, /** @type {string} */ words) =>
    `<button class="btn${cls}" type="button" ${attrs} data-name="${name}" aria-disabled="true">${words}</button>`;
  return `<dialog class="pp pp-hide" aria-labelledby="${uid}-pp-h" data-name="${name}" data-purpose="hide" data-state="loading">
    <header class="pp-head">
      <div class="pp-t"><h3 id="${uid}-pp-h">Hide photos</h3><p class="pp-sub"></p></div>
      <div class="seg pp-show" role="group" aria-label="Photos listed">${show("all", "All photos")}${show("hidden", 'Hidden<span class="pp-show-n num"></span>')}</div>
      <button class="btn pp-x" type="button" data-act="pp-close" data-name="${name}" aria-label="Close" title="Close">${icon("x", "")}</button>
    </header>
    <div class="pp-body">
      <div class="pp-grid" role="group" aria-label="Photos, newest first"></div>
      <p class="pp-none" role="status" hidden></p>
    </div>
    <footer class="pp-foot">
      <p class="pp-said slot" role="status" aria-live="polite"></p>
      <div class="pp-pager" role="group" aria-label="Pages" hidden>
        <button class="btn pp-page" type="button" data-act="pp-page" data-step="-1" data-name="${name}" aria-label="Newer photos" title="Newer photos">${icon("left", "")}</button>
        <span class="pp-range num" aria-live="polite"></span>
        <button class="btn pp-page" type="button" data-act="pp-page" data-step="1" data-name="${name}" aria-label="Older photos" title="Older photos">${icon("right", "")}</button>
      </div>
      <span class="pp-n num" role="status"></span>
      <div class="pp-acts">
        ${step("", 'data-act="pp-unhide"', "Show again everywhere")}
        ${frame ? step(" primary", 'data-act="pp-hide" data-scope="frame"', `Hide for ${esc(frame.displayName || frame.name)}`) : ""}
        ${step(frame ? "" : " primary", 'data-act="pp-hide" data-scope="all"', "Hide for all frames")}
      </div>
    </footer>
  </dialog>`;
}
