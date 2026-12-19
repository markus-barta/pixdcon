/* global document, window, CSS, Element, HTMLElement, HTMLFormElement, HTMLImageElement, HTMLInputElement */
/**
 * The photo frames of the Devices page (PIXD-136; first a page of their own,
 * /frames.html, now a part of Devices: one list of what hangs on the wall).
 * Photo frames fetch from pixdcon: pairing requests to accept, per frame its
 * state, what it shows, its commands and its settings, and the iCloud album
 * they show with its sync.
 *
 * The frames live outside the device store and its ordering model, so this
 * module does not load the device app: index.html loads it beside main.js.
 * It builds its part once and puts it into the slot a page leaves for it
 * (`[data-wall-frames]`: the Display Admin's pane, web/js/pages/displays.js,
 * or the Photos page's album) whenever such a page is open; while another
 * page is open the part waits detached and asks nothing. Pairing requests
 * are a block of their own in a second slot of the Display Admin, above the
 * sidebar and the pane (`[data-wall-pairing]`): a request waits
 * for you, so it comes first, on the screen and for the keyboard alike. It shares app.css and the pure helpers dom.js and format.js; its
 * own pieces are parts.js (what things read like), settings.js (the form of
 * a frame) and frames.css. Every call to pixdcon is made here, through `call`.
 *
 * How it stays calm:
 *  - one timer, every second: it ticks the ages, clears notes that had their
 *    time, retries a preview that was not ready, and asks GET /api/v2/frames
 *    when that is due (every 5 s; every 2 s while the album syncs or a frame
 *    has yet to take a command; not while the tab is hidden or another page
 *    is open). Only the answer to the newest question is shown.
 *  - the page is built once. A poll writes a slot only when what it shows
 *    changed, and controls are changed in place, so focus, hover and the
 *    progress bar's motion survive.
 *  - a settings form with a change that is not through yet is never
 *    rebuilt; the rest of its card (status, picture) stays live.
 *  - listeners are delegated from the part's root: click, submit, input,
 *    keydown, and load and error of its pictures (captured: they do not
 *    bubble). A picture that cannot be loaded gives way to a drawn state.
 *
 * Settings save on change: there is no Save, Revert or "Send to the frame".
 * A choice (button, select, switch) goes at once; sliding settles for 600 ms
 * first; what is typed (a name, a room, a number, a time) goes when the
 * field is left or Enter is pressed, never while typing (PIXD-146: the field
 * drawn anew under the cursor moved it). Only the keys that changed are sent, one PATCH at a time
 * per frame; what is edited meanwhile goes with the next. That queue is
 * saver.js, one per card, with tests of its own; this module gives it the
 * form, the PATCH and what to repaint. Each row says how its own change went
 * ("Saved", or the reason with Retry), and the form's line says what the
 * frame does with it: an e-paper frame takes it at its next sync, a frame
 * that owns its settings answers the set (`lastSet`, `ignored`).
 *
 * Fields beyond the first version of the answer are optional and the page
 * does without them: album.progress {phase: listing|downloading|finishing,
 * startedAt, total, done, failed, bytes, albumPhotos, videos, rate,
 * elapsedMs}, album.recent [{guid, taken}], render.faces {checked,
 * withFaces, total}, render.frames[name] {total, ready, queued, showing:
 * {id, guid, taken, estimated, confirmedAt, nextChangeAt}|null}.
 *
 * What an e-paper frame shows: it changes its picture on its own between
 * two syncs, so the server works out which one it is at (`showing`). The
 * preview is asked for anew whenever `showing.id` changes (the id carries
 * the render settings too), and the caption says whether the frame
 * confirmed that picture or pixdcon reckons it.
 *
 * Contract of the frames: PAIMOS knowledge `guideline photo-frame-client-api`.
 *
 * Owner: UI worker.
 */

import { tabletStyle } from "./crop-preview.js";
import { inspectCrops } from "./crops.js";
import { openPaperCountdown, openPaperModeHtml, openPaperPreview, photoPickerHtml, renewOpenPaperPassword } from "./openpaper.js";
import { dot, fromHtml, icon, setAttr, setHtml, setStatusLine } from "../js/dom.js";
import { ago, clock, duration, esc, grouped } from "../js/format.js";
import {
  GUID,
  PHASES,
  agoHtml,
  captionHtml,
  nextCaptionHtml,
  chipsHtml,
  hiddenHtml,
  deviceEmptyHtml,
  factsHtml,
  pairingHtml,
  plural,
  remainingMs,
  remainingText,
  statsHtml,
  stepsHtml,
  taken,
  tileDate,
} from "./parts.js";
import { NAME_KEY, ROOM_KEY, formHtml, labelOf, markChanged, readForm, syncRow } from "./settings.js";
import { setFrames } from "./shared.js";
import { createSaver } from "./saver.js";
import { createPairingAnswers, seatPairing } from "./pairing.js";
import { SYNC_TIMEOUT_MS, call, reason, syncNote } from "./api.js";

const TICK_MS = 1000;
const POLL_MS = 5000;
const POLL_BUSY_MS = 2000;
/** Tiles the mosaic has room for at its widest. */
const TILES = 21;

/** @typedef {{text: string, tone: "ok"|"bad"|"", until: number}} Note */

/**
 * @typedef {object} Card what the page keeps of one frame
 * @property {string} uid prefix of the card's element ids
 * @property {HTMLElement} el
 * @property {any} frame the frame as last answered
 * @property {HTMLFormElement|null} form
 * @property {string} sig what the form was built from
 * @property {ReturnType<typeof createSaver>} saver the save queue of the form: what waits, what runs, how each row's last change went
 * @property {boolean} hold keep the sent values on screen until the frame answered the set
 * @property {boolean} open the card shows its settings and facts
 * @property {Note|null} cmdNote outcome of the last command
 * @property {boolean} picking a choice of the next photo is on its way
 * @property {string} cmdSig what the command buttons were built from
 * @property {boolean} confirm "Remove frame" asks
 * @property {string} imgKey the picture asked for
 * @property {"empty"|"loading"|"ready"|"failed"} imgState
 * @property {boolean} imgShown a picture is on screen (it stays until the next one loaded)
 * @property {number} imgFails
 * @property {number} retryAt
 */

/** @type {HTMLElement|null} */
let root = null;
/** The block of pairing requests: an element of its own, in the Devices page's slot above the displays. @type {HTMLElement|null} */
let pairing = null;
/** Inside the pairing block: its note (how an answer or a removal went) and its requests, painted apart so a note never repaints the requests (PIXD-168). @type {HTMLElement|null} */
let pairingNote = null;
/** @type {HTMLElement|null} */
let pairingList = null;
/** The last answer of GET /api/v2/frames. @type {any} */
let data = null;
let loadError = "";
let lastAnswerAt = 0;
let lastAskedAt = 0;
let asking = 0;
/** Questions asked, and the newest one whose outcome was taken: an older answer that arrives later is dropped. */
let asked = 0;
let answered = 0;
let nextUid = 1;
/** @type {Map<string, Card>} */
const cards = new Map();

const ui = {
  /** @type {Note|null} */ msg: null,
  /** How a pairing answer or a frame's removal went: shown in the pairing block, which is visible whichever display is selected (PIXD-168). @type {Note|null} */ wall: null,
  /** @type {Note|null} */ albumNote: null,
  linkOpen: false,
  albumConfirm: false,
  /** The album's card shows its facts, its link and the newest photos large. */
  albumOpen: false,
  /** @type {""|"save"|"clear"|"sync"} */ albumBusy: "",
  /** Left-out photos whose Show again runs: "<guid>|<frame, or "" for every frame>" (PIXD-139). @type {Set<string>} */
  showing: new Set(),
  /** What the screen reader heard last of the sync. */
  live: { phase: "", decile: -1, syncing: false },
  /** The speed the page works out when the answer has none. */
  rate: { bytes: 0, at: 0, value: 0 },
  /** @type {{ms: number|null, at: number}} */ eta: { ms: null, at: 0 },
  /** How long the sync ran when it was last answered, and when that was. */
  elapsed: { ms: 0, at: 0 },
};

/** How a command reads: its icon, what its button is called, what was sent. */
const COMMANDS = /** @type {Record<string, {icon: string, label: string, sent: string}>} */ ({
  prev: { icon: "prev", label: "Previous photo", sent: "Previous" },
  next: { icon: "next", label: "Next photo", sent: "Next" },
  pause: { icon: "pause", label: "Pause the slideshow", sent: "Pause" },
  resume: { icon: "play", label: "Resume the slideshow", sent: "Resume" },
  // iPad settings v2: dark until morning now (the frame's moon), and fetch the album now.
  night_now: { icon: "moon", label: "Night now: dark until morning", sent: "Night now" },
  sync: { icon: "reload", label: "Fetch the album now", sent: "Sync" },
});

/** @param {string} selector @returns {HTMLElement} an element of the page's skeleton */
function q(selector) {
  return /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (root).querySelector(selector));
}

/** @param {Card} card @param {string} selector @returns {HTMLElement} */
function cq(card, selector) {
  return /** @type {HTMLElement} */ (card.el.querySelector(selector));
}

/**
 * Repaint a part of the page and keep the keyboard where it was: when the
 * focused control was replaced, its successor (same id, or same action on
 * the same frame) gets the focus.
 *
 * @param {Element} scope @param {() => void} paint
 */
function keepFocus(scope, paint) {
  const active = document.activeElement;
  const inside = active instanceof HTMLElement && scope.contains(active) ? active : null;
  let key = "";
  if (inside?.id) key = `#${CSS.escape(inside.id)}`;
  else if (inside?.dataset.act)
    key = `[data-act="${CSS.escape(inside.dataset.act)}"]${inside.dataset.name ? `[data-name="${CSS.escape(inside.dataset.name)}"]` : ""}`;
  paint();
  if (inside && !inside.isConnected && key) /** @type {HTMLElement|null} */ (scope.querySelector(key))?.focus();
}

/** @param {string} text @param {"ok"|"bad"} [tone] the page's own line: outcomes that have no place of their own */
function say(text, tone = "ok") {
  ui.msg = { text, tone, until: Date.now() + 8000 };
  paintMsg();
}

/**
 * The outcome of a pairing answer or of a frame's removal: in the pairing
 * block above the displays, not in the frame pane, which is hidden while
 * another display is selected and goes with a removed frame (PIXD-168).
 *
 * @param {string} text @param {"ok"|"bad"} [tone]
 */
function sayWall(text, tone = "ok") {
  ui.wall = { text, tone, until: Date.now() + 8000 };
  paintWall();
}

/**
 * A pairing answer or a removal went through: say so in the pairing block,
 * and when pixdcon could not write it to disk yet (its answer's `warning`,
 * PIXD-158) say that too, as a problem.
 *
 * @param {string} text @param {any} answer
 */
function wallDone(text, answer) {
  if (typeof answer?.warning === "string") sayWall(`${text} ${answer.warning}`, "bad");
  else sayWall(text);
}

function paintMsg() {
  // The pane's own line, never the pairing block's note (fx-wall), which sits
  // first in the part when the block is seated there (PIXD-168, gate r1).
  const slot = q(".fx-msg:not(.fx-wall)");
  slot.className = `fx-msg slot${ui.msg?.tone === "bad" ? " bad" : ""}`;
  setHtml(slot, ui.msg ? `${icon(ui.msg.tone === "bad" ? "alert" : "check")}<span>${esc(ui.msg.text)}</span>` : "");
}

/** @param {string} text @param {"ok"|"bad"} tone the album's line */
function albumSay(text, tone) {
  ui.albumNote = { text, tone, until: tone === "bad" ? Infinity : Date.now() + 8000 };
}

async function refresh() {
  const mine = ++asked;
  asking++;
  lastAskedAt = Date.now();
  try {
    const answer = await call("GET", "/api/v2/frames");
    if (mine > answered) {
      answered = mine;
      data = answer;
      setFrames(answer);
      loadError = "";
      lastAnswerAt = Date.now();
    }
  } catch (error) {
    if (mine > answered) {
      answered = mine;
      loadError = reason(error);
    }
  } finally {
    asking--;
  }
  render();
}

function pollEvery() {
  if (!data || loadError) return POLL_MS;
  const waiting = (data.clients ?? []).some((/** @type {any} */ c) => c.lastSet?.status === "pending" || c.pendingCommands > 0);
  return data.album?.syncing || waiting ? POLL_BUSY_MS : POLL_MS;
}

// --- album ---------------------------------------------------------------------

/** @param {any} progress @param {number} now @returns {number} bytes per second, 0 when unknown */
function rateOf(progress, now) {
  if (typeof progress.rate === "number" && progress.rate >= 0) return progress.rate;
  const bytes = Number(progress.bytes) || 0;
  const seen = ui.rate;
  if (seen.at && bytes > seen.bytes && now > seen.at) {
    const current = ((bytes - seen.bytes) * 1000) / (now - seen.at);
    seen.value = seen.value ? seen.value * 0.6 + current * 0.4 : current;
  }
  if (!seen.at || bytes !== seen.bytes) {
    seen.bytes = bytes;
    seen.at = now;
  } else if (now - seen.at > 10_000) seen.value = 0;
  return seen.value;
}

/** @param {any} album @param {number} now */
function paintAlbum(album, now) {
  const progress = album.syncing && album.progress && typeof album.progress === "object" ? album.progress : null;
  const state = !album.set ? "none" : album.syncing ? "syncing" : album.lastError ? "error" : album.lastOkAt ? "ok" : "idle";
  const section = q(".fx-album");
  setAttr(section, "data-state", state);
  // Closed, the album is one line like a frame; it opens by itself for what needs room: no album yet, the link's form, a question.
  // The Photos page (PIXD-148) shows the album opened: it is the page's whole subject.
  const open = ui.albumOpen || !album.set || ui.linkOpen || ui.albumConfirm || Boolean(root?.closest("[data-album-page]"));
  setAttr(section, "data-open", open ? "" : null);
  const toggle = q(".fa-toggle");
  toggle.hidden = !album.set;
  setAttr(toggle, "aria-expanded", String(open));
  const source = album.sourceLabel ?? "iCloud (legacy)";
  q(".fa-kind").textContent = album.transitioning ? "Showing the previous album until the new photos are ready" : "Checked every 15 minutes";
  q("#fx-h-album").textContent = album.set ? `Photo album · ${source}` : "Photo album";
  const photos = Number(album.photos) || 0;
  const total = Number(progress?.total) || 0;
  const done = Math.min(total, Number(progress?.done) || 0);
  const handled = Math.min(total, done + (Number(progress?.failed) || 0));

  setHtml(
    q(".fa-pill"),
    {
      none: `<span class="st">${dot("idle")}No album</span>`,
      syncing: `<span class="st">${icon("spinner")}Syncing</span>`,
      error: `<span class="st bad">${dot("bad")}Last sync failed</span>`,
      ok: `<span class="st ok">${dot("ok")}Up to date</span>`,
      idle: `<span class="st">${dot("idle")}Not synced yet</span>`,
    }[state],
  );
  const figure = q(".fa-figure");
  figure.hidden = state === "none";
  setHtml(
    figure,
    progress && total > 0
      ? `<b class="num">${grouped(done)}</b><span>of ${plural(total, "photo")} downloaded</span>`
      : `<b class="num">${grouped(photos)}</b><span>${photos === 1 ? "photo" : "photos"}</span>${album.lastSyncAt ? `<span class="fa-fig-sync">· ${album.lastError ? "failed" : "synced"} ${agoHtml(album.lastSyncAt)}</span>` : ""}`,
  );

  // The sync: bar, phase, steps and figures. The bar's element stays, so its width moves.
  q(".fa-progress").hidden = !album.syncing;
  if (album.syncing) {
    const phase = progress?.phase;
    const determinate = total > 0 && (phase === "downloading" || phase === "finishing");
    const part = !determinate ? 0 : phase === "finishing" ? 1 : handled / total;
    const bar = q(".fa-bar");
    bar.classList.toggle("ind", !determinate);
    q(".fa-fill").style.width = determinate ? `${(part * 100).toFixed(2)}%` : "";
    const sentence = PHASES.find(([name]) => name === phase)?.[2] ?? "Syncing the album";
    setAttr(bar, "aria-valuenow", determinate ? String(Math.floor(part * 100)) : null);
    setAttr(bar, "aria-valuetext", determinate ? `${sentence}: ${done} of ${total}` : sentence);
    q(".fa-phase-t").textContent = `${sentence}…`;
    q(".fa-pct").textContent = determinate ? `${Math.floor(part * 100)} %` : "";
    const steps = q(".fa-steps");
    steps.hidden = !progress;
    setHtml(steps, progress ? stepsHtml(phase) : "");
    const rate = progress ? rateOf(progress, now) : 0;
    const stats = q(".fa-stats");
    stats.hidden = !progress;
    setHtml(stats, progress ? statsHtml(progress, rate) : "");
    const started = Number(progress?.startedAt) || 0;
    const elapsed = typeof progress?.elapsedMs === "number" ? progress.elapsedMs : started > 0 ? Math.max(0, now - started) : 0;
    ui.elapsed = { ms: elapsed, at: now };
    ui.eta = { ms: progress ? remainingMs(progress, rate, elapsed) : null, at: now };
    const decile = determinate ? Math.floor(part * 10) : -1;
    if (phase !== ui.live.phase || decile !== ui.live.decile)
      q(".fa-live").textContent = determinate ? `${sentence}: ${done} of ${total}, ${Math.floor(part * 100)} percent.` : `${sentence}.`;
    ui.live = { phase: String(phase ?? ""), decile, syncing: true };
  } else {
    if (ui.live.syncing)
      q(".fa-live").textContent = album.lastError ? `The album sync failed: ${album.lastError}` : `The album is synced: ${plural(photos, "photo")}.`;
    ui.live = { phase: "", decile: -1, syncing: false };
    ui.rate = { bytes: 0, at: 0, value: 0 };
  }

  const error = q(".fa-error");
  error.hidden = !(album.lastError && !album.syncing);
  setHtml(error, album.lastError ? `${icon("alert")}<span><b>The last sync failed.</b> ${esc(album.lastError)}</span>` : "");

  /** @type {Array<[string, string]>} */
  const facts = [];
  if (album.set) {
    if (typeof album.url === "string" && album.url) {
      // Short and whole: the album's token cut in the middle; the full link
      // is the target and the tooltip.
      const token = album.url.replace(/^.*[#/]/, "");
      const shown = `icloud.com · ${token.length > 14 ? `${token.slice(0, 8)}…${token.slice(-4)}` : token}`;
      facts.push(["Album link", `<a class="fa-url" href="${esc(album.url)}" title="${esc(album.url)}" target="_blank" rel="noopener noreferrer">${esc(shown)}${icon("link")}</a>`]);
    }
    const listed = Number(progress?.albumPhotos) || 0;
    if (progress && total > 0 && !album.transitioning)
      facts.push(["Here so far", `<span class="num">${listed > 0 ? `${grouped(photos)} of ${plural(listed, "photo")}` : plural(photos, "photo")}</span>`]);
    facts.push(["Last sync", album.syncing ? "running now" : agoHtml(album.lastSyncAt)]);
    if (album.lastOkAt !== album.lastSyncAt || album.lastError) facts.push(["Last good sync", agoHtml(album.lastOkAt)]);
    const faces = data.render?.faces;
    const all = Number(faces?.total) || 0;
    if (all > 0) {
      const checked = Math.min(all, Number(faces.checked) || 0);
      facts.push(
        checked < all
          ? ["Looking for faces", `<span class="num">${grouped(checked)} of ${grouped(all)}</span><span class="fa-meter" aria-hidden="true"><i style="width:${Math.round((100 * checked) / all)}%"></i></span>`]
          : ["Faces", `<span class="num">in ${grouped(Number(faces.withFaces) || 0)} of ${plural(all, "photo")}</span>`],
      );
    }
  }
  const factsSlot = q(".fa-facts");
  factsSlot.hidden = facts.length === 0;
  setHtml(factsSlot, facts.map(([key, value]) => `<div class="fact"><dt>${key}</dt><dd>${value}</dd></div>`).join(""));

  // Actions, the question before the link is removed, and the link's form.
  q(".fa-intro").hidden = album.set;
  q(".fa-acts").hidden = !album.set || ui.albumConfirm;
  q(".fa-confirm").hidden = !album.set || !ui.albumConfirm;
  // The photos left out of the frames, each with Show again (PIXD-139).
  const hidden = Array.isArray(data?.hidden) ? data.hidden : [];
  q(".fa-hidden").hidden = hidden.length === 0;
  setHtml(q(".fa-hidden-n"), hidden.length ? String(hidden.length) : "");
  setHtml(q(".fa-hidden-list"), hiddenHtml(hidden, data?.clients ?? [], ui.showing));
  const sync = q('[data-act="album-sync"]');
  setAttr(sync, "aria-disabled", album.syncing || ui.albumBusy ? "true" : null);
  setHtml(sync, album.syncing ? `${icon("spinner")}Syncing…` : `${icon("reload")}Sync now`);
  const form = q(".fa-link");
  form.hidden = album.set && !ui.linkOpen;
  q(".fa-link-l").textContent = album.set ? "New album link" : "Album link";
  q('[data-act="album-cancel"]').hidden = !album.set;
  setAttr(q(".fa-link [type=submit]"), "aria-disabled", ui.albumBusy === "save" ? "true" : null);

  const note = q(".fa-note");
  note.className = `fa-note slot${ui.albumNote?.tone === "bad" ? " bad" : ""}`;
  setHtml(note, ui.albumNote ? `${icon(ui.albumNote.tone === "bad" ? "alert" : "check")}<span>${esc(ui.albumNote.text)}</span>` : "");

  paintMosaic(album, photos);
}

/**
 * The newest photos. Tiles are kept by their guid and only moved, so a
 * photo that arrives during a sync slides in and none is loaded twice.
 *
 * @param {any} album @param {number} photos
 */
function paintMosaic(album, photos) {
  const recent = (Array.isArray(album.recent) ? album.recent : [])
    .filter((/** @type {any} */ p) => p && typeof p.guid === "string" && GUID.test(p.guid))
    .slice(0, 24);
  const side = q(".fa-side");
  // An answer without `recent` (or an album that lists none) has nothing to show beside its count;
  // room that waits for photos is kept only while a sync brings some.
  side.hidden = recent.length === 0 && (photos > 0 || !album.syncing);
  if (side.hidden) return;
  const list = q(".fa-mosaic");
  /** @type {Map<string, Element>} */
  const have = new Map();
  for (const tile of list.querySelectorAll("li[data-guid]")) have.set(tile.getAttribute("data-guid") ?? "", tile);
  let anchor = list.firstElementChild;
  for (const photo of recent) {
    let tile = have.get(photo.guid);
    if (tile) have.delete(photo.guid);
    else {
      const date = taken(photo.taken);
      const label = tileDate(photo.taken);
      tile = fromHtml(
        `<li class="mz" data-guid="${photo.guid}"><img alt="${date ? `Photo taken ${esc(date)}` : "Photo"}" loading="lazy" decoding="async" src="/api/v2/frames/photos/${encodeURIComponent(photo.guid)}.jpg">${label ? `<span class="mz-d">${esc(label)}</span>` : ""}</li>`,
      );
    }
    if (tile === anchor) anchor = anchor.nextElementSibling;
    else list.insertBefore(tile, anchor);
  }
  for (const tile of have.values()) tile.remove();
  // Room that waits for photos: while the album syncs, and when it has none.
  const want = album.syncing || recent.length === 0 ? Math.max(0, TILES - recent.length) : 0;
  const spare = [...list.querySelectorAll("li.ph")];
  for (let i = spare.length; i < want; i++) list.append(fromHtml(`<li class="mz ph" aria-hidden="true"></li>`));
  for (const tile of spare.slice(want)) tile.remove();
  setAttr(list, "data-wait", album.syncing ? "on" : null);
  q(".fa-side-n").textContent = recent.length ? "newest first, by the date taken" : "they appear here as they arrive";
}

// --- pairing -------------------------------------------------------------------

function paintPairing() {
  const requests = data.pairing ?? [];
  const section = pairing;
  if (!section || !pairingList) return;
  answers.keep(requests.map((/** @type {any} */ r) => r.name));
  const list = pairingList;
  keepFocus(section, () =>
    setHtml(list, requests.map((/** @type {any} */ r) => pairingHtml(r, data.types ?? {}, answers.marks.get(r.name))).join("")),
  );
  paintWall();
}

/**
 * The pairing block's note alone. A request just answered stays as it is
 * (its buttons still disabled) until the next overview (PIXD-168, gate r2).
 * The block is visible while it has requests, or says how one went.
 */
function paintWall() {
  if (!pairing || !pairingNote) return;
  pairingNote.className = `fx-msg fx-wall slot${ui.wall?.tone === "bad" ? " bad" : ""}`;
  setHtml(pairingNote, ui.wall ? `${icon(ui.wall.tone === "bad" ? "alert" : "check")}<span>${esc(ui.wall.text)}</span>` : "");
  pairingNote.hidden = !ui.wall;
  pairing.hidden = (data?.pairing ?? []).length === 0 && !ui.wall;
}

// --- frames --------------------------------------------------------------------

/** @param {any} frame @param {string} uid @returns {string} the card's skeleton; its slots are filled by updateCard */
function cardHtml(frame, uid) {
  const images = frame.capabilities.includes("images");
  return `<article class="fx-card" data-frame="${esc(frame.name)}" aria-labelledby="${uid}-h">
    <header class="fc-head">
      <div class="fc-title"><div><h3 id="${uid}-h"></h3><p class="fc-sub"></p></div></div>
      <div class="fc-chips" role="group" aria-label="Status"></div>
    </header>
    <button class="btn fc-toggle" type="button" data-act="toggle" data-name="${esc(frame.name)}" aria-expanded="false" aria-controls="${uid}-more"><span>Settings</span>${icon("down", "")}</button>
    <p class="fc-alert" role="alert" hidden></p>
    <div class="fc-body">
      <div class="fc-device">
        <div class="dv" data-kind="${frame.type === "openpaper" ? "openpaper" : images ? "paper" : "pad"}" data-rot="0" data-state="empty">
          <div class="dv-body"><div class="dv-screen"><img class="dv-img" alt="" decoding="async" hidden></div></div>
          <div class="dv-empty"></div>
          <button class="dv-half" type="button" data-side="prev" tabindex="-1" aria-hidden="true" hidden>${icon("prev", "")}</button>
          <button class="dv-half" type="button" data-side="next" tabindex="-1" aria-hidden="true" hidden>${icon("next", "")}</button>
        </div>
        <p class="dv-cap"></p>
        <div class="dv-cmds" role="group" aria-label="Slideshow" hidden></div>
        <p class="dv-note slot" role="status" aria-live="polite"></p>
        <button class="btn sc-open" type="button" data-act="crops" data-name="${esc(frame.name)}">Review smart crops</button>
        <dl class="fc-facts"></dl>
        ${frame.type === "openpaper" ? `<div class="op-mode-status" role="status" aria-live="polite"></div><div class="op-actions"><button class="btn" type="button" data-act="op-mode" data-name="${esc(frame.name)}" aria-pressed="false">Test mode</button><button class="btn" type="button" data-act="op-choose" data-name="${esc(frame.name)}">Choose a photo</button><button class="btn" type="button" data-act="op-card" data-name="${esc(frame.name)}">Test card</button><button class="btn" type="button" data-act="op-comparison" data-name="${esc(frame.name)}">Compare dithers</button><button class="btn" type="button" data-act="op-password" data-name="${esc(frame.name)}">New password</button></div><div class="op-picker-slot"></div><div class="op-credentials"></div>` : ""}
        <div class="fc-remove"></div>
      </div>
      <div class="fc-settings" id="${uid}-more"></div>
    </div>
  </article>`;
}

/** @param {any} frame @returns {Card} */
function newCard(frame) {
  const uid = `fx${nextUid++}`;
  const byFrame = () => card.frame.settingsBy === "frame";
  /** @type {Card} */
  const card = {
    uid,
    el: fromHtml(cardHtml(frame, uid)),
    frame,
    form: null,
    sig: "",
    saver: createSaver({
      read: () => (card.form ? readForm(card.form) : {}),
      problem: (key) => (card.form ? problemOf(card.form, key) : ""),
      patch: async (body) => {
        const answer = await call("PATCH", `/api/v2/frames/clients/${encodeURIComponent(card.frame.name)}`, body);
        if (typeof answer?.warning === "string") say(answer.warning, "bad"); // applied, not on disk yet (PIXD-158)
        return answer;
      },
      after: refresh,
      paint: () => paintStatus(card),
      alive: () => cards.get(card.frame.name) === card,
      nameKey: NAME_KEY,
      roomKey: ROOM_KEY,
      savedText: (key) => (byFrame() && key !== NAME_KEY && key !== ROOM_KEY ? "Sent" : "Saved"),
      failedText: (error) => `Not ${byFrame() ? "sent" : "saved"}: ${reason(error)}`,
      // What was sent to a frame that owns its settings stays on screen until the frame answered the set.
      saved: (body) => {
        card.hold = byFrame() && body.settings !== undefined;
      },
    }),
    hold: false,
    open: false,
    cmdNote: null,
    cmdSig: "",
    picking: false,
    confirm: false,
    imgKey: "",
    imgState: "empty",
    imgShown: false,
    imgFails: 0,
    retryAt: 0,
  };
  return card;
}

/** @param {any} frame @returns {string} what a frame's form is built from */
function sigOf(frame) {
  return JSON.stringify([frame.schema, frame.settings, frame.ignored, frame.displayName, frame.room, frame.settingsBy, frame.settingsRev, frame.lastSet?.id ?? "", frame.lastSet?.status ?? "", data?.zone]);
}

/** @param {Card} card build the form anew from the frame as last answered */
function buildForm(card) {
  const host = cq(card, ".fc-settings");
  keepFocus(host, () => {
    host.innerHTML = formHtml(card.frame, card.uid, typeof data?.zone === "string" ? data.zone : undefined);
  });
  card.form = /** @type {HTMLFormElement} */ (host.querySelector("form"));
  card.saver.rebase(readForm(card.form));
  card.sig = sigOf(card.frame);
}

/** @param {any} frame @returns {{key: string, src: string}|null} the picture the device shows, when there is one to ask for */
function pictureOf(frame) {
  if (frame.type === "openpaper") return openPaperPreview(frame,data.render?.frames?.[frame.name]);
  if (frame.capabilities.includes("images")) {
    if (!data.album?.set || !(Number(data.album.photos) > 0)) return null;
    // A photo chosen to come next is what the device shows while it is chosen.
    const next = data.render?.frames?.[frame.name]?.next;
    if (next && typeof next.guid === "string" && typeof next.previewKey === "string")
      return {
        key: `next-${next.previewKey}`,
        src: `/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?photo=${encodeURIComponent(next.guid)}&r=${encodeURIComponent(next.previewKey)}`,
      };
    // What the server says the frame is at; an answer without it has only what the frame last reported.
    const showing = data.render?.frames?.[frame.name]?.showing;
    const key =
      typeof showing?.previewKey === "string"
        ? showing.previewKey
        : typeof showing?.id === "string"
          ? showing.id
          : `${Number(frame.settingsRev) || 0}-${String(frame.state?.photo?.id ?? "")}`;
    return { key, src: `/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?r=${encodeURIComponent(key)}` };
  }
  if (frame.smartPreview) {
    const { guid, source } = frame.smartPreview;
    return { key: source, src: `/api/v2/frames/photos/${encodeURIComponent(guid)}.jpg?r=${encodeURIComponent(source)}` };
  }
  const id = frame.state?.photo?.id;
  return typeof id === "string" && GUID.test(id) ? { key: id, src: `/api/v2/frames/photos/${encodeURIComponent(id)}.jpg?r=1` } : null;
}

/** @param {Card} card @param {number} now */
function paintDevice(card, now) {
  const frame = card.frame;
  const device = cq(card, ".dv");
  const img = /** @type {HTMLImageElement} */ (cq(card, ".dv-img"));
  // How it hangs: the e-paper case turns with its picture; the iPad's case
  // turns round a photo it keeps upright itself (frames.css). An iPad that
  // reports no orientation hangs across, as the old drawing did.
  const smart = frame.settings?.fit === "smart";
  const turn = frame.type === "openpaper" && frame.effectiveOrientation?.buffer != null
    ? frame.effectiveOrientation.buffer
    : Number(frame.settings?.orientation);
  setAttr(device, "data-rot", String([0, 90, 180, 270].includes(turn) ? turn : frame.capabilities.includes("images") ? 0 : 90));
  if (!frame.capabilities.includes("images")) {
    setAttr(device, "data-fit", smart || frame.settings?.fit === "fit" ? "fit" : "fill");
    setAttr(img, "style", tabletStyle(frame.smartPreview, turn));
  }
  const want = pictureOf(frame);
  if (!want) {
    if (card.imgKey) img.removeAttribute("src");
    img.hidden = true;
    card.imgKey = "";
    card.imgShown = false;
    card.imgState = "empty";
  } else if (want.key !== card.imgKey || (card.imgState === "failed" && now >= card.retryAt)) {
    const again = want.key === card.imgKey;
    if (!again) card.imgFails = 0;
    card.imgKey = want.key;
    card.imgState = card.imgShown ? "ready" : "loading";
    img.src = again ? `${want.src}&t=${card.imgFails}` : want.src;
  }
  setAttr(device, "data-state", card.imgState);
  setAttr(img, "alt", frame.capabilities.includes("images") ? `What ${frame.displayName || frame.name} shows` : `The photo ${frame.displayName || frame.name} shows`);
  setHtml(cq(card, ".dv-empty"), deviceEmptyHtml(frame, data.album, card.imgState));
}

/** @param {Card} card the transport buttons of a frame that takes commands; never one for `set` */
function paintCommands(card) {
  const frame = card.frame;
  const slot = cq(card, ".dv-cmds");
  const commands = /** @type {string[]} */ (frame.commands ?? []).filter((c) => c !== "set");
  const playing = frame.state?.playing;
  const toggle = commands.includes("pause") && commands.includes("resume") && typeof playing === "boolean";
  // An e-paper frame takes no commands; its next photo is chosen here and
  // goes out with its next sync (Previous and Next step through its order).
  const picks = frame.capabilities.includes("images") && Boolean(data.album?.set) && Number(data.album?.photos) > 1;
  const sig = picks ? "pick" : `${commands.join(",")}|${toggle}`;
  // The halves of the device do the same as the buttons, for the pointer (the buttons are the keyboard's).
  for (const half of card.el.querySelectorAll(".dv-half")) {
    const side = half.getAttribute("data-side") ?? "";
    const can = picks || commands.includes(side);
    /** @type {HTMLElement} */ (half).hidden = !can;
    setAttr(half, "data-act", can ? (picks ? "pick" : "cmd") : null);
    setAttr(half, "data-name", frame.name);
    setAttr(half, "data-step", picks ? (side === "next" ? "1" : "-1") : null);
    setAttr(half, "data-command", picks ? null : side);
    setAttr(half, "title", picks ? (side === "next" ? "Next photo to come" : "Previous photo to come") : COMMANDS[side]?.label ?? null);
  }
  if (picks) {
    if (sig !== card.cmdSig) {
      card.cmdSig = sig;
      const marks = `<span class="cmd-busy">${icon("spinner", "")}</span>`;
      keepFocus(slot, () => {
        slot.innerHTML = [
          ["-1", "prev", "Previous photo to come"],
          ["1", "next", "Next photo to come"],
        ]
          .map(([step, glyph, label]) => `<button class="cmd" type="button" data-act="pick" data-name="${esc(frame.name)}" data-step="${step}" aria-label="${label}" title="${label}"><span class="cmd-i">${icon(glyph, "")}</span>${marks}</button>`)
          .join("");
      });
      setAttr(slot, "aria-label", "Choose the photo it shows next");
    }
  } else if (sig !== card.cmdSig) {
    card.cmdSig = sig;
    const order = ["prev", ...(toggle ? ["toggle"] : ["pause", "resume"]), "next", "night_now", "sync"];
    const shown = [...order.filter((c) => c === "toggle" || commands.includes(c)), ...commands.filter((c) => !Object.hasOwn(COMMANDS, c))];
    const marks = `<span class="cmd-busy">${icon("spinner", "")}</span><span class="cmd-ok">${icon("check", "")}</span>`;
    keepFocus(slot, () => {
      slot.innerHTML = shown
        .map((c) => {
          if (c === "toggle")
            return `<button class="cmd main" type="button" data-act="cmd" data-toggle data-name="${esc(frame.name)}"><span class="cmd-i i-pause">${icon("pause", "")}</span><span class="cmd-i i-play">${icon("play", "")}</span>${marks}</button>`;
          const known = Object.hasOwn(COMMANDS, c) ? COMMANDS[c] : null;
          return known
            ? `<button class="cmd" type="button" data-act="cmd" data-name="${esc(frame.name)}" data-command="${c}" aria-label="${known.label}" title="${known.label}"><span class="cmd-i">${icon(known.icon, "")}</span>${marks}</button>`
            : `<button class="cmd text" type="button" data-act="cmd" data-name="${esc(frame.name)}" data-command="${esc(c)}"><span class="cmd-i">${esc(c)}</span>${marks}</button>`;
        })
        .join("");
    });
  }
  slot.hidden = !picks && commands.length === 0;
  if (!picks) setAttr(slot, "aria-label", "Slideshow");
  // In a dark night Next, Previous and Resume wake the frame for a while; Pause does not. Their names say so.
  const wakes = (/** @type {string} */ command) => (frame.state?.screen === "off" && ["next", "prev", "resume"].includes(command) ? " · wakes the frame" : "");
  const button = slot.querySelector("[data-toggle]");
  if (button) {
    const command = playing ? "pause" : "resume";
    setAttr(button, "data-command", command);
    setAttr(button, "aria-label", `${COMMANDS[command].label}${wakes(command)}`);
    setAttr(button, "title", `${COMMANDS[command].label}${wakes(command)}`);
  }
  for (const each of slot.querySelectorAll("[data-command]:not([data-toggle])")) {
    const command = each.getAttribute("data-command") ?? "";
    if (!Object.hasOwn(COMMANDS, command)) continue;
    setAttr(each, "aria-label", `${COMMANDS[command].label}${wakes(command)}`);
    setAttr(each, "title", `${COMMANDS[command].label}${wakes(command)}`);
  }
  const waiting = Number(frame.pendingCommands) || 0;
  const note = cq(card, ".dv-note");
  note.className = `dv-note slot${card.cmdNote?.tone === "bad" ? " bad" : ""}`;
  setHtml(
    note,
    card.cmdNote
      ? `${icon(card.cmdNote.tone === "bad" ? "alert" : "check")}<span>${esc(card.cmdNote.text)}</span>`
      : waiting > 0
        ? `${icon("spinner")}<span>${plural(waiting, "command")} waiting for the frame</span>`
        : "",
  );
}

/** @param {Card} card "Remove frame", and the question it asks first */
function paintRemove(card) {
  const name = esc(card.frame.name);
  const slot = cq(card, ".fc-remove");
  setHtml(
    slot,
    card.confirm
      ? `<div class="fx-confirm" role="group" aria-label="Remove ${name}"><span>Remove <b>${esc(card.frame.displayName || card.frame.name)}</b>? ${card.frame.type === "openpaper" ? "Its connection stops working." : "It stops working until it is paired again."}</span><span class="fx-confirm-b"><button class="btn" type="button" data-act="confirm-no" data-name="${name}">Cancel</button><button class="btn danger" type="button" data-act="remove-yes" data-name="${name}">${icon("trash")}Remove frame</button></span></div>`
      : `<button class="link fx-remove" type="button" data-act="remove" data-name="${name}">${icon("trash")}Remove frame…</button>`,
  );
}

/**
 * How the last `set` went, for a frame that owns its settings.
 *
 * @param {any} frame @returns {[string, string]} HTML and tone
 */
function setStatus(frame) {
  const last = frame.lastSet;
  if (!last) return ["<span>Changes are sent to the frame as you make them.</span>", ""];
  const keys = esc(Object.keys(last.args ?? {}).map(labelOf).join(", "));
  if (last.status === "pending") return [`${icon("spinner")}<span>Sent · waiting for the frame to take it (${keys})</span>`, ""];
  if (last.status === "done") {
    const ignored = /** @type {string[]} */ (frame.ignored ?? []);
    return ignored.length
      ? [`${icon("alert")}<span>Sent · the frame did not take: ${esc(ignored.map(labelOf).join(", "))}</span>`, "warn"]
      : [`${icon("check")}<span>Sent · the frame took it ${agoHtml(last.at, "")} (${keys})</span>`, "ok"];
  }
  return [
    `${icon("alert")}<span>Not taken (${keys}): the frame was not reachable within 30 s and keeps its values. <button class="link" type="button" data-act="resend" data-name="${esc(frame.name)}">Send again</button></span>`,
    "warn",
  ];
}

/**
 * What the rows of a form say about their own change: nothing, "Saved" for
 * a while, or why it did not go through, with Retry when trying again can
 * help. A row whose value is on its way is marked `changed`.
 *
 * @param {Card} card
 */
function paintMarks(card) {
  const form = card.form;
  if (!form) return;
  for (const element of form.querySelectorAll(".fs-row[data-key]")) {
    const key = element.getAttribute("data-key") ?? "";
    const mark = card.saver.marks.get(key);
    const slot = /** @type {HTMLElement} */ (element.querySelector(".fs-mark"));
    setAttr(element, "data-mark", mark ? mark.state : null);
    keepFocus(slot, () =>
      setHtml(
        slot,
        !mark
          ? ""
          : mark.state === "saved"
            ? `${icon("check")}<span>${esc(mark.text)}</span>`
            : `${icon("alert")}<span>${esc(mark.text)}</span>${mark.retry ? `<button class="link" type="button" data-act="retry" data-name="${esc(card.frame.name)}" data-key="${esc(key)}">Retry</button>` : ""}`,
      ),
    );
  }
}

/** @param {Card} card the form's line: what happens to a change, and how the last one went */
function paintStatus(card) {
  const form = card.form;
  if (!form) return;
  const frame = card.frame;
  const byFrame = frame.settingsBy === "frame";
  const saver = card.saver;
  const failed = saver.failed();
  // A row whose value is on its way (it settles, or its save runs) is marked; one that failed says so itself.
  markChanged(form, saver.pending().filter((key) => !failed.includes(key)));
  paintMarks(card);
  let html = "";
  let tone = "";
  if (saver.busy) html = `${icon("spinner")}<span>${byFrame ? "Sending…" : "Saving…"}</span>`;
  else if (saver.note) [html, tone] = [`${icon("alert")}<span>${esc(saver.note)}</span>`, "bad"];
  else if (failed.length)
    [html, tone] = [`${icon("alert")}<span>Not ${byFrame ? "sent" : "saved"}: ${esc(failed.map(labelOf).join(", "))}</span>`, "bad"];
  else if (byFrame) [html, tone] = setStatus(frame);
  else {
    if (frame.type === "openpaper") {
      html = `${saver.fresh ? "Saved · " : ""}Changes apply on the frame's next fetch.`;
      tone = saver.fresh ? "ok" : "";
    }
    const at = typeof frame.settings?.sync_at === "string" ? ` (${esc(frame.settings.sync_at)})` : "";
    if (frame.type !== "openpaper") [html, tone] = saver.fresh
      ? [`${icon("check")}<span>Saved · the frame takes it at its next sync${at}</span>`, "ok"]
      : [`<span>Changes save as you make them. The frame takes them at its next sync${at}.</span>`, ""];
  }
  const slot = /** @type {HTMLElement} */ (form.querySelector(".fs-status"));
  slot.className = `fs-status${tone ? ` ${tone}` : ""}`;
  keepFocus(slot, () => setHtml(slot, html));
}

/** @param {Card} card @param {any} frame @param {number} now */
function updateCard(card, frame, now) {
  card.frame = frame;
  const title = frame.displayName || frame.name;
  const heading = cq(card, "h3");
  if (heading.textContent !== title) heading.textContent = title;
  const sub = `${frame.displayName && frame.displayName !== frame.name ? `${frame.name} · ` : ""}${frame.typeLabel ?? frame.type}`;
  const subSlot = cq(card, ".fc-sub");
  if (subSlot.textContent !== sub) subSlot.textContent = sub;
  setHtml(cq(card, ".fc-chips"), chipsHtml(frame, data.render?.frames?.[frame.name], now));
  const alert = cq(card, ".fc-alert");
  const wrongDisplay = frame.type === "openpaper" && frame.state?.display === "epd7";
  const skipped = frame.skippedPhotos??[];
  alert.hidden = !frame.state?.error && !wrongDisplay && skipped.length===0;
  setHtml(alert, wrongDisplay ? "This frame reports epd7. OpenPaper L needs epd13." : frame.state?.error ? `${icon("alert")}<span><b>The frame reports an error.</b> ${esc(frame.state.error)}</span>` : skipped.length ? `Skipped after 3 failed decodes: ${skipped.map(p=>esc(p.taken||p.guid)).join(", ")}. Retried when album sync changes them.` : "");
  paintDevice(card, now);
  const chosen = data.render?.frames?.[frame.name]?.next;
  setHtml(
    cq(card, ".dv-cap"),
    chosen && typeof chosen === "object"
      ? nextCaptionHtml(frame, chosen, Number(data.album?.photos) || 0)
      : captionHtml(frame, data.render?.frames?.[frame.name]?.showing, now),
  );
  paintCommands(card);
  setHtml(cq(card, ".fc-facts"), factsHtml(frame, data.render?.frames?.[frame.name]));
  if (frame.type === "openpaper") {
    setHtml(cq(card, ".op-mode-status"), openPaperModeHtml(frame, now));
    const active = frame.testMode?.until > now;
    const button = cq(card, '[data-act="op-mode"]');
    button.textContent = active ? "Normal operation" : "Test mode";
    setAttr(button, "aria-pressed", String(active));
  }
  paintRemove(card);
  const toggle = cq(card, ".fc-toggle");
  // In the Display Admin's pane (PIXD-138) a frame is always open: its settings are the pane's tabs.
  setAttr(card.el, "data-open", card.open || card.el.closest("[data-admin-frames]") ? "" : null);
  setAttr(toggle, "aria-expanded", String(card.open));
  setAttr(toggle, "aria-label", `Settings of ${title}`);
  // The form: never while a change of it is not through, not while the frame has yet to answer what was sent, and
  // not while a person types in one of its fields (that value goes when the field is left; PIXD-146).
  const waits = card.hold && frame.lastSet?.status === "pending";
  const typing = typedField(document.activeElement) && Boolean(card.form?.contains(/** @type {Node} */ (document.activeElement)));
  if (!card.form) buildForm(card);
  else if (sigOf(frame) !== card.sig && card.saver.pending().length === 0 && !card.saver.settling && !card.saver.busy && !waits && !typing) {
    card.hold = false;
    buildForm(card);
  }
  paintStatus(card);
}

function paintCards(/** @type {number} */ now) {
  const frames = data.clients ?? [];
  const list = q(".fx-list");
  for (const [name, card] of cards)
    if (!frames.some((/** @type {any} */ f) => f.name === name)) {
      card.el.remove();
      cards.delete(name);
    }
  frames.forEach((/** @type {any} */ frame, /** @type {number} */ i) => {
    let card = cards.get(frame.name);
    if (!card) {
      card = newCard(frame);
      cards.set(frame.name, card);
    }
    if (list.children[i] !== card.el) list.insertBefore(card.el, list.children[i] ?? null);
    updateCard(card, frame, now);
  });
  q(".fx-empty").hidden = frames.length > 0;
}

// --- the page ------------------------------------------------------------------

function render() {
  // Not while another page is open: the part waits detached and asks for nothing, no picture either; place() paints it when it is back.
  if (!root || !root.isConnected) return;
  const now = Date.now();
  const sub = q(".fx-h .sub");
  if (!data) {
    // No answer yet: one line beside the heading. The page's title says the same of pixdcon as a whole; a box here would say it a third time.
    setAttr(root, "data-phase", loadError ? "down" : "loading");
    setStatusLine(sub, loadError ? { text: `no answer from pixdcon (${loadError}) · asking again every few seconds`, cls: "bad", icon: "alert" } : { text: "Loading…" });
    return;
  }
  setAttr(root, "data-phase", "live");
  const album = data.album ?? {};
  if (loadError)
    setStatusLine(sub, { text: `pixdcon does not answer (${loadError}). Showing the answer of ${clock(lastAnswerAt)}.`, cls: "bad", icon: "alert" });
  else {
    const frames = (data.clients ?? []).length;
    const requests = (data.pairing ?? []).length;
    const parts = frames === 0 && !album.set ? ["none yet"] : [plural(frames, "frame"), album.set ? plural(Number(album.photos) || 0, "photo") : "no album"];
    if (album.syncing) parts.push("syncing");
    if (requests) parts.push(plural(requests, "pairing request"));
    setStatusLine(sub, { text: parts.join(" · ") });
  }
  // Nothing of the frames is set up: one quiet line. The album's card comes when it is asked for, or with the first frame.
  const unused = (data.clients ?? []).length === 0 && (data.pairing ?? []).length === 0 && !album.set && !album.syncing;
  // On the Photos page the album is the subject, also before anything is set up (PIXD-148).
  q(".fx-album").hidden = unused && !ui.albumOpen && !root.closest("[data-album-page]");
  q(".fx-empty-album").hidden = !unused || ui.albumOpen;
  paintMsg();
  paintPairing();
  paintAlbum(album, now);
  paintCards(now);
  tickText(now);
  // In the Display Admin the selected frame's card is the one on show: the slot names it. Marked here too, after the
  // cards are drawn, since the admin may have chosen it before the part was seated in its slot (Photos → Displays;
  // Codex on #84).
  const chosen = root.closest("[data-admin-frame]")?.getAttribute("data-admin-frame") ?? null;
  if (chosen !== null)
    for (const el of root.querySelectorAll(".fx-card")) setAttr(/** @type {HTMLElement} */ (el), "data-admin-on", el.getAttribute("data-frame") === chosen ? "" : null);
}

/** @param {number} now the texts that move with the clock */
function tickText(now) {
  if (!root) return;
  for (const element of root.querySelectorAll("[data-ago]")) {
    const text = ago(Number(element.getAttribute("data-ago")), now);
    if (element.textContent !== text) element.textContent = text;
  }
  for (const element of root.querySelectorAll("[data-op-countdown]")) {
    const text = openPaperCountdown(Number(element.getAttribute("data-op-countdown")), now);
    if (element.textContent !== text) element.textContent = text;
  }
  const elapsed = root.querySelector("[data-elapsed]");
  if (elapsed && ui.elapsed.at > 0) elapsed.textContent = duration(ui.elapsed.ms + Math.max(0, now - ui.elapsed.at));
  const eta = root.querySelector("[data-eta]");
  if (eta) eta.textContent = remainingText(ui.eta.ms === null ? null : Math.max(0, ui.eta.ms - (now - ui.eta.at)));
}

/**
 * The one timer: ages, notes that had their time, previews to retry, and the
 * next question when it is due. All of it only while the part is on the
 * page: detached (another page is open) the timer does nothing at all.
 */
function tick() {
  if (!root || !root.isConnected) return;
  const now = Date.now();
  tickText(now);
  if (ui.msg && now >= ui.msg.until) {
    ui.msg = null;
    paintMsg();
  }
  if (ui.wall && now >= ui.wall.until) {
    ui.wall = null;
    paintWall();
  }
  let stale = Boolean(ui.albumNote && now >= ui.albumNote.until);
  if (stale) ui.albumNote = null;
  for (const card of cards.values()) {
    if (card.saver.expire(now)) stale = true;
    if (card.cmdNote && now >= card.cmdNote.until) [card.cmdNote, stale] = [null, true];
    if (card.imgState === "failed" && now >= card.retryAt) stale = true;
  }
  for (const button of root.querySelectorAll("[data-until]"))
    if (now >= Number(button.getAttribute("data-until"))) {
      button.removeAttribute("data-until");
      button.removeAttribute("data-state");
    }
  if (stale && data) render();
  if (!document.hidden && asking === 0 && now - lastAskedAt >= pollEvery()) void refresh();
}

/**
 * Why a row's value cannot be sent as it stands: what the browser says about
 * its fields (a number out of its range, a time half typed), "" when it can.
 *
 * @param {HTMLFormElement} form @param {string} key
 * @returns {string}
 */
function problemOf(form, key) {
  const row = form.querySelector(`.fs-row[data-key="${CSS.escape(key)}"]`);
  for (const input of row?.querySelectorAll("input") ?? [])
    if (!input.disabled && !input.closest("[hidden]") && !input.checkValidity()) return input.validationMessage || "Not a valid value";
  return "";
}

/** @param {HTMLElement} button @param {string} name */
async function sendCommand(button, name) {
  const card = cards.get(name);
  const command = button.dataset.command ?? "";
  if (!card || button.dataset.state === "busy") return;
  button.removeAttribute("data-until");
  button.dataset.state = "busy";
  try {
    await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/commands`, { name: command });
    button.dataset.state = "sent";
    const sent = Object.hasOwn(COMMANDS, command) ? COMMANDS[command].sent : command;
    card.cmdNote = { text: `${sent} sent. It reaches the frame within seconds.`, tone: "ok", until: Date.now() + 4000 };
  } catch (error) {
    button.removeAttribute("data-state");
    card.cmdNote = { text: `Not sent: ${reason(error)}`, tone: "bad", until: Date.now() + 10_000 };
  }
  if (button.dataset.state) button.dataset.until = String(Date.now() + 1500);
  await refresh();
}

/**
 * Step the photo an e-paper frame shows next (Previous / Next, or the halves
 * of its picture), or go back to its own order. The server keeps the choice
 * and hands it with the frame's next sync; the device shows the chosen
 * photo at once, from the answer.
 * @param {HTMLElement} button @param {string} name
 */
async function pickNext(button, name) {
  const card = cards.get(name);
  if (!card || card.picking) return;
  card.picking = true;
  button.dataset.state = "busy";
  const step = button.dataset.step ?? "";
  try {
    const answer = await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/next`, step === "clear" ? { photo: null } : { step: Number(step) });
    const entry = data?.render?.frames?.[name];
    if (entry) entry.next = answer.next ?? null;
    card.cmdNote = null;
  } catch (error) {
    card.cmdNote = { text: `Not chosen: ${reason(error)}`, tone: "bad", until: Date.now() + 10_000 };
  }
  button.removeAttribute("data-state");
  card.picking = false;
  if (data) updateCard(card, card.frame, Date.now());
  await refresh();
}

/**
 * The answers to pairing requests (pairing.js): one POST per request at a
 * time, whoever asks for it and however often.
 */
const answers = createPairingAnswers({
  send: (what, name, code) =>
    what === "accept"
      ? call("POST", `/api/v2/frames/pairing/${encodeURIComponent(name)}/accept`, { code })
      : call("POST", `/api/v2/frames/pairing/${encodeURIComponent(name)}/reject`),
  said: (what, name, answer) => wallDone(what === "accept" ? `${name} is paired.` : `The request of ${name} was rejected.`, answer),
  failedText: (what, error) => `Not ${what}ed: ${reason(error)}`,
  paint: () => {
    if (data) paintPairing();
  },
  after: refresh,
});

/**
 * Show a left-out photo again, in the scope it was left out in. While it
 * runs its button says so and takes no click; the outcome is the album's line.
 *
 * @param {HTMLElement} button
 */
async function showAgain(button) {
  const guid = button.dataset.guid ?? "";
  const frame = button.dataset.frame ?? "";
  const key = `${guid}|${frame}`;
  if (!guid || ui.showing.has(key)) return;
  ui.showing.add(key);
  render();
  try {
    await call("POST", "/api/v2/frames/hidden/show", frame ? { photo: guid, scope: "frame", frame } : { photo: guid, scope: "all" });
    albumSay("Shown again: the photo comes back into the frames' order with their next list.", "ok");
  } catch (error) {
    albumSay(`Not shown again: ${reason(error)}`, "bad");
  } finally {
    ui.showing.delete(key);
    await refresh();
  }
}

async function syncAlbum() {
  ui.albumBusy = "sync";
  ui.albumNote = null;
  try {
    // The answer comes when the sync is through; the progress is in the overview meanwhile.
    const running = call("POST", "/api/v2/frames/album/sync", undefined, SYNC_TIMEOUT_MS);
    void refresh();
    const result = await running;
    if (result.ok) albumSay(`Synced: ${plural(Number(result.photos) || 0, "photo")}, ${Number(result.added) || 0} new, ${Number(result.removed) || 0} removed.`, "ok");
    else albumSay(`The sync failed: ${result.error ?? "no reason given"}`, "bad");
  } catch (error) {
    const note = syncNote(error);
    albumSay(note.text, note.tone);
  }
  ui.albumBusy = "";
  await refresh();
}

/** @param {string|null} url the link to set, null to remove it */
async function setAlbum(url) {
  ui.albumBusy = url ? "save" : "clear";
  ui.albumNote = null;
  try {
    const source = /** @type {HTMLSelectElement} */ (q("#fx-album-source")).value;
    await call("PUT", "/api/v2/frames/album", url ? { url, source } : { url });
    const input = /** @type {HTMLInputElement} */ (q("#fx-album-url"));
    input.value = "";
    ui.linkOpen = false;
    ui.albumConfirm = false;
    albumSay(url ? "Album link saved. The first sync is running." : "Album link removed. The frames keep the pictures they have.", "ok");
  } catch (error) {
    albumSay(`${url ? "Not saved" : "Not removed"}: ${reason(error)}`, "bad");
  }
  ui.albumBusy = "";
  await refresh();
}

/** @param {string} name */
async function removeFrame(name) {
  try {
    wallDone(`${name} was removed.`, await call("DELETE", `/api/v2/frames/clients/${encodeURIComponent(name)}`));
  } catch (error) {
    sayWall(`${name} was not removed: ${reason(error)}`, "bad");
    const card = cards.get(name);
    if (card) card.confirm = false;
  }
  await refresh();
}

/** Close whatever asks a question or waits for a link. @returns {boolean} true when something was open */
function closeOpen() {
  if (!data) return false;
  if (ui.albumConfirm) {
    ui.albumConfirm = false;
    render();
    q('[data-act="album-clear"]').focus();
    return true;
  }
  for (const card of cards.values())
    if (card.confirm) {
      card.confirm = false;
      paintRemove(card);
      cq(card, '[data-act="remove"]').focus();
      return true;
    }
  if (ui.linkOpen && data.album?.set) {
    ui.linkOpen = false;
    render();
    q('[data-act="album-edit"]').focus();
    return true;
  }
  return false;
}

/** @param {string} act @param {Card} card */
async function openPaperAction(act, card) {
  if (card.picking) return;
  card.picking = true;
  for (const button of card.el.querySelectorAll(".op-actions button")) button.disabled = true;
  const name = card.frame.name;
  try {
    if (act === "op-mode") {
      const result = await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/test-mode`, {
        enabled: !(card.frame.testMode?.until > Date.now()),
      });
      if (result.warning) say(result.warning, "bad");
      await refresh();
    } else if (act === "op-choose") {
      const photos = await call("GET", `/api/v2/frames/clients/${encodeURIComponent(name)}/photos`);
      setHtml(cq(card, ".op-picker-slot"), photoPickerHtml(photos.photos, name));
    } else if (act === "op-card") { await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/test-card`); await refresh(); }
    else if (act === "op-comparison") { await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/comparison-card`); await refresh(); }
    else if (act === "op-password") await renewOpenPaperPassword(cq(card, ".op-credentials"),name,window.location.origin,window.confirm.bind(window));
  } catch (error) { say(reason(error), "bad"); }
  finally {
    card.picking = false;
    for (const button of card.el.querySelectorAll(".op-actions button")) button.disabled = false;
  }
}

/** @param {Event} event */
async function onClick(event) {
  const button = event.target instanceof Element ? event.target.closest("[data-act]") : null;
  if (!button && event.target instanceof Element) {
    // The picture of a closed card opens it, as its Settings button does (the button is the keyboard's way).
    const closed = event.target.closest(".fx-card:not([data-open]) .dv");
    const card = closed ? cards.get(closed.closest("[data-frame]")?.getAttribute("data-frame") ?? "") : undefined;
    if (card && data) {
      card.open = true;
      updateCard(card, card.frame, Date.now());
    }
    return;
  }
  if (!(button instanceof HTMLElement) || !data || button.getAttribute("aria-disabled") === "true") return;
  const act = button.dataset.act;
  const name = button.dataset.name ?? "";
  const card = cards.get(name);
  if (act === "pair-accept") await answers.answer("accept", name, button.dataset.code ?? "");
  else if (act === "pair-reject") await answers.answer("reject", name, "");
  else if (act === "cmd") await sendCommand(button, name);
  else if (act === "crops" && card) await inspectCrops(card.el, card.frame, refresh);
  else if (act === "pick") await pickNext(button, name);
  else if (act === "album-sync") await syncAlbum();
  else if (act === "show-again") await showAgain(button);
  else if (act === "album-clear-yes") await setAlbum(null);
  else if (act === "album-toggle") {
    ui.albumOpen = button.getAttribute("aria-expanded") !== "true";
    if (!ui.albumOpen) [ui.linkOpen, ui.albumConfirm] = [false, false];
    render();
  } else if (act === "album-edit") {
    ui.linkOpen = true;
    render();
    const input = /** @type {HTMLInputElement} */ (q("#fx-album-url"));
    if (!input.value && typeof data.album?.url === "string") {
      input.value = data.album.url;
      /** @type {HTMLSelectElement} */ (q("#fx-album-source")).value = data.album.source ?? "sharedstreams";
    }
    input.focus();
  } else if (act === "album-clear") {
    ui.albumConfirm = true;
    render();
    q('.fa-confirm [data-act="confirm-no"]').focus();
  } else if (act === "album-cancel" || act === "confirm-no") closeOpen();
  else if (!card) return;
  else if (act?.startsWith("op-")) await openPaperAction(act, card);
  else if (act === "remove") {
    card.confirm = true;
    paintRemove(card);
    cq(card, '[data-act="confirm-no"]').focus();
  } else if (act === "remove-yes") await removeFrame(name);
  else if (act === "toggle") {
    card.open = !card.open;
    updateCard(card, card.frame, Date.now());
  } else if (act === "retry") await card.saver.retry(button.dataset.key ?? "");
  else if (act === "resend" && card.frame.lastSet?.args) await card.saver.resend({ settings: card.frame.lastSet.args });
}

/** @param {Event} event */
async function onSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (form.classList.contains("op-picker")) {
    try {
      await call("POST", `/api/v2/frames/clients/${encodeURIComponent(form.dataset.name ?? "")}/next`, { photo: new FormData(form).get("photo") });
      form.remove(); await refresh();
    } catch (error) { say(reason(error), "bad"); }
    return;
  }
  if (form.classList.contains("fa-link")) {
    const url = /** @type {HTMLInputElement} */ (q("#fx-album-url")).value.trim();
    if (url && !ui.albumBusy) await setAlbum(url);
    return;
  }
  // Enter in a settings form: what was typed goes now (a browser may submit before it fires change).
  const card = cards.get(form.dataset.name ?? "");
  if (!card || form !== card.form) return;
  const active = document.activeElement;
  if (typedField(active) && active instanceof HTMLElement && form.contains(active)) {
    const row = active.closest(".fs-row");
    card.saver.edited(row instanceof HTMLElement ? (row.dataset.key ?? "") : "", false);
  }
  await card.saver.flushNow();
}

/** Suggest the source on paste or typing. The server validates both fields on save.
 * @param {string} text */
function albumSourceForLink(text) {
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.username || url.password) return null;
  if (url.origin === "https://photos.icloud.com" && /^\/shared\/album\/[A-Za-z0-9_-]+\/?$/.test(url.pathname))
    return "photos-shared-album";
  if (/^https?:$/.test(url.protocol) && /^(www\.)?icloud\.com$/.test(url.hostname) && url.pathname.startsWith("/sharedalbum") && url.hash)
    return "sharedstreams";
  return null;
}

/** @param {Event} event */
function onInput(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target instanceof HTMLInputElement && target.id === "fx-album-url") {
    const source = albumSourceForLink(target.value);
    if (source) /** @type {HTMLSelectElement} */ (q("#fx-album-source")).value = source;
    return;
  }
  const form = target.closest("form.fs");
  const card = form instanceof HTMLElement ? cards.get(form.dataset.name ?? "") : undefined;
  if (!card) return;
  const row = target.closest(".fs-row");
  if (row instanceof HTMLElement) syncRow(row);
  // What is typed is a draft: it goes when the field is left or Enter is pressed (onFocusOut, onKeydown) or the page
  // changes (place), never while typing, not even with another row's save (PIXD-146).
  if (typedField(target)) {
    card.saver.draft(row instanceof HTMLElement ? (row.dataset.key ?? "") : "");
    return;
  }
  // A choice goes at once; what is slid waits until it rests (saver.js).
  const slid = target instanceof HTMLInputElement && target.type === "range";
  card.saver.edited(row instanceof HTMLElement ? (row.dataset.key ?? "") : "", slid);
}

/** @param {EventTarget|null} target @returns {boolean} a field a person types into (its value goes on change) */
function typedField(target) {
  // The settings form has no textarea; typed values are inputs.
  return target instanceof HTMLInputElement && TYPED.has(target.type);
}
/** Input types whose value is typed. */
const TYPED = new Set(["text", "number", "time", "search", "url", "email", "tel"]);

/**
 * What is typed goes at exactly three moments (PIXD-146): the field is left (here), Enter is pressed in it (onKeydown),
 * or the page changes (place). Browsers' change and submit events decide nothing: Chromium fires change for each
 * segment of a time field, and a form with several fields and no submit button is never submitted by Enter (Codex
 * rounds 3–4 on #83).
 * @param {Event} event
 */
function onFocusOut(event) {
  const target = event.target;
  if (!typedField(target) || !(target instanceof HTMLElement)) return;
  commitField(target);
}

/** @param {HTMLElement} target a typed field of a settings form: its row's draft is committed and sent */
function commitField(target) {
  const form = target.closest("form.fs");
  const card = form instanceof HTMLElement ? cards.get(form.dataset.name ?? "") : undefined;
  if (!card) return;
  const row = target.closest(".fs-row");
  card.saver.commit(row instanceof HTMLElement ? (row.dataset.key ?? "") : "");
}

/** @param {Event} event */
function onKeydown(event) {
  const keyboard = /** @type {KeyboardEvent} */ (event);
  const key = keyboard.key;
  // Enter that confirms an input method's composition (Japanese, Chinese…) is part of typing (Codex round 5 on #83).
  const composing = keyboard.isComposing || keyboard.keyCode === 229;
  if (key === "Escape" && closeOpen()) event.preventDefault();
  // Enter in a typed field of a settings form: what was typed goes now.
  else if (key === "Enter" && !composing && typedField(event.target) && event.target instanceof HTMLElement && event.target.closest("form.fs")) {
    event.preventDefault();
    commitField(event.target);
  }
}

/** @param {Event} event a picture of the page arrived (load) or could not be had (error) */
function onPicture(event) {
  const img = event.target;
  if (!(img instanceof HTMLImageElement)) return;
  const failed = event.type === "error";
  if (img.classList.contains("dv-img")) {
    const card = cards.get(img.closest("[data-frame]")?.getAttribute("data-frame") ?? "");
    if (!card || !img.hasAttribute("src")) return;
    card.imgState = failed ? "failed" : "ready";
    card.imgShown = !failed;
    img.hidden = failed;
    if (failed) {
      card.imgFails++;
      card.retryAt = Date.now() + Math.min(60_000, 4000 * 2 ** (card.imgFails - 1));
    }
    if (data && root?.isConnected) paintDevice(card, Date.now());
  } else if (img.parentElement?.classList.contains("mz")) img.parentElement.setAttribute(failed ? "data-failed" : "data-loaded", "");
  else if (failed) img.hidden = true;
}

/** @param {HTMLElement} target */
function mount(target) {
  root = target;
  root.className = "p-frames";
  root.setAttribute("data-phase", "loading");
  root.innerHTML = `
  <div class="fx-h"><h2 id="fx-h">Photo frames</h2><span class="sub" role="status">Loading…</span></div>
  <p class="fx-msg slot" role="status" aria-live="polite"></p>
  <div class="fx-load" aria-hidden="true"><div class="sk sk-card"></div></div>
  <div class="fx-live">
    <div class="fx-list"></div>
    <div class="fx-empty" hidden>
      <div class="fx-empty-art" aria-hidden="true"><span></span></div>
      <div>
        <h3>No photo frame is paired yet</h3>
        <p>Start a frame. It shows a six-digit code and its request appears here; compare the two codes and accept.</p>
      </div>
      <button class="btn fx-empty-album" type="button" data-act="album-toggle" hidden>${icon("photo")}Set up the photo album</button>
    </div>
    <section class="fx-album" aria-labelledby="fx-h-album" data-state="none">
      <button class="btn fa-toggle" type="button" data-act="album-toggle" aria-expanded="false" aria-controls="fx-album-main" aria-label="Details of the photo album" hidden><span>Details</span>${icon("down", "")}</button>
      <div class="fa-main" id="fx-album-main">
        <div class="fa-top"><h3 id="fx-h-album">Photo album</h3><span class="fa-pill"></span><span class="fa-kind">iCloud shared album · checked every 15 minutes</span></div>
        <p class="fa-figure" hidden></p>
        <div class="fa-progress" hidden>
          <div class="fa-bar ind" role="progressbar" aria-label="Album sync" aria-valuemin="0" aria-valuemax="100"><span class="fa-fill"></span></div>
          <div class="fa-phase"><span class="fa-phase-t"></span><span class="fa-pct num"></span></div>
          <ol class="fa-steps" aria-label="Steps of the sync"></ol>
          <dl class="fa-stats"></dl>
        </div>
        <p class="fa-error" role="alert" hidden></p>
        <div class="fa-intro" hidden>
          <h4>No album yet</h4>
          <p>Share an album in Photos as a public website and paste its link here. pixdcon downloads the photos and hands them to the frames.</p>
        </div>
        <dl class="fa-facts facts" hidden></dl>
        <div class="fa-acts" hidden>
          <button class="btn" type="button" data-act="album-sync"></button>
          <button class="btn" type="button" data-act="album-edit">${icon("link")}Change link</button>
          <button class="btn" type="button" data-act="album-clear">${icon("trash")}Remove link</button>
        </div>
        <div class="fa-hidden" hidden>
          <h4 class="fa-hidden-h">Left out of the frames <span class="fa-hidden-n num"></span></h4>
          <p class="fa-hidden-p">Hidden on a frame, on that frame only or on all of them. Shown again, a photo comes back into the frames' order with their next list.</p>
          <ul class="fa-hidden-list" aria-label="Photos left out of the frames"></ul>
        </div>
        <div class="fa-confirm fx-confirm" role="group" aria-label="Remove the album link" hidden>
          <span>Remove the album link? The frames keep the pictures they have.</span>
          <span class="fx-confirm-b"><button class="btn" type="button" data-act="confirm-no">Cancel</button><button class="btn danger" type="button" data-act="album-clear-yes">${icon("trash")}Remove link</button></span>
        </div>
        <form class="fa-link" hidden>
          <label class="fa-source" for="fx-album-source">Source
            <select class="input" id="fx-album-source">
              <option value="sharedstreams">iCloud (legacy)</option>
              <option value="photos-shared-album">iCloud (2026ff)</option>
            </select>
          </label>
          <label class="fa-link-l" for="fx-album-url">Album link</label>
          <div class="fa-link-row">
            <span class="fa-link-in"><input class="input mono" id="fx-album-url" type="url" required autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" placeholder="Paste a public iCloud album link" aria-describedby="fx-album-hint"></span>
            <button class="btn primary" type="submit">${icon("check")}Save link</button>
            <button class="btn" type="button" data-act="album-cancel">Cancel</button>
          </div>
          <p class="fa-hint" id="fx-album-hint">Pasting a link selects its source. Use www.icloud.com/sharedalbum for legacy or photos.icloud.com/shared/album for 2026ff.</p>
        </form>
        <p class="fa-note slot" role="status" aria-live="polite"></p>
        <p class="vh fa-live" aria-live="polite"></p>
      </div>
      <div class="fa-side">
        <div class="fa-side-h"><h4>Newest photos</h4><span class="fa-side-n"></span></div>
        <ul class="fa-mosaic" aria-label="Newest photos of the album"></ul>
      </div>
    </section>
  </div>`;
  root.addEventListener("click", onClick);
  root.addEventListener("submit", onSubmit);
  root.addEventListener("input", onInput);
  root.addEventListener("focusout", onFocusOut);
  root.addEventListener("keydown", onKeydown);
  root.addEventListener("load", onPicture, true);
  root.addEventListener("error", onPicture, true);
  // Pairing requests: their own block with the part's look (.p-frames). place() seats it, with the one listener its clicks get (pairing.js).
  pairing = document.createElement("section");
  pairing.className = "p-frames fx-pairing";
  pairing.setAttribute("aria-label", "Pairing requests");
  pairing.hidden = true;
  // A live region that stays: its text changes, the element does not (PIXD-168).
  pairingNote = fromHtml(`<p class="fx-msg fx-wall slot" role="status" aria-live="polite" hidden></p>`);
  // The requests as the block's own grid items (display: contents).
  pairingList = fromHtml(`<div class="fx-requests" style="display:contents"></div>`);
  pairing.append(pairingNote, pairingList);
  setInterval(tick, TICK_MS);
  void refresh();
}

/**
 * Put the part into the slot the Devices page leaves for it, and the
 * pairing requests into the slot above the displays, when that page is open. The router mounts its page first (its listener is the older one),
 * so the slot is there when this runs. Coming back to the page asks at once.
 */
function place() {
  // The page changed: what was being typed is committed now; the field may be gone without a change event (PIXD-146).
  for (const card of cards.values()) void card.saver.commitDrafts();
  const slot = document.querySelector("[data-wall-frames]");
  if (!root || !pairing || !slot) return;
  // Already in its slot: the Display Admin may have switched it between frames and tabs (attributes on the slot,
  // PIXD-139): painted for that now, not at the next answer.
  if (root.parentElement === slot) {
    render();
    return;
  }
  // The requests go into their own slot above the displays. A Devices page without that slot (an older copy of it, still open across an update) keeps them at the head of the part: never lost, and never heard twice.
  seatPairing(pairing, root, document.querySelector("[data-wall-pairing]"), onClick);
  slot.append(root);
  // What was answered while it was away is painted now; then a fresh answer when the last is old.
  render();
  if (asking === 0 && Date.now() - lastAskedAt >= POLL_BUSY_MS) void refresh();
}

const part = document.createElement("section");
part.setAttribute("aria-labelledby", "fx-h");
mount(part);
place();
window.addEventListener("hashchange", place);
