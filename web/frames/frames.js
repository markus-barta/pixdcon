/* global document, window, CSS, Element, HTMLDetailsElement, HTMLElement, HTMLFormElement, HTMLImageElement, HTMLInputElement, HTMLSelectElement */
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
 *    focusout, keydown, pointermove, and (captured: they do not bubble) load
 *    and error of its pictures and pointerleave. A picture that cannot be
 *    loaded gives way to a drawn state.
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
 * A frame's page (PIXD-219; first PIXD-186): each thing is said in one place, in the order a person asks.
 *  - Its drawing is the frame as it hangs, with what is on it now; under it what it is and in whose look
 *    (for OpenPaper the look of that photo alone), and a line for what of the page's doing has yet to reach the
 *    frame, with test mode's time left. Under that, folded away, what is only for trying out: OpenPaper's
 *    comparison, test card and test mode, and the smart crops.
 *  - Beside it "Up next": the picture that comes next, small, and when (an OpenPaper frame's next fetch, counted
 *    down; an Inkplate's next change; the iPad's next photo), or in a word why none is due. Then what is done
 *    every day: the way to its photos as the one main action between Previous and Next, Pause or Resume of the
 *    slideshow (the iPad's own or, PIXD-193, an e-paper frame's, which pixdcon runs), Send a photo.
 *  - Then its slideshow's settings and its battery (battery.js): how full, until when it lasts and the range of
 *    that day, the record as a curve, what a picture and a wake-up cost, which batteries are in it, and under
 *    the choices of the interval until when the batteries last with each. Its record is asked for while that
 *    section is in sight (`GET …/clients/<name>/power`), again when the frame woke or its batteries changed.
 *  - Last and apart the device's own matters (a new password, removing the frame: each asks first, in place).
 * A card's photos are the Photos page's gallery with that
 * frame chosen (gallery.js, PIXD-212): every photo of the album, to choose
 * the one it shows next, to hide photos and to show them again. How an action
 * went is said in its group and keeps no line free for it: what went through
 * on the picture stands beside the group's name, what did not gets a line
 * of its own under the buttons.
 *
 * An OpenPaper frame's renders (PIXD-190). Its settings open with nine looks,
 * each with a sample of the photo on the frame, and Fine-tune under them
 * (looks.js draws both; settings.js makes them rows of the form like every
 * other). The samples are renders pixdcon keeps under the key the frame's
 * own picture would have: the page asks which they are while the looks are
 * in sight (`GET …/clients/<name>/samples`, with the methods once Fine-tune
 * is unfolded), again while one is still being rendered, and shows the small
 * pictures of those that are ready. Each open page says who it is when it
 * asks (`consumer`): pixdcon holds a page's sample renders only while that
 * page keeps asking, so a closed or hidden page lets go of them, and two
 * pages do not take each other's. A small picture that could not be loaded
 * is said as that, and tried again while in sight. Under the picture, Try out begins with
 * "Compare on the frame": one block that sends the comparison, says where it
 * is, and once the frame has it takes the winner. After the picture's
 * settings come two sections for all frames, Rendering and Render cache
 * (renders.js), asked for with the overview's rhythm while they are in
 * sight. What the frame itself waits for is said where its state is said:
 * its status line, its chips, its caption, and the card's alert when its
 * next picture was not rendered.
 *
 * Contract of the frames: PAIMOS knowledge `guideline photo-frame-client-api`.
 *
 * Owner: UI worker.
 */

import { tabletStyle } from "./crop-preview.js";
import { inspectCrops } from "./crops.js";
import { createGallery } from "./gallery.js";
import { asksKind, curveAt, curveHtml, curveOf, powerBatteriesHtml, powerCostsHtml, powerLiveText, powerNoteHtml, powerOf, powerSig, powerTopHtml, recordSig, rough, whatIfHtml } from "./battery.js";
import { openPaperCountdown, openPaperFetchHtml, openPaperLiveText, openPaperWhenHtml, openPaperModeHintHtml, openPaperPreview, openPaperStatusHtml, openPaperTesting, renewOpenPaperPassword } from "./openpaper.js";
import { dot, fromHtml, icon, setAttr, setClass, setHtml, setStatusLine } from "../js/dom.js";
import { ago, clock, duration, esc, grouped } from "../js/format.js";
import {
  GUID,
  PHASES,
  agoHtml,
  bytes,
  captionHtml,
  chipsHtml,
  comingRender,
  deviceEmptyHtml,
  factsHtml,
  frameNext,
  pairingHtml,
  picturesItem,
  plural,
  remainingMs,
  remainingText,
  slideshow,
  slideshowNote,
  statsHtml,
  statusHtml,
  stepsHtml,
  taken,
} from "./parts.js";
import { lookFieldHtml, lookOf, lookPatch, methodOf, sampleSrc } from "./looks.js";
import { CACHE_FEW, CACHE_MANY, cacheHtml, chosenPhoto, compareCurrent, compareHtml, compareLiveText, comparePointerHtml, compareTarget, drawnPhoto, paperCaptionHtml, paperNext, pickedText, queueHtml, queueSummary, quarterOf, quarterText, recentHtml, renderAlertHtml, typicalMs } from "./renders.js";
import { closeSend, openSend, updateSend } from "./send.js";
import { NAME_KEY, ROOM_KEY, formHtml, labelOf, markChanged, readForm, syncPicture, syncRow } from "./settings.js";
import { setFrames } from "./shared.js";
import { createSaver } from "./saver.js";
import { createPairingAnswers, seatPairing } from "./pairing.js";
import { SYNC_TIMEOUT_MS, call, reason, syncNote } from "./api.js";

const TICK_MS = 1000;
const POLL_MS = 5000;
const POLL_BUSY_MS = 2000;
/** How long a number typed into the interval's Custom field stands before pixdcon is asked until when the batteries last with it. */
const TYPED_MS = 400;
/** A sample's small picture that could not be loaded is tried again after this long, doubled with each failure, a minute at most. */
const SAMPLE_PIC_RETRY_MS = 2000;
const SAMPLE_PIC_RETRY_MAX_MS = 60_000;
/**
 * What this open page calls itself when it asks for samples (PIXD-190): pixdcon holds a page's sample renders while
 * that page keeps asking, apart from every other page's. Made once per page load; it names nobody.
 */
const CONSUMER = typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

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
 * @property {string|null} setSaid what the screen reader was last told of the form's changes (null: nothing yet)
 * @property {boolean} open the card shows its settings and facts
 * @property {(Note & {at?: "picture"})|null} cmdNote outcome of the last command; `at`: it was asked for at the frame's own picture
 *   (its halves, the caption's Remove), and is said there, where every tab shows it
 * @property {(Note & {guid: string, where: "now"|"next"})|null} lookNote how a change of a photo's look went, which photo's, and beside which field it is said (under the picture, or beside "Up next"): a note of its
 *   own, so the outcome of another request does not take it away (PIXD-208)
 * @property {boolean} picking a request about the frame's picture is on its way: Previous or Next, a choice in the
 *   gallery, a try of the panel, a new password. One at a time per frame, wherever it was asked for
 * @property {string} cmdSig what the command buttons were built from
 * @property {""|"password"|"remove"|"kind"|"fresh"} ask the question the card asks: before a destructive action ("New
 *   password", "Remove frame"), and about its batteries ("Another kind", "New batteries put in"). One at a time
 *   (askOn): opening one takes the other back
 * @property {boolean} removing the frame's DELETE is on its way, or went through and the overview without the frame
 *   is still to come: the card takes no second removal
 * @property {(Note & {at?: "fine-tune"})|null} tryNote why a test card, a comparison or the mode switch did not go through; `at`: it was
 *   asked for from Fine-tune's pointer, and is said beside that too
 * @property {Note|null} adminNote why the new password did not go through
 * @property {boolean} changesOpen the status line's list of recent picture changes is unfolded
 * @property {string|null} said what the screen reader was last told of the frame's mode and of what waits for it; null before the first paint
 * @property {string} imgKey the picture asked for
 * @property {"empty"|"loading"|"ready"|"failed"} imgState
 * @property {boolean} imgShown a picture is on screen (OpenPaper only shows the requested preview)
 * @property {number} imgFails
 * @property {number} retryAt
 * @property {Note|null} cpNote how the last step of "Compare on the frame" went (the method chosen, or why not)
 * @property {string|null} cpSaid what the screen reader was last told of the comparison; null before the first paint
 * @property {{sig: string, answer: any, asking: boolean, askedAt: number, error: string, again: boolean, pics: Map<string, {fails: number, retryAt: number, trying: string, ok: boolean, away: boolean}>}} samples
 *   the samples of the frame's photo in every look and method (OpenPaper): what they were asked for, pixdcon's answer,
 *   and whether a question is on its way; `pics`: the small pictures that could not be loaded, by address (how often,
 *   when the next try is due, the address of the try that runs or went through, "" between tries, and whether it went
 *   through); `again`: one of them just failed, so pixdcon is asked anew whether its render is still there
 * @property {Map<string, {want: string|null, dirty: boolean}>} looks the photos whose own look is being saved (in the
 *   gallery, or under the picture), by guid: the look last chosen for it, and whether that choice has yet to be sent.
 *   One request at a time per photo; each photo's queue runs by itself, whichever photo is picked meanwhile
 * @property {string} imgRender how the render of the picture that comes next stood at the last paint (OpenPaper)
 * @property {{key: string, state: "empty"|"loading"|"ready"|"failed", fails: number, retryAt: number, want: string, guid: string|null}} nx
 *   the small picture of what comes next: the picture asked for, how its loading stands, and the photo whose picture
 *   is on screen (`guid`; "" for a card's, null for none). `want`: the photo of the picture asked for
 * @property {boolean} tryOpen "Try out" is unfolded
 * @property {boolean} tried something of "Try out" was up at the last paint (a comparison, a test card, test mode): it
 *   unfolds when that begins, and stays as the person leaves it
 * @property {{sig: string, record: string, points: any[]|null, days: Map<number, any>, daysOf: string, asked: string, typedAt: number, curve: import("./battery.js").Curve|null, asking: boolean, askedAt: number, error: string, busy: boolean, kind: string|null, note: Note|null, said: string|null, hover: number|null, keys: boolean}} power
 *   the battery's section: what its record was asked for (askSig), which batteries the points are of (battery.js
 *   recordSig), the record's points and the curve drawn from them, until when the batteries last with each interval
 *   as pixdcon said (`days`, by minutes; `daysOf`: for the frame set how, daysSig; `asked`: about which intervals;
 *   `typedAt`: when a number was last typed into Custom), whether a question for them is on its way, whether a word about the batteries is being sent
 *   (`busy`: one at a time), the kind chosen in "New batteries put in", how the last word went, what the screen
 *   reader was last told, and where the curve's crosshair stands (0…1 across the plot, null for nowhere; `keys`: the
 *   keyboard put it there)
 */

/** @type {HTMLElement|null} */
let root = null;
/** The Photos page's gallery (gallery.js), in the part from the start. @type {ReturnType<typeof createGallery>|null} */
let gallery = null;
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
/** The newest question whose answer `data` is. */
let told = 0;
let nextUid = 1;
/** @type {Map<string, Card>} */
const cards = new Map();
/**
 * How the OpenPaper renders stand, for all frames (PIXD-190): the cache's totals, the queue, the last outcomes and
 * what failed (`stats`), and the cache by photo (`list`). Asked for only while a card shows them. The cache's
 * question before a deletion is one at a time and belongs to the card it was asked on.
 */
const renders = {
  /** `GET /render-cache`, null before the first answer. @type {any} */ stats: null,
  /** `GET /render-cache/photos`, null before the first answer. @type {any} */ list: null,
  /** What `list` was asked for: it is asked anew when this changes. */ listSig: "",
  error: "",
  asking: false,
  askedAt: 0,
  /** The long list of photos is shown. */ many: false,
  /** The guid whose deletion is asked, "all" for every render, "" for none; and the frame whose card asks. */ ask: "",
  askOn: "",
  /** The row of the photo a deletion is asked about or that is being deleted, kept until the question is answered:
   * shown when the list as last answered does not have that photo (other photos grew past it). @type {any} */ pin: null,
  /** What is being deleted: a guid or "all", "" for nothing. */ busy: "",
  /** @type {Note|null} */ note: null,
};

const ui = {
  /** @type {Note|null} */ msg: null,
  /** How a pairing answer or a frame's removal went: shown in the pairing block, which is visible whichever display is selected (PIXD-168). @type {Note|null} */ wall: null,
  /** @type {Note|null} */ albumNote: null,
  linkOpen: false,
  albumConfirm: false,
  /** The album's menu is open: its link and its facts. */
  albumMenu: false,
  /** @type {""|"save"|"clear"|"sync"} */ albumBusy: "",
  /** The album's link was changed when so many overviews had been asked for (Infinity: it is being changed): until one
   * asked for after it is in, the page shows an album that may be gone. */
  linkedAt: 0,
  /** What the screen reader heard last of the sync. */
  live: { phase: "", decile: -1, syncing: false },
  /** The speed the page works out when the answer has none. */
  rate: { bytes: 0, at: 0, value: 0 },
  /** @type {{ms: number|null, at: number}} */ eta: { ms: null, at: 0 },
  /** How long the sync ran when it was last answered, and when that was. */
  elapsed: { ms: 0, at: 0 },
};

/**
 * How a command reads: its icon, what its button is called, what was sent, and the word on its button. Previous and
 * Next have no word: a chevron alone in a square button, whose strokes balance round the button's middle (PIXD-186;
 * the skip glyphs they had sat off centre, each to its own side).
 */
const COMMANDS = /** @type {Record<string, {icon: string, label: string, sent: string, text?: string}>} */ ({
  prev: { icon: "left", label: "Previous photo", sent: "Previous" },
  next: { icon: "right", label: "Next photo", sent: "Next" },
  pause: { icon: "pause", label: "Pause the slideshow", sent: "Pause", text: "Pause" },
  resume: { icon: "play", label: "Resume the slideshow", sent: "Resume", text: "Resume" },
  // iPad settings v2: dark until morning now (the frame's moon), and fetch the album now.
  night_now: { icon: "moon", label: "Night now: dark until morning", sent: "Night now", text: "Night now" },
  sync: { icon: "reload", label: "Fetch the album now", sent: "Sync", text: "Fetch album" },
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
 * Repaint a part of the page and keep the keyboard where it was. An element
 * that is still in the page afterwards has the focus again, whatever it is:
 * one that was carried over into what was built anew (buildForm: data-keep)
 * is the same element, but being moved took its focus, and it needs no name
 * to be found by. When the focused control was replaced, its successor (same
 * id, or same action on the same frame) gets the focus.
 *
 * @param {Element} scope @param {() => void} paint
 */
function keepFocus(scope, paint) {
  const active = document.activeElement;
  const inside = active instanceof HTMLElement && scope.contains(active) ? active : null;
  let key = "";
  if (inside?.id) key = `#${CSS.escape(inside.id)}`;
  else if (inside?.dataset.act) {
    // … and on the same photo, render, method or kind, where a slot has several buttons of one action (PIXD-190; the
    // kinds of batteries in "New batteries put in": without it the keyboard went to the first kind after each pick).
    const more = ["guid", "id", "method", "kind"].map((part) => (inside.dataset[part] ? `[data-${part}="${CSS.escape(inside.dataset[part] ?? "")}"]` : "")).join("");
    key = `[data-act="${CSS.escape(inside.dataset.act)}"]${inside.dataset.name ? `[data-name="${CSS.escape(inside.dataset.name)}"]` : ""}${more}`;
  }
  paint();
  if (!inside) return;
  if (inside.isConnected) {
    if (document.activeElement !== inside) inside.focus();
  } else if (key) /** @type {HTMLElement|null} */ (scope.querySelector(key))?.focus();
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

/** Ask pixdcon how everything stands, and show it.
 * @returns {Promise<boolean>} the page has the answer to this question, or to a later one */
async function refresh() {
  const mine = ++asked;
  asking++;
  lastAskedAt = Date.now();
  try {
    const answer = await call("GET", "/api/v2/frames");
    if (mine > answered) {
      answered = told = mine;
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
  return told >= mine;
}

function pollEvery() {
  if (!data || loadError) return POLL_MS;
  const waiting = (data.clients ?? []).some((/** @type {any} */ c) => c.lastSet?.status === "pending" || c.pendingCommands > 0 || ["rendering","queued"].includes(c.render?.state) || ["rendering","queued"].includes(c.comparison?.state));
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
  const source = album.sourceLabel ?? "iCloud (legacy)";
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
      ok: `<span class="st ok">${dot("ok")}${`Up to date, ${agoHtml(album.lastOkAt)}`}</span>`,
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
  // The album is looked at every 15 minutes: that is the word above, and nothing moves for it. Photos that are being
  // downloaded have the bar; the album's first sync, or a new album's, all of it.
  const whole = photos === 0 || album.transitioning === true;
  q(".fa-progress").hidden = !album.syncing || (total === 0 && !whole);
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
    steps.hidden = !progress || !whole;
    setHtml(steps, progress ? stepsHtml(phase) : "");
    const rate = progress ? rateOf(progress, now) : 0;
    const stats = q(".fa-stats");
    stats.hidden = !progress || !whole;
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

  // Another link was set: whatever its sync is doing, these are the photos of the one before until it is through.
  q(".fa-old").hidden = album.transitioning !== true;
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
      facts.push([`Album link · ${esc(source)}`, `<a class="fa-url" href="${esc(album.url)}" title="${esc(album.url)}" target="_blank" rel="noopener noreferrer">${esc(shown)}${icon("link")}</a>`]);
    }
    const listed = Number(progress?.albumPhotos) || 0;
    if (progress && total > 0 && !album.transitioning)
      facts.push(["Here so far", `<span class="num">${listed > 0 ? `${grouped(photos)} of ${plural(listed, "photo")}` : plural(photos, "photo")}</span>`]);
    facts.push(["Last sync", album.syncing ? "running now" : agoHtml(album.lastSyncAt)]);
    if (album.lastOkAt !== album.lastSyncAt || album.lastError) facts.push(["Last good sync", agoHtml(album.lastOkAt)]);
    const faces = data.render?.faces;
    const all = Number(faces?.total) || 0;
    // Said while it is being worked on: faces are looked for as frames get their pictures.
    if (all > 0 && (data.clients ?? []).length) {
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

  const menu = q(".fa-menu");
  menu.hidden = !ui.albumMenu || !album.set;
  setAttr(q('[data-act="album-menu"]'), "aria-expanded", String(!menu.hidden));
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

/**
 * The card's skeleton; its slots are filled by updateCard. In the document's order, which is the keyboard's and a
 * narrow window's: the frame as it hangs with what is on it now, what waits for it, the look of that photo, and
 * folded away what is for trying out (`.fc-device`, the frame's own column); then beside it (`.fc-main`) what comes
 * next and when, what is done every day (PIXD-219), the settings, the battery, and last, after the facts and apart
 * from the rest, the device's own matters (a new password, removing the frame: what cannot be taken back).
 *
 * @param {any} frame @param {string} uid @returns {string}
 */
function cardHtml(frame, uid) {
  const images = frame.capabilities.includes("images");
  const paper = frame.type === "openpaper";
  const name = esc(frame.name);
  // The halves of the frame's picture step like Previous and Next, for the pointer (the buttons are the keyboard's):
  // an iPad's show steps at once, an e-paper frame's steps the photo that comes next.
  const halves = `<button class="dv-half" type="button" data-side="prev" tabindex="-1" aria-hidden="true" hidden>${icon("left", "")}</button><button class="dv-half" type="button" data-side="next" tabindex="-1" aria-hidden="true" hidden>${icon("right", "")}</button>`;
  return `<article class="fx-card" data-frame="${name}" aria-labelledby="${uid}-h">
    <header class="fc-head">
      <div class="fc-title"><div><h3 id="${uid}-h"></h3><p class="fc-sub"></p></div></div>
      <div class="fc-chips" role="group" aria-label="Status"></div>
    </header>
    <button class="btn fc-toggle" type="button" data-act="toggle" data-name="${name}" aria-expanded="false" aria-controls="${uid}-more"><span>Settings</span>${icon("down", "")}</button>
    <p class="fc-alert" role="alert" hidden></p>
    <div class="fc-body">
      ${paper ? '<p class="fc-alert fc-ralert" role="alert" hidden></p>' : ""}
      <div class="fc-device">
        <div class="dv" data-kind="${paper ? "openpaper" : images ? "paper" : "pad"}" data-rot="0" data-state="empty">
          <div class="dv-body"><div class="dv-screen"><img class="dv-img" alt="" decoding="async" hidden></div></div>
          <div class="dv-empty"></div>
          ${halves}
        </div>
        <p class="dv-cap"></p>
        <p class="fp-note fp-stage-note slot" role="status" aria-live="polite"></p>
        <div class="fp-status" role="group" aria-label="How the frame stands" hidden></div>
        <p class="vh fp-live" aria-live="polite"></p>
        ${paper ? `<div class="fp-look" hidden></div><p class="fp-note fp-look-note slot" role="status" aria-live="polite"></p>` : ""}
        <details class="fp-try">
          <summary data-act="fp-try" data-name="${name}"><h4 class="fp-h" id="${uid}-g-try">Try out</h4>${icon("down")}</summary>
          <div class="fp-g fp-try-b" role="group" aria-labelledby="${uid}-g-try">
            ${paper ? `<div class="cp" role="group" aria-label="Compare on the frame"></div><p class="vh cp-live" aria-live="polite"></p>` : ""}
            ${paper ? `<div class="fp-row"><button class="btn" type="button" data-act="op-card" data-name="${name}">Test card</button>` : ""}<button class="btn sc-open" type="button" data-act="crops" data-name="${name}">Review smart crops</button>${paper ? "</div>" : ""}
            ${paper ? `<div class="fp-mode"><button class="fp-sw" type="button" role="switch" aria-checked="false" data-act="op-mode" data-name="${name}"><span class="sw-t" aria-hidden="true"></span><span>Test mode</span></button><div class="fp-mode-hint"></div></div>` : ""}
            <p class="fp-note fp-try-note slot" role="status" aria-live="polite"></p>
          </div>
        </details>
      </div>
      <div class="fc-main">
      <div class="fp">
        <section class="fp-g fn" aria-labelledby="${uid}-g-next" hidden>
          <div class="fn-h"><h4 class="fp-h" id="${uid}-g-next">Up next</h4><span class="fn-when"></span></div>
          <div class="fn-b">
            <span class="fn-th" data-kind="${paper ? "openpaper" : images ? "paper" : "pad"}" data-rot="0" data-state="empty" hidden><img class="fn-img" alt="" decoding="async" hidden></span>
            <div class="fn-t"></div>
          </div>
          ${paper ? `<div class="fn-look" hidden></div><p class="fp-note fn-look-note slot" role="status" aria-live="polite"></p>` : ""}
        </section>
        <section class="fp-g fp-pic" aria-labelledby="${uid}-g-pic" hidden>
          <h4 class="fp-h" id="${uid}-g-pic">Picture</h4>
          <div class="dv-cmds" role="group" aria-label="Slideshow"></div>
          <div class="fp-row fp-cmds2" role="group" aria-label="More for the frame" hidden></div>
          <p class="dv-note slot" role="status" aria-live="polite"></p>
        </section>
      </div>
      <div class="fc-settings" id="${uid}-more"></div>
      <p class="vh fs-live" aria-live="polite"></p>
      <section class="pw" aria-labelledby="${uid}-g-pw" hidden>
        <h4 class="fp-h" id="${uid}-g-pw" tabindex="-1">Battery</h4>
        <div class="pw-top"></div>
        <p class="pw-note" hidden></p>
        <div class="pw-rec" hidden></div>
        <dl class="pw-costs" hidden></dl>
        <div class="pw-bat"></div>
        <p class="fp-note pw-msg slot" role="status" aria-live="polite"></p>
        <p class="vh pw-live" aria-live="polite"></p>
      </section>
      <dl class="fc-facts"></dl>
      <section class="fp-g fp-admin" aria-labelledby="${uid}-g-dev">
        <h4 class="fp-h" id="${uid}-g-dev">Device</h4>
        <div class="fp-admin-row">${paper ? `<div class="fp-pass"></div>` : ""}<div class="fc-remove"></div></div>
        <p class="fp-note fp-admin-note slot" role="status" aria-live="polite"></p>
        ${paper ? `<div class="op-credentials"></div>` : ""}
      </section>
      </div>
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
        // A look goes with the two-tone colour as it is chosen, so the colour stays (looks.js: lookPatch).
        const sent = card.frame.type === "openpaper" && card.form && body.settings ? { ...body, settings: lookPatch(body.settings, readForm(card.form).accent) } : body;
        const answer = await call("PATCH", `/api/v2/frames/clients/${encodeURIComponent(card.frame.name)}`, sent);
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
    setSaid: null,
    lookNote: null,
    cmdSig: "",
    picking: false,
    ask: "",
    removing: false,
    tryNote: null,
    adminNote: null,
    changesOpen: false,
    said: null,
    imgKey: "",
    imgState: "empty",
    imgShown: false,
    imgFails: 0,
    retryAt: 0,
    cpNote: null,
    cpSaid: null,
    samples: { sig: "", answer: null, asking: false, askedAt: 0, error: "", again: false, pics: new Map() },
    looks: new Map(),
    imgRender: "",
    nx: { key: "", state: "empty", fails: 0, retryAt: 0, want: "", guid: null },
    tryOpen: false,
    tried: false,
    power: { sig: "", record: "", points: null, days: new Map(), daysOf: "", asked: "", typedAt: 0, curve: null, asking: false, askedAt: 0, error: "", busy: false, kind: null, note: null, said: null, hover: null, keys: false },
  };
  return card;
}

/** @param {any} frame @returns {string} what a frame's form is built from */
function sigOf(frame) {
  return JSON.stringify([frame.schema, frame.settings, frame.ignored, frame.displayName, frame.room, frame.settingsBy, frame.settingsRev, frame.lastSet?.id ?? "", frame.lastSet?.status ?? "", data?.zone]);
}

/** @param {string} name @returns {string} the Photos page with this frame chosen */
function photosHref(name) {
  return `#/photos/${encodeURIComponent(name)}`;
}

/** @param {Card} card build the form anew from the frame as last answered */
function buildForm(card) {
  const host = cq(card, ".fc-settings");
  // What the form holds that is not built from the frame's settings stays the same element across a rebuild (an
  // element with data-keep: a sample's pictures, the Rendering and Render cache sections), so nothing is loaded
  // anew and nothing flickers; and Fine-tune stays folded or unfolded as the person left it.
  /** @type {Map<string, Element>} */
  const kept = new Map();
  for (const element of host.querySelectorAll("[data-keep]")) kept.set(element.getAttribute("data-keep") ?? "", element);
  const fine = host.querySelector("details.ft");
  keepFocus(host, () => {
    host.innerHTML = formHtml(card.frame, card.uid, typeof data?.zone === "string" ? data.zone : undefined, {
      looks: data?.types?.openpaper?.looks,
      fineOpen: fine instanceof HTMLDetailsElement ? fine.open : null,
    });
    for (const element of host.querySelectorAll("[data-keep]")) {
      const old = kept.get(element.getAttribute("data-keep") ?? "");
      if (old) element.replaceWith(old);
    }
  });
  card.form = /** @type {HTMLFormElement} */ (host.querySelector("form"));
  card.saver.rebase(readForm(card.form));
  card.sig = sigOf(card.frame);
}

/** @param {any} frame @param {string} turn @returns {{key: string, src: string}|null} the picture on the frame (PIXD-219: an OpenPaper's is
 *   the render it was handed last; what comes next is drawn small beside it), when there is one to ask for */
function pictureOf(frame, turn) {
  if (frame.type === "openpaper") return openPaperPreview(frame);
  if (frame.capabilities.includes("images")) {
    if (!data.album?.set || !(Number(data.album.photos) > 0)) return null;
    // What the server says the frame is at; an answer without it has only what the frame last reported.
    const showing = data.render?.frames?.[frame.name]?.showing;
    const key =
      typeof showing?.previewKey === "string"
        ? showing.previewKey
        : typeof showing?.id === "string"
          ? showing.id
          : `${Number(frame.settingsRev) || 0}-${String(frame.state?.photo?.id ?? "")}`;
    return { key: `${key}/${turn}`, src: `/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?r=${encodeURIComponent(key)}&h=${turn}` };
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
  const rotation = String([0, 90, 180, 270].includes(turn) ? turn : frame.capabilities.includes("images") ? 0 : 90);
  const turned = frame.type === "inkplate" && device.getAttribute("data-rot") !== rotation;
  setAttr(device, "data-rot", rotation);
  if (!frame.capabilities.includes("images")) {
    setAttr(device, "data-fit", smart || frame.settings?.fit === "fit" ? "fit" : "fill");
    setAttr(img, "style", tabletStyle(frame.smartPreview, turn));
  }
  const want = pictureOf(frame, rotation);
  if (!want) {
    if (card.imgKey) img.removeAttribute("src");
    img.hidden = true;
    card.imgKey = "";
    card.imgShown = false;
    card.imgState = "empty";
  } else if (want.key !== card.imgKey || (card.imgState === "failed" && now >= card.retryAt)) {
    const again = want.key === card.imgKey;
    if (!again) card.imgFails = 0;
    if (frame.type === "openpaper" || turned) {
      img.hidden = true;
      card.imgShown = false;
    }
    card.imgKey = want.key;
    card.imgState = card.imgShown ? "ready" : "loading";
    img.src = again ? `${want.src}&t=${card.imgFails}` : want.src;
  }
  setAttr(device, "data-state", card.imgState);
  setAttr(img, "alt", frame.capabilities.includes("images") ? `What ${frame.displayName || frame.name} shows` : `The photo ${frame.displayName || frame.name} shows`);
  setHtml(cq(card, ".dv-empty"), deviceEmptyHtml(frame, data.album, card.imgState, data.render?.frames?.[frame.name]));
}

/**
 * "Up next" (PIXD-219): what comes next on the frame and when, beside its picture. The words are parts.js's and, for
 * an OpenPaper frame, renders.js's; here the when is written (an OpenPaper frame's next fetch is counted down by the
 * page's ticker) and the small picture of what comes is asked for. That picture hangs as the frame does. It shows
 * once it loaded; one that could not be had (its render is not ready) is asked for again after a pause, as the
 * frame's own picture is. With nothing to say the block is out of sight.
 *
 * @param {Card} card @param {number} now
 */
function paintNext(card, now) {
  const frame = card.frame;
  const rendering = data.render?.frames?.[frame.name];
  const total = data.album?.set ? Number(data.album.photos) || 0 : 0;
  const paper = frame.type === "openpaper";
  const next = paper ? paperNext(frame, rendering, { looks: looksOf(), total, now }) : frameNext(frame, rendering, now, total);
  const when =
    !paper ? next.when
    : next.at === "fetch" ? openPaperWhenHtml(frame, now)
    : next.word ? `<b>${esc(next.word)}</b>` : "";
  cq(card, ".fn").hidden = !next.html && !when;
  setHtml(cq(card, ".fn-when"), when);
  const lines = cq(card, ".fn-t");
  keepFocus(lines, () => setHtml(lines, next.html));
  const turn = cq(card, ".dv").getAttribute("data-rot");
  /** @type {{key: string, src: string, guid: string}|null} */
  const want = !next.photo ? null : paper ? next.photo : { key: `${next.photo.key}/${turn}`, guid: next.photo.guid, src: `/api/v2/frames/clients/${encodeURIComponent(frame.name)}/preview.png?photo=${encodeURIComponent(next.photo.guid)}&r=${encodeURIComponent(next.photo.key)}&h=${turn}` };
  const thumb = cq(card, ".fn-th");
  const small = /** @type {HTMLImageElement} */ (cq(card, ".fn-img"));
  const state = card.nx;
  setAttr(thumb, "data-rot", turn);
  // OpenPaper: a small picture that could not be had is asked for again as soon as its render is there, not only
  // after the pause.
  const renderNow = paper ? String(comingRender(frame)?.state ?? "") : "";
  if (renderNow === "ready" && card.imgRender !== "ready" && state.state === "failed") state.retryAt = 0;
  card.imgRender = renderNow;
  if (!want) {
    if (state.key) small.removeAttribute("src");
    small.hidden = true;
    card.nx = { key: "", state: "empty", fails: 0, retryAt: 0, want: "", guid: null };
  } else if (want.key !== state.key || (state.state === "failed" && now >= state.retryAt)) {
    const again = want.key === state.key;
    // Another picture: the one on screen is not it, and "Look for this photo" beside it is for no photo until it is.
    small.hidden = true;
    card.nx = { key: want.key, state: "loading", fails: again ? state.fails : 0, retryAt: 0, want: want.guid, guid: null };
    small.src = again ? `${want.src}&t=${state.fails}` : want.src;
  }
  thumb.hidden = !want;
  setAttr(thumb, "data-state", card.nx.state);
  setAttr(small, "alt", want ? `What ${frame.displayName || frame.name} shows next` : "");
}

/** @param {HTMLElement} slot @param {Note|null} note how something went: a line with its mark, or nothing */
function paintNote(slot, note) {
  setClass(slot, `${slot.className.replace(/ bad$/, "")}${note?.tone === "bad" ? " bad" : ""}`);
  setHtml(slot, note ? `${icon(note.tone === "bad" ? "alert" : "check")}<span>${esc(note.text)}</span>` : "");
}

/**
 * What is done every day, under "Up next": for an e-paper frame the way to its photos, between Previous and Next (the photo to come)
 * when the album has more than one, and under it Pause or Resume of its slideshow (PIXD-193: the iPad's toggle, its
 * glyph and its words; the way to its photos stays the one primary action) and, for an OpenPaper frame, Send a photo, which
 * needs no album (PIXD-174); for a frame that takes commands its transport, and under it what else it takes (Night
 * now, Fetch album). Never a button for `set`. A button's glyph gives way to
 * a spinner while its request runs and to a tick when it was sent.
 *
 * @param {Card} card
 */
function paintCommands(card) {
  const frame = card.frame;
  const slot = cq(card, ".dv-cmds");
  const more = cq(card, ".fp-cmds2");
  const commands = /** @type {string[]} */ (frame.commands ?? []).filter((c) => c !== "set");
  // Whether the show runs: the iPad says it of itself; an e-paper frame's is pixdcon's, paused or not by what the
  // page set (`paused`, parts.js slideshow).
  const playing = typeof frame.paused === "boolean" ? !frame.paused : frame.state?.playing;
  const toggle = commands.includes("pause") && commands.includes("resume") && typeof playing === "boolean";
  // An e-paper frame takes no commands; its next photo is chosen in the gallery and goes out with its next sync. The
  // way there is on the card whenever the album has a photo (with a single one too: it is the way back from a test
  // card or a dither comparison); Previous and Next, which step through its order, only when there is more than one.
  const photos = Number(data.album?.photos) || 0;
  const picks = frame.capabilities.includes("images") && Boolean(data.album?.set) && photos > 0;
  const steps = picks && photos > 1;
  const sends = frame.type === "openpaper";
  // The Photos page's gallery with this frame chosen (PIXD-212): the one way to its photos, on every frame's card.
  const hides = Boolean(data.album?.set) && photos > 0;
  const sig = `${picks ? `pick|${steps}${toggle ? "|toggle" : ""}` : `${commands.join(",")}|${toggle}`}${sends ? "|send" : ""}${hides ? "|hide" : ""}`;
  // The halves of the frame's picture do the same as the buttons, for the pointer (the buttons are the keyboard's):
  // an iPad steps its show at once, an e-paper frame the photo that comes next (their titles say so).
  for (const half of card.el.querySelectorAll(".dv-half")) {
    const side = half.getAttribute("data-side") ?? "";
    const can = picks ? steps : commands.includes(side);
    /** @type {HTMLElement} */ (half).hidden = !can;
    setAttr(half, "data-act", can ? (picks ? "pick" : "cmd") : null);
    setAttr(half, "data-name", frame.name);
    setAttr(half, "data-step", can && picks ? (side === "next" ? "1" : "-1") : null);
    setAttr(half, "data-command", can && !picks ? side : null);
    setAttr(half, "title", !can ? null : picks ? (side === "next" ? "Next photo to come" : "Previous photo to come") : COMMANDS[side]?.label ?? null);
  }
  if (sig !== card.cmdSig) {
    card.cmdSig = sig;
    const name = esc(frame.name);
    // A button's glyph box: the glyph, and over it what the button's request is doing.
    const glyph = (/** @type {string} */ inner) => `<span class="fb-i">${inner}<span class="fb-busy">${icon("spinner", "")}</span><span class="fb-ok">${icon("check", "")}</span></span>`;
    let row = "";
    let rest = "";
    // Pause or Resume, one button that says what it does next; what it sends and its words are set in place below.
    const toggleHtml = (/** @type {string} */ cls) =>
      `<button class="btn ${cls}" type="button" data-act="cmd" data-toggle data-name="${name}">${glyph(`<span class="i-pause">${icon("pause", "")}</span><span class="i-play">${icon("play", "")}</span>`)}<span class="fb-t"></span></button>`;
    if (picks) {
      const step = (/** @type {string} */ by, /** @type {string} */ mark, /** @type {string} */ label) =>
        `<button class="btn fb fb-sq" type="button" data-act="pick" data-name="${name}" data-step="${by}" aria-label="${label}" title="${label}">${glyph(icon(mark, ""))}</button>`;
      row = `${steps ? step("-1", "left", "Previous photo to come") : ""}<a class="btn primary fb fb-main" href="${photosHref(frame.name)}">${icon("photo", "")}<span>Choose or hide photos</span></a>${steps ? step("1", "right", "Next photo to come") : ""}`;
      if (toggle) rest = toggleHtml("fb");
    } else {
      const button = (/** @type {string} */ c) => {
        const known = Object.hasOwn(COMMANDS, c) ? COMMANDS[c] : null;
        // A command this page has no glyph for: its name alone; the glyph's box shows only while its request runs.
        if (!known) return `<button class="btn fb fb-bare" type="button" data-act="cmd" data-name="${name}" data-command="${esc(c)}">${glyph("")}<span>${esc(c)}</span></button>`;
        return known.text
          ? `<button class="btn fb" type="button" data-act="cmd" data-name="${name}" data-command="${c}" aria-label="${known.label}" title="${known.label}">${glyph(icon(known.icon, ""))}<span>${known.text}</span></button>`
          : `<button class="btn fb fb-sq" type="button" data-act="cmd" data-name="${name}" data-command="${c}" aria-label="${known.label}" title="${known.label}">${glyph(icon(known.icon, ""))}</button>`;
      };
      const main = toggle ? [toggleHtml("primary fb fb-main")] : ["pause", "resume"].filter((c) => commands.includes(c)).map(button);
      row = [...(commands.includes("prev") ? [button("prev")] : []), ...main, ...(commands.includes("next") ? [button("next")] : [])].join("");
      rest = commands.filter((c) => !["prev", "next", "pause", "resume"].includes(c)).map(button).join("");
    }
    if (sends) rest += `<button class="btn fb" type="button" data-act="send" data-name="${name}" aria-haspopup="dialog"><span>Send a photo</span></button>`;
    if (hides && !picks) rest += `<a class="btn fb" href="${photosHref(frame.name)}"><span>Hide photos</span></a>`;
    keepFocus(/** @type {HTMLElement} */ (slot.parentElement), () => {
      slot.innerHTML = row;
      more.innerHTML = rest;
    });
    slot.hidden = !row;
    setAttr(slot, "aria-label", picks ? "Choose the photo it shows next" : "Slideshow");
    more.hidden = !rest;
  }
  cq(card, ".fp-pic").hidden = !picks && !sends && !hides && commands.length === 0;
  // In a dark night Next, Previous and Resume wake the frame for a while; Pause does not. Their names say so.
  const wakes = (/** @type {string} */ command) => (frame.state?.screen === "off" && ["next", "prev", "resume"].includes(command) ? " · wakes the frame" : "");
  const button = slot.querySelector("[data-toggle]") ?? more.querySelector("[data-toggle]");
  if (button) {
    const command = playing ? "pause" : "resume";
    setAttr(button, "data-command", command);
    setAttr(button, "aria-label", `${COMMANDS[command].label}${wakes(command)}`);
    setAttr(button, "title", `${COMMANDS[command].label}${wakes(command)}`);
    const word = /** @type {HTMLElement} */ (button.querySelector(".fb-t"));
    if (word.textContent !== COMMANDS[command].text) word.textContent = COMMANDS[command].text ?? "";
  }
  for (const each of card.el.querySelectorAll(".fp-pic [data-command]:not([data-toggle])")) {
    const command = each.getAttribute("data-command") ?? "";
    if (!Object.hasOwn(COMMANDS, command)) continue;
    setAttr(each, "aria-label", `${COMMANDS[command].label}${wakes(command)}`);
    setAttr(each, "title", `${COMMANDS[command].label}${wakes(command)}`);
  }
  // How the last one went: beside the group's name (frames.css), so no line waits for it and nothing moves when it
  // comes; a failure in a line of its own under the buttons. With nothing to say the slot is empty and takes no
  // room. That commands are still on their way is the status line's. (How a change of a photo's look went is said
  // beside its own field: paintLook.)
  // What was asked for at the frame's own picture (its halves, the caption's Remove) is said under that picture
  // (PIXD-219 round 3): it is on every tab, the Picture group on Content alone, and a refusal said only there was
  // said to nobody on Display and Advanced.
  const atPicture = card.cmdNote?.at === "picture";
  paintNote(cq(card, ".fp-stage-note"), atPicture ? card.cmdNote : null);
  const slotNote = cq(card, ".dv-note");
  const note = atPicture ? null : card.cmdNote;
  paintNote(slotNote, note);
  // Beside the name there is one line: should a note ever be longer, the pointer still gets all of it.
  setAttr(slotNote, "title", note && note.tone !== "bad" ? note.text : null);
}

/**
 * Under a frame's picture: the line of what has yet to reach the frame (with test mode's time left), and, folded
 * away under it, what is for trying out: how a try went, OpenPaper's test mode switch with what it has to say. Then
 * the device's own matters.
 *
 * @param {Card} card @param {number} now
 */
function paintPanel(card, now) {
  const frame = card.frame;
  const paper = frame.type === "openpaper";
  const status = cq(card, ".fp-status");
  const rendering = data.render?.frames?.[frame.name];
  const html = paper ? `${openPaperStatusHtml(frame, now, { changesOpen: card.changesOpen })}${picturesItem(rendering)}` : statusHtml(frame, rendering);
  // The line's times tick in place (tickText); it is written anew only when something else changed.
  keepFocus(status, () => setHtml(status, html));
  status.hidden = !html;
  paintNote(cq(card, ".fp-try-note"), card.tryNote);
  if (paper) {
    // For the screen reader: said when it changes. How the frame stands when its card appears is not news.
    const said = openPaperLiveText(frame, now);
    if (card.said !== null && card.said !== said) cq(card, ".fp-live").textContent = said;
    card.said = said;
    // A switch, not a button that changes its name: it says "Test mode", and whether that is on.
    setAttr(cq(card, '[data-act="op-mode"]'), "aria-checked", String(openPaperTesting(frame, now)));
    setHtml(cq(card, ".fp-mode-hint"), openPaperModeHintHtml(frame, now));
  }
  paintAdmin(card);
}

/**
 * "Try out" is folded away (PIXD-219): what is in it is for trying, not for every day. It unfolds by itself when
 * something of it begins (a comparison, a test card, test mode, a try that went wrong), so what is up is in sight,
 * also when it was asked for from another place (Fine-tune's "Compare on the frame"); after that it stays as the
 * person leaves it.
 *
 * @param {Card} card @param {number} now
 */
function paintTry(card, now) {
  const frame = card.frame;
  const up = Boolean(frame.testCard || frame.comparison || openPaperTesting(frame, now) || card.tryNote);
  if (up && !card.tried) card.tryOpen = true;
  card.tried = up;
  setAttr(cq(card, ".fp-try"), "open", card.tryOpen ? "" : null);
}

/**
 * Fine-tune's pointer to the comparison ("Compare on the frame", or how the comparison stands), with why it could
 * not be asked for when that was tried from here.
 *
 * @param {Card} card
 */
function paintPointer(card) {
  const pointer = /** @type {HTMLElement|null|undefined} */ (card.form?.querySelector(".ft-cp"));
  if (!pointer) return;
  const note = card.tryNote?.at === "fine-tune" ? card.tryNote : null;
  keepFocus(pointer, () => setHtml(pointer, comparePointerHtml(card.frame, false, note)));
}

/**
 * The device's own matters (OpenPaper): "New password…", and the question it asks first. A new password voids the
 * old one at once and the frame stops connecting until it is entered there, so the page asks in place, as it does
 * before a frame is removed, and the dangerous button is not the one in focus.
 *
 * @param {Card} card
 */
function paintAdmin(card) {
  const name = esc(card.frame.name);
  if (card.frame.type === "openpaper") {
    const slot = cq(card, ".fp-pass");
    keepFocus(slot, () =>
      setHtml(
        slot,
        card.ask === "password"
          ? `<div class="fx-confirm" role="group" aria-label="New password for ${name}"><span>Create a new password? The frame stops connecting until you enter the new password on it.</span><span class="fx-confirm-b"><button class="btn" type="button" data-act="op-password-no" data-name="${name}">Cancel</button><button class="btn danger" type="button" data-act="op-password-yes" data-name="${name}">New password</button></span></div>`
          : `<button class="btn" type="button" data-act="op-password" data-name="${name}">New password…</button>`,
      ),
    );
  }
  paintNote(cq(card, ".fp-admin-note"), card.adminNote);
}

// --- one photo on one frame: its own look, and the choice of the next one ----------------------

/**
 * A "Look for this photo" field, set in place for a photo (the gallery's, and the one under the picture): its first
 * choice names the frame's look, its value is the photo's own look or none.
 *
 * @param {Card} card @param {HTMLSelectElement} select @param {string} guid the photo, "" for none @param {boolean} can
 * @param {string|null} [own] the photo's own look, from whoever knows better than the overview (Send a photo)
 */
function lookField(card, select, guid, can, own = guid ? card.frame.photoLooks?.[guid] : null) {
  const frame = card.frame;
  const first = select.options[0];
  const text = `As the frame: ${lookOf(frame.settings?.look).name}`;
  if (first && first.textContent !== text) first.textContent = text;
  // The photo's own save runs: the field shows what was chosen for it last, and stays as it is (disabling it
  // would take the keyboard away). Another photo's save says nothing here.
  const saving = guid ? card.looks.get(guid) : undefined;
  if (!saving) select.disabled = !can;
  const value = (saving ? saving.want : own) ?? "";
  if (select.value !== value) select.value = value;
}

/**
 * "Look for this photo" on an OpenPaper frame's page (PIXD-193), the gallery's field and request: under the
 * picture for the photo on the frame, and beside "Up next" for a photo chosen to come (PIXD-219: each field stands
 * with the photo it is for; the lines beside it say whose look that photo has, with the way back). Not while a test
 * card or a comparison is up: no photo's look is in question then.
 *
 * A field is there only once its photo's picture is on screen. Keep an open field only while its photo remains
 * there. Destroy it on a change of target so an outstanding selection can never address a new photo.
 *
 * @param {Card} card
 */
function paintLook(card) {
  const frame = card.frame;
  const next = chosenPhoto(frame);
  // How the last change of a look went stands beside the field it was made in (PIXD-219): under the picture, which
  // every tab shows, or beside "Up next"; under the picture too once "Up next" has nothing to say any more.
  const note = card.lookNote;
  const beside = note?.where === "next" && !cq(card, ".fn").hidden ? "next" : "now";
  paintNote(cq(card, ".fp-look-note"), note && beside === "now" ? note : null);
  paintNote(cq(card, ".fn-look-note"), note && beside === "next" ? note : null);
  for (const [slot, guid] of /** @type {Array<[HTMLElement, string]>} */ ([
    [cq(card, ".fp-look"), card.imgShown ? drawnPhoto(frame) : ""],
    [cq(card, ".fn-look"), next && card.nx.guid === next ? next : ""],
  ])) {
    const field = guid ? lookFieldHtml(frame, "fp-look-s") : "";
    slot.hidden = !field;
    const previous = slot.querySelector("select");
    if (previous && (!field || previous.getAttribute("data-guid") !== guid)) setHtml(slot, "");
    if (!field) continue;
    // (The same markup is not written again: setHtml.)
    keepFocus(slot, () => setHtml(slot, field));
    const select = slot.querySelector("select");
    if (!(select instanceof HTMLSelectElement)) continue;
    setAttr(select, "data-guid", guid);
    lookField(card, select, guid, !card.removing);
  }
}

/**
 * A photo's own look on a frame, or the frame's again (null): the one place that sends it.
 *
 * @param {string} name the frame @param {string} guid the photo @param {string|null} look
 * @returns {Promise<any>} `{guid, look, warning?}`
 */
function sendPhotoLook(name, guid, look) {
  return call("PATCH", `/api/v2/frames/clients/${encodeURIComponent(name)}/photos/${encodeURIComponent(guid)}/look`, { look });
}

/**
 * A photo gets a look of its own on a frame, or the frame's again (`PATCH …/photos/<guid>/look`): the one way a
 * single photo's look is saved, from the gallery and from under the picture alike.
 *
 * What is wanted is kept per photo (`card.looks`), and each photo's choices go out by themselves, one request at a
 * time: a choice made while that photo's request runs goes when it is through, and picking another photo meanwhile
 * neither drops it nor holds up the other photo's choice.
 *
 * @param {Card} card @param {string} guid the photo @param {string|null} want its look, null for the frame's
 * @returns {Promise<string|null>} "" when what is wanted is saved, else why not; null when the choice joined the
 *   request that runs for this photo (that one's outcome is the one that is said)
 */
async function savePhotoLook(card, guid, want) {
  const running = card.looks.get(guid);
  if (running) {
    // This photo's request runs: its queue sends the newest choice when that is through.
    running.want = want;
    running.dirty = true;
    return null;
  }
  const mine = { want, dirty: true };
  card.looks.set(guid, mine);
  const name = card.frame.name;
  let failed = "";
  while (mine.dirty) {
    mine.dirty = false;
    try {
      const answer = await sendPhotoLook(name, guid, mine.want);
      const looks = { ...(card.frame.photoLooks ?? {}) };
      if (typeof answer.look === "string") looks[guid] = answer.look;
      else delete looks[guid];
      card.frame = { ...card.frame, photoLooks: looks };
      if (typeof answer.warning === "string") say(answer.warning, "bad");
      failed = "";
    } catch (error) {
      // A newer choice for this photo waits: it is what counts, and it is sent next.
      failed = reason(error);
    }
  }
  card.looks.delete(guid);
  // This photo's look is saved now: why it was not, before, is no longer so.
  if (!failed && card.lookNote?.guid === guid && card.lookNote.tone === "bad") card.lookNote = null;
  return failed;
}

/**
 * A photo of the frame's page gets a look of its own, or the frame's again (PIXD-193): from "Look for this photo"
 * under the picture and beside "Up next", and from "Use the frame's look" in their lines. How it went, saved or
 * not, is said beside the field it was asked in (`where`), which is in sight whatever tab is open (PIXD-219: a
 * failure said only in the Picture group was said nowhere on Display and Advanced). That the change waits for the
 * frame is the status line's, and which look the photo gets "Up next"'s.
 *
 * @param {Card} card @param {string} guid the photo the control stood for @param {string|null} want
 * @param {"now"|"next"} [where] under the picture, or beside "Up next"
 */
async function setDrawnLook(card, guid, want, where = "now") {
  if (!guid || card.removing) return;
  const failed = await savePhotoLook(card, guid, want);
  if (failed === null) return;
  card.lookNote = failed
    ? { guid, where, text: `The look was not saved: ${failed}`, tone: "bad", until: Date.now() + 10_000 }
    : { guid, where, text: card.frame.photoLooks?.[guid] ? "Own look saved" : "The frame's look again", tone: "ok", until: Date.now() + 4000 };
  // The answer is shown at once (card.frame has it); the overview follows.
  if (data && cards.get(card.frame.name) === card) updateCard(card, card.frame, Date.now());
  await refresh();
}

/**
 * Choose the photo a frame shows next, in the gallery: the same request as Previous and Next make, with the photo
 * instead of a step. One request about the frame's picture at a time (`picking`).
 *
 * @param {string} name @param {string} guid
 * @returns {Promise<{why: string, now?: boolean}>} why it did not go through, "" when it did; `now`: the frame shows that
 *   photo already, so nothing is to come
 */
async function chooseFor(name, guid) {
  const card = cards.get(name);
  if (!card) return { why: "The frame was removed." };
  if (card.picking) return { why: "Another request about this frame's picture is on its way. Try again in a moment." };
  card.picking = true;
  let failed = "";
  let now = false;
  try {
    const answer = await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/next`, { photo: guid });
    now = !answer.next;
    const entry = data?.render?.frames?.[name];
    if (entry) entry.next = answer.next ?? null;
    card.cmdNote = null;
  } catch (error) {
    failed = `Not chosen: ${reason(error)}`;
  }
  card.picking = false;
  if (!failed) void refresh();
  return { why: failed, now };
}

/** When a photo chosen now comes to a frame, in words. @param {any} frame @param {any[]|undefined} rendered the renders it has */
function comesText(frame, rendered) {
  if (frame.type === "openpaper") return pickedText(rendered, typicalMs(renders.stats?.recent).get(String(frame.settings?.dither)));
  return `comes with the frame's next sync${typeof frame.settings?.sync_at === "string" ? ` (${frame.settings.sync_at})` : ""}`;
}

/**
 * "Send a photo" (PIXD-174, send.js): the dialog asks for the photo, and what it does to the frame's picture goes
 * through here: the look as the gallery saves one, Send and Remove as below.
 *
 * @param {Card} card
 */
function openSendFor(card) {
  openSend(card.el, card.frame, {
    policy: data?.types?.openpaper?.sent,
    send: (guid, stop, unsure) => sendPhoto(card, guid, stop, unsure),
    remove: (guid, stop, unsure) => removeSent(card, guid, stop, unsure),
    saveLook: (guid, look) => savePhotoLook(card, guid, look),
    lookField: (select, guid, can, own) => lookField(card, select, guid, can, own),
    refresh,
  });
}

/**
 * How everything stands after a request. When it failed, its answer may be all that got lost: pixdcon knows whether it
 * was carried out, and until it says so nobody else does. So this goes on asking, and ends only with what it said.
 *
 * @param {unknown} failed why the request failed, null when it did not
 * @param {AbortSignal|undefined} stop nobody waits for it any more
 * @param {() => void} unsure pixdcon does not answer: it may have been carried out or not
 */
async function settle(failed, stop, unsure) {
  while (!(await refresh()) && failed && !stop?.aborted) {
    unsure();
    await new Promise((done) => {
      setTimeout(done, POLL_BUSY_MS);
      stop?.addEventListener("abort", done, { once: true });
    });
  }
}

/**
 * An uploaded photo is the one the frame shows next: the request and the guard of a choice in the gallery.
 *
 * @param {Card} card @param {string} guid @param {AbortSignal} stop nobody waits for it any more
 * @param {() => void} unsure pixdcon does not answer: it may have been sent or not
 * @throws why it was not sent; stopped before it was known, why nobody knows
 */
async function sendPhoto(card, guid, stop, unsure) {
  if (card.picking) throw new Error("another request about this frame's picture is still running");
  const name = card.frame.name;
  /** @type {unknown} */
  let failed = null;
  card.picking = true;
  try {
    const answer = await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/next`, { photo: guid });
    const entry = data?.render?.frames?.[name];
    if (entry) entry.next = answer.next ?? null;
    card.cmdNote = answer.next ? null : { text: "The frame shows that photo now.", tone: "ok", until: Date.now() + 6000 };
  } catch (error) {
    failed = error;
  } finally {
    card.picking = false;
  }
  if (!failed && data && cards.get(name) === card) updateCard(card, card.frame, Date.now());
  await settle(failed, stop, unsure);
  if (failed && !card.frame.sent?.some((/** @type {any} */ photo) => photo.guid === guid && photo.sentAt !== null)) throw failed;
}

/**
 * A sent photo is deleted in pixdcon. One that waits for the frame no longer comes; one the frame shows gives way to
 * the album with its next fetch.
 *
 * @param {Card} card @param {string} guid @param {AbortSignal|undefined} stop nobody waits for it any more
 * @param {() => void} unsure pixdcon does not answer: it may be removed or not
 * @param {{at?: "picture"}} [at] where how it went is said (atPictureOf): asked for under the frame's picture, there
 * @returns {Promise<string>} what is left to say ("" for nothing)
 * @throws why it was not removed; stopped before it was known, why nobody knows
 */
async function removeSent(card, guid, stop, unsure, at = {}) {
  if (card.picking) throw new Error("another request about this frame's picture is still running");
  card.picking = true;
  /** @type {unknown} */
  let failed = null;
  let left = "";
  const removed = () => {
    card.cmdNote = left
      ? { text: left, tone: "bad", until: Date.now() + 10_000, ...at }
      : { text: "Sent photo removed", tone: "ok", until: Date.now() + 4000, ...at };
  };
  try {
    const answer = await call("DELETE", `/api/v2/frames/clients/${encodeURIComponent(card.frame.name)}/photos/${encodeURIComponent(guid)}`);
    if (typeof answer.warning === "string") left = answer.warning;
    removed();
  } catch (error) {
    failed = error;
  } finally {
    card.picking = false;
  }
  await settle(failed, stop, unsure);
  if (!failed) return left;
  if (card.frame.sent?.some((/** @type {any} */ photo) => photo.guid === guid)) throw failed;
  removed();
  if (data && cards.get(card.frame.name) === card) updateCard(card, card.frame, Date.now());
  return left;
}

/**
 * Where how an action went is to be said: at the frame's own picture when it was asked for there (a half of the
 * picture, the caption's Remove: the frame's own column, which every tab shows), else where it always was (the
 * Picture group, beside the buttons that are on Content).
 *
 * @param {Element|null|undefined} from the control that asked @returns {{at?: "picture"}}
 */
function atPictureOf(from) {
  return from?.closest?.(".fc-device") ? { at: "picture" } : {};
}

/** "Remove" under the picture, or beside "Up next". @param {Card} card @param {string} guid @param {Element} [from] the button that asked */
async function removeDrawn(card, guid, from) {
  if (card.picking || card.removing) return;
  const at = atPictureOf(from);
  const say = (/** @type {string} */ text) => {
    card.cmdNote = { text, tone: "bad", until: Date.now() + 20_000, ...at };
    if (data && cards.get(card.frame.name) === card) updateCard(card, card.frame, Date.now());
  };
  try {
    await removeSent(card, guid, undefined, () => say("pixdcon does not answer. Checking whether the photo was removed…"), at);
  } catch (error) {
    say(`Not removed: ${reason(error)}`);
  }
}

// --- the battery (PIXD-219; battery.js has the words): the section, its record, what a person tells of the batteries ---

/** @param {Element|null} element @returns {boolean} it is on the page and in sight: not on another tab, not in a closed card */
function seen(element) {
  return element instanceof HTMLElement && element.isConnected && element.offsetParent !== null;
}

/**
 * A frame's battery section, from the frame as last answered and from its record as far as the page has it: how
 * full and until when, that the figures are still rough, the record's curve, what a picture costs, the batteries
 * and what is told of them; and under the choices of the interval until when the batteries last with each. Every
 * slot is written only when what it shows changed, so the keyboard, an open question and the curve's crosshair
 * stay. A frame pixdcon knows no battery of has no section.
 *
 * @param {Card} card @param {number} now
 */
function paintPower(card, now) {
  const frame = card.frame;
  const power = powerOf(frame);
  const state = card.power;
  // What the page has of the record belongs to the batteries that are in (recordSig): told of other ones (new ones
  // put in, another kind), it is not theirs. It goes at once and is asked for anew, whether that asking fails or
  // an older answer comes late (askPower takes only an answer about these batteries).
  const of = recordSig(frame.power);
  if (state.record !== of) [state.record, state.points, state.sig] = [of, null, ""];
  // The days of the other intervals were reckoned for the frame as it was set (daysSig): not known for another.
  const set = daysSig(frame);
  if (state.daysOf !== set) [state.daysOf, state.days] = [set, new Map()];
  paintWhatIf(card, now);
  cq(card, ".pw").hidden = !power;
  if (!power) return;
  setHtml(cq(card, ".pw-top"), powerTopHtml(power, now));
  const note = cq(card, ".pw-note");
  setHtml(note, powerNoteHtml(power));
  note.hidden = !rough(power);
  const costs = cq(card, ".pw-costs");
  const rows = powerCostsHtml(power);
  setHtml(costs, rows);
  costs.hidden = !rows;
  paintBatteries(card);
  // The curve: the same record gives the same markup, which is then not written again (setHtml). Drawn anew (the
  // frame woke: one more measurement), the keyboard stays on it and its crosshair stands where it stood.
  state.curve = curveOf(state.points, power, now);
  const record = cq(card, ".pw-rec");
  const [hover, keys] = [state.hover, state.keys];
  let drawn = false;
  keepFocus(record, () => (drawn = setHtml(record, curveHtml(state.curve, now))));
  record.hidden = !state.curve;
  if (drawn) {
    if (!keys || record.contains(document.activeElement)) [state.hover, state.keys] = [hover, keys];
    paintHover(card);
  }
  paintNote(cq(card, ".pw-msg"), state.note);
  // For the screen reader: how the battery stands, said when that changes (not the state the card appears with).
  const said = powerLiveText(power);
  if (state.said !== null && state.said !== said) cq(card, ".pw-live").textContent = said;
  state.said = said;
}

/**
 * Which batteries are in the frame, and the two things told of them, or the question that is open (askOn: "kind",
 * "fresh"). While a word about them is on its way its buttons are marked: they take no click, and the keyboard
 * stays where it is.
 *
 * @param {Card} card
 */
function paintBatteries(card) {
  const power = powerOf(card.frame);
  const slot = cq(card, ".pw-bat");
  const ask = card.ask === "kind" || card.ask === "fresh" ? card.ask : "";
  keepFocus(slot, () => setHtml(slot, power ? powerBatteriesHtml(power, card.frame.name, Date.now(), { ask, busy: card.power.busy, kind: card.power.kind }) : ""));
}

/**
 * The choices of an e-paper frame's interval as its form stands, with the slot under them: each in minutes, Custom
 * only while it is chosen and holds a number.
 *
 * @param {Card} card
 * @returns {{slot: HTMLElement, minutes: number[], chosen: number}|null} `chosen`: the index of the one picked; null without the slot
 */
function intervalChoices(card) {
  const slot = card.form?.querySelector(".wi");
  if (!(slot instanceof HTMLElement)) return null;
  const row = slot.closest(".fs-row");
  const choices = /** @type {HTMLInputElement[]} */ ([...(row?.querySelectorAll(".ch.line input[type=radio]") ?? [])]);
  const custom = row?.querySelector("input[type=number]");
  const minutes = choices.map((choice) => {
    if (choice.value !== "custom") return Number(JSON.parse(choice.value));
    return choice.checked && custom instanceof HTMLInputElement && custom.value !== "" ? Number(custom.value) : NaN;
  });
  return { slot, minutes, chosen: choices.findIndex((choice) => choice.checked) };
}

/**
 * The intervals pixdcon is asked about along with a frame's record (`GET …/power?intervals=`): the form's choices
 * and the number in Custom, as pixdcon takes them (whole minutes from 5 to 1440, at most 12), each once.
 *
 * @param {Card} card @returns {string} "15,30,60", "" for none
 */
function intervalsAsked(card) {
  const minutes = intervalChoices(card)?.minutes ?? [];
  return [...new Set(minutes.filter((n) => Number.isInteger(n) && n >= 5 && n <= 1440))].sort((a, b) => a - b).slice(0, 12).join(",");
}

/**
 * What the days of the other intervals hang on: the batteries that are in, the frame's night, whether it is paused
 * and whether its pictures change at all (one photo to show, a test card: no picture a day at any interval;
 * pixdcon reckons each interval with them: src/frames/power.js planOf), and the measurement they start from (when
 * it was taken, the percentage, USB). With another one of any of these the days the page has are of a
 * state that is over: they go at once, and are asked for anew (PIXD-219 round 3: plugged into USB, pixdcon reckons
 * no day at all, and the days from before stood on).
 * @param {any} frame @returns {string}
 */
function daysSig(frame) {
  return JSON.stringify([recordSig(frame.power), frame.settings?.night ?? null, frame.paused === true, frame.power?.at ?? null, frame.power?.percent ?? null, frame.power?.usb ?? null, Number(frame.power?.plan?.picturesPerDay) > 0]);
}

/**
 * Under the choices of an e-paper frame's interval: until when its batteries last with each. The days are pixdcon's
 * (PIXD-219: the page reckons none): the one of the interval the frame is set to comes with the frame itself
 * (`power.empty`), the others with its record (askPower, `?intervals=`). A choice pixdcon has not said a day for
 * has none: a number just typed into Custom, until it was asked about.
 *
 * @param {Card} card @param {number} now
 */
function paintWhatIf(card, now) {
  const row = intervalChoices(card);
  if (!row) return;
  const frame = card.frame;
  const power = powerOf(frame);
  const days = card.power.days;
  const saved = Number(frame.settings?.interval_min);
  // Only a battery pixdcon reckons a plan for has days (an OpenPaper's). The day of the interval the frame is set
  // to is there with the frame, so the row stands from the first paint; the others' come in as pixdcon says them.
  // Nothing is left to stretch once the batteries are empty. And where pixdcon says no day for the frame as it is
  // set (on USB, a frame not heard of), it says none for any other interval: the row has nothing to say.
  const known = Boolean(frame.power) && power && !asksKind(power) && Boolean(power.plan) && power.percent !== 0 && Boolean(power.empty);
  const html = known ? whatIfHtml(row.minutes.map((n) => (n === saved ? (power.empty ?? null) : (days.get(n) ?? null))), row.chosen, now, { paused: power.plan?.paused === true, rough: rough(power) }) : "";
  setHtml(row.slot, html);
  row.slot.hidden = !html;
}

/**
 * Whether a frame's record is to be asked for now: only pixdcon's own `power` has one, and only while the battery
 * section is in sight (the interval's choices are on the same tab). When what it was asked for changed (the frame
 * woke, other batteries, another night), with the overview's busy rhythm; after a while when it could not be had;
 * and, quietly, for a number typed into the interval's Custom field that pixdcon was not asked about, once that
 * has stood for a moment (TYPED_MS: not with every key).
 *
 * @param {Card} card @param {number} now
 */
function powerDue(card, now) {
  const state = card.power;
  if (!card.frame.power || state.asking || !seen(card.el.querySelector(".pw"))) return false;
  if (askSig(card.frame) !== state.sig) return now - state.askedAt >= POLL_BUSY_MS;
  if (state.error) return now - state.askedAt >= 60_000;
  return intervalsAsked(card) !== state.asked && now - state.typedAt >= TYPED_MS && now - state.askedAt >= TYPED_MS;
}

/** @param {any} frame @returns {string} what a frame's record and the days of its intervals were asked for */
function askSig(frame) {
  return `${powerSig(frame.power)}${daysSig(frame)}`;
}

/**
 * Ask pixdcon for a frame's record (`GET …/power`): the points the curve is drawn from, and until when the batteries
 * last with each interval the form offers (`?intervals=`). One question per card at a time. A record that could
 * not be had leaves the one the page has; it is asked for again after a while.
 *
 * Only an answer about the batteries the frame has now is taken (recordSig): one that was asked before they were
 * changed tells of the ones before, and is dropped; the record is then asked for again.
 *
 * @param {Card} card
 */
async function askPower(card) {
  const state = card.power;
  const name = card.frame.name;
  const sig = askSig(card.frame);
  const set = daysSig(card.frame);
  const intervals = intervalsAsked(card);
  state.asking = true;
  state.askedAt = Date.now();
  try {
    const answer = await call("GET", `/api/v2/frames/clients/${encodeURIComponent(name)}/power?intervals=${intervals}`);
    if (recordSig(answer.power) !== recordSig(card.frame.power)) state.error = "the answer is about other batteries";
    else {
      state.points = Array.isArray(answer.points) ? answer.points : [];
      // (Set another way while this was asked: its days are not for the frame as it is now, and it is asked again.)
      if (daysSig(card.frame) === set) state.days = new Map((Array.isArray(answer.intervals) ? answer.intervals : []).map((/** @type {any} */ one) => [Number(one?.interval_min), one?.empty ?? null]));
      state.error = "";
    }
  } catch (error) {
    state.error = reason(error);
  }
  // Asked for the frame as it stood then: when it stands another way by now (askSig), it is asked again shortly.
  [state.sig, state.asked, state.asking] = [sig, intervals, false];
  if (data && root?.isConnected && cards.get(name) === card) paintPower(card, Date.now());
}

/**
 * What a person tells of a frame's batteries (`POST …/power`): their kind, and that new ones were put in.
 *
 * "Another kind" and "New batteries put in" open their question in place ("pw-kind", "pw-fresh"; askOn: one
 * question per card), "pw-no" takes back the one in sight, and "pw-pick" chooses the kind of the new batteries
 * inside its question. Only two actions send: a kind ("pw-kind-set", which is also the answer to the question a
 * frame asks while its batteries' kind was never told), and "pw-fresh-yes", only from its open question. One
 * request at a time per card: a double click sends once. pixdcon's answer is the battery as it stands now and is
 * shown at once; the overview follows. A request that failed leaves the question open, to be asked again.
 *
 * @param {string} act @param {Card} card @param {HTMLElement} button
 */
async function powerAction(act, card, button) {
  const state = card.power;
  const name = card.frame.name;
  if (card.removing || state.busy) return;
  if (act === "pw-kind" || act === "pw-fresh") {
    state.note = null;
    state.kind = null;
    askOn(card, act === "pw-kind" ? "kind" : "fresh");
    cq(card, '.pw-bat [data-act="pw-no"]')?.focus();
    return;
  }
  if (act === "pw-no") {
    const was = card.ask;
    if (was !== "kind" && was !== "fresh") return;
    askOn(card, "");
    cq(card, `[data-act="${ASKS[was]}"]`)?.focus();
    return;
  }
  if (act === "pw-pick") {
    if (card.ask !== "fresh") return;
    state.kind = button.dataset.kind ?? null;
    paintBatteries(card);
    return;
  }
  const fresh = act === "pw-fresh-yes";
  if ((!fresh && act !== "pw-kind-set") || (fresh && card.ask !== "fresh")) return;
  const kind = fresh ? (state.kind ?? powerOf(card.frame)?.batteries?.kind ?? null) : (button.dataset.kind ?? null);
  if (!fresh && !kind) return;
  state.busy = true;
  state.note = null;
  paintBatteries(card);
  try {
    const answer = await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/power`, fresh ? { batteries: kind ? { kind, fresh: true } : { fresh: true } } : { batteries: { kind } });
    if (answer.power && typeof answer.power === "object") tellPower(card, answer.power);
    if (card.ask === "kind" || card.ask === "fresh") card.ask = "";
    state.kind = null;
    state.note = { text: fresh ? "New batteries: the record starts anew" : "Kind of batteries saved", tone: "ok", until: Date.now() + 6000 };
    if (typeof answer.warning === "string") say(answer.warning, "bad"); // in effect, not on disk yet (PIXD-158)
  } catch (error) {
    state.note = { text: `Not saved: ${reason(error)}`, tone: "bad", until: Date.now() + 10_000 };
  }
  state.busy = false;
  // The answer is shown at once (card.frame has it); the overview follows.
  if (data && cards.get(name) === card) {
    updateCard(card, card.frame, Date.now());
    // The question is gone with its buttons: the keyboard goes to what stands in its place.
    if (!card.el.contains(document.activeElement)) /** @type {HTMLElement|null} */ (card.el.querySelector('.pw-bat [data-act="pw-fresh"], .pw-bat [data-act="pw-no"], .pw-bat button'))?.focus();
  }
  await refresh();
}

/**
 * pixdcon's answer to a word about the batteries is how the battery stands now. It goes into the overview the page
 * holds, not only into the card: every paint is made from that overview (render), also the one after an overview
 * that could not be had, and the Display Admin's list reads the same answer (shared.js). And an overview that was
 * asked before this answer is older than it: it is dropped when it comes, as one that a newer one overtook
 * (`answered`). Without both a saved change went back on screen to the batteries before (PIXD-219).
 *
 * @param {Card} card @param {any} power
 */
function tellPower(card, power) {
  card.frame = { ...card.frame, power };
  const at = (data?.clients ?? []).findIndex((/** @type {any} */ frame) => frame.name === card.frame.name);
  if (at >= 0) data.clients[at] = card.frame;
  answered = asked;
}

/**
 * The curve's crosshair: a hairline at the place the pointer or the keyboard is at, a dot on the curve there, and
 * what the record says at it (battery.js curveAt): the measurement nearest to it, or right of the newest one what
 * the reckoned line says of that day. The words are written as text.
 *
 * @param {Card} card
 */
function paintHover(card) {
  const state = card.power;
  const plot = card.el.querySelector(".pw-plot");
  if (!(plot instanceof HTMLElement)) return;
  const [cross, dotAt, tip] = /** @type {HTMLElement[]} */ ([".pw-cross", ".pw-at", ".pw-tip"].map((selector) => plot.querySelector(selector)));
  const on = Boolean(state.curve) && state.hover !== null;
  for (const element of [cross, dotAt, tip]) element.hidden = !on;
  setAttr(plot, "data-on", on ? "" : null);
  if (!on || !state.curve || state.hover === null) return;
  const here = curveAt(state.curve, state.hover, Date.now());
  cross.style.left = dotAt.style.left = tip.style.left = `${here.x.toFixed(2)}%`;
  dotAt.style.top = `${here.y.toFixed(2)}%`;
  setAttr(dotAt, "data-reckoned", here.reckoned ? "" : null);
  // Beside the hairline, on the side that has room.
  setAttr(tip, "data-side", here.x > 55 ? "l" : "r");
  const value = document.createElement("b");
  value.textContent = here.value;
  tip.replaceChildren(value, ` ${here.when}`);
  // What the keyboard reads out; the pointer's readout is not announced.
  if (state.keys) cq(card, ".pw-live").textContent = `${here.value}, ${here.when}`;
}

/** @param {Event} event the pointer moved over the page's part: over a curve its crosshair follows, off it the crosshair goes */
function onPointerMove(event) {
  const plot = event.target instanceof Element ? event.target.closest(".pw-plot") : null;
  for (const card of cards.values()) {
    const state = card.power;
    const mine = plot instanceof HTMLElement && card.el.contains(plot);
    if (!mine && (state.hover === null || state.keys)) continue;
    if (mine) {
      const box = plot.getBoundingClientRect();
      [state.hover, state.keys] = [box.width > 0 ? (/** @type {PointerEvent} */ (event).clientX - box.left) / box.width : null, false];
    } else state.hover = null;
    paintHover(card);
  }
}

/** @param {Event} event the pointer left an element (captured: it does not bubble): leaving a curve takes its crosshair away */
function onPointerLeave(event) {
  const plot = event.target;
  if (!(plot instanceof HTMLElement) || plot.closest(".pw-plot") !== plot) return;
  const card = cards.get(plot.closest("[data-frame]")?.getAttribute("data-frame") ?? "");
  if (!card || card.power.keys || card.power.hover === null) return;
  card.power.hover = null;
  paintHover(card);
}

/**
 * The curve by keyboard: the arrows move its crosshair a step (Home and End to its ends), from the newest
 * measurement, and what stands there is read out.
 *
 * @param {Card} card @param {string} key @returns {boolean} the key was the curve's
 */
function stepCurve(card, key) {
  const state = card.power;
  if (!state.curve || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return false;
  const from = state.hover ?? (state.curve.last ? state.curve.last.x / 100 : 1);
  state.hover = key === "Home" ? 0 : key === "End" ? 1 : Math.max(0, Math.min(1, from + (key === "ArrowLeft" ? -1 : 1) / 48));
  state.keys = true;
  paintHover(card);
  return true;
}

/**
 * The head's battery chip leads to "…/battery" (parts.js headChipsHtml): the frame's Battery section is brought
 * into view and gets the keyboard. The address did its work then and gives way to the frame's own, so the chip
 * leads here again. Not before the section is on the page: it is tried again with the next paint and by the
 * page's ticker, so a page that is opened with this address gets there within a second of being ready.
 */
function goPower() {
  const match = /^#\/displays\/(~[^/]+)\/battery$/.exec(window.location.hash);
  if (!match || !data) return;
  const card = cards.get(decodeURIComponent(match[1]).slice(1));
  const section = card?.el.querySelector(".pw");
  if (!card || !(section instanceof HTMLElement)) return;
  if (!seen(section)) {
    // No battery is known of this frame, or its card is not the one on show: the address has nothing to lead to.
    if (card.el.hasAttribute("data-admin-on")) window.history.replaceState(null, "", `#/displays/${match[1]}`);
    return;
  }
  window.history.replaceState(null, "", `#/displays/${match[1]}`);
  section.scrollIntoView({ block: "start", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  /** @type {HTMLElement|null} */ (section.querySelector("h4"))?.focus({ preventScroll: true });
}

// --- an OpenPaper frame's renders (PIXD-190): samples, the comparison, Rendering and Render cache -------------

/** @returns {Record<string, any>|undefined} what each look sets (`types.openpaper.looks`) */
function looksOf() {
  return data?.types?.openpaper?.looks;
}

/**
 * A part of a card's form that is in sight: not on another tab of the Display Admin, not in a closed card, not
 * folded away.
 *
 * @param {Card} card @param {string} selector @returns {HTMLElement|null}
 */
function inSight(card, selector) {
  const element = card.form?.querySelector(selector);
  return element instanceof HTMLElement && element.isConnected && element.offsetParent !== null ? element : null;
}

/**
 * What an OpenPaper frame's card says of its renders, from the frame as last answered and from what the page knows
 * of the renders: the caption under its picture (what is on the frame now, and in whose look), the alert when its
 * next picture was not rendered, the comparison block, and in its form the comparison's pointer and quarter marks, how long each method takes, the samples, and
 * the Rendering and Render cache sections. Every slot is written only when what it shows changed.
 *
 * @param {Card} card @param {number} now
 */
function paintPaper(card, now) {
  const frame = card.frame;
  const looks = looksOf();
  const caption = cq(card, ".dv-cap");
  keepFocus(caption, () => setHtml(caption, paperCaptionHtml(frame, data.render?.frames?.[frame.name], { looks, total: Number(data.album?.photos) || 0, now })));
  // Under it the look of the photo the caption is about, and beside "Up next" that of a photo chosen to come.
  paintLook(card);
  const alert = cq(card, ".fc-ralert");
  const why = renderAlertHtml(frame, looks);
  keepFocus(alert, () => setHtml(alert, why));
  alert.hidden = !why;
  // How the last step went stands in the block's line while nothing newer does: a failure always, a choice until a
  // new comparison is up.
  const note = card.cpNote && (card.cpNote.tone === "bad" || !frame.comparison) ? card.cpNote : null;
  const block = cq(card, ".cp");
  // The photo a comparison would be of (compareTarget: the one that is to come, else the frame's own) is named in
  // the block before it is sent. It may have a look of its own, which sets its method: that is the one marked
  // "Current".
  const target = compareTarget(frame, data.render?.frames?.[frame.name]);
  const ownLook = target ? frame.photoLooks?.[target.guid] : undefined;
  keepFocus(block, () => setHtml(block, compareHtml(frame, now, { note, target, current: ownLook ? looks?.[ownLook]?.dither : undefined })));
  // For the screen reader: the comparison's state, said when it changes (not the state the card appears with).
  const heard = compareLiveText(frame, note);
  if (card.cpSaid !== null && card.cpSaid !== heard) cq(card, ".cp-live").textContent = heard;
  card.cpSaid = heard;
  const form = card.form;
  if (!form) return;
  paintPointer(card);
  // While a comparison is on its way or on the frame, each compared method says which quarter is its own.
  for (const mark of form.querySelectorAll(".mx-q")) {
    const quarter = quarterOf(frame, mark.getAttribute("data-m") ?? "");
    setAttr(mark, "hidden", quarter < 0 ? "" : null);
    if (quarter < 0) continue;
    const fill = mark.querySelector("rect:last-child");
    setAttr(fill, "x", quarter % 2 ? "7" : "1.5");
    setAttr(fill, "y", quarter > 1 ? "7" : "1.5");
    const title = mark.querySelector("title");
    if (title && title.textContent !== quarterText(quarter)) title.textContent = quarterText(quarter);
  }
  // How long one picture takes with each method, from the last renders; a method none of them used says nothing.
  const typical = typicalMs(renders.stats?.recent);
  for (const row of form.querySelectorAll(".mx-o")) {
    const ms = typical.get(row.getAttribute("data-m") ?? "");
    const text = ms ? `~${Math.max(1, Math.round(ms / 1000))} s` : "";
    const slot = row.querySelector(".mx-ms");
    if (slot && slot.textContent !== text) slot.textContent = text;
  }
  paintSamples(card);
  paintRenders(card);
  // "See Rendering" was asked from another tab: once the section is in sight, it is brought there.
  if (card.el.hasAttribute("data-go-rendering") && inSight(card, '[data-group="rendering"]')) showRendering(card);
}

/**
 * @param {any} sample a sample of the answer, or nothing @param {string} error why the answer could not be had
 * @param {boolean} [nopic] its render is there, but its small picture could not be loaded
 * @returns {[string, string]} the words on a sample without its picture, and what the pointer is told
 */
function sampleWord(sample, error, nopic = false) {
  if (!sample) return error ? ["No sample", error] : ["", ""];
  if (sample.state === "rendering") return [`Rendering…${typeof sample.progress === "number" ? ` ${Math.round(sample.progress * 100)} %` : ""}`, ""];
  if (sample.state === "queued") return ["Queued", "It is rendered when the renderer is free"];
  if (sample.state === "missing") return ["Waiting", "Not rendered yet"];
  if (sample.state === "failed") return [`Not rendered: ${String(sample.error ?? "the render failed")}`, "pixdcon tries again by itself after a pause"];
  if (nopic) return ["Picture not loaded", "Its small picture could not be loaded; it is tried again"];
  return ["", ""];
}

/**
 * The samples' pictures, from pixdcon's answer: a sample whose render is ready gets its two small pictures (they
 * show once they loaded: onPicture); one that is not says how it stands, and shows no picture of another setting.
 * A look's card says it over its picture's place, a mixing method in its row, where the two small boxes have no room
 * for words. Under the looks' hint: whose photo the samples are of.
 *
 * A small picture that could not be loaded (`card.samples.pics`) has no address between its tries, so nothing broken
 * shows; its sample says "Picture not loaded", and it is asked for again when its pause is over, while the looks
 * are in sight and its own box is too: a narrow form shows the looks and hides the methods' pictures (frames.css,
 * below 340 px), and a picture nobody sees is not tried again (`away`; samplesDue asks nothing for its sake either).
 * A render that is the sample of two boxes has one address for both: it is tried again while one of them is in
 * sight, and only a box in sight is given the try.
 *
 * @param {Card} card
 */
function paintSamples(card) {
  const form = card.form;
  if (!form) return;
  const { answer, error, pics } = card.samples;
  const turn = Number(answer?.turn) || 0;
  const now = Date.now();
  // Out of sight (another tab, a closed card) nothing is tried again: this runs with every answer of the overview,
  // for every card. A try that was due starts when the looks are in sight again.
  const shown = inSight(card, ".lk-grid") !== null;
  /** @type {Set<string>} */
  const wanted = new Set();
  // One render can be the sample of two boxes (Natural and its own method, Feedback), so two boxes can ask for one
  // address, and one of them may be out of sight. The address is in sight when one of its boxes is: every box in
  // sight says so below.
  for (const bad of pics.values()) bad.away = true;
  for (const box of form.querySelectorAll("[data-sample]")) {
    // The box itself may be out of sight while the looks are not (the methods' pictures in a narrow form).
    const seen = shown && !(box instanceof HTMLElement && box.offsetParent === null);
    const [kind, id] = (box.getAttribute("data-sample") ?? "").split(":");
    const sample = kind === "look" ? answer?.looks?.[id] : answer?.methods?.[id];
    const ready = sample?.state === "ready" && typeof sample.id === "string";
    const [view, dots] = box.querySelectorAll("img");
    let nopic = false;
    for (const [img, mark, own] of /** @type {Array<[Element|undefined, string, string|null]>} */ ([
      [view, "data-loaded", ready ? sampleSrc(sample.id, turn, false, sample.geometry) : null],
      [dots, "data-dots", ready ? sampleSrc(sample.id, turn, true, sample.geometry) : null],
    ])) {
      if (!img) continue;
      let src = own;
      const bad = own ? pics.get(own) : undefined;
      if (own) wanted.add(own);
      if (own && bad) {
        // Its pause is over: one more try, under an address of its own (the failed one is not asked for from memory).
        // A try that went through stays the picture's address: it is on screen, and nothing is loaded anew.
        if (seen) bad.away = false;
        if (seen && !bad.ok && !bad.trying && now >= bad.retryAt) bad.trying = `${own}&t=${bad.fails}`;
        // A box out of sight is given no try, also not the one another box of the same render started. One it has
        // stays (it began in sight, and its picture may be on its way).
        src = (seen || img.getAttribute("src") === bad.trying) && bad.trying ? bad.trying : null;
        if (!bad.ok && mark === "data-loaded") nopic = true;
      }
      if (img.getAttribute("src") === src) continue;
      // Another render, or none: what is on screen is of a setting that no longer applies.
      box.removeAttribute(mark);
      setAttr(img, "src", src);
    }
    const state = sample ? (nopic ? "nopic" : sample.state) : error ? "failed" : "wait";
    setAttr(box, "data-state", state);
    const [word, title] = sampleWord(sample, error, nopic);
    const wait = box.querySelector(".lk-wait");
    if (wait && wait.textContent !== word) wait.textContent = word;
    // A method's row: the same words under its name.
    const row = kind === "dither" ? box.closest(".mx-o") : null;
    const said = row?.querySelector(".mx-st");
    if (said && said.textContent !== word) said.textContent = word;
    if (row) setAttr(row, "data-sample-state", word ? state : null);
    setAttr(box, "title", title || null);
  }
  // A picture that is no longer asked for (another render, another photo) is not tried again.
  for (const address of pics.keys()) if (!wanted.has(address)) pics.delete(address);
  const line = form.querySelector(".lk-of");
  if (!line) return;
  const own = answer ? card.frame.photoLooks?.[answer.guid] : undefined;
  const day = taken(answer?.taken);
  const text = answer
    ? `Samples: ${day ? `the photo taken ${day}` : "the frame's photo"}.${own ? ` It has its own look (${lookOf(own).name}); the frame's look applies to the other photos.` : ""}`
    : error
      ? `No samples: ${error}`
      : "";
  if (line.textContent !== text) line.textContent = text;
}

/** @param {Card} card @returns {string} what a card's samples are asked for: the frame's settings, its photo and how it hangs, and whether the methods are in sight */
function sampleSig(card) {
  const frame = card.frame;
  const rendering = data?.render?.frames?.[frame.name];
  const fine = card.form?.querySelector("details.ft");
  return JSON.stringify([
    frame.settingsRev,
    frame.comparison?.guid ?? "",
    rendering?.next?.guid ?? "",
    rendering?.showing?.guid ?? "",
    // (The key of today's render says a crop that was edited too.)
    rendering?.next?.previewKey ?? "",
    rendering?.showing?.previewKey ?? "",
    frame.effectiveOrientation?.buffer ?? "",
    // The crop of the frame's picture and of what comes: a render made anew under its key (a refreshed focus) is
    // another picture, and the samples are that render too.
    frame.handed?.geometry ?? "",
    frame.upcoming?.geometry ?? "",
    // (Last: askSamples reads it off the end.)
    fine instanceof HTMLDetailsElement && fine.open,
  ]);
}

/**
 * Whether a card's samples are to be asked for now: only while its looks are in sight; when what they are asked for
 * changed; while one is on its way, with the overview's busy rhythm; when a small picture could not be loaded (at
 * once: its render may be gone, and pixdcon says so; and again for each new try, unless no box of it is in sight:
 * no try starts for it then, so there is nothing to ask for); and after a while when one failed or the answer
 * could not be had.
 *
 * @param {Card} card @param {number} now
 */
function samplesDue(card, now) {
  const state = card.samples;
  if (card.frame.type !== "openpaper" || state.asking || !inSight(card, ".lk-grid")) return false;
  if (sampleSig(card) !== state.sig) return true;
  if (state.again || [...state.pics.values()].some((bad) => !bad.ok && !bad.trying && !bad.away && now >= bad.retryAt)) return true;
  const all = state.answer ? [...Object.values(state.answer.looks ?? {}), ...Object.values(state.answer.methods ?? {})] : [];
  if (all.some((/** @type {any} */ sample) => ["queued", "rendering", "missing"].includes(sample.state))) return now - state.askedAt >= POLL_BUSY_MS;
  return (!state.answer || all.some((/** @type {any} */ sample) => sample.state === "failed")) && now - state.askedAt >= 60_000;
}

/**
 * Ask pixdcon which renders a card's samples are (`GET …/samples`; with the methods once Fine-tune is unfolded).
 * Asking starts the renders that are missing and holds them for this page (`consumer`) until a while after its last
 * question. One question per card at a time; the answer is shown as the answer to what was asked.
 *
 * @param {Card} card
 */
async function askSamples(card) {
  const state = card.samples;
  const sig = sampleSig(card);
  const name = card.frame.name;
  state.asking = true;
  state.again = false;
  state.askedAt = Date.now();
  try {
    state.answer = JSON.parse(sig).at(-1)
      ? await call("GET", `/api/v2/frames/clients/${encodeURIComponent(name)}/samples?consumer=${CONSUMER}&methods=1`)
      : await call("GET", `/api/v2/frames/clients/${encodeURIComponent(name)}/samples?consumer=${CONSUMER}`);
    state.error = "";
  } catch (error) {
    state.error = reason(error);
    // Of other settings or another photo: not shown as this one's.
    if (sig !== state.sig) state.answer = null;
  }
  state.sig = sig;
  state.asking = false;
  if (data && root?.isConnected && cards.get(name) === card) paintSamples(card);
}

/**
 * A sample's small picture arrived or could not be had (onPicture). Loaded: it shows, and what was counted against
 * its address is forgotten. Not loaded: nothing of it shows; it is counted, its next try is put off (2 s, doubled
 * each time, a minute at most), and pixdcon is asked at once whether the render is still there: a render that left
 * the cache meanwhile comes back as "not rendered yet" and is rendered again, instead of a picture that never comes.
 *
 * @param {HTMLImageElement} img @param {boolean} failed
 */
function samplePicture(img, failed) {
  const box = /** @type {Element} */ (img.closest("[data-sample]"));
  const mark = box.querySelector("img") === img ? "data-loaded" : "data-dots";
  const src = img.getAttribute("src");
  if (!src) {
    box.removeAttribute(mark);
    return;
  }
  const card = cards.get(img.closest("[data-frame]")?.getAttribute("data-frame") ?? "");
  const address = src.replace(/&t=\d+$/, "");
  setAttr(box, mark, failed ? null : "");
  if (!card) return;
  const pics = card.samples.pics;
  const bad = pics.get(address);
  if (!failed) {
    // Under its own address: nothing is counted any more. Under a try's: that address stays the picture's.
    if (bad && src !== address) bad.ok = true;
    else pics.delete(address);
  } else {
    const fails = (bad?.fails ?? 0) + 1;
    pics.set(address, { fails, retryAt: Date.now() + Math.min(SAMPLE_PIC_RETRY_MAX_MS, SAMPLE_PIC_RETRY_MS * 2 ** (fails - 1)), trying: "", ok: false, away: false });
    card.samples.again = true;
  }
  if (data && root?.isConnected) paintSamples(card);
}

/** @param {number} now whether the renders of all frames are to be asked for: only while a card shows them */
function rendersDue(now) {
  if (renders.asking || !data) return false;
  if (![...cards.values()].some((card) => card.frame.type === "openpaper" && inSight(card, '[data-group="rendering"]'))) return false;
  const busy = !renders.stats || (renders.stats.queue ?? []).length > 0 || pollEvery() === POLL_BUSY_MS;
  return now - renders.askedAt >= (busy ? POLL_BUSY_MS : POLL_MS);
}

/**
 * Ask pixdcon how the renders stand (`GET /render-cache`), and the cache by photo when its totals, the frames'
 * pictures or the list's length changed (`GET /render-cache/photos`). One question at a time.
 *
 * `renders.list` and `renders.pin` are what the section shows. The list changes only here at the end, together
 * with the kept row and in the turn that paints them (the row changes also where a question opens or closes, and
 * is painted there). A new list is held back while the kept row is brought up to date for it (repin asks pixdcon):
 * until then the section shows the list it showed, and a button on it finds its own row in `renders.list`
 * (cacheAction). Were the list to change first, a question asked on a row of the list still shown would find no row.
 */
async function askRenders() {
  if (renders.asking) return;
  renders.asking = true;
  renders.askedAt = Date.now();
  try {
    const stats = await call("GET", "/api/v2/frames/render-cache");
    const sig = JSON.stringify([stats.entries, stats.bytes, renders.many, (data?.clients ?? []).map((/** @type {any} */ c) => c.render?.id ?? "")]);
    if (sig !== renders.listSig || !renders.list) {
      const list = renders.many
        ? await call("GET", `/api/v2/frames/render-cache/photos?limit=${CACHE_MANY}`)
        : await call("GET", `/api/v2/frames/render-cache/photos?limit=${CACHE_FEW}`);
      const pin = await repin(list);
      renders.list = list;
      renders.pin = pin;
      renders.listSig = sig;
    }
    renders.stats = stats;
    renders.error = "";
  } catch (error) {
    renders.error = reason(error);
  }
  renders.asking = false;
  paintAllRenders();
}

/** @returns {string} the photo whose deletion is asked or runs; "" for none and for "all" */
function askedPhoto() {
  const guid = renders.busy || renders.ask;
  return guid === "all" ? "" : guid;
}

/**
 * The list is a page of the cache, the largest photos first, asked anew whenever the cache changed. A photo whose
 * deletion is asked may have left that page meanwhile (another photo's renders grew past it): its question, its
 * Cancel and its button must not go with it. So the asked photo's row is kept beside the list from the moment of
 * the question (`renders.pin`, cacheAction) and shown whenever the list does not have it (cacheHtml), until the
 * question is answered or taken back.
 *
 * Here, for a new list that is not shown yet: the kept row as it is to be shown with that list. From the list
 * while the photo is on it; else from the photo's renders as they are now (`GET /photos/<guid>/renders`), so the
 * question names what would be deleted. When that cannot be had the row stays as it was known. A photo that has no
 * renders any more has nothing to delete: its question closes, and the section says why.
 *
 * The question may change while the renders are asked for (answered, taken back, or asked of another row of the
 * list still shown): the row is then worked out for the question as it is now, against the same new list.
 *
 * @param {any} list the cache by photo as pixdcon just answered it
 * @returns {Promise<any>} the row to keep beside that list; null for none
 */
async function repin(list) {
  for (let round = 0; round < 4; round++) {
    const guid = askedPhoto();
    if (!guid) return null;
    const listed = (list?.photos ?? []).find((/** @type {any} */ photo) => photo.guid === guid);
    if (listed) return listed;
    /** @type {any} */
    let rows = null;
    try {
      rows = await call("GET", `/api/v2/frames/photos/${encodeURIComponent(guid)}/renders`);
    } catch {
      // pixdcon does not answer: the row stays as it was known (below).
    }
    // Another question meanwhile: this answer is not its row.
    if (askedPhoto() !== guid) continue;
    if (!Array.isArray(rows)) break;
    if (rows.length === 0) {
      if (renders.ask === guid) {
        renders.ask = "";
        renders.askOn = "";
        renders.note = { text: "Nothing to delete: that photo has no renders any more", tone: "ok", until: Date.now() + 12_000 };
      }
      return null;
    }
    return { guid, taken: renders.pin?.guid === guid ? renders.pin.taken : null, bytes: rows.reduce((/** @type {number} */ sum, /** @type {any} */ row) => sum + (Number(row.bytes) || 0), 0), renders: rows };
  }
  // As it was known when its question was asked (cacheAction took it from what was shown).
  return renders.pin?.guid === askedPhoto() ? renders.pin : null;
}

/** What the page knows of the renders changed: every OpenPaper card says it anew (slots that show the same stay). */
function paintAllRenders() {
  if (!data || !root?.isConnected) return;
  const now = Date.now();
  for (const card of cards.values()) if (card.frame.type === "openpaper") paintPaper(card, now);
}

/**
 * The Rendering and Render cache sections of a card's form. The queue's slot is written anew whenever it changed,
 * which is every answer while a render runs. "Last renders" is not part of it: its element stays (settings.js wrote
 * it once), only its list's rows and its count change, so the keyboard stays on its summary and it stays folded or
 * unfolded as the person left it.
 *
 * @param {Card} card
 */
function paintRenders(card) {
  const form = card.form;
  if (!form) return;
  const name = card.frame.name;
  const view = { name, clients: data?.clients ?? [], looks: looksOf(), error: renders.error };
  const queue = form.querySelector('[data-group="rendering"]');
  const slot = queue?.querySelector(".rq");
  if (queue && slot) {
    const sum = queue.querySelector(".rg-sum");
    const text = queueSummary(renders.stats);
    if (sum && sum.textContent !== text) sum.textContent = text;
    keepFocus(slot, () => setHtml(slot, queueHtml(renders.stats, view)));
    const recent = queue.querySelector("details.rq-recent");
    if (recent) {
      const last = recentHtml(renders.stats, view);
      setHtml(recent.querySelector("ul"), last.rows);
      const count = recent.querySelector(".rq-recent-n");
      if (count && count.textContent !== String(last.count)) count.textContent = String(last.count);
      setAttr(recent, "hidden", last.count ? null : "");
    }
  }
  const cache = form.querySelector('[data-group="cache"]');
  const list = cache?.querySelector(".rc-slot");
  if (cache && list) {
    const sum = cache.querySelector(".rg-sum");
    if (sum && sum.textContent !== "Shared by all frames") sum.textContent = "Shared by all frames";
    keepFocus(list, () => setHtml(list, cacheHtml(renders.stats, renders.list, { ...view, ask: renders.askOn === name ? renders.ask : "", many: renders.many, busy: renders.busy, note: renders.note, pin: renders.pin })));
    // How a deletion went, for the screen reader: a line that stays, its text changes (the list is written anew).
    const live = cache.querySelector(".rg-live");
    const heard = renders.note?.text ?? "";
    if (live && live.textContent !== heard) live.textContent = heard;
  }
}

/** Bring a card's Rendering section into view ("See Rendering" in the alert); from another tab of the Display Admin, its Settings tab first. @param {Card} card */
function showRendering(card) {
  const section = inSight(card, '[data-group="rendering"]');
  if (!section) {
    // The tab's address is the Display Admin's (web/js/view/displays-model.js: a frame's id is "~<name>").
    if (card.el.closest("[data-admin-frames]")) {
      card.el.setAttribute("data-go-rendering", "");
      window.location.hash = `#/displays/${encodeURIComponent(`~${card.frame.name}`).replace("%7E", "~")}/settings`;
    }
    return;
  }
  card.el.removeAttribute("data-go-rendering");
  section.scrollIntoView({ block: "start", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  /** @type {HTMLElement|null} */ (section.querySelector("h5"))?.focus({ preventScroll: true });
}

/** The cache's question before a deletion, taken back (its Cancel, or Escape); the keyboard goes back to the button that asked. @returns {boolean} true when it was open */
function closeCacheAsk() {
  if (!renders.ask || renders.busy) return false;
  const was = renders.ask;
  const card = cards.get(renders.askOn);
  renders.ask = "";
  renders.askOn = "";
  renders.pin = null;
  paintAllRenders();
  /** @type {HTMLElement|null|undefined} */ (card?.form?.querySelector(was === "all" ? '[data-act="rc-all-ask"]' : `[data-act="rc-ask"][data-guid="${CSS.escape(was)}"]`))?.focus();
  return true;
}

/**
 * The Render cache section's actions: the long list, and the two deletions. A deletion asks first, in place, with
 * the keyboard on Cancel; only the open question's own button deletes, and once. The outcome is one line in the
 * section; what the frames need is rendered again by pixdcon, which the Rendering section shows.
 *
 * @param {string} act @param {Card} card @param {HTMLElement} button
 */
async function cacheAction(act, card, button) {
  const name = card.frame.name;
  if (renders.busy) return;
  if (act === "rc-more") {
    renders.many = !renders.many;
    await askRenders();
    return;
  }
  if (act === "rc-ask" || act === "rc-all-ask") {
    const what = act === "rc-ask" ? (button.dataset.guid ?? "") : "all";
    // The row of the button, as the section shows it: `renders.list` and `renders.pin` are what is shown (askRenders).
    const row = what === "all" ? null : [renders.pin, ...(renders.list?.photos ?? [])].find((/** @type {any} */ photo) => photo?.guid === what);
    // No question without its row: it would have no Cancel and no button. The section is written anew instead.
    if (what !== "all" && !row) {
      paintAllRenders();
      return;
    }
    renders.ask = what;
    renders.askOn = name;
    // The asked photo's row is kept from here on: a list that no longer has it does not take the question away.
    renders.pin = row ?? null;
    renders.note = null;
    paintAllRenders();
    /** @type {HTMLElement|null|undefined} */ (card.form?.querySelector('[data-act="rc-no"]'))?.focus();
    return;
  }
  if (act === "rc-no") {
    closeCacheAsk();
    return;
  }
  if (act !== "rc-yes" && act !== "rc-all-yes") return;
  const what = act === "rc-yes" ? (button.dataset.guid ?? "") : "all";
  if (!what || renders.askOn !== name || renders.ask !== what) return;
  const freed = what === "all" ? Number(renders.stats?.bytes) || 0 : Number([renders.pin, ...(renders.list?.photos ?? [])].find((/** @type {any} */ photo) => photo?.guid === what)?.bytes) || 0;
  renders.busy = what;
  renders.ask = "";
  paintAllRenders();
  try {
    const answer = what === "all" ? await call("DELETE", "/api/v2/frames/render-cache") : await call("DELETE", `/api/v2/frames/photos/${encodeURIComponent(what)}/renders`);
    const deleted = Number(answer.deleted) || 0;
    renders.note = { text: `Deleted ${plural(deleted, "render")}${deleted && freed ? ` · ${bytes(freed)} freed` : ""}`, tone: "ok", until: Date.now() + 12_000 };
  } catch (error) {
    renders.note = { text: `Not deleted: ${reason(error)}`, tone: "bad", until: Date.now() + 12_000 };
  }
  renders.busy = "";
  renders.askOn = "";
  renders.pin = null;
  renders.listSig = "";
  await askRenders();
  await refresh();
}

/**
 * A change of the frame's settings that is not an edit of its form (the comparison's winner, Fine-tune's reset): it
 * goes through the form's save queue like every other, so the frame's settings have one way to pixdcon and one
 * PATCH at a time. What was edited and has yet to go goes first.
 *
 * @param {Card} card @param {Record<string, unknown>} settings
 * @returns {Promise<string>} "" when it went through, else why not
 */
async function sendSettings(card, settings) {
  await card.saver.flushNow();
  if (card.saver.busy) return "another change is still being saved";
  await card.saver.resend({ settings });
  return card.saver.note ?? "";
}

/**
 * "Compare on the frame", once a comparison is up: Cancel and "Back to the photos" end it (`DELETE
 * …/comparison-card`); a quarter's button takes its method and ends the comparison. One request about the frame's
 * picture at a time, like every try.
 *
 * Taking a method means the compared photo gets it. The method becomes the frame's (its `dither`, through the save
 * queue). A photo with a look of its own takes its method from that look, whatever the frame's is, so the look is
 * taken off the photo (`PATCH …/photos/<guid>/look` with null; the block said so before the click). Then pixdcon is
 * asked what the photo gets now, and only when that is the method taken does the block say so and the comparison
 * end. Anything else is said as what it is, and the comparison stays up. The quarter marked "Current" changes
 * nothing.
 *
 * @param {string} act "cp-back" or "cp-use" @param {Card} card @param {HTMLElement} button
 */
async function compareAction(act, card, button) {
  if (card.picking || card.removing) return;
  const name = card.frame.name;
  const method = button.dataset.method ?? "";
  if (act === "cp-use" && !method) return;
  const kept = method === compareCurrent(card.frame);
  const guid = typeof card.frame.comparison?.guid === "string" ? card.frame.comparison.guid : "";
  const own = guid ? card.frame.photoLooks?.[guid] : undefined;
  const word = methodOf(method).name;
  card.picking = true;
  card.cpNote = null;
  for (const each of card.el.querySelectorAll(".fp-try button")) each.setAttribute("aria-disabled", "true");
  try {
    let text = `${word} it is. The photo returns on the frame's next fetch.`;
    if (act === "cp-use" && !kept) {
      if (card.frame.settings?.dither !== method) {
        const failed = await sendSettings(card, { dither: method });
        if (failed) throw new Error(`${word} was not set: ${failed}`);
      }
      if (own) {
        try {
          await sendPhotoLook(name, guid, null);
        } catch (error) {
          throw new Error(`${word} is the frame's method now, but this photo keeps its own look (${lookOf(own).name}) and the method that sets: ${reason(error)}`, { cause: error });
        }
      }
      // pixdcon's word for what the photo gets now, before anything is said of it.
      const frames = await call("GET", "/api/v2/frames");
      const view = (frames?.clients ?? []).find((/** @type {any} */ client) => client.name === name);
      const got = guid && view?.comparison?.guid === guid ? view.comparison.current : guid && view?.render?.guid === guid ? view.render.mixing : undefined;
      if (got !== undefined && got !== method) throw new Error(`${word} was not taken for this photo: pixdcon renders it with ${methodOf(got).name}.`);
      text =
        got === method
          ? `${word} it is. The photo returns in it on the frame's next fetch.${own ? ` Its own look (${lookOf(own).name}) was removed.` : ""}`
          : `${word} is the frame's method now.`;
    }
    await call("DELETE", `/api/v2/frames/clients/${encodeURIComponent(name)}/comparison-card`);
    if (act === "cp-use") card.cpNote = { text, tone: "ok", until: Date.now() + 12_000 };
  } catch (error) {
    card.cpNote = { text: reason(error), tone: "bad", until: Date.now() + 12_000 };
  } finally {
    card.picking = false;
    for (const each of card.el.querySelectorAll(".fp-try button")) each.removeAttribute("aria-disabled");
  }
  await refresh();
  // The block's button was replaced by the one that sends a comparison: the keyboard goes there.
  if (!card.el.contains(document.activeElement)) /** @type {HTMLElement|null} */ (card.el.querySelector(".cp .cp-a .btn"))?.focus();
}

/**
 * "Try again" of a render that failed (`POST /renders/<key>/retry`): pixdcon forgets its failures and renders what
 * the frames need now, and a sample that a page holds. Why it did not go through is the page's line.
 *
 * The render may be a sample (a look or a method that is not the frame's own): every card that shows it asks for
 * its samples anew at once, so the sample says how it stands now and not what it said before, and is started when
 * this page's hold on it had run out. A card whose looks are out of sight asks when they come into sight.
 *
 * @param {Card} card @param {string} id the render's key
 */
async function retryRender(card, id) {
  if (!id || card.picking) return;
  card.picking = true;
  let tried = true;
  try {
    await call("POST", `/api/v2/frames/renders/${encodeURIComponent(id)}/retry`);
  } catch (error) {
    tried = false;
    say(`Not tried again: ${reason(error)}`, "bad");
  }
  card.picking = false;
  const now = Date.now();
  /** @type {Array<Promise<void>>} */
  const samples = [];
  if (tried)
    for (const other of cards.values()) {
      const answer = other.samples.answer;
      if (![...Object.values(answer?.looks ?? {}), ...Object.values(answer?.methods ?? {})].some((/** @type {any} */ sample) => sample.id === id)) continue;
      other.samples.again = true;
      if (!document.hidden && samplesDue(other, now)) samples.push(askSamples(other));
    }
  await Promise.all([askRenders(), refresh(), ...samples]);
}

/**
 * "Reset to <look>": Fine-tune goes back to what the look sets (the look is sent again, with the two-tone colour as
 * it is; pixdcon resets its controls). Through the save queue; why it did not go through is the form's line.
 *
 * @param {Card} card
 */
async function resetLook(card) {
  if (card.picking || !card.form) return;
  card.picking = true;
  const { look, accent } = card.frame.settings ?? {};
  const failed = await sendSettings(card, { look, accent });
  if (failed && !card.saver.note) say(`Not reset: ${failed}`, "bad");
  card.picking = false;
}

/**
 * "Remove frame", and the question it asks first; its Cancel takes back this question and no other. While the
 * removal runs the question stays in sight with its buttons marked: they take no click, and the keyboard stays where
 * it was.
 *
 * @param {Card} card
 */
function paintRemove(card) {
  const name = esc(card.frame.name);
  const slot = cq(card, ".fc-remove");
  const off = card.removing ? ' aria-disabled="true"' : "";
  keepFocus(slot, () =>
    setHtml(
      slot,
      card.ask === "remove" || card.removing
        ? `<div class="fx-confirm" role="group" aria-label="Remove ${name}"><span>Remove <b>${esc(card.frame.displayName || card.frame.name)}</b>? ${card.frame.type === "openpaper" ? "Its connection stops working." : "It stops working until it is paired again."}</span><span class="fx-confirm-b"><button class="btn" type="button" data-act="remove-no" data-name="${name}"${off}>Cancel</button><button class="btn danger" type="button" data-act="remove-yes" data-name="${name}"${off}>${card.removing ? `${icon("spinner")}Removing…` : `${icon("trash")}Remove frame`}</button></span></div>`
        : `<button class="btn fx-remove" type="button" data-act="remove" data-name="${name}">${icon("trash")}Remove frame…</button>`,
    ),
  );
}

/**
 * Open or take back the question a card asks: before a destructive action, "password" (New password) and "remove"
 * (Remove frame); about its batteries, "kind" (Another kind) and "fresh" (New batteries put in); "" for none. A card
 * asks one at a time, so opening one takes the other back, and a Cancel or an Escape can only mean the question in
 * sight.
 *
 * @param {Card} card @param {""|"password"|"remove"|"kind"|"fresh"} what
 */
function askOn(card, what) {
  card.ask = what;
  paintAdmin(card);
  paintRemove(card);
  paintBatteries(card);
}

/** The button that opens each of a card's questions: where the keyboard goes back to when the question is taken back. */
const ASKS = /** @type {Record<string, string>} */ ({ password: "op-password", remove: "remove", kind: "pw-kind", fresh: "pw-fresh" });

/**
 * What the settings line says for a frame that owns its settings (the iPad): how the last set went.
 *
 * @param {any} frame
 * @returns {[string, string, string]} its HTML, its tone, and the words for the screen reader: how the set went,
 *   without the line's running time, "" where the line only says how changes are made
 */
function setStatus(frame) {
  const last = frame.lastSet;
  if (!last) return ["<span>Changes are sent to the frame as you make them.</span>", "", ""];
  const names = Object.keys(last.args ?? {}).map(labelOf).join(", ");
  const keys = esc(names);
  if (last.status === "pending") return [`${icon("spinner")}<span>Sent · waiting for the frame to take it (${keys})</span>`, "", `Sent, waiting for the frame to take it (${names})`];
  if (last.status === "done") {
    const ignored = /** @type {string[]} */ (frame.ignored ?? []).map(labelOf).join(", ");
    return ignored
      ? [`${icon("alert")}<span>Sent · the frame did not take: ${esc(ignored)}</span>`, "warn", `Sent, the frame did not take: ${ignored}`]
      : [`${icon("check")}<span>Sent · the frame took it ${agoHtml(last.at, "")} (${keys})</span>`, "ok", `Sent, the frame took it (${names})`];
  }
  return [
    `${icon("alert")}<span>Not taken (${keys}): the frame was not reachable within 30 s and keeps its values. <button class="link" type="button" data-act="resend" data-name="${esc(frame.name)}">Send again</button></span>`,
    "warn",
    `Not taken (${names}): the frame was not reachable within 30 s and keeps its values.`,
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
  // For the screen reader (`said`): how a change went. Not the sentence that stands there while nothing happens,
  // and never the line's running clock.
  let said = "";
  if (saver.busy) [html, said] = [`${icon("spinner")}<span>${byFrame ? "Sending…" : "Saving…"}</span>`, byFrame ? "Sending…" : "Saving…"];
  else if (saver.note) [html, tone, said] = [`${icon("alert")}<span>${esc(saver.note)}</span>`, "bad", saver.note];
  else if (failed.length) {
    said = `Not ${byFrame ? "sent" : "saved"}: ${failed.map(labelOf).join(", ")}`;
    [html, tone] = [`${icon("alert")}<span>${esc(said)}</span>`, "bad"];
  } else if (byFrame) [html, tone, said] = setStatus(frame);
  else {
    if (frame.type === "openpaper") {
      // … and when that is: who changes a setting here is told when the frame takes it (the time is counted down
      // by the page's ticker; without one, a frame that has not fetched yet, the sentence stands alone).
      const at = openPaperFetchHtml(frame, Date.now());
      html = `<span>${saver.fresh ? "Saved · " : ""}Changes apply on the frame's next fetch${at ? `<span class="fs-at">, ${at}</span>` : ""}.</span>`;
      tone = saver.fresh ? "ok" : "";
      said = saver.fresh ? "Saved. Changes apply on the frame's next fetch." : "";
    }
    const at = typeof frame.settings?.sync_at === "string" ? ` (${frame.settings.sync_at})` : "";
    if (frame.type !== "openpaper") [html, tone, said] = saver.fresh
      ? [`${icon("check")}<span>Saved · the frame takes it at its next sync${esc(at)}</span>`, "ok", `Saved. The frame takes it at its next sync${at}.`]
      : [`<span>Changes apply at the frame's next sync${esc(at)}.</span>`, "", ""];
  }
  const slot = /** @type {HTMLElement} */ (form.querySelector(".fs-status"));
  slot.className = `fs-status${tone ? ` ${tone}` : ""}`;
  keepFocus(slot, () => setHtml(slot, html));
  // The line itself is no live region (PIXD-219): its countdown to the frame's next fetch, and the time since an
  // iPad took a set, change every second, and were read out each time. What is news is said here, once, when it
  // changes (not what the form shows as it appears); the element stays while the form is built anew.
  if (card.setSaid !== null && card.setSaid !== said) cq(card, ".fs-live").textContent = said;
  card.setSaid = said;
}

/** @param {Card} card @param {any} frame @param {number} now */
function updateCard(card, frame, now) {
  card.frame = frame;
  if (frame.type === "openpaper") updateSend(frame);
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
  // What is on the frame now. OpenPaper's caption says its look too, and a comparison or a test card when the frame
  // has one: paintPaper writes it. What comes next, and when, is beside the picture.
  if (frame.type !== "openpaper") setHtml(cq(card, ".dv-cap"), captionHtml(frame, data.render?.frames?.[frame.name]?.showing, now));
  paintNext(card, now);
  paintCommands(card);
  setHtml(cq(card, ".fc-facts"), factsHtml(frame, data.render?.frames?.[frame.name]));
  paintPanel(card, now);
  paintTry(card, now);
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
  // The battery, and under the interval's choices the day each lasts until: written into the form as it stands now.
  paintPower(card, now);
  paintStatus(card);
  // Last: what it writes into the form is written into the form as it stands now.
  if (frame.type === "openpaper") paintPaper(card, now);
}

function paintCards(/** @type {number} */ now) {
  const frames = data.clients ?? [];
  const list = q(".fx-list");
  for (const [name, card] of cards)
    if (!frames.some((/** @type {any} */ f) => f.name === name)) {
      // Removed, here or in another window.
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
  q(".fx-album").hidden = unused && !root.closest("[data-album-page]");
  paintMsg();
  paintPairing();
  paintAlbum(album, now);
  paintCards(now);
  gallery?.paint();
  tickText(now);
  // In the Display Admin the selected frame's card is the one on show: the slot names it. Marked here too, after the
  // cards are drawn, since the admin may have chosen it before the part was seated in its slot (Photos → Displays;
  // Codex on #84).
  const chosen = root.closest("[data-admin-frame]")?.getAttribute("data-admin-frame") ?? null;
  if (chosen !== null)
    for (const el of root.querySelectorAll(".fx-card")) setAttr(/** @type {HTMLElement} */ (el), "data-admin-on", el.getAttribute("data-frame") === chosen ? "" : null);
  // A battery section that is in sight with this paint has its record asked for now, not a tick later: the curve
  // and the days under the interval's choices come from it (powerDue has the guards: one question at a time, and
  // not again within the busy rhythm).
  if (!document.hidden) for (const card of cards.values()) if (powerDue(card, now)) void askPower(card);
  goPower();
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
    if (card.lookNote && now >= card.lookNote.until) [card.lookNote, stale] = [null, true];
    if (card.tryNote && now >= card.tryNote.until) [card.tryNote, stale] = [null, true];
    if (card.adminNote && now >= card.adminNote.until) [card.adminNote, stale] = [null, true];
    if (card.cpNote && now >= card.cpNote.until) [card.cpNote, stale] = [null, true];
    if (card.power.note && now >= card.power.note.until) [card.power.note, stale] = [null, true];
    if (card.imgState === "failed" && now >= card.retryAt) stale = true;
    if (card.nx.state === "failed" && now >= card.nx.retryAt) stale = true;
    // Its battery's record (PIXD-219): asked for while that section is in sight.
    if (data && !document.hidden && powerDue(card, now)) void askPower(card);
    // OpenPaper's samples (PIXD-190): asked for while its looks are in sight.
    if (data && !document.hidden && samplesDue(card, now)) void askSamples(card);
  }
  if (renders.note && now >= renders.note.until) [renders.note, stale] = [null, true];
  // … and how the renders of all frames stand, while a card shows it.
  if (!document.hidden && rendersDue(now)) void askRenders();
  for (const button of root.querySelectorAll("[data-until]"))
    if (now >= Number(button.getAttribute("data-until"))) {
      button.removeAttribute("data-until");
      button.removeAttribute("data-state");
    }
  if (stale && data) render();
  // The battery chip's address, when the page was not ready for it at the paint it came with (render ends with it too).
  goPower();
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
    // An e-paper frame's slideshow is pixdcon's (PIXD-193): its Pause and Resume are carried out there, not sent on.
    const own = slideshow(card.frame).own && (command === "pause" || command === "resume");
    const answer = await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/commands`, { name: command });
    button.dataset.state = "sent";
    const sent = Object.hasOwn(COMMANDS, command) ? COMMANDS[command].sent : command;
    if (own && typeof answer?.warning === "string") say(answer.warning, "bad"); // in effect, not on disk yet (PIXD-158)
    // Short: it is said beside the group's name. That the frame has yet to take it is the status line's.
    card.cmdNote = { text: own ? slideshowNote(command, answer) : `${sent} sent to the frame`, tone: "ok", until: Date.now() + 4000, ...atPictureOf(button) };
  } catch (error) {
    button.removeAttribute("data-state");
    card.cmdNote = { text: `Not sent: ${reason(error)}`, tone: "bad", until: Date.now() + 10_000, ...atPictureOf(button) };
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
    card.cmdNote = { text: `Not chosen: ${reason(error)}`, tone: "bad", until: Date.now() + 10_000, ...atPictureOf(button) };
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

/** @returns {boolean} the album's link is being changed, or was and no overview from after that is in yet */
function linking() {
  return ui.linkedAt > 0 && told <= ui.linkedAt;
}

/** @param {string|null} url the link to set, null to remove it */
async function setAlbum(url) {
  ui.albumBusy = url ? "save" : "clear";
  ui.albumNote = null;
  ui.linkedAt = Infinity;
  render();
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
  ui.linkedAt = asked;
  await refresh();
}

/**
 * Remove a frame: only from its open question, and once. The click that answers the question uses it up, and while
 * the DELETE runs (and when it went through, until the overview without the frame is in) the card takes no second
 * removal: a double click is one request, never a removal followed by "was not removed".
 *
 * @param {string} name
 */
async function removeFrame(name) {
  const card = cards.get(name);
  if (!card || card.ask !== "remove" || card.removing) return;
  card.ask = "";
  card.removing = true;
  paintRemove(card);
  let removed = false;
  try {
    wallDone(`${name} was removed.`, await call("DELETE", `/api/v2/frames/clients/${encodeURIComponent(name)}`));
    removed = true;
  } catch (error) {
    sayWall(`${name} was not removed: ${reason(error)}`, "bad");
  }
  if (removed) await refresh();
  // Not removed, or still listed (the overview could not be had): the card takes a removal again.
  card.removing = false;
  if (cards.get(name) === card) paintRemove(card);
  if (!removed) await refresh();
}

/**
 * Close whatever asks a question or waits for a link (Escape): the question the keyboard is in first, then the
 * album's, then a card's (a card asks one at a time), then the link editor.
 *
 * @returns {boolean} true when something was open
 */
function closeOpen() {
  if (!data) return false;
  const asking = [...cards.values()].filter((card) => card.ask);
  const mine = asking.find((card) => card.el.contains(document.activeElement));
  if (!mine && closeAlbumAsk()) return true;
  const card = mine ?? asking[0];
  if (card) {
    const was = card.ask;
    askOn(card, "");
    cq(card, `[data-act="${ASKS[was]}"]`)?.focus();
    return true;
  }
  return closeLink();
}

/** The album's menu closed (Escape). @returns {boolean} true when it was open */
function closeAlbumMenu() {
  if (!ui.albumMenu) return false;
  ui.albumMenu = false;
  render();
  q('[data-act="album-menu"]').focus();
  return true;
}

/** The album's question before its link is removed, taken back (its Cancel, or Escape). @returns {boolean} true when it was open */
function closeAlbumAsk() {
  if (!ui.albumConfirm) return false;
  ui.albumConfirm = false;
  render();
  q('[data-act="album-menu"]').focus();
  return true;
}

/** The editor of the album's link closed (its Cancel, or Escape). @returns {boolean} true when it was open */
function closeLink() {
  if (!ui.linkOpen || !data?.album?.set) return false;
  ui.linkOpen = false;
  render();
  q('[data-act="album-menu"]').focus();
  return true;
}

/**
 * OpenPaper's own actions: the test mode switch, the test card, the dither
 * comparison, and a new password. One at a time per frame; while one runs
 * the panel's buttons take no click (marked, not disabled: the keyboard
 * stays where it is). How a try went wrong is said in its group.
 *
 * A new password asks first, in the page ("op-password" opens the question,
 * "op-password-no" takes it back); only "op-password-yes" sends, and only
 * while the question is open. Its request is one of the frame's at a time
 * (`picking`): a double click sends once. When it failed the question stays
 * open, so it can be asked again.
 *
 * @param {string} act @param {Card} card @param {Element} [from] the button that asked
 */
async function openPaperAction(act, card, from) {
  const name = card.frame.name;
  // Not while the frame is being removed. Opening the question takes back Remove frame's; its Cancel takes back this
  // question and no other.
  if (card.removing) return;
  if (act === "op-password" || act === "op-password-no") {
    if (act === "op-password-no" && card.ask !== "password") return;
    card.adminNote = null;
    askOn(card, act === "op-password" ? "password" : "");
    cq(card, card.ask ? '[data-act="op-password-no"]' : '[data-act="op-password"]')?.focus();
    return;
  }
  if (act === "op-password-yes" && card.ask !== "password") return;
  if (card.picking) return;
  card.picking = true;
  const admin = act === "op-password-yes";
  for (const button of card.el.querySelectorAll(".fp-try button, .fp-admin button")) button.setAttribute("aria-disabled", "true");
  try {
    if (act === "op-mode") {
      const result = await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/test-mode`, {
        enabled: !(card.frame.testMode?.until > Date.now()),
      });
      if (result.warning) say(result.warning, "bad");
      await refresh();
    } else if (act === "op-card") { await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/test-card`); await refresh(); }
    else if (act === "op-comparison") { await call("POST", `/api/v2/frames/clients/${encodeURIComponent(name)}/comparison-card`); await refresh(); }
    else if (admin) {
      await renewOpenPaperPassword(cq(card, ".op-credentials"), name, window.location.origin, () => card.ask === "password");
      if (card.ask === "password") card.ask = "";
    }
    if (admin) card.adminNote = null;
    else card.tryNote = null;
  } catch (error) {
    const note = /** @type {Note} */ ({ text: reason(error), tone: "bad", until: Date.now() + 10_000 });
    if (admin) card.adminNote = note;
    else {
      // Why a try did not go through is said where it was asked for (PIXD-219). "Try out" unfolds for it at once: its
      // note is in there, and ten seconds are over before the next overview would unfold it. Asked from Fine-tune
      // ("Compare on the frame"), it is said beside that button as well: on a phone "Try out" is far above it.
      card.tryNote = from?.closest(".ft-cp") ? { ...note, at: "fine-tune" } : note;
      card.tryOpen = true;
    }
  } finally {
    card.picking = false;
    for (const button of card.el.querySelectorAll(".fp-try button, .fp-admin button")) button.removeAttribute("aria-disabled");
    if (data) {
      const now = Date.now();
      paintPanel(card, now);
      paintTry(card, now);
      paintPointer(card);
    }
  }
}

/**
 * A click on a colour of the Two-tone card (OpenPaper, PIXD-190) picks that look, also when the colour was the
 * chosen one already (then no input event follows, and the click alone has to say it). The colour's own change, when
 * there is one, goes with it in the same save.
 *
 * @param {Element} ink a radio of the two-tone colour
 */
function pickTwoTone(ink) {
  const form = ink.closest("form.fs");
  const card = form instanceof HTMLElement ? cards.get(form.dataset.name ?? "") : undefined;
  const look = form?.querySelector(`.fs-row[data-key="look"] input[type=radio][value='"twotone"']`);
  if (!card || !(look instanceof HTMLInputElement) || look.checked) return;
  look.checked = true;
  card.saver.edited("look", false);
}

/** @param {Event} event */
async function onClick(event) {
  // A colour of the Two-tone card: the click is the radio's own (a label hands it on), never a button's.
  if (event.target instanceof Element && event.target.matches?.(".lk-ink input")) {
    pickTwoTone(event.target);
    return;
  }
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
  // Only from the open question, and not while the link is being saved or removed (a double click removes once).
  else if (act === "album-clear-yes") {
    if (ui.albumConfirm && !ui.albumBusy) await setAlbum(null);
  }
  else if (act === "album-menu") {
    ui.albumMenu = !ui.albumMenu;
    render();
  } else if (act === "album-edit") {
    [ui.linkOpen, ui.albumMenu] = [true, false];
    render();
    const input = /** @type {HTMLInputElement} */ (q("#fx-album-url"));
    if (!input.value && typeof data.album?.url === "string") {
      input.value = data.album.url;
      /** @type {HTMLSelectElement} */ (q("#fx-album-source")).value = data.album.source ?? "sharedstreams";
    }
    input.focus();
  } else if (act === "album-clear") {
    [ui.albumConfirm, ui.albumMenu] = [true, false];
    render();
    q('.fa-confirm [data-act="album-clear-no"]').focus();
  }
  // Each Cancel takes back its own question or editor, never another one open meanwhile (gate r1 on PIXD-186, 3).
  else if (act === "album-cancel") closeLink();
  else if (act === "album-clear-no") closeAlbumAsk();
  else if (!card) return;
  else if (act?.startsWith("op-")) await openPaperAction(act, card, button);
  // Its batteries (PIXD-219): their kind, and that new ones were put in.
  else if (act?.startsWith("pw-") && card) await powerAction(act, card, button);
  else if (act === "send") openSendFor(card);
  else if (act === "sent-remove") await removeDrawn(card, button.dataset.guid ?? "", button);
  // OpenPaper's renders (PIXD-190): the comparison once it is up, a failed render tried again, the cache, Fine-tune's reset.
  else if (act === "cp-back" || act === "cp-use") await compareAction(act, card, button);
  else if (act === "rq-retry") await retryRender(card, button.dataset.id ?? "");
  else if (act === "rq-show") showRendering(card);
  else if (act?.startsWith("rc-")) await cacheAction(act, card, button);
  else if (act === "ft-reset") await resetLook(card);
  // The caption's way back from a photo's own look (PIXD-193).
  else if (act === "look-frame") await setDrawnLook(card, button.dataset.guid ?? "", null, button.closest(".fn") ? "next" : "now");
  // The list of recent picture changes unfolds by itself (a <details>); the card keeps how it stands for the next paint.
  else if (act === "fp-changes") card.changesOpen = !(/** @type {HTMLDetailsElement|null} */ (button.closest("details"))?.open);
  // … and so does "Try out".
  else if (act === "fp-try") card.tryOpen = !(/** @type {HTMLDetailsElement|null} */ (button.closest("details"))?.open);
  // Remove frame asks first (its question takes back the password's), and not again while the removal runs.
  else if (act === "remove") {
    if (!card.removing) {
      askOn(card, "remove");
      cq(card, '[data-act="remove-no"]').focus();
    }
  } else if (act === "remove-no") {
    if (card.ask === "remove") askOn(card, "");
    cq(card, '[data-act="remove"]')?.focus();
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
  // "Look for this photo" under an OpenPaper frame's picture (PIXD-193): the drawn photo's own look.
  if (target instanceof HTMLSelectElement && target.classList.contains("fp-look-s")) {
    const shown = cards.get(target.dataset.name ?? "");
    // Only a field that is on the page: one that gave way to another photo's sends nothing.
    const where = shown ? /** @type {const} */ (["now", "next"]).find((at) => cq(shown, at === "now" ? ".fp-look" : ".fn-look")?.querySelector("select") === target) : undefined;
    if (shown && where) void setDrawnLook(shown, target.dataset.guid ?? "", target.value || null, where);
    return;
  }
  const form = target.closest("form.fs");
  const card = form instanceof HTMLElement ? cards.get(form.dataset.name ?? "") : undefined;
  if (!card) return;
  const row = target.closest(".fs-row");
  if (row instanceof HTMLElement) syncRow(row);
  // OpenPaper's picture rows follow each other (a colour picks its look, a method brings its preparation): before the change is read and sent.
  if (card.frame.type === "openpaper" && card.form) syncPicture(card.form, looksOf(), row instanceof HTMLElement ? (row.dataset.key ?? "") : "");
  // The interval's choices say until when the batteries last with each: the mark follows the choice at once. A number
  // typed into Custom has its day from pixdcon, asked once the typing rests (powerDue).
  if (row instanceof HTMLElement && row.dataset.key === "interval_min") {
    card.power.typedAt = Date.now();
    paintWhatIf(card, Date.now());
  }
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
  // The keyboard leaves a battery's curve: its crosshair goes with it.
  if (target instanceof HTMLElement && target.closest(".pw-plot") === target) {
    const card = cards.get(target.closest("[data-frame]")?.getAttribute("data-frame") ?? "");
    if (card?.power.keys) {
      [card.power.hover, card.power.keys] = [null, false];
      paintHover(card);
    }
    return;
  }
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
  // A battery's curve: the arrows move its crosshair.
  const plot = event.target instanceof HTMLElement && event.target.closest(".pw-plot") === event.target ? event.target : null;
  const curved = plot ? cards.get(plot.closest("[data-frame]")?.getAttribute("data-frame") ?? "") : undefined;
  if (curved && stepCurve(curved, key)) event.preventDefault();
  else if (key === "Escape" && (closeCacheAsk() || closeAlbumMenu() || closeOpen())) event.preventDefault();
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
    if ((card.frame.type === "openpaper" || card.frame.type === "inkplate") && (!img.complete || (!failed && img.currentSrc !== img.src))) return;
    card.imgState = failed ? "failed" : "ready";
    card.imgShown = !failed;
    img.hidden = failed;
    if (failed) {
      card.imgFails++;
      card.retryAt = Date.now() + Math.min(60_000, 4000 * 2 ** (card.imgFails - 1));
    }
    if (data && root?.isConnected) paintDevice(card, Date.now());
    if (data && root?.isConnected && card.frame.type === "openpaper") paintLook(card);
  }
  // The small picture of what comes next: it shows once it is there; one that could not be had is tried again
  // after a pause that doubles. A picture asked for before the one wanted now can still arrive: that is not the one.
  else if (img.classList.contains("fn-img")) {
    const card = cards.get(img.closest("[data-frame]")?.getAttribute("data-frame") ?? "");
    if (!card || !img.hasAttribute("src") || card.nx.state !== "loading") return;
    if (!img.complete || (!failed && img.currentSrc !== img.src)) return;
    const fails = failed ? card.nx.fails + 1 : 0;
    card.nx = { ...card.nx, state: failed ? "failed" : "ready", fails, retryAt: failed ? Date.now() + Math.min(60_000, 4000 * 2 ** (fails - 1)) : 0, guid: failed ? null : card.nx.want };
    img.hidden = failed;
    setAttr(img.parentElement, "data-state", card.nx.state);
    if (data && root?.isConnected && card.frame.type === "openpaper") paintLook(card);
  }
  // The gallery's pictures are its own (gallery.js).
  else if (img.closest(".ga")) return;
  // A sample's picture (PIXD-190): it shows once it is there; one that could not be had is counted and tried again.
  else if (img.closest("[data-sample]")) samplePicture(img, failed);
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
    </div>
    <section class="fx-album" aria-labelledby="fx-h-album" data-state="none">
      <div class="fa-main" id="fx-album-main">
        <div class="fa-top">
          <h3 class="vh" id="fx-h-album">Photo album</h3>
          <p class="fa-figure" hidden></p><span class="fa-pill"></span>
          <div class="fa-acts" hidden>
            <button class="btn" type="button" data-act="album-sync"></button>
            <span class="fa-more"><button class="btn" type="button" data-act="album-menu" aria-expanded="false" aria-controls="fx-album-menu">Album${icon("down", "")}</button>
            <div class="fa-menu" id="fx-album-menu" hidden>
              <dl class="fa-facts facts" hidden></dl>
              <button type="button" data-act="album-edit">${icon("link")}Change link</button>
              <button type="button" data-act="album-clear">${icon("trash")}Remove link</button>
            </div></span>
          </div>
        </div>
        <div class="fa-progress" hidden>
          <div class="fa-bar ind" role="progressbar" aria-label="Album sync" aria-valuemin="0" aria-valuemax="100"><span class="fa-fill"></span></div>
          <div class="fa-phase"><span class="fa-phase-t"></span><span class="fa-pct num"></span></div>
          <ol class="fa-steps" aria-label="Steps of the sync"></ol>
          <dl class="fa-stats"></dl>
        </div>
        <p class="fa-old" role="status" hidden>These are the photos of the previous album, until those of the new link are ready.</p>
        <p class="fa-error" role="alert" hidden></p>
        <div class="fa-intro" hidden>
          <h4>No album yet</h4>
          <p>Share an album in Photos as a public website and paste its link here. pixdcon downloads the photos and hands them to the frames.</p>
        </div>
        <div class="fa-confirm fx-confirm" role="group" aria-label="Remove the album link" hidden>
          <span>Remove the album link? The frames keep the pictures they have.</span>
          <span class="fx-confirm-b"><button class="btn" type="button" data-act="album-clear-no">Cancel</button><button class="btn danger" type="button" data-act="album-clear-yes">${icon("trash")}Remove link</button></span>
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
    </section>
    <div class="ga"></div>
  </div>`;
  gallery = createGallery(q(".ga"), {
    data: () => data,
    questions: () => ({ asked, told }),
    refresh,
    linking,
    choose: chooseFor,
    saveLook: async (name, guid, look) => {
      const card = cards.get(name);
      const failed = card ? await savePhotoLook(card, guid, look) : "the frame was removed";
      if (failed !== null) void refresh();
      return failed;
    },
    lookField: (name, select, guid, can) => {
      const card = cards.get(name);
      if (card) lookField(card, select, guid, can);
    },
    comes: comesText,
  });
  root.addEventListener("click", onClick);
  root.addEventListener("submit", onSubmit);
  root.addEventListener("input", onInput);
  root.addEventListener("focusout", onFocusOut);
  root.addEventListener("keydown", onKeydown);
  root.addEventListener("load", onPicture, true);
  root.addEventListener("error", onPicture, true);
  root.addEventListener("pointermove", onPointerMove);
  root.addEventListener("pointerleave", onPointerLeave, true);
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
  // … and an open dialog closes: it would not survive the part's move.
  gallery?.leave();
  ui.albumMenu = false;
  closeSend();
  const slot = document.querySelector("[data-wall-frames]");
  if (!root || !pairing || !slot) return;
  // The gallery opens for the frame whose card led there, or for all of them (web/js/pages/photos.js).
  if (slot.hasAttribute("data-album-page")) gallery?.enter(slot.getAttribute("data-album-page") ?? "");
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
