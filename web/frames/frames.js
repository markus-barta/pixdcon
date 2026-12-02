/* global document, CSS, Element, HTMLElement, HTMLFormElement, HTMLImageElement */
/**
 * Page /frames.html (PIXD-136). Photo frames that fetch from pixdcon: the
 * iCloud album they show and how its sync runs, pairing requests to accept,
 * and per frame its state, what it shows, its settings and its commands.
 *
 * A page of its own beside the device app (web/js), which it does not load:
 * the frames live outside the device store and its ordering model. It shares
 * app.css and the pure helpers dom.js and format.js; its own pieces are
 * parts.js (what things read like), settings.js (the form of a frame) and
 * frames.css. Every call to pixdcon is made here, through `call`.
 *
 * How it stays calm:
 *  - one timer, every second: it ticks the ages, clears notes that had their
 *    time, retries a preview that was not ready, and asks GET /api/v2/frames
 *    when that is due (every 5 s; every 2 s while the album syncs or a frame
 *    has yet to take a command; not while the tab is hidden). Only the answer
 *    to the newest question is shown.
 *  - the page is built once. A poll writes a slot only when what it shows
 *    changed, and controls are changed in place, so focus, hover and the
 *    progress bar's motion survive.
 *  - a settings form with unsaved edits is never rebuilt; the rest of its
 *    card (status, picture) stays live.
 *  - listeners are delegated from the page's root: click, submit, input,
 *    keydown, and load and error of its pictures (captured: they do not
 *    bubble). A picture that cannot be loaded gives way to a drawn state.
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

import { dot, fromHtml, icon, setAttr, setHtml, setStatusLine } from "../js/dom.js";
import { ago, clock, duration, esc, grouped } from "../js/format.js";
import {
  GUID,
  PHASES,
  agoHtml,
  captionHtml,
  chipsHtml,
  deviceEmptyHtml,
  factsHtml,
  pairingHtml,
  plural,
  remainingMs,
  remainingText,
  statsHtml,
  stepsHtml,
  taken,
} from "./parts.js";
import { NAME_KEY, changedKeys, formHtml, labelOf, markChanged, readForm, syncRow } from "./settings.js";

const TICK_MS = 1000;
const POLL_MS = 5000;
const POLL_BUSY_MS = 2000;
/** A question to pixdcon that is not answered by then has failed. */
const GET_TIMEOUT_MS = 15_000;
/** A change (save, command, pairing, link) answers at once; an album sync runs as long as the download. */
const CHANGE_TIMEOUT_MS = 20_000;
const SYNC_TIMEOUT_MS = 15 * 60_000;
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
 * @property {Record<string, unknown>} baseline the form's values when it was built or saved
 * @property {string[]} changed keys with unsaved edits
 * @property {boolean} busy a save is on its way
 * @property {boolean} hold keep the sent values on screen until the frame answered the set
 * @property {Note|null} note outcome of the last save
 * @property {Note|null} cmdNote outcome of the last command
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
  /** @type {Note|null} */ albumNote: null,
  linkOpen: false,
  albumConfirm: false,
  /** @type {""|"save"|"clear"|"sync"} */ albumBusy: "",
  /** @type {Map<string, {busy?: string, error?: string}>} */ pair: new Map(),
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
});

/**
 * Every call has a deadline, also while its body is read; a body that is
 * not JSON is an error for a good answer (never an empty overview).
 * @param {string} method @param {string} path @param {unknown} [body] @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
async function call(method, path, body, timeoutMs) {
  const get = method === "GET";
  const response = await fetch(path, {
    method,
    headers: get ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
    cache: "no-store",
    body: get ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs ?? (get ? GET_TIMEOUT_MS : CHANGE_TIMEOUT_MS)),
  });
  const text = await response.text();
  /** @type {any} */
  let answer = {};
  try {
    answer = text ? JSON.parse(text) : {};
  } catch {
    if (response.ok) throw new Error("pixdcon's answer was not readable");
  }
  if (!response.ok) throw new Error(answer.error ?? `pixdcon answered ${response.status}`);
  return answer;
}

/** @param {unknown} error */
function reason(error) {
  if (error instanceof Error) return error.name === "TimeoutError" ? "pixdcon did not answer in time" : error.message;
  return String(error);
}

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

function paintMsg() {
  const slot = q(".fx-msg");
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
      : `<b class="num">${grouped(photos)}</b><span>${photos === 1 ? "photo" : "photos"}</span>`,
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
      const shown = album.url.replace(/^https:\/\/www\.icloud\.com\/sharedalbum\//, "icloud.com/sharedalbum/");
      facts.push(["Album link", `<a class="fa-url" href="${esc(album.url)}" target="_blank" rel="noopener noreferrer">${esc(shown)}</a>`]);
    }
    const listed = Number(progress?.albumPhotos) || 0;
    if (progress && total > 0)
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
  // An answer without `recent` (or an album that lists none) has nothing to show beside its count.
  side.hidden = recent.length === 0 && photos > 0;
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
      tile = fromHtml(
        `<li class="mz" data-guid="${photo.guid}"><img alt="${date ? `Photo taken ${esc(date)}` : "Photo"}" loading="lazy" decoding="async" src="/api/v2/frames/photos/${encodeURIComponent(photo.guid)}.jpg">${date ? `<span class="mz-d">${esc(date)}</span>` : ""}</li>`,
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
  q(".fa-side-n").textContent = recent.length ? "newest first, by the date taken" : album.syncing ? "they appear here as they arrive" : album.set ? "" : "the album's photos appear here";
}

// --- pairing -------------------------------------------------------------------

function paintPairing() {
  const requests = data.pairing ?? [];
  const section = q(".fx-pairing");
  for (const name of [...ui.pair.keys()]) if (!requests.some((/** @type {any} */ r) => r.name === name)) ui.pair.delete(name);
  keepFocus(section, () =>
    setHtml(section, requests.map((/** @type {any} */ r) => pairingHtml(r, data.types ?? {}, ui.pair.get(r.name))).join("")),
  );
  section.hidden = requests.length === 0;
}

// --- frames --------------------------------------------------------------------

/** @param {any} frame @param {string} uid @returns {string} the card's skeleton; its slots are filled by updateCard */
function cardHtml(frame, uid) {
  const images = frame.capabilities.includes("images");
  return `<article class="fx-card" data-frame="${esc(frame.name)}" aria-labelledby="${uid}-h">
    <header class="fc-head">
      <div class="fc-title"><span class="fc-ico">${icon(images ? "frame" : "tablet", "")}</span><div><h2 id="${uid}-h"></h2><p class="fc-sub"></p></div></div>
      <div class="fc-chips" role="group" aria-label="Status"></div>
    </header>
    <p class="fc-alert" role="alert" hidden></p>
    <div class="fc-body">
      <div class="fc-device">
        <div class="dv" data-kind="${images ? "paper" : "pad"}" data-rot="0" data-state="empty">
          <div class="dv-body"><div class="dv-screen"><img class="dv-img" alt="" decoding="async" hidden></div></div>
          <div class="dv-empty"></div>
        </div>
        <p class="dv-cap"></p>
        <div class="dv-cmds" role="group" aria-label="Slideshow" hidden></div>
        <p class="dv-note slot" role="status" aria-live="polite"></p>
        <dl class="fc-facts"></dl>
        <div class="fc-remove"></div>
      </div>
      <div class="fc-settings"></div>
    </div>
  </article>`;
}

/** @param {any} frame @returns {Card} */
function newCard(frame) {
  const uid = `fx${nextUid++}`;
  return {
    uid,
    el: fromHtml(cardHtml(frame, uid)),
    frame,
    form: null,
    sig: "",
    baseline: {},
    changed: [],
    busy: false,
    hold: false,
    note: null,
    cmdNote: null,
    cmdSig: "",
    confirm: false,
    imgKey: "",
    imgState: "empty",
    imgShown: false,
    imgFails: 0,
    retryAt: 0,
  };
}

/** @param {any} frame @returns {string} what a frame's form is built from */
function sigOf(frame) {
  return JSON.stringify([frame.schema, frame.settings, frame.ignored, frame.displayName, frame.settingsBy, frame.settingsRev, frame.lastSet?.id ?? "", frame.lastSet?.status ?? "", data?.zone]);
}

/** @param {Card} card build the form anew from the frame as last answered */
function buildForm(card) {
  const host = cq(card, ".fc-settings");
  keepFocus(host, () => {
    host.innerHTML = formHtml(card.frame, card.uid, typeof data?.zone === "string" ? data.zone : undefined);
  });
  card.form = /** @type {HTMLFormElement} */ (host.querySelector("form"));
  card.baseline = readForm(card.form);
  card.changed = [];
  card.sig = sigOf(card.frame);
}

/** @param {any} frame @returns {{key: string, src: string}|null} the picture the device shows, when there is one to ask for */
function pictureOf(frame) {
  if (frame.capabilities.includes("images")) {
    if (!data.album?.set || !(Number(data.album.photos) > 0)) return null;
    // What the server says the frame is at; an answer without it has only what the frame last reported.
    const showing = data.render?.frames?.[frame.name]?.showing;
    const key = typeof showing?.id === "string" ? showing.id : `${Number(frame.settingsRev) || 0}-${String(frame.state?.photo?.id ?? "")}`;
    return { key, src: `/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?r=${encodeURIComponent(key)}` };
  }
  const id = frame.state?.photo?.id;
  return typeof id === "string" && GUID.test(id) ? { key: id, src: `/api/v2/frames/photos/${encodeURIComponent(id)}.jpg?r=1` } : null;
}

/** @param {Card} card @param {number} now */
function paintDevice(card, now) {
  const frame = card.frame;
  const device = cq(card, ".dv");
  const img = /** @type {HTMLImageElement} */ (cq(card, ".dv-img"));
  if (frame.capabilities.includes("images")) setAttr(device, "data-rot", String(Number(frame.settings?.orientation) || 0));
  else setAttr(device, "data-fit", frame.settings?.fit === "fit" ? "fit" : "fill");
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
  const sig = `${commands.join(",")}|${toggle}`;
  if (sig !== card.cmdSig) {
    card.cmdSig = sig;
    const order = ["prev", ...(toggle ? ["toggle"] : ["pause", "resume"]), "next"];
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
  slot.hidden = commands.length === 0;
  const button = slot.querySelector("[data-toggle]");
  if (button) {
    const command = playing ? "pause" : "resume";
    setAttr(button, "data-command", command);
    setAttr(button, "aria-label", COMMANDS[command].label);
    setAttr(button, "title", COMMANDS[command].label);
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
      ? `<div class="fx-confirm" role="group" aria-label="Remove ${name}"><span>Remove <b>${esc(card.frame.displayName || card.frame.name)}</b>? It stops working until it is paired again.</span><span class="fx-confirm-b"><button class="btn" type="button" data-act="confirm-no" data-name="${name}">Cancel</button><button class="btn danger" type="button" data-act="remove-yes" data-name="${name}">${icon("trash")}Remove frame</button></span></div>`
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
  if (!last) return ["The values are what the frame reports.", ""];
  const keys = esc(Object.keys(last.args ?? {}).map(labelOf).join(", "));
  if (last.status === "pending") return [`${icon("spinner")}<span>Sent to the frame, waiting for it to take: ${keys}</span>`, ""];
  if (last.status === "done") {
    const ignored = /** @type {string[]} */ (frame.ignored ?? []);
    return ignored.length
      ? [`${icon("alert")}<span>The frame took the change, except ${esc(ignored.map(labelOf).join(", "))}.</span>`, "warn"]
      : [`${icon("check")}<span>The frame took the change (${keys}) ${agoHtml(last.at, "")}.</span>`, "ok"];
  }
  return [
    `${icon("alert")}<span>Did not arrive (${keys}): the frame was not reachable within 30 s and keeps its values. <button class="link" type="button" data-act="resend" data-name="${esc(frame.name)}">Send again</button></span>`,
    "warn",
  ];
}

/** @param {Card} card the line beside Save, and whether Save and Revert have something to do */
function paintStatus(card) {
  const form = card.form;
  if (!form) return;
  const frame = card.frame;
  const byFrame = frame.settingsBy === "frame";
  const dirty = card.changed.length > 0;
  let html = "";
  let tone = "";
  if (card.busy) html = `${icon("spinner")}<span>${byFrame ? "Sending…" : "Saving…"}</span>`;
  else if (card.note?.tone === "bad") [html, tone] = [`${icon("alert")}<span>${esc(card.note.text)}</span>`, "bad"];
  else if (dirty)
    [html, tone] = [`<span>${plural(card.changed.length, "change")} not ${byFrame ? "sent" : "saved"}: ${esc(card.changed.map(labelOf).join(", "))}</span>`, "chg"];
  else if (card.note) [html, tone] = [`${icon("check")}<span>${esc(card.note.text)}</span>`, "ok"];
  else if (byFrame) [html, tone] = setStatus(frame);
  else {
    const at = typeof frame.settings?.sync_at === "string" ? `, daily at ${esc(frame.settings.sync_at)}` : "";
    html = `<span>The frame takes changes at its next sync${at}.</span>`;
  }
  const slot = /** @type {HTMLElement} */ (form.querySelector(".fs-status"));
  slot.className = `fs-status${tone ? ` ${tone}` : ""}`;
  keepFocus(slot, () => setHtml(slot, html));
  const idle = !dirty || card.busy ? "true" : null;
  setAttr(form.querySelector("[type=submit]"), "aria-disabled", idle);
  setAttr(form.querySelector('[data-act="revert"]'), "aria-disabled", idle);
}

/** @param {Card} card @param {any} frame @param {number} now */
function updateCard(card, frame, now) {
  card.frame = frame;
  const title = frame.displayName || frame.name;
  const heading = cq(card, "h2");
  if (heading.textContent !== title) heading.textContent = title;
  const sub = `${frame.displayName && frame.displayName !== frame.name ? `${frame.name} · ` : ""}${frame.typeLabel ?? frame.type}`;
  const subSlot = cq(card, ".fc-sub");
  if (subSlot.textContent !== sub) subSlot.textContent = sub;
  setHtml(cq(card, ".fc-chips"), chipsHtml(frame, data.render?.frames?.[frame.name], now));
  const alert = cq(card, ".fc-alert");
  alert.hidden = !frame.state?.error;
  setHtml(alert, frame.state?.error ? `${icon("alert")}<span><b>The frame reports an error.</b> ${esc(frame.state.error)}</span>` : "");
  paintDevice(card, now);
  setHtml(cq(card, ".dv-cap"), captionHtml(frame, data.render?.frames?.[frame.name]?.showing, now));
  paintCommands(card);
  setHtml(cq(card, ".fc-facts"), factsHtml(frame));
  paintRemove(card);
  // The form: never while it has unsaved edits, and not while the frame has yet to answer what was sent.
  const waits = card.hold && frame.lastSet?.status === "pending";
  if (!card.form) buildForm(card);
  else if (sigOf(frame) !== card.sig && card.changed.length === 0 && !card.busy && !waits) {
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
  q(".fx-frames-n").textContent = frames.length ? plural(frames.length, "frame") : "";
}

// --- the page ------------------------------------------------------------------

function render() {
  if (!root) return;
  const now = Date.now();
  const sub = q(".head .sub");
  if (!data) {
    setAttr(root, "data-phase", loadError ? "down" : "loading");
    setStatusLine(sub, loadError ? { text: "pixdcon does not answer", cls: "bad", icon: "alert" } : { text: "Loading…" });
    q(".fx-down-why").textContent = loadError;
    return;
  }
  setAttr(root, "data-phase", "live");
  const album = data.album ?? {};
  if (loadError)
    setStatusLine(sub, { text: `pixdcon does not answer (${loadError}). Showing the answer of ${clock(lastAnswerAt)}.`, cls: "bad", icon: "alert" });
  else {
    const frames = (data.clients ?? []).length;
    const requests = (data.pairing ?? []).length;
    const parts = [plural(frames, "frame"), album.set ? plural(Number(album.photos) || 0, "photo") : "no album"];
    if (album.syncing) parts.push("syncing");
    if (requests) parts.push(plural(requests, "pairing request"));
    setStatusLine(sub, { text: parts.join(" · ") });
  }
  paintMsg();
  paintPairing();
  paintAlbum(album, now);
  paintCards(now);
  tickText(now);
}

/** @param {number} now the texts that move with the clock */
function tickText(now) {
  if (!root) return;
  for (const element of root.querySelectorAll("[data-ago]")) {
    const text = ago(Number(element.getAttribute("data-ago")), now);
    if (element.textContent !== text) element.textContent = text;
  }
  const elapsed = root.querySelector("[data-elapsed]");
  if (elapsed && ui.elapsed.at > 0) elapsed.textContent = duration(ui.elapsed.ms + Math.max(0, now - ui.elapsed.at));
  const eta = root.querySelector("[data-eta]");
  if (eta) eta.textContent = remainingText(ui.eta.ms === null ? null : Math.max(0, ui.eta.ms - (now - ui.eta.at)));
}

/** The one timer: ages, notes that had their time, previews to retry, and the next question when it is due. */
function tick() {
  if (!root) return;
  const now = Date.now();
  tickText(now);
  if (ui.msg && now >= ui.msg.until) {
    ui.msg = null;
    paintMsg();
  }
  let stale = Boolean(ui.albumNote && now >= ui.albumNote.until);
  if (stale) ui.albumNote = null;
  for (const card of cards.values()) {
    if (card.note && now >= card.note.until) [card.note, stale] = [null, true];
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

/** @param {Card} card after an input: what differs from the saved values */
function touch(card) {
  if (!card.form) return;
  card.changed = changedKeys(readForm(card.form), card.baseline);
  markChanged(card.form, card.changed);
  paintStatus(card);
}

/** @param {Card} card @param {Record<string, unknown>} body what PATCH takes @param {Record<string, unknown>|null} values the form's values, when it is the form that is saved */
async function save(card, body, values) {
  const name = card.frame.name;
  const byFrame = card.frame.settingsBy === "frame";
  card.busy = true;
  card.note = null;
  paintStatus(card);
  try {
    await call("PATCH", `/api/v2/frames/clients/${encodeURIComponent(name)}`, body);
    if (values) card.baseline = values;
    if (card.form) card.changed = changedKeys(readForm(card.form), card.baseline);
    if (card.form) markChanged(card.form, card.changed);
    card.hold = byFrame && body.settings !== undefined;
    card.note = byFrame && body.settings !== undefined ? null : { text: "Saved.", tone: "ok", until: Date.now() + 6000 };
  } catch (error) {
    card.note = { text: `Not ${byFrame ? "sent" : "saved"}: ${reason(error)}`, tone: "bad", until: Infinity };
  }
  card.busy = false;
  paintStatus(card);
  await refresh();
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

/** @param {"accept"|"reject"} what @param {string} name @param {string} code */
async function answerPairing(what, name, code) {
  ui.pair.set(name, { busy: what });
  paintPairing();
  try {
    if (what === "accept") {
      await call("POST", `/api/v2/frames/pairing/${encodeURIComponent(name)}/accept`, { code });
      say(`${name} is paired. Its card is below.`);
    } else {
      await call("POST", `/api/v2/frames/pairing/${encodeURIComponent(name)}/reject`);
      say(`The request of ${name} was rejected.`);
    }
    ui.pair.delete(name);
  } catch (error) {
    ui.pair.set(name, { error: `Not ${what}ed: ${reason(error)}` });
  }
  await refresh();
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
    albumSay(`The sync could not be started: ${reason(error)}`, "bad");
  }
  ui.albumBusy = "";
  await refresh();
}

/** @param {string|null} url the link to set, null to remove it */
async function setAlbum(url) {
  ui.albumBusy = url ? "save" : "clear";
  ui.albumNote = null;
  try {
    await call("PUT", "/api/v2/frames/album", { url });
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
    await call("DELETE", `/api/v2/frames/clients/${encodeURIComponent(name)}`);
    say(`${name} was removed.`);
  } catch (error) {
    say(`${name} was not removed: ${reason(error)}`, "bad");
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

/** @param {Event} event */
async function onClick(event) {
  const button = event.target instanceof Element ? event.target.closest("[data-act]") : null;
  if (!(button instanceof HTMLElement) || !data || button.getAttribute("aria-disabled") === "true") return;
  const act = button.dataset.act;
  const name = button.dataset.name ?? "";
  const card = cards.get(name);
  if (act === "pair-accept") await answerPairing("accept", name, button.dataset.code ?? "");
  else if (act === "pair-reject") await answerPairing("reject", name, "");
  else if (act === "cmd") await sendCommand(button, name);
  else if (act === "album-sync") await syncAlbum();
  else if (act === "album-clear-yes") await setAlbum(null);
  else if (act === "album-edit") {
    ui.linkOpen = true;
    render();
    const input = /** @type {HTMLInputElement} */ (q("#fx-album-url"));
    if (!input.value && typeof data.album?.url === "string") input.value = data.album.url;
    input.focus();
  } else if (act === "album-clear") {
    ui.albumConfirm = true;
    render();
    q('.fa-confirm [data-act="confirm-no"]').focus();
  } else if (act === "album-cancel" || act === "confirm-no") closeOpen();
  else if (!card) return;
  else if (act === "remove") {
    card.confirm = true;
    paintRemove(card);
    cq(card, '[data-act="confirm-no"]').focus();
  } else if (act === "remove-yes") await removeFrame(name);
  else if (act === "revert") {
    card.note = null;
    buildForm(card);
    paintStatus(card);
  } else if (act === "resend" && card.frame.lastSet?.args) await save(card, { settings: card.frame.lastSet.args }, null);
}

/** @param {Event} event */
async function onSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (form.classList.contains("fa-link")) {
    const url = /** @type {HTMLInputElement} */ (q("#fx-album-url")).value.trim();
    if (url && !ui.albumBusy) await setAlbum(url);
    return;
  }
  const card = cards.get(form.dataset.name ?? "");
  if (!card || card.busy || form !== card.form) return;
  const values = readForm(form);
  const changed = changedKeys(values, card.baseline);
  if (changed.length === 0) return;
  /** @type {Record<string, unknown>} */
  const body = {};
  if (changed.includes(NAME_KEY)) body.displayName = values[NAME_KEY];
  const settings = Object.fromEntries(changed.filter((key) => key !== NAME_KEY).map((key) => [key, values[key]]));
  if (Object.keys(settings).length) body.settings = settings;
  await save(card, body, values);
}

/** @param {Event} event */
function onInput(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const form = target.closest("form.fs");
  const card = form instanceof HTMLElement ? cards.get(form.dataset.name ?? "") : undefined;
  if (!card) return;
  const row = target.closest(".fs-row");
  if (row instanceof HTMLElement) syncRow(row);
  card.note = null;
  touch(card);
}

/** @param {Event} event */
function onKeydown(event) {
  if (/** @type {KeyboardEvent} */ (event).key === "Escape" && closeOpen()) event.preventDefault();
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
    if (data) paintDevice(card, Date.now());
  } else if (img.parentElement?.classList.contains("mz")) img.parentElement.setAttribute(failed ? "data-failed" : "data-loaded", "");
  else if (failed) img.hidden = true;
}

/** @param {HTMLElement} target */
function mount(target) {
  root = target;
  root.className = "p-frames";
  root.setAttribute("data-phase", "loading");
  root.innerHTML = `
  <div class="head"><h1 tabindex="-1">Frames</h1><span class="sub" role="status">Loading…</span></div>
  <p class="fx-msg slot" role="status" aria-live="polite"></p>
  <div class="fx-load" aria-hidden="true"><div class="sk sk-hero"></div><div class="sk sk-card"></div></div>
  <div class="fx-down" role="alert">
    ${icon("alert", "")}
    <div><h2>pixdcon does not answer</h2><p><span class="fx-down-why"></span> The page keeps asking every few seconds.</p></div>
  </div>
  <div class="fx-live">
    <section class="fx-pairing" aria-label="Pairing requests" hidden></section>
    <section class="fx-album" aria-labelledby="fx-h-album" data-state="none">
      <div class="fa-main">
        <div class="fa-top"><h2 id="fx-h-album">Album</h2><span class="fa-pill"></span><span class="fa-kind">iCloud shared album, checked every 15 minutes</span></div>
        <p class="fa-figure" hidden></p>
        <div class="fa-progress" hidden>
          <div class="fa-bar ind" role="progressbar" aria-label="Album sync" aria-valuemin="0" aria-valuemax="100"><span class="fa-fill"></span></div>
          <div class="fa-phase"><span class="fa-phase-t"></span><span class="fa-pct num"></span></div>
          <ol class="fa-steps" aria-label="Steps of the sync"></ol>
          <dl class="fa-stats"></dl>
        </div>
        <p class="fa-error" role="alert" hidden></p>
        <div class="fa-intro" hidden>
          <h3>No album yet</h3>
          <p>Share an album in Photos as a public website and paste its link here. pixdcon downloads the photos and hands them to the frames.</p>
        </div>
        <dl class="fa-facts facts" hidden></dl>
        <div class="fa-acts" hidden>
          <button class="btn" type="button" data-act="album-sync"></button>
          <button class="btn" type="button" data-act="album-edit">${icon("link")}Change link</button>
          <button class="btn" type="button" data-act="album-clear">${icon("trash")}Remove link</button>
        </div>
        <div class="fa-confirm fx-confirm" role="group" aria-label="Remove the album link" hidden>
          <span>Remove the album link? The frames keep the pictures they have.</span>
          <span class="fx-confirm-b"><button class="btn" type="button" data-act="confirm-no">Cancel</button><button class="btn danger" type="button" data-act="album-clear-yes">${icon("trash")}Remove link</button></span>
        </div>
        <form class="fa-link" hidden>
          <label class="fa-link-l" for="fx-album-url">Album link</label>
          <div class="fa-link-row">
            <span class="fa-link-in"><input class="input mono" id="fx-album-url" type="url" required autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" placeholder="https://www.icloud.com/sharedalbum/#…" aria-describedby="fx-album-hint"></span>
            <button class="btn primary" type="submit">${icon("check")}Save link</button>
            <button class="btn" type="button" data-act="album-cancel">Cancel</button>
          </div>
          <p class="fa-hint" id="fx-album-hint">The web link of a public iCloud shared album. pixdcon keeps it and checks the album every 15 minutes.</p>
        </form>
        <p class="fa-note slot" role="status" aria-live="polite"></p>
        <p class="vh fa-live" aria-live="polite"></p>
      </div>
      <div class="fa-side">
        <div class="fa-side-h"><h3>Newest photos</h3><span class="fa-side-n"></span></div>
        <ul class="fa-mosaic" aria-label="Newest photos of the album"></ul>
      </div>
    </section>
    <div class="fx-frames-h"><h2>Frames</h2><span class="fx-frames-n num"></span></div>
    <div class="fx-list"></div>
    <div class="fx-empty" hidden>
      <div class="fx-empty-art" aria-hidden="true"><span></span></div>
      <div>
        <h3>No frame is paired yet</h3>
        <ol>
          <li>Start a frame. It shows a six-digit code and asks pixdcon to be paired.</li>
          <li>The request appears at the top of this page.</li>
          <li>Compare the two codes and accept.</li>
        </ol>
      </div>
    </div>
  </div>`;
  root.addEventListener("click", onClick);
  root.addEventListener("submit", onSubmit);
  root.addEventListener("input", onInput);
  root.addEventListener("keydown", onKeydown);
  root.addEventListener("load", onPicture, true);
  root.addEventListener("error", onPicture, true);
  setInterval(tick, TICK_MS);
  void refresh();
}

const app = document.getElementById("app");
if (app instanceof HTMLElement) mount(app);
