/**
 * What the Photos page's gallery reads and asks for (PIXD-212). Pure: the album's photos, the hidden list and the
 * frames in; states, words and the changes to ask pixdcon for out. The gallery itself is gallery.js.
 *
 * One choice says where: `scope`, the names of the frames chosen at the top, all of them or some. It decides what a
 * photo's state is (shown, hidden, or different from frame to frame) and what every action changes. "All frames" is
 * every frame at once and no rule above them, so the last action counts: a photo hidden everywhere can be shown on one
 * frame, and stays hidden on the others.
 *
 * With no frame paired there is one list all the same, the one a frame that comes later starts with: `scope` and
 * `names` are empty then, and a photo is hidden or shown.
 *
 * Owner: UI worker.
 */

import { grouped } from "../js/format.js";
import { taken } from "./dates.js";

/** @typedef {{guid: string, taken: string}} Photo a photo of the album */
/** Where one photo is hidden: on every frame, and on which frames by themselves.
 * @typedef {{all: boolean, frames: string[]}} Place */
/** @typedef {Map<string, Place>} Places by guid; a photo that is hidden nowhere is not in it */
/** @typedef {"shown"|"hidden"|"mixed"} State */
/** One change of a step as pixdcon takes it (POST …/hidden/set).
 * @typedef {{hide: boolean, frames: "all"|string[], photos: string[]}} Change */
/** @typedef {{key: string, label: string, photos: Photo[]}} Month */

/**
 * The album's photos as the gallery lists them: newest first. A photo named twice shows once; anything that is not a
 * photo is left out.
 *
 * @param {unknown} photos the answer's `photos`
 * @returns {Photo[]}
 */
export function photosOf(photos) {
  /** @type {Map<string, Photo>} */
  const byGuid = new Map();
  for (const photo of Array.isArray(photos) ? photos : [])
    if (photo && typeof photo.guid === "string" && photo.guid && !byGuid.has(photo.guid))
      byGuid.set(photo.guid, { guid: photo.guid, taken: typeof photo.taken === "string" ? photo.taken : "" });
  return [...byGuid.values()].sort((a, b) => b.taken.localeCompare(a.taken) || b.guid.localeCompare(a.guid));
}

/**
 * Where each photo is hidden, from the overview's list.
 *
 * @param {unknown} rows the overview's `hidden`
 * @returns {Places}
 */
export function hiddenPlaces(rows) {
  /** @type {Places} */
  const places = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.guid !== "string") continue;
    const place = places.get(row.guid) ?? { all: false, frames: [] };
    if (row.scope === "all") place.all = true;
    else if (typeof row.frame === "string" && !place.frames.includes(row.frame)) place.frames.push(row.frame);
    else continue;
    places.set(row.guid, place);
  }
  return places;
}

/** @param {Place|undefined} place @param {string} name @returns {boolean} the frame leaves the photo out */
export function hiddenOn(place, name) {
  return Boolean(place && (place.all || place.frames.includes(name)));
}

/** @param {Place|undefined} place @param {string[]} scope the frames chosen, none when no frame is paired @returns {State} */
export function stateOf(place, scope) {
  if (!scope.length) return place?.all ? "hidden" : "shown";
  const n = scope.filter((name) => hiddenOn(place, name)).length;
  return n === 0 ? "shown" : n === scope.length ? "hidden" : "mixed";
}

/** @param {string[]} words @returns {string} "Kitchen", "Kitchen and Hall", "Kitchen, Hall and Attic" */
export function listed(words) {
  return words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** @param {number} n @returns {string} */
export const photoCount = (n) => `${grouped(n)} ${n === 1 ? "photo" : "photos"}`;

/**
 * Where an action applies, in the words every button and every outcome ends with. Nothing with no frame or one:
 * there is nothing to tell apart.
 *
 * @param {string[]} scope @param {string[]} names every frame @param {(name: string) => string} titleOf
 * @returns {string} " on all frames", " on Kitchen and Hall", or ""
 */
export function onText(scope, names, titleOf) {
  if (names.length < 2) return "";
  return scope.length === names.length ? " on all frames" : ` on ${listed(scope.map(titleOf))}`;
}

/**
 * What a tile says of a photo that is not shown on every frame chosen: "Hidden", or how the frames differ, in the
 * shorter way.
 *
 * @param {Place|undefined} place @param {string[]} scope @param {(name: string) => string} titleOf
 * @returns {string} "" for a photo that is shown
 */
export function badgeOf(place, scope, titleOf) {
  const state = stateOf(place, scope);
  if (state !== "mixed") return state === "hidden" ? "Hidden" : "";
  const off = scope.filter((name) => hiddenOn(place, name));
  const on = scope.filter((name) => !hiddenOn(place, name));
  return on.length <= off.length ? `Only ${listed(on.map(titleOf))}` : `Not ${listed(off.map(titleOf))}`;
}

/**
 * The changes that bring photos to where they are wanted, on the frames chosen: only what is not so yet, and photos
 * that change alike together. What concerns every frame is asked for as "all", so a frame that is paired later
 * starts the same way.
 *
 * @param {string[]} guids the photos in question
 * @param {{scope: string[], names: string[], places: Places}} at
 * @param {(guid: string, name: string) => boolean} hide whether the photo is to be hidden on that frame ("" without frames)
 * @returns {Change[]} none when everything is so already
 */
export function changesTo(guids, { scope, names, places }, hide) {
  /** @type {Map<string, Change>} */
  const groups = new Map();
  /** @param {boolean} off @param {string[]} frames @param {string} guid */
  const add = (off, frames, guid) => {
    const where = frames.length === names.length ? "all" : frames;
    const key = JSON.stringify([off, where]);
    const group = groups.get(key) ?? { hide: off, frames: where, photos: [] };
    group.photos.push(guid);
    groups.set(key, group);
  };
  for (const guid of guids) {
    const place = places.get(guid);
    if (!names.length) {
      const want = hide(guid, "");
      if (want !== Boolean(place?.all)) add(want, [], guid);
      continue;
    }
    const off = scope.filter((name) => hide(guid, name) && !hiddenOn(place, name));
    const on = scope.filter((name) => !hide(guid, name) && hiddenOn(place, name));
    if (off.length) add(true, off, guid);
    if (on.length) add(false, on, guid);
  }
  return [...groups.values()];
}

/**
 * What copying one frame's choice to another would change there.
 *
 * @param {string[]} guids every photo of the album @param {Places} places @param {string} from @param {string} to
 * @returns {{hide: number, show: number}}
 */
export function copyCounts(guids, places, from, to) {
  let [hide, show] = [0, 0];
  for (const guid of guids) {
    const [want, now] = [hiddenOn(places.get(guid), from), hiddenOn(places.get(guid), to)];
    if (want && !now) hide += 1;
    if (!want && now) show += 1;
  }
  return { hide, show };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** @param {Photo[]} photos in the order they are listed @returns {Month[]} by the month they were taken in */
export function monthsOf(photos) {
  /** @type {Month[]} */
  const months = [];
  for (const photo of photos) {
    const match = /^(\d{4})(?:-(\d{2}))?/.exec(photo.taken);
    const name = match?.[2] ? MONTHS[Number(match[2]) - 1] : "";
    const label = match ? `${name ? `${name} ` : ""}${match[1]}` : "No date";
    const last = months.at(-1);
    if (last?.label === label) last.photos.push(photo);
    else months.push({ key: match?.[0] ?? "none", label, photos: [photo] });
  }
  return months;
}

/**
 * Where a key moves the focus: along the list with the left and right arrows, by rows with the others. A month starts
 * on a row of its own, so its last row may be short.
 *
 * @param {number[]} sizes how many photos each month has, in order @param {number} index the photo in focus, in the whole list
 * @param {string} key KeyboardEvent.key @param {number} columns @param {boolean} [ctrl]
 * @returns {number|null} the photo to go to (the same one at an edge); null when the key moves nothing here
 */
export function stepIndex(sizes, index, key, columns, ctrl = false) {
  const total = sizes.reduce((sum, n) => sum + n, 0);
  if (!total) return null;
  const at = Math.min(Math.max(0, index), total - 1);
  let [month, start] = [0, 0];
  while (at >= start + sizes[month]) start += sizes[month++];
  const row = (/** @type {number} */ by) => {
    const [here, col] = [at - start, (at - start) % columns];
    if (by > 0) {
      if (here + columns < sizes[month]) return at + columns;
      // The row above a short one goes to its end; the last row, to the next month.
      if (Math.floor(here / columns) < Math.floor((sizes[month] - 1) / columns)) return start + sizes[month] - 1;
      return month + 1 < sizes.length ? start + sizes[month] + Math.min(col, sizes[month + 1] - 1) : at;
    }
    if (here >= columns) return at - columns;
    if (!month) return at;
    const before = sizes[month - 1];
    return start - before + Math.min(before - 1, Math.floor((before - 1) / columns) * columns + col);
  };
  switch (key) {
    case "ArrowLeft": return Math.max(0, at - 1);
    case "ArrowRight": return Math.min(total - 1, at + 1);
    case "ArrowDown": return row(1);
    case "ArrowUp": return row(-1);
    case "Home": return ctrl ? 0 : start;
    case "End": return ctrl ? total - 1 : start + sizes[month] - 1;
    case "PageDown":
    case "PageUp": {
      let to = at;
      for (let i = 0; i < 4; i += 1) to = stepIndex(sizes, to, key === "PageDown" ? "ArrowDown" : "ArrowUp", columns) ?? to;
      return to;
    }
    default: return null;
  }
}

/**
 * The album photo a frame says it shows (the iPad reports its photo itself; pixdcon has no estimate of it). pixdcon
 * finds it by the reported id, in any spelling and also from before the album changed its source (`photoGuid`).
 *
 * @param {any} frame @param {Photo[]} photos the album's
 * @returns {string} its guid as the album spells it, "" when the frame reports none of these photos
 */
export function reportedPhoto(frame, photos) {
  return photos.find((photo) => photo.guid === frame?.photoGuid)?.guid ?? "";
}

/**
 * Which photo a frame shows and which one was chosen to come.
 *
 * @param {any} frame @param {any} rendering `render.frames[name]` of the overview, for a frame pixdcon draws for @param {Photo[]} photos
 * @returns {{now: string, next: string}} "" for none
 */
export function marksOf(frame, rendering, photos) {
  // While a test card is up, no photo is.
  const showing = frame.testCard ? "" : (rendering?.showing?.guid ?? "");
  return { now: rendering ? showing : reportedPhoto(frame, photos), next: rendering?.next?.guid ?? "" };
}

/**
 * What hiding did beyond the list, in plain words: a frame that still shows one of the photos, a photo that was
 * chosen to come next (pixdcon takes that choice back), and a frame that has nothing left to show.
 *
 * @param {object} of
 * @param {Places} of.before @param {Places} of.after
 * @param {Photo[]} of.photos every photo of the album
 * @param {any[]} of.clients the frames, as the overview had them before the step
 * @param {Record<string, any>} [of.rendering] `render.frames` of that overview
 * @param {(name: string) => string} of.titleOf
 * @returns {string[]} sentences, none when nothing of it applies
 */
export function effectsOf({ before, after, photos, clients, rendering = {}, titleOf }) {
  const fresh = (/** @type {string} */ name) => photos.filter(({ guid }) => hiddenOn(after.get(guid), name) && !hiddenOn(before.get(guid), name)).map(({ guid }) => guid);
  if (!clients.length)
    return photos.length && photos.every(({ guid }) => after.get(guid)?.all) ? ["No photo is left for a frame to show until you show one again."] : [];
  const said = [];
  for (const client of clients) {
    const mine = new Set(fresh(client.name));
    if (!mine.size) continue;
    const title = titleOf(client.name);
    if (photos.every(({ guid }) => hiddenOn(after.get(guid), client.name))) {
      said.push(`${title} has no photo left to show until you show one again.`);
      continue;
    }
    const { now, next } = marksOf(client, rendering[client.name], photos);
    const it = mine.size === 1 ? "it" : "one of them";
    if (mine.has(next)) said.push(`${it === "it" ? "It" : "One of them"} was up next on ${title}: that choice is taken back.`);
    if (mine.has(now)) said.push(`${title} may still show ${it} until its next ${client.type === "openpaper" ? "fetch" : "sync"}.`);
  }
  return said;
}

/**
 * Why a frame would not show a photo that is not hidden on it: pixdcon does not offer it for that frame.
 *
 * @param {any} frame @param {string} guid
 * @returns {string} a word or two, for a tile and for the photo's own view
 */
export function whyNot(frame, guid) {
  if ((frame.skippedPhotos ?? []).some((/** @type {any} */ photo) => photo?.guid === guid)) return "Not readable";
  return frame.settings?.match_orientation === true && frame.orientationFallback !== true ? "Other format" : "Not available";
}

/** @param {Photo} photo @returns {string} what a screen reader hears of a photo */
export function photoName(photo) {
  const date = taken(photo.taken) || photo.taken;
  return date ? `Photo taken ${date}` : "Photo without a date";
}
