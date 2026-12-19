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
 * @param {Array<{guid: string, taken: string, renders?: unknown}>} photos the whole list
 * @param {number} page
 * @param {string} name the frame
 * @returns {string} HTML
 */
export function tilesHtml(photos, page, name) {
  const start = page * PAGE;
  return photos
    .slice(start, start + PAGE)
    .map((photo, k) => {
      const rendered = Array.isArray(photo.renders);
      return `<button class="pp-tile" type="button" role="radio" aria-checked="false" tabindex="-1" data-act="pp-pick" data-name="${esc(name)}" data-guid="${esc(photo.guid)}" data-i="${start + k}"><span class="pp-img"><img alt="" loading="lazy" decoding="async" src="${esc(thumbSrc(photo.guid))}"></span><span class="pp-cap"><span class="pp-date">${esc(dateOf(photo.taken)) || "No date"}</span>${rendered ? '<span class="pp-own"></span>' : ""}<span class="pp-badge"></span></span>${rendered ? '<span class="pp-rk"></span>' : ""}</button>`;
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
 * The pager's words: which photos the page holds and from when they are.
 *
 * @param {Array<{guid: string, taken: string}>} photos @param {number} page
 * @returns {string} "1–60 of 214 · 12 Dec 2026 – 3 Aug 2025"
 */
export function pageText(photos, page) {
  const total = photos.length;
  if (!total) return "";
  const start = page * PAGE;
  const end = Math.min(total, start + PAGE);
  const [first, last] = [dateOf(photos[start]?.taken ?? ""), dateOf(photos[end - 1]?.taken ?? "")];
  const range = first && last ? (first === last ? first : `${first} – ${last}`) : first || last;
  const count = total <= PAGE ? `${grouped(total)} ${total === 1 ? "photo" : "photos"}` : `${grouped(start + 1)}–${grouped(end)} of ${grouped(total)}`;
  return range ? `${count} · ${range}` : count;
}

/**
 * Why the grid holds fewer photos than the album: what this frame leaves
 * out, what it could not read, and what does not match its format. The
 * server decides which photos those are; this only counts them.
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
  if (left) parts.push(`${grouped(left)} left out of this frame`);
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
 * @returns {string} HTML of one <dialog>
 */
export function pickerHtml(frame, uid) {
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
