/**
 * How the renders of the OpenPaper frames stand, as the page says it
 * (PIXD-190): the comparison on the frame (Try out), the picture's caption
 * and the alert when its next picture was not rendered, the Rendering
 * section (what runs, what waits, what failed, the last ones), the Render
 * cache section (how full, which photo has which renders, the two ways to
 * delete) and a photo's renders on its tile in the gallery.
 *
 * Pure: answers in, HTML out; no DOM, no calls, no listeners. Everything
 * that comes from pixdcon is escaped here. Times that tick are left to the
 * page's ticker (`data-ago`, `data-op-countdown`), so a slot's HTML stays
 * the same between two answers; what a render has done so far (percent,
 * time left) is pixdcon's word and is written as it was answered.
 *
 * States are said as they are: a figure pixdcon does not give is not shown
 * (no percent while it is unknown, no time left without one), and nothing
 * here promises what the frame will do beyond what the delivery contract
 * says (it keeps its picture while its next one is not rendered).
 *
 * Owner: UI worker.
 */

import { icon } from "../js/dom.js";
import { clockShort, esc, grouped } from "../js/format.js";
import { taken } from "./dates.js";
import { isNew, lookOf, methodOf, renderName } from "./looks.js";
import { nextPictureItem, openPaperCountdown, openPaperFetchItem, openPaperNextPreview } from "./openpaper.js";
import { bytes, cardStays, cardWaits, plural, slideshow, thumbSrc } from "./parts.js";

/** The comparison's quarters as they lie on the panel. */
const QUARTER_WORDS = ["top left", "top right", "bottom left", "bottom right"];
/** The share of the cache from which the page says what the limit does. */
export const CACHE_WARN_SHARE = 0.9;
/** Photos of the cache shown before "Show more", and with it (the answer's page). */
export const CACHE_FEW = 6;
export const CACHE_MANY = 60;

/** @param {number} ms @returns {string} "8.3 s", "14 s": how long a render took */
export function seconds(ms) {
  return ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

/** @param {unknown} progress 0…1 @returns {number|null} whole percent, null while pixdcon does not know */
function percentOf(progress) {
  return typeof progress === "number" && Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress * 100))) : null;
}

/** @param {unknown} etaMs @returns {number|null} whole seconds left, at least one; null without an estimate */
function secondsLeft(etaMs) {
  return typeof etaMs === "number" && Number.isFinite(etaMs) && etaMs > 0 ? Math.max(1, Math.ceil(etaMs / 1000)) : null;
}

/**
 * How far a render is, in words: "40 % · about 12 s left", "40 %", or
 * nothing while pixdcon has neither figure.
 *
 * @param {{progress?: unknown, etaMs?: unknown}} job @param {boolean} [short] "~12 s" for a line with little room
 * @returns {string} HTML, "" when nothing is known
 */
export function progressText(job, short = false) {
  const pct = percentOf(job.progress);
  const left = secondsLeft(job.etaMs);
  const parts = [];
  if (pct !== null) parts.push(`<span class="num">${pct} %</span>`);
  if (left !== null) parts.push(`<span class="num">${short ? `~${left} s` : `about ${left} s left`}</span>`);
  return parts.join(" · ");
}

/** @param {{progress?: unknown}} job @returns {string} a small meter, "" while the share is unknown */
export function meterHtml(job) {
  const pct = percentOf(job.progress);
  return pct === null ? "" : `<span class="chip-m" aria-hidden="true"><i style="width:${pct}%"></i></span>`;
}

/** @param {any[]} clients the frames @param {unknown} name @returns {string} a frame as this page calls it */
export function frameTitle(clients, name) {
  const frame = (clients ?? []).find((client) => client.name === name);
  return frame?.displayName || String(name ?? "");
}

/** @param {{kind?: unknown, guid?: unknown, taken?: unknown}} row @returns {string} what a render is of: a photo by its day, or a card */
export function renderTitle(row) {
  if (row.kind === "comparison") return "Comparison card";
  if (row.kind === "card") return "Test card";
  if (sentPhoto(row.guid)) return "Sent photo";
  const day = taken(row.taken);
  return day ? `Taken ${day}` : "A photo no longer in the album";
}

/** @param {unknown} guid @returns {boolean} a photo sent to one frame (PIXD-174): it is in no album and has no date */
function sentPhoto(guid) {
  return typeof guid === "string" && guid.startsWith("sent-");
}

/** @param {{kind?: unknown, guid?: unknown}} row @param {string} cls @returns {string} the photo's thumbnail, or an empty box for a card */
function thumbHtml(row, cls) {
  return row.kind !== "card" && typeof row.guid === "string" && row.guid !== "test-card"
    ? `<img class="${cls}" alt="" loading="lazy" decoding="async" src="${esc(thumbSrc(row.guid))}">`
    : `<span class="${cls}" aria-hidden="true"></span>`;
}

/** What a waiting or running render is for, after the frame's name. */
const WHY = /** @type {Record<string, string>} */ ({
  current: "the picture it gets next",
  next: "next picture, rendered ahead",
  fetch: "the frame is waiting for it",
  preview: "for the picture on this page",
  sample: "a sample for the looks",
});

/** @param {any} job a queue entry @param {any[]} clients @returns {string} "Living room frame · next picture, rendered ahead" */
function jobWhy(job, clients) {
  const why = job.kind === "comparison" ? "the photo on the frame, four ways" : job.kind === "card" ? "test card" : (WHY[String(job.reason)] ?? "");
  return [frameTitle(clients, job.frame), why].filter(Boolean).join(" · ");
}

/** @param {any} row a render @param {Record<string, any>|undefined} looks @param {any} [comparison] the frame's comparison, for its four methods */
function nameChips(row, looks, comparison) {
  if (row.kind === "comparison" && Array.isArray(comparison?.methods))
    return comparison.methods.map((/** @type {unknown} */ method) => `<span class="rk">${esc(methodOf(method).short)}</span>`).join("");
  return `<span class="rk">${esc(renderName(row.look, row.mixing, looks, row.kind))}</span>`;
}

/**
 * How long one picture takes with each method here: the median of the last
 * renders that went through. A method none of them used has no figure.
 *
 * @param {any[]|undefined} recent `GET /render-cache` recent
 * @returns {Map<string, number>} ms by method
 */
export function typicalMs(recent) {
  /** @type {Map<string, number[]>} */
  const byMethod = new Map();
  for (const row of Array.isArray(recent) ? recent : []) {
    if (!row?.ok || row.kind !== "photo" || typeof row.ms !== "number" || !(row.ms > 0)) continue;
    byMethod.set(row.mixing, [...(byMethod.get(row.mixing) ?? []), row.ms]);
  }
  return new Map([...byMethod].map(([method, all]) => [method, [...all].sort((a, b) => a - b)[Math.floor((all.length - 1) / 2)]]));
}

// --- the frame: its comparison, its caption, its alert ----------------------------------------------------

/**
 * How a frame's comparison stands, in one word for the page: none; on its
 * way to being rendered; not rendered; rendered and waiting for the frame's
 * fetch; or on the frame (pixdcon answered a fetch with it).
 *
 * @param {any} frame @returns {"idle"|"rendering"|"failed"|"waiting"|"shown"}
 */
export function compareState(frame) {
  const c = frame?.comparison;
  if (!c) return "idle";
  if (c.offered || typeof c.deliveredAt === "number") return "shown";
  if (c.state === "ready") return "waiting";
  return c.state === "failed" ? "failed" : "rendering";
}

/** Jarvis–Judice–Ninke: what the last quarter shows when the photo's own method is one of the first three (as it is
 * for Natural since PIXD-193). */
const UNTIL_NOW = "jarvis-judice-ninke";

/**
 * The method the compared photo has now: pixdcon's word while a comparison
 * is up (`comparison.current`: the photo's own look counts), else what the
 * page reckons for the photo a comparison would be of (`reckoned`), else
 * the frame's setting.
 *
 * @param {any} frame @param {unknown} [reckoned] @returns {string}
 */
export function compareCurrent(frame, reckoned) {
  return String(frame?.comparison?.current ?? reckoned ?? frame?.settings?.dither ?? "");
}

/**
 * The four methods of the quarters, none twice: the comparison's as pixdcon
 * says them, or what one sent now would have (Feedback, Balance, Print, then
 * the photo's own method; when that is one of the three, the method until
 * now, as pixdcon renders it: src/frames/looks.js comparisonMethods).
 *
 * @param {any} frame @param {unknown} [reckoned] see compareCurrent @returns {string[]}
 */
function quarters(frame, reckoned) {
  const methods = frame?.comparison?.methods;
  if (Array.isArray(methods) && methods.length === 4) return methods;
  const current = compareCurrent(frame, reckoned);
  return ["feedback", "balance", "print", isNew(current) ? UNTIL_NOW : current];
}

/**
 * Which quarter of the comparison is a method's own, while one is on its
 * way or on the frame: Feedback, Balance and Print have the first three;
 * the last is the photo's own method, or the method until now.
 *
 * @param {any} frame @param {string} method @returns {number} 0…3, -1 for none
 */
export function quarterOf(frame, method) {
  const state = compareState(frame);
  if (state !== "waiting" && state !== "shown") return -1;
  return quarters(frame).indexOf(method);
}

/** @param {number} quarter @returns {string} "the top left quarter of the comparison" */
export function quarterText(quarter) {
  return `The ${QUARTER_WORDS[quarter] ?? ""} quarter of the comparison`;
}

/**
 * Try out › Compare on the frame: what it is, its four quarters as they lie
 * on the panel, one button, and a line that says where the comparison is.
 * Once it is on the frame the four cells are the buttons that take the
 * winner. `note` is how the last step went (the method chosen, or why a
 * step did not go through). The line is not a live region: its figures move
 * with every answer; what is announced is compareLiveText.
 *
 * A method is in one quarter only. "Current" marks the one the photo has
 * now, wherever it lies: taking it keeps what is set. A photo with a look
 * of its own says so before a winner is taken: the look sets the method
 * for that photo, so taking another method takes the look away.
 *
 * @param {any} frame @param {number} now
 * @param {{busy?: boolean, note?: {text: string, tone: string}|null, current?: unknown}} [view] `current`: the method of
 *   the photo a comparison would be of, as the page reckons it (compareCurrent)
 * @returns {string} HTML
 */
export function compareHtml(frame, now, view = {}) {
  const name = esc(frame.name);
  const state = compareState(frame);
  const methods = quarters(frame, view.current);
  const mine = compareCurrent(frame, view.current);
  const shown = state === "shown";
  const off = view.busy ? ' aria-disabled="true"' : "";
  const cells = methods
    .map((id, q) => {
      const method = methodOf(id);
      const current = id === mine;
      const tag = current ? "<small>Current</small>" : method.group === "new" ? "<small>New</small>" : "";
      return shown
        ? `<button class="cp-c" type="button" data-act="cp-use" data-name="${name}" data-method="${esc(id)}" data-q="${q}"${off} aria-label="${current ? "Keep" : "Use"} ${esc(method.name)}, the ${QUARTER_WORDS[q]} quarter"><span>${current ? "Keep" : "Use"} ${esc(method.short)}</span>${tag}</button>`
        : `<span class="cp-c"><span>${esc(method.short)}</span>${tag}</span>`;
    })
    .join("");
  const own = shown ? frame.photoLooks?.[frame.comparison?.guid] : undefined;
  const text = shown
    ? `On the frame now. Judge from across the room, then look at faces and sky up close. Which quarter wins?${
        own ? ` This photo has its own look (${esc(lookOf(own).name)}), which sets its method: taking another method removes that look.` : ""
      }`
    : "The photo on the frame in four quarters, each labelled with its method.";
  const back = (/** @type {string} */ word) => `<button class="btn" type="button" data-act="cp-back" data-name="${name}"${off}>${word}</button>`;
  // (A plain button since PIXD-219: the page has one main action, and this is a tool for trying out.)
  let button = `<button class="btn" type="button" data-act="op-comparison" data-name="${name}"${off}>Send the comparison</button>`;
  let status = "";
  let tone = "";
  const c = frame.comparison ?? {};
  if (state === "rendering") {
    button = back("Cancel");
    tone = " wait";
    const progress = progressText(c);
    status =
      c.state === "rendering"
        ? `${icon("spinner")}<span>Rendering the four quarters…${progress ? ` ${progress}` : ""}</span>`
        : `${icon("clock")}<span>${c.state === "queued" ? "Queued: it is rendered as soon as the renderer is free." : "Not rendered yet."}</span>`;
  } else if (state === "failed") {
    button = `<button class="btn" type="button" data-act="rq-retry" data-name="${name}" data-id="${esc(c.id ?? "")}"${off}>${icon("reload")}Try again</button>${back("Back to the photos")}`;
    tone = " bad";
    status = `${icon("alert")}<span>Not rendered: ${esc(c.error ?? "the render failed")}. The frame keeps the picture it shows.</span>`;
  } else if (state === "waiting") {
    button = back("Back to the photos");
    const fetchAt = frame.nextFetchAt;
    status = `${icon("check")}<span>Rendered. It comes on the frame's next fetch${
      typeof fetchAt === "number" && fetchAt > now
        ? `, <span class="num">${esc(clockShort(fetchAt))}</span> · in <span class="num" data-op-countdown="${fetchAt}">${openPaperCountdown(fetchAt, now)}</span>`
        : ""
    }.</span>`;
  } else if (shown) button = back("Back to the photos");
  if (view.note) {
    tone = view.note.tone === "bad" ? " bad" : tone;
    status = `${icon(view.note.tone === "bad" ? "alert" : "check")}<span>${esc(view.note.text)}</span>`;
  }
  return `<div class="cp-h">${icon("quarters", "")}<span>Compare on the frame</span></div>
    <p class="cp-p">${text}</p>
    <div class="cp-q" role="group" aria-label="${shown ? "Choose the method that wins" : "The four quarters, as they lie on the panel"}">${cells}</div>
    <div class="cp-a">${button}<p class="cp-s slot${tone}">${status}</p></div>`;
}

/**
 * What a screen reader hears of the comparison: a sentence per state, said when the state changes (frames.js keeps
 * one live line per card for it) and never with a percentage or a countdown, which the visible line carries.
 *
 * @param {any} frame @param {{text: string, tone: string}|null} [note] how the last step went
 * @returns {string}
 */
export function compareLiveText(frame, note) {
  if (note) return note.text;
  return {
    idle: "",
    rendering: "The comparison is being rendered.",
    failed: "The comparison was not rendered.",
    waiting: "The comparison is rendered. It comes on the frame's next fetch.",
    shown: "The comparison is on the frame. Choose the method that wins.",
  }[compareState(frame)];
}

/**
 * Beside "Mixing method": the same comparison, from where the choice is made.
 *
 * @param {any} frame @param {boolean} [busy] a request about the frame's picture runs
 * @returns {string} HTML
 */
export function comparePointerHtml(frame, busy = false) {
  const state = compareState(frame);
  if (state === "rendering") return `${icon("spinner")}<span>Rendering the comparison…</span>`;
  if (state === "failed") return `${icon("alert")}<span>Comparison not rendered</span>`;
  if (state === "waiting") return `${icon("quarters")}<span>Comparison on its way to the frame</span>`;
  if (state === "shown") return `${icon("quarters")}<span>Comparison on the frame</span>`;
  return `<button class="link" type="button" data-act="op-comparison" data-name="${esc(frame.name)}"${busy ? ' aria-disabled="true"' : ""}>${icon("quarters")}Compare on the frame</button>`;
}

/**
 * Whose look a photo gets on a frame (PIXD-193): the frame's, which every
 * photo gets ("as the frame · Natural · JJN": the look, and the method where
 * it is not the look's own), or its own ("own look · Vivid": a look set for
 * this photo alone, which brings its method).
 *
 * @param {any} frame @param {unknown} guid the photo @param {Record<string, any>|undefined} looks what each look sets
 * @returns {{own: boolean, text: string}|null} null for no photo (a test card), and for a frame without a look
 */
export function photoLook(frame, guid, looks) {
  if (typeof guid !== "string" || !guid || guid === "test-card") return null;
  const own = frame?.photoLooks?.[guid];
  if (typeof own === "string") return { own: true, text: `own look · ${renderName(own, looks?.[own]?.dither, looks)}` };
  const look = frame?.settings?.look;
  return typeof look === "string" ? { own: false, text: `as the frame · ${renderName(look, frame.settings.dither, looks)}` } : null;
}

/**
 * The photo on an OpenPaper frame, when it is one (PIXD-219): the photo it was given last. None before its first,
 * and none while a test card or a comparison is up, on its way, or still on the panel after something else was
 * chosen (cardStays): no photo's look is in question then. "Look for this photo" under the picture is for it.
 *
 * @param {any} frame @param {{showing?: any, next?: any}|undefined} rendering `render.frames[name]`
 * @returns {string} its guid, "" for none
 */
export function drawnPhoto(frame, rendering) {
  if (!frame || frame.testCard || frame.comparison || cardStays(frame)) return "";
  const guid = rendering?.showing?.guid;
  return typeof guid === "string" ? guid : "";
}

/**
 * The photo chosen in the page to come next on an OpenPaper frame (or its first, before it has one), when it is
 * another than the one on the frame: "Look for this photo" beside "Up next" is for it. None while a card is up.
 * After a card that is still on the panel (cardStays) the photo that comes is the chosen one, or without a choice
 * the photo the frame had before the card.
 *
 * @param {any} frame @param {{showing?: any, next?: any}|undefined} rendering `render.frames[name]`
 * @returns {string} its guid, "" for none
 */
export function chosenPhoto(frame, rendering) {
  if (!frame || frame.testCard || frame.comparison) return "";
  const guid = rendering?.next?.guid;
  const had = rendering?.showing?.guid;
  if (cardStays(frame)) return typeof guid === "string" ? guid : typeof had === "string" ? had : "";
  return typeof guid === "string" && guid !== had ? guid : "";
}

/** @param {any} photo `showing` or `next` @param {unknown} total the album's size @returns {string} HTML: " · 5/24", "" without a place */
function placeHtml(photo, total) {
  return Number(photo?.index) > 0 ? ` · <span class="num">${Number(photo.index)}${Number(total) > 0 ? `/${Number(total)}` : ""}</span>` : "";
}

/**
 * The lines under an OpenPaper frame's picture: what is on the frame now (PIXD-219). The photo it was given last
 * with its place in the album, a comparison or a test card once the frame has it; and in whose look: the frame's
 * or the photo's own, the latter with the way back to the frame's (PIXD-193). While that photo is rendered anew
 * (other settings) the frame keeps what it has, and the line says so. What comes next, and when, is "Up next"'s
 * (paperNext): nothing of it is said here.
 *
 * pixdcon knows what it gave the frame, not what the panel drew: what was changed here and has yet to be confirmed
 * by the frame is in the status line under these lines ("sent 15:21, confirmed at the next fetch").
 *
 * @param {any} frame
 * @param {{showing?: any, next?: any}|undefined} rendering `render.frames[name]`
 * @param {{looks?: Record<string, any>, total?: number, now?: number}} [view] what each look sets; the album's size
 * @returns {string} HTML, "" for a frame pixdcon says nothing of
 */
export function paperCaptionHtml(frame, rendering, view = {}) {
  const render = frame.render;
  const name = render && render.guid !== "test-card" ? renderName(render.look, render.mixing, view.looks) : "";
  const lead = "<b>On the frame now</b>";
  if (frame.testCard && !cardWaits(frame)) {
    if (!frame.comparison) return `<span>${lead} · test card</span><span>Stays until a photo is chosen here or at the frame</span>`;
    const day = taken(frame.comparison.taken);
    return `<span>${lead} · comparison${day ? ` · taken ${esc(day)}` : ""}</span><span>${esc(quarters(frame).map((method) => methodOf(method).short).join(", "))}</span>`;
  }
  // A card the frame still has, though a photo was chosen since: it is on the panel until the frame fetches.
  const stays = cardStays(frame);
  if (stays) return `<span>${lead} · ${stays}</span><span>Until the frame's next fetch</span>`;
  const showing = rendering?.showing;
  if (showing && typeof showing === "object") {
    const look = photoLook(frame, showing.guid, view.looks);
    // Its own render is on its way (a look or a setting was changed): until then the frame keeps what it has.
    const anew = render?.guid === showing.guid && (render.state === "rendering" || render.state === "queued" || render.state === "missing");
    const second = [look ? esc(look.text) : name ? esc(name) : "", anew ? "kept until the new picture is ready" : ""].filter(Boolean).join(" · ");
    const back = frameLookHtml(frame, showing.guid, look);
    return `${captionTitle(frame, "On the frame now", showing, placeHtml(showing, view.total))}${back ? `<span class="cap-act"><span>${second}</span>${back}</span>` : second ? `<span>${second}</span>` : ""}`;
  }
  return rendering ? "<span><b>Nothing on the frame yet</b></span>" : "";
}

/**
 * What an OpenPaper frame gets next, and when (PIXD-219): the block beside its picture.
 *
 *  - `at`: when it comes. "fetch": with the frame's next fetch (the page says that time and counts down to it);
 *    "change": at the photo's own next change, when the next fetch brings none (test mode's fetches); "": no
 *    change is due, and `word` says why in one word ("Paused", "Stays").
 *  - `html`: the lines. A test card or a comparison on its way, with how its render stands; the photo chosen in
 *    the page, in whose look, how its render stands when it is not ready, and the ways back (to the frame's own
 *    order, to the frame's look); else that the next photo of its order follows, with how that one's render
 *    stands while it is not ready. Where no change is due: why, and when the frame fetches next all the same,
 *    which is when it takes what is changed here.
 *  - `photo`: the picture to draw small, when there is another to come (openPaperNextPreview).
 *
 * @param {any} frame
 * @param {{showing?: any, next?: any}|undefined} rendering `render.frames[name]`
 * @param {{looks?: Record<string, any>, total?: number, now?: number}} [view] what each look sets; the album's size; the time
 * @returns {{at: "fetch"|"change"|"", word: string, html: string, photo: {key: string, src: string, guid: string}|null}}
 */
export function paperNext(frame, rendering, view = {}) {
  const render = frame.render;
  const now = typeof view.now === "number" ? view.now : 0;
  const name = render && render.guid !== "test-card" ? renderName(render.look, render.mixing, view.looks) : "";
  const pending = render?.state === "rendering" || render?.state === "queued" || render?.state === "missing";
  const photo = openPaperNextPreview(frame, rendering);
  const fetchLine = openPaperFetchItem(frame, now);
  const showing = rendering?.showing;
  if (frame.testCard) {
    // On the frame: nothing follows it by itself.
    if (!cardWaits(frame)) return { at: "", word: "Stays", html: `<span>No change on its own</span>${fetchLine}`, photo: null };
    if (!frame.comparison) return { at: "fetch", word: "", html: "<span><b>Test card</b></span>", photo };
    const state = compareState(frame);
    const day = taken(frame.comparison.taken);
    const how = state === "failed" ? "not rendered" : state === "rendering" ? "being rendered" : "";
    return { at: "fetch", word: "", html: `<span><b>Comparison</b>${day ? ` · taken ${esc(day)}` : ""}</span><span>${esc(quarters(frame).map((method) => methodOf(method).short).join(", "))}${how ? ` · ${how}` : ""}</span>`, photo: state === "waiting" ? photo : null };
  }
  const next = rendering?.next;
  if (next && typeof next === "object") {
    const how = render?.state === "failed" ? "not rendered" : pending ? "rendered first, then it comes" : "";
    const back = `<button class="link" type="button" data-act="pick" data-step="clear" data-name="${esc(frame.name)}">Keep its own order</button>`;
    const look = photoLook(frame, next.guid, view.looks);
    // The ways back are items of their own beside the words, apart by a gap: a separator before one would end the
    // line above it whenever it wraps.
    return {
      at: "fetch",
      word: "",
      html: `${captionTitle(frame, showing ? "Chosen photo" : "First photo", next, placeHtml(next, view.total))}<span class="cap-act"><span>${[look ? esc(look.text) : name ? esc(name) : "", how].filter(Boolean).join(" · ")}</span>${back}${frameLookHtml(frame, next.guid, look)}</span>`,
      photo,
    };
  }
  // Back from a card that is still on the panel, to the photo the frame had before it: that photo comes again, with
  // the frame's next fetch (also while the slideshow is paused).
  if (cardStays(frame) && showing && typeof showing === "object") {
    const look = photoLook(frame, showing.guid, view.looks);
    const second = look ? esc(look.text) : name ? esc(name) : "";
    const back = frameLookHtml(frame, showing.guid, look);
    return { at: "fetch", word: "", html: `${captionTitle(frame, "The photo again", showing, placeHtml(showing, view.total))}${back ? `<span class="cap-act"><span>${second}</span>${back}</span>` : second ? `<span>${second}</span>` : ""}`, photo };
  }
  // No change is due: the slideshow is paused, or the photo is one that stays (a sent photo, SENT_POLICY).
  if (slideshow(frame).playing === false) return { at: "", word: "Paused", html: `<span>No change on its own</span>${fetchLine}`, photo: null };
  if (showing?.stays) return { at: "", word: "Stays", html: `<span>The sent photo stays until you remove it</span>${fetchLine}`, photo: null };
  if (!showing && !photo && !(Number(view.total) > 0)) return { at: "", word: "", html: "", photo: null };
  // Its own order goes on. The photo pixdcon renders ahead is the one that follows, when it is not the one on the frame.
  const order = frame.settings?.order === "random" ? "The next photo, shuffled" : "The next photo by date";
  const due = typeof showing?.nextChangeAt === "number" && showing.nextChangeAt > now;
  const at = photo || !showing ? "fetch" : due ? "change" : "";
  return {
    at,
    word: "",
    // No time to say for the change (none reckoned, as in test mode, or one that is overdue): when the frame fetches next.
    html: `<span>${order}</span>${render && render.state !== "ready" ? nextPictureItem(render) : ""}${at ? "" : fetchLine}`,
    photo,
  };
}

/**
 * The way back from a photo's own look, beside the caption's words: "Use the frame's look". Nothing for a photo that
 * has the frame's.
 *
 * @param {any} frame @param {unknown} guid @param {{own: boolean}|null} look photoLook's answer
 * @returns {string} HTML
 */
function frameLookHtml(frame, guid, look) {
  return look?.own ? `<button class="link" type="button" data-act="look-frame" data-name="${esc(frame.name)}" data-guid="${esc(String(guid))}">Use the frame's look</button>` : "";
}

/**
 * The first line under a frame's picture: how the photo stands and which it is, by its day, or as a sent one with its
 * Remove right beside those words.
 *
 * @param {any} frame @param {string} how @param {any} photo @param {string} [place] HTML of its number in the album
 * @returns {string} HTML
 */
function captionTitle(frame, how, photo, place = "") {
  const day = taken(photo.taken);
  const words = `<span><b>${how}</b>${photo.sent ? " · sent photo" : day ? ` · taken ${esc(day)}` : ""}${place}</span>`;
  return photo.sent ? `<span class="cap-act">${words}${removeHtml(frame, photo)}</span>` : words;
}

/** A sent photo can be removed where it is named (PIXD-174). @param {any} frame @param {any} photo @returns {string} HTML */
function removeHtml(frame, photo) {
  return photo.sent ? `<button class="link" type="button" data-act="sent-remove" data-name="${esc(frame.name)}" data-guid="${esc(String(photo.guid))}">Remove</button>` : "";
}

/**
 * The card's alert when the picture the frame gets next was not rendered.
 * With `fallback` (three failures) the frame gets the photo with the method
 * until now instead; before that it keeps the picture it shows and pixdcon
 * tries again by itself.
 * A sent photo that could not be read is said until it is removed or another one is sent: no sync will bring it.
 *
 * @param {any} frame @param {Record<string, any>|undefined} looks @param {boolean} [busy]
 * @returns {string} HTML, "" when there is nothing to say
 */
export function renderAlertHtml(frame, looks, busy = false) {
  const render = frame?.render;
  const unread = (frame?.sent ?? []).find((/** @type {any} */ photo) => photo.state === "broken");
  if (!render || render.state !== "failed")
    return unread ? `${icon("alert")}<span><b>The sent photo could not be read.</b> The frame goes on with the album. Send it again from your device. ${removeHtml(frame, { sent: true, guid: unread.guid })}</span>` : "";
  const name = esc(frame.name);
  const what = esc(render.guid === "test-card" ? "Test card" : frame.comparison ? "Comparison" : renderName(render.look, render.mixing, looks));
  const why = esc(render.error ?? "Render failed");
  const retry = typeof render.id === "string" ? ` <button class="link" type="button" data-act="rq-retry" data-name="${name}" data-id="${esc(render.id)}"${busy ? ' aria-disabled="true"' : ""}>Try again</button> ·` : "";
  const see = ` <button class="link" type="button" data-act="rq-show" data-name="${name}">See Rendering</button>`;
  return render.fallback
    ? `${icon("alert")}<span><b>The next picture comes with ${esc(methodOf("jarvis-judice-ninke").name)}.</b> ${what} failed three times (${why}); the look stays as it is set.${retry}${see}</span>`
    : `${icon("alert")}<span><b>The next picture was not rendered.</b> ${what}: ${why}. The frame keeps the picture it shows; pixdcon tries again by itself.${retry}${see}</span>`;
}

// --- Rendering: what runs, what waits, what went wrong, and the last ones ---------------------------------

/**
 * @param {any} stats `GET /render-cache`
 * @returns {string} "All frames · 1 rendering · 2 waiting · 1 not rendered", "All frames · idle"
 */
export function queueSummary(stats) {
  if (!stats) return "";
  const queue = Array.isArray(stats.queue) ? stats.queue : [];
  const running = queue.filter((/** @type {any} */ job) => job.state === "rendering").length;
  const failed = Array.isArray(stats.failures) ? stats.failures.length : 0;
  const parts = [running ? `${running} rendering` : "", queue.length - running ? `${queue.length - running} waiting` : "", failed ? `${failed} not rendered` : ""].filter(Boolean);
  return `All frames · ${parts.length ? parts.join(" · ") : "idle"}`;
}

/**
 * The Rendering section of an OpenPaper frame's settings, for all frames:
 * failures first (each with what it means and Try again), the render that
 * runs with its bar, and what waits. The last ones are a list of their own
 * under it (recentHtml).
 *
 * @param {any} stats `GET /render-cache`; null before the first answer
 * @param {{name: string, clients?: any[], looks?: Record<string, any>, busy?: boolean, error?: string}} view
 *   `name`: the frame whose card this is (its buttons carry it); `error`: why the answer could not be had
 * @returns {string} HTML
 */
export function queueHtml(stats, view) {
  const name = esc(view.name);
  if (!stats)
    return view.error
      ? `<p class="rq-idle bad">${icon("alert", "")}<span>How the renders stand could not be loaded: ${esc(view.error)}</span></p>`
      : `<p class="rq-idle wait">${icon("spinner", "")}<span>Loading…</span></p>`;
  const clients = view.clients ?? [];
  const queue = Array.isArray(stats.queue) ? stats.queue : [];
  const failures = Array.isArray(stats.failures) ? stats.failures : [];
  const comparisonOf = (/** @type {any} */ row) => clients.find((client) => client.name === row.frame)?.comparison;
  const off = view.busy ? ' aria-disabled="true"' : "";
  let html = "";
  for (const failure of failures.slice(0, 4)) {
    const what = failure.look ? ` · ${esc(renderName(failure.look, failure.mixing, view.looks, failure.kind ?? "photo"))}` : "";
    const times = failure.count > 1 ? ` · ${grouped(failure.count)} times` : "";
    const means =
      failure.count - (failure.unread ?? 0) >= 3 && failure.kind !== "comparison" && failure.kind !== "card"
        ? `A frame that needs it gets this photo with ${esc(methodOf("jarvis-judice-ninke").name)} instead.`
        : "pixdcon tries again by itself after a pause; a frame that waits for it keeps its picture.";
    html += `<div class="rq-fail" role="group" aria-label="A render that failed">${thumbHtml(failure, "rq-th")}<p><b>Not rendered</b> · ${esc(renderTitle(failure))}${what}<span class="rq-m">${esc(failure.error ?? "Render failed")}${times}${failure.frame ? ` · for ${esc(frameTitle(clients, failure.frame))}` : ""}. ${means}</span></p><button class="btn" type="button" data-act="rq-retry" data-name="${name}" data-id="${esc(failure.id)}"${off}>${icon("reload")}Try again</button></div>`;
  }
  if (failures.length > 4) html += `<p class="rq-more">and ${plural(failures.length - 4, "more render")} not rendered</p>`;
  for (const job of queue.filter((/** @type {any} */ entry) => entry.state === "rendering")) {
    const pct = percentOf(job.progress);
    const left = secondsLeft(job.etaMs);
    const title = esc(renderTitle(job));
    html += `<div class="rq-now">${thumbHtml(job, "rq-th")}
      <div class="rq-i"><div class="rq-t"><span class="rq-n">${title}</span><span class="rq-m">${esc(jobWhy(job, clients))}</span></div><div class="rq-c">${nameChips(job, view.looks, comparisonOf(job))}</div></div>
      <div class="rq-p"><div class="fa-bar${pct === null ? " ind" : ""}" role="progressbar" aria-label="Rendering: ${title}" aria-valuemin="0" aria-valuemax="100"${pct === null ? "" : ` aria-valuenow="${pct}"`}><span class="fa-fill"${pct === null ? "" : ` style="width:${pct}%"`}></span></div>
      <div class="fa-phase"><span>${pct === null ? "Rendering…" : `<span class="fa-pct num">${pct} %</span> rendered`}</span><span class="num">${left === null ? "" : `about ${left} s left`}</span></div></div></div>`;
  }
  const waiting = queue.filter((/** @type {any} */ entry) => entry.state !== "rendering");
  if (waiting.length)
    html += `<ol class="rq-list" aria-label="Waiting">${waiting
      .map((/** @type {any} */ job) => `<li class="rq-row">${thumbHtml(job, "rq-th")}<span class="rq-rt"><span class="rq-n">${esc(renderTitle(job))}</span><span class="rq-m">${esc(jobWhy(job, clients))}</span></span><span class="rq-c">${nameChips(job, view.looks, comparisonOf(job))}</span></li>`)
      .join("")}</ol>`;
  if (!queue.length && !failures.length) {
    const papers = clients.filter((client) => client.type === "openpaper" && client.render);
    const ready = papers.length > 0 && papers.every((client) => client.render.state === "ready");
    html += `<p class="rq-idle">${icon("check", "")}<span>Nothing to render.${ready ? ` The next picture of ${papers.length === 1 ? "the frame" : "every frame"} is ready.` : ""}</span></p>`;
  }
  return html;
}

/**
 * "Last renders", folded under the queue: an element of the section that
 * stays (settings.js writes it once), so the keyboard stays on its summary
 * and it stays folded or unfolded as the person left it while the queue
 * above it is written anew with every answer. This is what goes into it.
 *
 * @param {any} stats `GET /render-cache`; null before the first answer
 * @param {{looks?: Record<string, any>}} [view]
 * @returns {{count: number, rows: string}} how many pixdcon remembers, and the newest eight as the list's items
 */
export function recentHtml(stats, view = {}) {
  const recent = Array.isArray(stats?.recent) ? stats.recent : [];
  return {
    count: recent.length,
    rows: recent
      .slice(0, 8)
      .map((/** @type {any} */ row) => `<li${row.ok ? "" : ' class="bad"'}>${icon(row.ok ? "check" : "alert")}<span>${esc(renderTitle(row))}${row.ok ? "" : ` · ${esc(row.error ?? "Render failed")}`}</span><span class="rk">${esc(renderName(row.look, row.mixing, view.looks, row.kind))}</span><span class="num">${seconds(Number(row.ms) || 0)}</span><span class="num">${esc(clockShort(row.at))}</span></li>`)
      .join(""),
  };
}

// --- Render cache: how full, which photo has which renders, and the two ways to delete --------------------

/**
 * A photo's renders by name, first the ones that fit a frame's settings as
 * they are now (`frames`: pixdcon lists the frames whose settings give that
 * render for this photo; whether a frame ever showed the photo it does not
 * say, and neither does this page): "Natural", "Natural · Feedback ×3"
 * where several differ only in tone, crop or caption.
 *
 * @param {any[]} renders `[{look, mixing, kind, frames?, fits?}]` @param {Record<string, any>|undefined} looks
 * @returns {Array<{name: string, n: number, frames: string[], fits: boolean}>}
 */
export function renderGroups(renders, looks) {
  /** @type {Map<string, {name: string, n: number, frames: string[], fits: boolean}>} */
  const groups = new Map();
  for (const render of Array.isArray(renders) ? renders : []) {
    const name = renderName(render.look, render.mixing, looks, render.kind);
    const group = groups.get(name) ?? { name, n: 0, frames: [], fits: false };
    group.n += 1;
    group.fits ||= render.fits === true;
    for (const frame of Array.isArray(render.frames) ? render.frames : []) if (!group.frames.includes(frame)) group.frames.push(frame);
    groups.set(name, group);
  }
  return [...groups.values()].sort((a, b) => Number(b.fits) - Number(a.fits) || b.frames.length - a.frames.length);
}

/** @param {{name: string, n: number, frames: string[]}} group @param {any[]} clients @returns {string} one chip of the cache's list */
function cacheChip(group, clients) {
  const names = group.frames.map((frame) => frameTitle(clients, frame));
  const title = names.length
    ? `Fits the settings of ${names.join(" and ")}: the render ${names.length > 1 ? "they get" : "it gets"} of this photo`
    : group.n > 1
      ? `${group.n} renders that differ in tone, crop or caption`
      : "Kept; fits no frame's settings now";
  return `<span class="rk${names.length ? " use" : ""}" title="${esc(title)}">${esc(group.name)}${group.n > 1 ? ` ×${group.n}` : ""}</span>`;
}

/**
 * The Render cache section: one figure and a meter (neutral until the
 * share where the limit matters, then amber with what the limit does), the
 * photos by size with their renders as chips (marked: it fits a frame's
 * settings as they are now), and deletion that asks in
 * place: of one photo's renders, or of all. How a deletion went is one
 * line in the foot; the section's own live line (settings.js, frames.js)
 * announces it, since this markup is written anew with every answer.
 *
 * @param {any} stats `GET /render-cache`; null before the first answer
 * @param {any} list `GET /render-cache/photos`; null before the first answer
 * @param {{name: string, clients?: any[], looks?: Record<string, any>, ask?: string, many?: boolean, busy?: string, note?: {text: string, tone: string}|null, error?: string, pin?: any}} view
 *   `ask`: the guid whose deletion is asked, "all" for every render, "" for none; `many`: the long list is shown;
 *   `busy`: what is being deleted (a guid or "all"), "" for nothing; `pin`: the row of the photo a deletion is
 *   asked about or that is being deleted, when the list no longer has it: it stays, after the list's own rows,
 *   for as long as that is so (the heading counts the list's own)
 * @returns {string} HTML
 */
export function cacheHtml(stats, list, view) {
  const name = esc(view.name);
  if (!stats)
    return view.error
      ? `<p class="rq-idle bad">${icon("alert", "")}<span>The render cache could not be loaded: ${esc(view.error)}</span></p>`
      : `<p class="rq-idle wait">${icon("spinner", "")}<span>Loading…</span></p>`;
  const clients = view.clients ?? [];
  const used = Number(stats.bytes) || 0;
  const limit = Number(stats.limitBytes) || 0;
  const entries = Number(stats.entries) || 0;
  const share = limit > 0 ? used / limit : 0;
  const pct = Math.round(share * 100);
  const level = entries === 0 ? "none" : share >= CACHE_WARN_SHARE ? "warn" : "";
  const photos = Array.isArray(list?.photos) ? list.photos : [];
  const total = Number(list?.total) || 0;
  const deleting = view.busy ?? "";
  const off = deleting ? ' aria-disabled="true"' : "";
  const pin = view.pin && [view.ask, deleting].includes(view.pin.guid) && !photos.some((/** @type {any} */ photo) => photo.guid === view.pin.guid) ? [view.pin] : [];
  const rows = [...photos, ...pin]
    .map((/** @type {any} */ photo) => {
      const card = photo.guid === "test-card";
      const day = taken(photo.taken);
      const title = card ? "Test card" : renderTitle(photo);
      const of = card ? "the test card" : sentPhoto(photo.guid) ? "the sent photo" : day ? `the photo taken ${day}` : "this photo";
      const size = bytes(Number(photo.bytes) || 0);
      const renders = Array.isArray(photo.renders) ? photo.renders : [];
      const groups = renderGroups(renders, view.looks);
      const fits = [...new Set(groups.flatMap((group) => group.frames))].map((frame) => frameTitle(clients, frame));
      const guid = esc(photo.guid);
      if (view.ask === photo.guid || deleting === photo.guid)
        return `<li class="rc-row ask">${thumbHtml(photo, "rc-th")}<div class="fx-confirm" role="group" aria-label="Delete the renders of ${esc(of)}"><span>Delete the <b>${plural(renders.length, "render")}</b> of ${esc(of)} (${size})? ${fits.length ? "A frame keeps the picture it shows; this photo is rendered again when a frame needs it." : "It is rendered again when a frame needs it."}</span><span class="fx-confirm-b"><button class="btn" type="button" data-act="rc-no" data-name="${name}"${off}>Cancel</button><button class="btn danger" type="button" data-act="rc-yes" data-name="${name}" data-guid="${guid}"${off}>${deleting === photo.guid ? `${icon("spinner")}Deleting…` : `${icon("trash")}Delete renders`}</button></span></div></li>`;
      return `<li class="rc-row">${thumbHtml(photo, "rc-th")}<div class="rc-t"><span class="rc-d">${esc(title)}${fits.length ? `<small>fits ${esc(fits.join(", "))}</small>` : ""}</span><span class="rc-k">${groups.map((group) => cacheChip(group, clients)).join("")}</span></div><span class="rc-sz num">${size}</span><button class="btn fb-sq rc-del" type="button" data-act="rc-ask" data-name="${name}" data-guid="${guid}"${off} aria-label="Delete the renders of ${esc(of)}" title="Delete this photo's renders"><span class="fb-i">${icon("trash", "")}</span></button></li>`;
    })
    .join("");
  const note = view.note ? `${icon(view.note.tone === "bad" ? "alert" : "check")}<span>${esc(view.note.text)}</span>` : "";
  const all = view.ask === "all" || deleting === "all";
  const more =
    total > CACHE_FEW
      ? `<button class="btn" type="button" data-act="rc-more" data-name="${name}" aria-expanded="${view.many ? "true" : "false"}">${view.many ? `Show the ${CACHE_FEW} largest` : total > CACHE_MANY ? `Show the ${CACHE_MANY} largest` : `Show all ${grouped(total)} photos`}</button>`
      : "";
  const foot = all
    ? `<div class="fx-confirm" role="group" aria-label="Delete all renders"><span>Delete all <b>${plural(entries, "render")}</b> (${bytes(used)})? The frames keep the picture they show. Their next pictures are rendered again.</span><span class="fx-confirm-b"><button class="btn" type="button" data-act="rc-no" data-name="${name}"${off}>Cancel</button><button class="btn danger" type="button" data-act="rc-all-yes" data-name="${name}"${off}>${deleting === "all" ? `${icon("spinner")}Deleting…` : `${icon("trash")}Delete all renders`}</button></span></div>`
    : `<div class="rc-foot">${more}<p class="slot${view.note?.tone === "bad" ? " bad" : ""}">${note}</p>${entries ? `<button class="btn rc-all" type="button" data-act="rc-all-ask" data-name="${name}"${off}>Delete all renders…</button>` : ""}</div>`;
  const heading = photos.length < total ? `The ${grouped(photos.length)} largest of ${plural(total, "photo")}` : "Photos, the largest first";
  return `<div class="rc" data-level="${level}">
    <div class="rc-top">
      <p class="rc-fig"><b class="num">${bytes(used)}</b><span>of ${bytes(limit)}</span><span class="rc-pct num">${pct} %</span></p>
      <div class="rc-meter" role="meter" aria-label="Render cache in use" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(100, pct)}" aria-valuetext="${bytes(used)} of ${bytes(limit)}"><i style="width:${Math.min(100, Math.max(0, share * 100)).toFixed(1)}%"></i></div>
      <dl class="rc-facts"><div><dt>Renders</dt><dd class="num">${grouped(entries)}</dd></div><div><dt>Photos</dt><dd class="num">${grouped(Number(stats.photos) || 0)}</dd></div></dl>
      ${level === "warn" ? `<p class="rc-warn">${icon("alert")}<span>Nearly full. At the limit the renders used longest ago are deleted to make room. A photo without its render is rendered again before it shows.</span></p>` : ""}
    </div>
    ${
      entries
        ? list
          ? `<div class="rc-lh"><span>${heading}</span><span class="rc-key">fits a frame's settings now</span></div><ul class="rc-list">${rows}</ul>`
          : ""
        : `<p class="rc-empty"><b>No renders.</b>The picture each frame gets next is rendered ahead and kept here, so the frame never waits for it.</p>`
    }
    ${foot}
  </div>`;
}

// --- the gallery: which renders a photo has ---------------------------------------------------------

/**
 * A tile's line of renders: the one that fits this frame's look
 * (marked: the photo comes without waiting), else what it has, with "+n"
 * for the rest; or that it has none.
 *
 * @param {any[]|undefined} renders `GET …/photos` `renders[guid]` @param {Record<string, any>|undefined} looks
 * @returns {{html: string, label: string}} the line, and what the tile's name adds for a screen reader
 */
export function tileRenders(renders, looks) {
  const groups = renderGroups(renders ?? [], looks);
  if (!groups.length) return { html: `<span class="rk none">Not rendered yet</span>`, label: "not rendered yet" };
  const [first, ...rest] = groups;
  const more = rest.length ? `<span class="rk more" title="${esc(rest.map((group) => group.name).join(", "))}">+${rest.length}</span>` : "";
  return {
    html: `<span class="rk${first.fits ? " use" : ""}">${esc(first.name)}</span>${more}`,
    label: first.fits ? "rendered for this frame's look" : "rendered in other looks",
  };
}

/**
 * What choosing the picked photo does, for an OpenPaper frame: with its
 * render it comes on the next fetch; without one it is rendered first.
 *
 * @param {any[]|undefined} renders the photo's renders @param {number|undefined} typical ms one picture takes with the frame's method
 * @returns {string} plain words
 */
export function pickedText(renders, typical) {
  if ((renders ?? []).some((render) => render.fits === true)) return "rendered: it comes on the frame's next fetch";
  const left = secondsLeft(typical);
  return `rendered first${left === null ? "" : `, about ${left} s`}, then it comes on a fetch`;
}
