/**
 * Pieces of the frames page (PIXD-136): how sizes, speeds and dates read, and
 * the HTML of what the page shows of a frame and of the album sync (status
 * chips, battery gauge, facts, pairing request, sync steps and figures).
 *
 * Pure: strings in, HTML out; no DOM, no calls, no listeners. Everything that
 * comes from a frame or the server is escaped here. Times that tick are left
 * empty with `data-ago="<epoch ms>"`; frames.js fills them every second, so
 * the HTML of a slot stays the same between two polls and is not rewritten.
 *
 * Owner: UI worker.
 */

import { dot, icon } from "../js/dom.js";
import { MONTHS, day, taken, tileDate } from "./dates.js";

export { day, taken, tileDate };
import { clockShort, duration, esc, grouped } from "../js/format.js";

/** A photoGuid as the photo route takes it. */
export const GUID = /^[A-Za-z0-9-]{1,64}$/;


/** A frame that takes commands reports at least every 5 minutes: it is offline after this long without a sign. */
const ONLINE_MS = 6 * 60_000;
/** A frame that sleeps and syncs once a day is overdue after this long. */
const OVERDUE_MS = 26 * 3600_000;

/** @param {number} n @param {string} one @param {string} [many] @returns {string} "1 photo", "1 204 photos" */
export function plural(n, one, many = `${one}s`) {
  return `${grouped(n)} ${n === 1 ? one : many}`;
}

/** @param {number} n bytes @returns {string} "640 kB", "3.4 MB", "312 MB", "1.2 GB" */
export function bytes(n) {
  if (!Number.isFinite(n) || n < 0) return "—";
  const mb = n / 1048576;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  if (mb >= 100) return `${Math.round(mb)} MB`;
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.round(n / 1024)} kB`;
}

/** @param {unknown} at epoch ms @param {string} [none] @returns {string} a time that ticks, HTML */
export function agoHtml(at, none = "never") {
  return typeof at === "number" && at > 0 ? `<span class="num" data-ago="${at}"></span>` : none;
}

/**
 * Whether a frame is where it should be. One that takes commands (the iPad)
 * reports at least every five minutes, so it is online until a report is
 * overdue; an e-paper frame sleeps between its daily syncs, so it is on
 * schedule or overdue.
 *
 * @param {any} frame @param {number} now
 * @returns {{tone: "ok"|"warn"|"bad"|"idle", label: string, word: string, at: number|null}}
 */
export function presence(frame, now) {
  const at = typeof frame.lastSeenAt === "number" ? frame.lastSeenAt : null;
  if (at === null) return { tone: "idle", label: "Not seen yet", word: "", at };
  const age = now - at;
  if (frame.capabilities.includes("commands"))
    return age < ONLINE_MS
      ? { tone: "ok", label: "Online", word: "seen", at }
      : { tone: age < 3600_000 ? "warn" : "bad", label: "Offline", word: "last seen", at };
  return age < OVERDUE_MS
    ? { tone: "ok", label: "Asleep", word: "last seen", at }
    : { tone: "warn", label: "Overdue", word: "last seen", at };
}

/**
 * A frame's slideshow, as its toggle, its chip and its status line need it (PIXD-193). An e-paper frame's is run by
 * pixdcon: `paused` is what the page set, and `pauseTaken` whether the frame has it (OpenPaper at once; an Inkplate
 * at its next sync). A frame that runs its own show (the iPad) reports `playing`.
 *
 * @param {any} frame
 * @returns {{playing: boolean|undefined, own: boolean, waits: boolean}} `playing`: undefined when nothing says;
 *   `own`: pixdcon runs it; `waits`: what the page set has yet to reach the frame
 */
export function slideshow(frame) {
  if (typeof frame?.paused === "boolean") return { playing: !frame.paused, own: true, waits: frame.pauseTaken === false };
  const playing = frame?.state?.playing;
  return { playing: typeof playing === "boolean" ? playing : undefined, own: false, waits: false };
}

/**
 * How Pause or Resume of an e-paper frame went, beside the group's name: it is done, or it is the frame's from its
 * next sync (the answer's `pauseTaken`).
 *
 * @param {string} command "pause" or "resume" @param {any} answer of POST …/commands
 * @returns {string}
 */
export function slideshowNote(command, answer) {
  const paused = command === "pause";
  if (answer?.pauseTaken === false) return paused ? "Paused from the frame's next sync" : "Resumes at the frame's next sync";
  return paused ? "Paused" : "Resumed";
}

/**
 * The status line's word on a slideshow pixdcon runs (PIXD-193): that it is paused, or that a pause or a resume has
 * yet to reach the frame (an Inkplate takes either at its next sync). Running, and nothing on its way: nothing.
 *
 * @param {any} frame @returns {string} HTML of one item, "" when there is nothing to say
 */
export function slideshowItem(frame) {
  const show = slideshow(frame);
  if (!show.own) return "";
  if (show.waits) return `<span class="fp-s fp-change wait">${icon("spinner")}<b>${show.playing ? "Resume" : "Pause"}</b><span>waiting for the sync</span></span>`;
  return show.playing ? "" : `<span class="fp-s fp-change">${icon("pause")}<b>Paused</b><span>no change on its own</span></span>`;
}

/** @param {number} pct 0…100 @returns {string} a battery outline filled to pct, HTML */
function gauge(pct) {
  const width = Math.max(1.5, (16 * pct) / 100);
  return `<svg class="bat" viewBox="0 0 26 14" aria-hidden="true"><rect class="bat-o" x="1" y="1.5" width="20" height="11" rx="2.5"/><path class="bat-o" d="M23.5 5v4"/><rect class="bat-f" x="3" y="3.5" width="${width.toFixed(1)}" height="7" rx="1"/></svg>`;
}

/**
 * The status chips of a frame: presence, battery, slideshow, and its
 * pictures while they are being rendered. What does not change how the frame
 * is (its release, how many pictures are ready) is in the facts.
 *
 * @param {any} frame
 * @param {{ready?: number, total?: number}|undefined} rendering `render.frames[name]`
 * @param {number} now
 * @returns {string} HTML
 */
export function chipsHtml(frame, rendering, now) {
  const state = frame.state ?? {};
  const chips = [];
  const here = presence(frame, now);
  chips.push(
    `<span class="chip ${here.tone}">${dot(here.tone)}${esc(here.label)}${here.at ? `<span class="chip-d">${esc(here.word)} ${agoHtml(here.at)}</span>` : ""}</span>`,
  );
  if (frame.type === "openpaper") {
    const low = typeof state.volts === "number" && state.volts <= 4.2;
    if (typeof state.volts === "number") chips.push(`<span class="chip${low ? " warn" : ""}"><span class="num">${state.volts.toFixed(2)} V</span>${low ? " · low" : ""}</span>`);
    if (state.usb === true) chips.push('<span class="chip">USB</span>');
    if (state.charging === true) chips.push('<span class="chip">Charging</span>');
    if (frame.testMode?.until > now) chips.push(`<span class="chip">${icon("clock")}Test mode</span>`);
    // How the picture it gets next stands (PIXD-190), while that is not simply "ready".
    const render = frame.render;
    const about = ' title="The picture this frame gets next"';
    if (render?.state === "rendering") {
      const pct = typeof render.progress === "number" ? Math.max(0, Math.min(100, Math.round(render.progress * 100))) : null;
      chips.push(
        `<span class="chip"${about}>${icon("spinner")}${pct === null ? "" : `<span class="num">${pct} %</span>`}<span class="chip-d">next picture rendering</span>${pct === null ? "" : `<span class="chip-m" aria-hidden="true"><i style="width:${pct}%"></i></span>`}</span>`,
      );
    } else if (render?.state === "queued") chips.push(`<span class="chip"${about}>${icon("clock")}Next picture<span class="chip-d">queued</span></span>`);
    else if (render?.state === "missing") chips.push(`<span class="chip"${about}>${icon("clock")}Next picture<span class="chip-d">not rendered yet</span></span>`);
    else if (render?.state === "failed") chips.push(`<span class="chip bad"${about}>${icon("alert")}Next picture not rendered</span>`);
  }
  const battery = state.battery ?? {};
  if (typeof battery.pct === "number") {
    const pct = Math.max(0, Math.min(100, Math.round(battery.pct)));
    const low = pct < 20 && !battery.charging;
    const tone = !low ? "" : pct < 10 ? " bad" : " warn";
    const left = typeof battery.leftMin === "number" && battery.leftMin > 0 ? `about ${duration(battery.leftMin * 60_000)} left` : "";
    const detail = [battery.charging ? "charging" : low ? "low" : "", left].filter(Boolean).join(" · ");
    const volts = typeof battery.v === "number" ? ` title="${esc(battery.v.toFixed(2))} V"` : "";
    chips.push(
      `<span class="chip${tone}"${volts}><span class="vh">Battery</span>${gauge(pct)}${battery.charging ? icon("bolt") : ""}<span class="num">${pct} %</span>${detail ? `<span class="chip-d">${esc(detail)}</span>` : ""}</span>`,
    );
  }
  if (typeof state.playing === "boolean") {
    const position = state.position;
    const where =
      typeof position?.index === "number"
        ? `<span class="chip-d num">${grouped(position.index + 1)}${typeof position.total === "number" ? ` / ${grouped(position.total)}` : ""}</span>`
        : "";
    // In a dark night the screen is off and the show stands; `playing` stays the day's setting, so the chip says the night, not "Playing".
    // The same while the battery holds it ("Bitte laden" at 5 % or less on battery): the show waits, the caption says for what.
    const [mark, word] =
      state.screen === "off"
        ? ["clock", "Night"]
        : state.held === "battery"
          ? ["pause", "Waiting"]
          : state.playing
            ? ["play", "Playing"]
            : ["pause", "Paused"];
    chips.push(`<span class="chip">${icon(mark)}${word}${where}</span>`);
  } else {
    // An e-paper frame (PIXD-193): the chip is there while its slideshow stands, the iPad's word for it. Running is
    // its normal state and gets none. An Inkplate takes a pause and a resume at its next sync: until then the chip
    // says from when it stands, or until when.
    const show = slideshow(frame);
    if (show.own && (!show.playing || show.waits))
      chips.push(`<span class="chip">${icon("pause")}Paused${show.waits ? `<span class="chip-d">${show.playing ? "until" : "from"} the next sync</span>` : ""}</span>`);
  }
  // Rendering shows only while it runs: that all pictures are ready is the normal state (the facts say how many).
  const total = Number(rendering?.total) || 0;
  const ready = Math.min(total, Number(rendering?.ready) || 0);
  if (total > 0 && ready < total)
    chips.push(
      `<span class="chip" title="Pictures rendered for this frame's settings">${icon("spinner")}<span class="num">${grouped(ready)} of ${grouped(total)}</span><span class="chip-d">pictures ready</span><span class="chip-m" aria-hidden="true"><i style="width:${Math.round((100 * ready) / total)}%"></i></span></span>`,
    );
  return chips.join("");
}

/**
 * One item of a frame's status line: what it is about, quietly, and how it stands.
 *
 * @param {string} key @param {string} value HTML
 * @param {string} [tone] "warn", "bad", "ok" or "wait"
 * @param {string} [title] what the pointer is told
 * @returns {string} HTML
 */
export function statusItem(key, value, tone = "", title = "") {
  return `<span class="fp-s${tone ? ` ${tone}` : ""}"${title ? ` title="${esc(title)}"` : ""}><span class="fp-k">${esc(key)}</span><span class="fp-v">${value}</span></span>`;
}

/**
 * The status line under a frame's picture (PIXD-186), for a frame that syncs
 * (the Inkplate) or takes commands (the iPad); OpenPaper's is openpaper.js's.
 * One compact line in place of loose text: when the frame was seen, when it
 * syncs next, its battery, and what of the page's doing has yet to reach it
 * (a photo chosen to come, a pause or a resume, commands on their way), and
 * that its slideshow is paused.
 *
 * @param {any} frame
 * @param {{next?: {handed?: boolean}|null}|undefined} [rendering] `render.frames[name]`
 * @returns {string} HTML of the line's items
 */
export function statusHtml(frame, rendering) {
  const state = frame.state ?? {};
  const items = [statusItem("Seen", typeof frame.lastSeenAt === "number" && frame.lastSeenAt > 0 ? agoHtml(frame.lastSeenAt) : "not yet")];
  const images = frame.capabilities.includes("images");
  if (images && typeof frame.settings?.sync_at === "string") items.push(statusItem("Next sync", `<span class="num">${esc(frame.settings.sync_at)}</span>`));
  const battery = state.battery ?? {};
  if (typeof battery.pct === "number") {
    const pct = Math.max(0, Math.min(100, Math.round(battery.pct)));
    const low = pct < 20 && !battery.charging;
    items.push(statusItem("Battery", `<span class="num">${pct} %</span>${battery.charging ? " · charging" : low ? " · low" : ""}`, !low ? "" : pct < 10 ? "bad" : "warn"));
  }
  const next = rendering?.next;
  if (images && next && typeof next === "object")
    items.push(
      next.handed
        ? `<span class="fp-s fp-change ok">${icon("check")}<b>Chosen photo</b><span>handed to the frame</span></span>`
        : `<span class="fp-s fp-change wait">${icon("spinner")}<b>Chosen photo</b><span>waiting for the sync</span></span>`,
    );
  const show = slideshowItem(frame);
  if (show) items.push(show);
  const waiting = Number(frame.pendingCommands) || 0;
  if (waiting > 0) items.push(`<span class="fp-s fp-change wait">${icon("spinner")}<b>${plural(waiting, "command")}</b><span>waiting for the frame</span></span>`);
  return items.join("");
}

/** @param {number} at epoch ms @param {number} now @returns {string} "21:40", "tomorrow 07:00", "4 Dec 07:00" */
export function whenText(at, now) {
  const midnight = (/** @type {number} */ t) => {
    const date = new Date(t);
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  };
  const days = Math.round((midnight(at) - midnight(now)) / 86_400_000);
  if (days === 0) return clockShort(at);
  const then = new Date(at);
  return `${days === 1 ? "tomorrow" : days === -1 ? "yesterday" : `${then.getDate()} ${MONTHS[then.getMonth()]}`} ${clockShort(at)}`;
}

/**
 * A time the frame announced that is still to come. "next 08:04" at 08:10 is
 * a promise already broken (the frame went offline, or its timer ran late),
 * so a time that has passed is not shown at all; the next report brings the
 * new one.
 *
 * @param {unknown} at epoch ms
 * @param {number} now
 */
const ahead = (at, now) => typeof at === "number" && at > now;

/**
 * The lines under the device: what is on it, and how sure that is.
 *
 * An e-paper frame changes its picture on its own between two syncs, so
 * between them pixdcon works out which one it is at (`showing.estimated`):
 * the page says "probably", when the frame last confirmed a picture and when
 * the next change is due. Without `showing` (an answer that has none) the
 * line says what the frame last reported; for a frame that runs its own
 * show (the iPad: `playing`, `screen`, `nextAt`, `photo.shownAt`) that is
 * "since 21:48 · next 22:51", or "since 21:48 · night (screen off) until
 * 07:00" while it stands for the night (from `screen` and `nightUntil`,
 * never from `playing`, which stays the day's setting); that it is paused
 * is in its slideshow chip.
 *
 * @param {any} frame
 * @param {any} showing `render.frames[name].showing`, or nothing
 * @param {number} now
 * @returns {string} HTML
 */
export function captionHtml(frame, showing, now) {
  return showingCaptionHtml(frame, showing, now);
}

/**
 * The lines under an e-paper frame whose next photo was chosen in the page
 * (`render.frames[name].next`): which photo, and when it comes. The server
 * hands it with the next sync, the daily one or a long press on the frame
 * (then it comes at once); until the state report of that wake-up it stays
 * chosen ("handed": the frame has it and shows it at its next change).
 *
 * @param {any} frame
 * @param {{taken?: string, index?: number, handed?: boolean}} next
 * @param {number} [total] the album's size
 * @returns {string} HTML
 */
export function nextCaptionHtml(frame, next, total) {
  const date = taken(next.taken);
  const place = Number(next.index) > 0 ? ` · <span class="num">${Number(next.index)}${Number(total) > 0 ? `/${Number(total)}` : ""}</span>` : "";
  const first = `<b>Up next</b>${date ? ` · taken ${esc(date)}` : ""}${place}`;
  const syncAt = typeof frame.settings?.sync_at === "string" ? ` (${esc(frame.settings.sync_at)})` : "";
  const when = frame.type === "openpaper" ? "Comes on the frame's next fetch" : next.handed ? "The frame has it; it comes at its next change" : `Comes after the next sync${syncAt}, or at once with a long press on the frame`;
  const back = `<button class="link" type="button" data-act="pick" data-step="clear" data-name="${esc(frame.name)}">Keep its own order</button>`;
  // The way back is an item of its own beside the words, apart by a gap (frames.css .cap-act): a separator before it
  // would end the line above it whenever it wraps.
  return `<span>${first}</span><span class="cap-act"><span>${when}</span>${back}</span>`;
}

/**
 * @param {any} frame
 * @param {any} showing
 * @param {number} now
 * @returns {string} HTML
 */
function showingCaptionHtml(frame, showing, now) {
  const state = frame.state ?? {};
  if (showing && typeof showing === "object") {
    const date = taken(showing.taken);
    const first = `<b>${frame.type === "openpaper" ? "Offered to the frame" : showing.estimated ? "Probably showing" : "On the frame now"}</b>${date ? ` · taken ${esc(date)}` : ""}`;
    const second = [];
    if (typeof showing.confirmedAt === "number" && showing.confirmedAt > 0) second.push(`confirmed ${agoHtml(showing.confirmedAt)}`);
    if (ahead(showing.nextChangeAt, now))
      second.push(`next change <span class="num">${esc(whenText(showing.nextChangeAt, now))}</span>`);
    // "Anzeige" in the frame's menu hides date, number and battery marks there (the settings stay as they are).
    if (state.marksHidden === true) second.push("date, number and battery hidden at the frame");
    return `<span>${first}</span>${second.length ? `<span>${second.join(" · ")}</span>` : ""}`;
  }
  const parts = [];
  const date = taken(state.photo?.taken);
  if (date) parts.push(`Taken ${esc(date)}`);
  const shownAt = typeof state.photo?.shownAt === "number" && state.photo.shownAt > 0 ? state.photo.shownAt : 0;
  if (typeof state.playing === "boolean" || typeof state.screen === "string") {
    // A frame that runs its own show (the iPad): since when this photo is up
    // and when the next one comes, or why the show stands. Every field is
    // optional; `playing: false` is a state, never a fault.
    // The night: the screen is off (a dark night) or dim (dimmed, or woken for a while); `nightUntil` is when it ends.
    // Both come from the frame alone: "night now" at the frame is a night outside the hours of its night setting.
    const night = state.screen === "dim" ? "night (dim)" : state.screen === "off" ? "night (screen off)" : "";
    const until = night && ahead(state.nightUntil, now) ? ` until <span class="num">${esc(whenText(state.nightUntil, now))}</span>` : "";
    const dark = night ? `${night}${until}` : "";
    // "Bitte laden" covers the photo (on battery at 5 % or less): the show waits until it charges,
    // also when a wake in the night dims the screen (a dark night reports held "night" instead).
    const waits = state.held === "battery" ? "waits for charging" : "";
    const second = [];
    if (shownAt) second.push(`since <span class="num">${esc(whenText(shownAt, now))}</span>`);
    if (ahead(state.nextAt, now)) second.push(`next <span class="num">${esc(whenText(state.nextAt, now))}</span>`);
    // That the show is paused is the slideshow chip's word; the caption adds only what the chip does not say.
    if (dark) second.push(dark);
    if (waits) second.push(waits);
    return `${parts.length ? `<span>${parts.join(" · ")}</span>` : ""}${second.length ? `<span>${second.join(" · ")}</span>` : ""}`;
  }
  if (shownAt) parts.push(`shown ${agoHtml(shownAt)}`);
  const position = state.position;
  if (typeof position?.index === "number" && typeof state.playing !== "boolean")
    parts.push(`<span class="num">picture ${grouped(position.index + 1)}${typeof position.total === "number" ? ` of ${grouped(position.total)}` : ""}</span>`);
  return parts.length ? `<span>${parts.join(" · ")}</span>` : "";
}

/**
 * The quiet facts under the device.
 *
 * @param {any} frame
 * @param {{ready?: number, total?: number}|undefined} [rendering] `render.frames[name]`
 * @returns {string} HTML of a dl's rows
 */
export function factsHtml(frame, rendering) {
  const state = frame.state ?? {};
  /** @type {Array<[string, string]>} */
  const facts = [];
  if (frame.type === "openpaper") {
    facts.push(["Last seen", agoHtml(frame.lastSeenAt)]);
    if (typeof state.volts === "number") facts.push(["Battery", `${state.volts.toFixed(2)} V · ${state.charging === true ? "Charging" : state.charging === false ? "Not charging" : "Charging unknown"}`]);
    if (typeof state.rssi === "number") facts.push(["Wi-Fi", `${state.rssi} dBm`]);
    if (state.usb !== undefined) facts.push(["USB", state.usb ? "Connected" : "Disconnected"]);
    if (state.orientation !== undefined) facts.push(["Sensor orientation", String(state.orientation)]);
    if (frame.effectiveOrientation) facts.push(["Picture orientation", esc(frame.effectiveOrientation.label)]);
    if (frame.orientationFallback) facts.push(["Photos", "No matching photos; showing all available photos."]);
    if (state.wakeup) facts.push(["Wake reason", esc(state.wakeup)]);
  } else if (frame.capabilities.includes("images")) facts.push(["Last sync", agoHtml(frame.lastSyncAt)]);
  const total = Number(rendering?.total) || 0;
  if (total > 0) facts.push(["Rendered", `<span class="num">${grouped(Math.min(total, Number(rendering?.ready) || 0))} of ${plural(total, "picture")}</span>`]);
  if (typeof state.cached === "number") facts.push(["On the frame", `<span class="num">${plural(state.cached, "picture")}</span>`]);
  if (state.link) facts.push(["Connection", esc(state.link)]);
  const paired = day(frame.pairedAt);
  if (paired) facts.push([frame.type === "openpaper" ? "Added" : "Paired", esc(paired)]);
  if (frame.settingsBy !== "frame") facts.push(["Settings", `<span class="num">revision ${Number(frame.settingsRev) || 0}</span>`]);
  if (state.release) facts.push(["Release", `<span class="mono">${esc(state.release)}</span>`]);
  return facts.map(([key, value]) => `<div><dt>${key}</dt><dd>${value}</dd></div>`).join("");
}

/**
 * The picture an OpenPaper frame's drawing is of, by its photo: a
 * comparison's or the test card ("test-card"), the photo chosen to come,
 * else the one offered to the frame.
 *
 * @param {any} frame @param {{showing?: any, next?: any}|undefined} rendering `render.frames[name]`
 * @returns {string|null}
 */
function drawnGuid(frame, rendering) {
  if (frame.testCard) return frame.comparison?.guid ?? "test-card";
  const guid = rendering?.next?.guid ?? rendering?.showing?.guid;
  return typeof guid === "string" ? guid : null;
}

/**
 * What an OpenPaper frame's drawing says while it has no picture to show,
 * from how that picture's render stands (`frame.render`, when it is the
 * render of the drawn picture): queued, being rendered, not rendered yet,
 * or not rendered with pixdcon's reason. Nothing here says "rendering" of a
 * render that failed or has not begun.
 *
 * @param {any} frame @param {{showing?: any, next?: any}|undefined} rendering
 * @param {(title: string, text: string) => string} lines
 * @returns {string|null} HTML; null when the render's state says nothing of this picture
 */
function paperEmptyHtml(frame, rendering, lines) {
  const render = frame.render;
  if (!render || typeof render !== "object" || render.guid !== drawnGuid(frame, rendering)) return null;
  if (render.state === "rendering") {
    const pct = typeof render.progress === "number" ? ` ${Math.max(0, Math.min(100, Math.round(render.progress * 100)))} %` : "";
    return `<span class="dv-wait">Rendering this picture…${pct}</span>`;
  }
  if (render.state === "queued") return lines("Queued", "This picture is rendered as soon as the renderer is free.");
  if (render.state === "missing") return lines("Not rendered yet", "pixdcon renders this picture before the frame gets it.");
  if (render.state === "failed")
    return lines("Not rendered", `${render.error ?? "The render failed"}. ${render.fallback ? "The frame gets this photo with Jarvis–Judice–Ninke instead." : "The frame keeps the picture it shows; pixdcon tries again by itself."}`);
  return null;
}

/**
 * What the device shows in place of a picture.
 *
 * @param {any} frame @param {any} album
 * @param {"empty"|"loading"|"ready"|"failed"} state of the picture
 * @param {{showing?: any, next?: any}} [rendering] `render.frames[name]`: which picture an OpenPaper frame's drawing is of
 * @returns {string} HTML
 */
export function deviceEmptyHtml(frame, album, state, rendering) {
  const lines = (/** @type {string} */ title, /** @type {string} */ text) =>
    `${icon("photo", "")}<b>${esc(title)}</b><span>${esc(text)}</span>`;
  if (state === "ready") return "";
  // OpenPaper: how the picture's render stands is known, so that is said, whether its preview is asked for or failed.
  const paper = frame.type === "openpaper" && (album?.photos || frame.testCard || rendering?.next || rendering?.showing) ? paperEmptyHtml(frame, rendering, lines) : null;
  if (paper !== null) return paper;
  if (state === "loading") return `<span class="dv-wait">${frame.capabilities.includes("images") ? "Rendering the preview…" : "Loading the photo…"}</span>`;
  if (!frame.capabilities.includes("images"))
    return state === "failed"
      ? lines("Photo not in the album here", "The frame shows a photo pixdcon has no copy of.")
      : lines("No photo reported yet", "The frame says what it shows once its slideshow runs.");
  if (!album?.set) return lines("No album yet", "Set the album link above and this frame gets its pictures.");
  if (!album.photos) {
    const progress = album.progress;
    return album.syncing
      ? lines("First pictures on their way", progress?.total ? `${grouped(Number(progress.done) || 0)} of ${grouped(progress.total)} photos downloaded.` : "The album is syncing.")
      : lines("No pictures yet", "The album has no photos so far.");
  }
  // OpenPaper, and nothing known of this picture's render (rendered, or another picture's render is the one pixdcon
  // reports): the preview itself could not be had.
  if (frame.type === "openpaper") return lines("No preview", "This picture's preview could not be loaded. Trying again shortly.");
  return lines("Preview not ready", "pixdcon is still rendering this picture. Trying again shortly.");
}

/**
 * One pairing request: who asks, the code large, Accept and Reject.
 *
 * @param {any} request {name, type, code, release, at}
 * @param {Record<string, {label: string}>} types
 * @param {{busy?: string, error?: string}} [mark] what the page is doing with it
 * @returns {string} HTML
 */
export function pairingHtml(request, types, mark = {}) {
  const code = String(request.code ?? "");
  const digits = /^\d{4,8}$/.test(code)
    ? [...code].map((digit, i) => `<b${i === Math.ceil(code.length / 2) ? ' class="gap"' : ""}>${digit}</b>`).join("")
    : `<b class="wide">${esc(code)}</b>`;
  const type = types?.[request.type]?.label ?? request.type;
  const busy = mark.busy ?? "";
  return `<div class="fx-pair" data-pair="${esc(request.name)}">
    <div class="fx-pair-who">
      <span class="fx-pair-k">${icon("link")}Pairing request</span>
      <h2>${esc(request.name)}</h2>
      <p>${esc(type)}${request.release ? ` · <span class="mono">${esc(request.release)}</span>` : ""} · asked ${agoHtml(request.at, "just now")}</p>
    </div>
    <div class="fx-pair-code">
      <div class="fx-code num" role="img" aria-label="Code ${esc([...code].join(" "))}">${digits}</div>
      <p>Compare with the code on the frame.</p>
    </div>
    <div class="fx-pair-acts">
      <button class="btn primary" type="button" data-act="pair-accept" data-name="${esc(request.name)}" data-code="${esc(code)}"${busy ? ' aria-disabled="true"' : ""}>${icon(busy === "accept" ? "spinner" : "check")}The codes match: accept</button>
      <button class="btn" type="button" data-act="pair-reject" data-name="${esc(request.name)}"${busy ? ' aria-disabled="true"' : ""}>${busy === "reject" ? icon("spinner") : ""}Reject</button>
      ${mark.error ? `<p class="fx-pair-err" role="alert">${icon("alert")}${esc(mark.error)}</p>` : ""}
    </div>
  </div>`;
}

/** The phases of an album sync, in order, as the stepper and the status line name them. */
export const PHASES = /** @type {const} */ ([
  ["listing", "Read album", "Reading the album"],
  ["downloading", "Download", "Downloading photos"],
  ["finishing", "Finish", "Finishing"],
]);

/** @param {unknown} phase @returns {string} the stepper's items, HTML */
export function stepsHtml(phase) {
  const at = PHASES.findIndex(([name]) => name === phase);
  return PHASES.map(([, label], i) => {
    const cls = at < 0 ? "todo" : i < at ? "done" : i === at ? "now" : "todo";
    return `<li class="${cls}"${cls === "now" ? ' aria-current="step"' : ""}><span class="fa-step-i" aria-hidden="true">${cls === "done" ? icon("check") : ""}</span>${label}</li>`;
  }).join("");
}

/**
 * The figures of a running sync. Elapsed and remaining are left to the
 * page's ticker (`data-elapsed`, `data-eta`).
 *
 * @param {any} progress `album.progress`
 * @param {number} rate bytes per second, 0 when unknown
 * @returns {string} HTML of a dl's rows
 */
export function statsHtml(progress, rate) {
  const failed = Number(progress.failed) || 0;
  const videos = Number(progress.videos) || 0;
  const rows = [
    ["Downloaded", `<dd class="num">${esc(bytes(Number(progress.bytes) || 0))}</dd>`, ""],
    ["Speed", `<dd class="num">${rate > 0 ? `${esc(bytes(rate))}/s` : "—"}</dd>`, ""],
    ["Elapsed", `<dd class="num" data-elapsed>—</dd>`, ""],
    ["Remaining", `<dd class="num" data-eta>—</dd>`, ""],
    ["Failed", `<dd class="num">${grouped(failed)}</dd>`, failed > 0 ? "warn" : "zero"],
  ];
  if (videos > 0) rows.push(["Videos skipped", `<dd class="num">${grouped(videos)}</dd>`, ""]);
  return rows.map(([key, value, cls]) => `<div${cls ? ` class="${cls}"` : ""}><dt>${key}</dt>${value}</div>`).join("");
}

/**
 * How long the rest of a download takes: by the bytes a photo had so far and
 * the speed, or without a speed by the time the photos took so far.
 *
 * @param {any} progress @param {number} rate bytes per second, 0 when unknown @param {number} elapsedMs the sync so far
 * @returns {number|null} ms, null while there is nothing to go by
 */
export function remainingMs(progress, rate, elapsedMs) {
  const total = Number(progress?.total) || 0;
  const done = Number(progress?.done) || 0;
  const left = Math.max(0, total - done - (Number(progress?.failed) || 0));
  if (progress?.phase !== "downloading" || done < 2 || total <= 0) return null;
  const size = (Number(progress.bytes) || 0) / done;
  if (rate > 0 && size > 0) return (left * size * 1000) / rate;
  return elapsedMs > 0 ? (elapsedMs * left) / done : null;
}

/** @param {number|null} ms @returns {string} "about 3 min", "under a minute", "—" */
export function remainingText(ms) {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 60_000) return "under a minute";
  return `about ${duration(Math.round(ms / 60_000) * 60_000)}`;
}

/**
 * A frame seen from the front, turned clockwise by `angle`; the short line
 * is its lower edge.
 *
 * @param {number} angle 0, 90, 180, 270
 * @returns {string} HTML
 */
export function orientGlyph(angle) {
  return `<svg class="og" viewBox="0 0 20 20" aria-hidden="true"><g transform="rotate(${Number(angle) || 0} 10 10)"><rect x="2.5" y="4.5" width="15" height="11" rx="1.5"/><path d="M7.5 12.8h5"/></g></svg>`;
}

/**
 * The photos left out of the frames (PIXD-139): newest first, each with its
 * picture, the day it was taken, where it is left out ("All frames", or
 * "Only <frame>"), and Show again. A photo left out of several frames is a
 * line per scope, each shown again on its own.
 *
 * @param {Array<{guid: string, scope: "all"|"frame", frame: string|null, at: number, taken: string|null}>} hidden GET /api/v2/frames `hidden`
 * @param {any[]} clients the frames, for their names on this page
 * @param {Set<string>} [busy] "<guid>|<frame or "">" of lines whose Show again runs
 * @returns {string} HTML
 */
export function hiddenHtml(hidden, clients, busy = new Set()) {
  if (!hidden.length) return "";
  const title = (/** @type {string} */ name) => {
    const frame = clients.find((c) => c.name === name);
    return frame?.displayName || name;
  };
  return hidden
    .map((row) => {
      const frame = row.scope === "all" ? "" : String(row.frame ?? "");
      const where = row.scope === "all" ? "All frames" : `Only ${title(frame)}`;
      const when = row.taken ? `Taken ${taken(row.taken)}` : "No longer in the album";
      const running = busy.has(`${row.guid}|${frame}`);
      return `<li class="fh-row">
        <img class="fh-img" alt="" loading="lazy" decoding="async" src="/api/v2/frames/photos/${esc(row.guid)}.jpg?r=1">
        <span class="fh-t"><span class="fh-when">${esc(when)}</span><span class="fh-where">${esc(where)}</span></span>
        <button class="btn fh-show" type="button" data-act="show-again" data-guid="${esc(row.guid)}" data-frame="${esc(frame)}"${running ? ' aria-disabled="true"' : ""}>${running ? `${icon("spinner")}Showing…` : "Show again"}</button>
      </li>`;
    })
    .join("");
}
