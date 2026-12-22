/**
 * Pieces of the frames page (PIXD-136): how sizes, speeds and dates read, and
 * the HTML of what the page shows of a frame and of the album sync (status
 * chips, what is on the frame and what comes next, facts, pairing request,
 * sync steps and figures). A frame's battery is battery.js's.
 *
 * Pure: strings in, HTML out; no DOM, no calls, no listeners. Everything that
 * comes from a frame or the server is escaped here. Times that tick are left
 * empty with `data-ago="<epoch ms>"`; frames.js fills them every second, so
 * the HTML of a slot stays the same between two polls and is not rewritten.
 *
 * Owner: UI worker.
 */

import { dot, icon } from "../js/dom.js";
import { gaugeHtml, powerChipHtml, powerOf } from "./battery.js";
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
 * The status line's word on a slideshow pixdcon runs (PIXD-193), while a pause or a resume has yet to reach the
 * frame (an Inkplate takes either at its next sync). Nothing otherwise: that it is paused is said where "Up next"
 * is, in the place of the time (frameNext, renders.js paperNext).
 *
 * @param {any} frame @returns {string} HTML of one item, "" when nothing waits
 */
export function slideshowItem(frame) {
  const show = slideshow(frame);
  return show.own && show.waits ? `<span class="fp-s fp-change wait">${icon("spinner")}<b>${show.playing ? "Resume" : "Pause"}</b><span>waiting for the sync</span></span>` : "";
}

/**
 * Whether a frame is where it should be, and when it was last seen: its first status chip.
 *
 * @param {any} frame @param {number} now @returns {string} HTML of one chip
 */
export function presenceChipHtml(frame, now) {
  const here = presence(frame, now);
  return `<span class="chip ${here.tone}">${dot(here.tone)}${esc(here.label)}${here.at ? `<span class="chip-d">${esc(here.word)} ${agoHtml(here.at)}</span>` : ""}</span>`;
}

/**
 * A frame's status in the head of its page (PIXD-219): where it is, and its charge with the day it lasts until
 * (battery.js), which leads to the fuller place on the page. Each is said here once: what the frame shows, what
 * comes next and what waits for it are said where the picture is.
 *
 * @param {any} frame @param {number} now @param {string} href the address of the frame's Battery section
 * @returns {string} HTML
 */
export function headChipsHtml(frame, now, href) {
  return `${presenceChipHtml(frame, now)}${powerChipHtml(powerOf(frame), now, href)}`;
}

/**
 * The status chips of a frame's own card: presence, battery, slideshow, and its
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
  const chips = [presenceChipHtml(frame, now)];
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
      `<span class="chip${tone}"${volts}><span class="vh">Battery</span>${gaugeHtml(pct)}${battery.charging ? icon("bolt") : ""}<span class="num">${pct} %</span>${detail ? `<span class="chip-d">${esc(detail)}</span>` : ""}</span>`,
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
 * What of the page's doing has yet to reach the frame: a pause or a resume
 * that waits for its sync, commands on their way, its pictures while they
 * are rendered anew for other settings. Nothing else (PIXD-219):
 * when it was seen and its battery are in the page's head, when it syncs
 * next and a photo chosen to come are said where "Up next" is (frameNext).
 *
 * @param {any} frame
 * @param {{ready?: number, total?: number}|undefined} [rendering] `render.frames[name]`
 * @returns {string} HTML of the line's items, "" when nothing waits
 */
export function statusHtml(frame, rendering) {
  const items = [];
  const show = slideshowItem(frame);
  if (show) items.push(show);
  const waiting = Number(frame.pendingCommands) || 0;
  if (waiting > 0) items.push(`<span class="fp-s fp-change wait">${icon("spinner")}<b>${plural(waiting, "command")}</b><span>waiting for the frame</span></span>`);
  const pictures = picturesItem(rendering);
  if (pictures) items.push(pictures);
  return items.join("");
}

/**
 * A frame's pictures while they are being rendered for its settings: how many are ready, of how many. That all are
 * ready is the normal state and says nothing (the facts say how many there are). It was a chip in the frame's head;
 * it is an item of the line under the picture since PIXD-219, where what is on its way to the frame is said.
 *
 * @param {{ready?: number, total?: number}|undefined} rendering `render.frames[name]`
 * @returns {string} HTML of one item, "" when nothing is being rendered
 */
export function picturesItem(rendering) {
  const total = Number(rendering?.total) || 0;
  const ready = Math.min(total, Number(rendering?.ready) || 0);
  if (!(total > 0) || ready >= total) return "";
  return `<span class="fp-s fp-change wait" title="Pictures rendered for this frame's settings">${icon("spinner")}<b>Pictures</b><span><span class="num">${grouped(ready)} of ${grouped(total)}</span> ready</span><span class="chip-m" aria-hidden="true"><i style="width:${Math.round((100 * ready) / total)}%"></i></span></span>`;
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
 * A time as "Up next" says it: the clock large, its day before it when that is not today ("tomorrow", "4 Dec").
 * @param {number} at epoch ms @param {number} now @returns {string} HTML
 */
export function whenHtml(at, now) {
  const text = whenText(at, now);
  const cut = text.lastIndexOf(" ");
  return cut < 0 ? `<b class="num">${esc(text)}</b>` : `<span>${esc(text.slice(0, cut))}</span><b class="num">${esc(text.slice(cut + 1))}</b>`;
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
 * The lines under the device: what is on it now, and how sure that is.
 * What comes next and when is not said here but beside it (frameNext;
 * PIXD-219: one place each).
 *
 * An e-paper frame changes its picture on its own between two syncs, so
 * between them pixdcon works out which one it is at (`showing.estimated`):
 * the page says "probably", and when the frame last confirmed a picture.
 * Without `showing` (an answer that has none) the line says what the frame
 * last reported; for a frame that runs its own show (the iPad:
 * `photo.shownAt`, `position`) that is the photo, its place and since when
 * it is up.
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
 * What "Up next" says of a photo chosen in the page for an e-paper frame
 * that syncs (`render.frames[name].next`): which photo, and when it comes.
 * The server hands it with the next sync, the daily one or a long press on
 * the frame (then it comes at once); until the state report of that wake-up
 * it stays chosen ("handed": the frame has it and shows it at its next change).
 *
 * @param {any} frame
 * @param {{taken?: string, index?: number, handed?: boolean}} next
 * @param {number} [total] the album's size
 * @returns {string} HTML
 */
export function nextCaptionHtml(frame, next, total) {
  const date = taken(next.taken);
  const place = Number(next.index) > 0 ? ` · <span class="num">${Number(next.index)}${Number(total) > 0 ? `/${Number(total)}` : ""}</span>` : "";
  const first = `<b>Chosen photo</b>${date ? ` · taken ${esc(date)}` : ""}${place}`;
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
    const first = `<b>${showing.estimated ? "Probably showing" : "On the frame now"}</b>${date ? ` · taken ${esc(date)}` : ""}`;
    const second = [];
    if (typeof showing.confirmedAt === "number" && showing.confirmedAt > 0) second.push(`confirmed ${agoHtml(showing.confirmedAt)}`);
    // "Anzeige" in the frame's menu hides date, number and battery marks there (the settings stay as they are).
    if (state.marksHidden === true) second.push("date, number and battery hidden at the frame");
    return `<span>${first}</span>${second.length ? `<span>${second.join(" · ")}</span>` : ""}`;
  }
  const parts = [];
  const date = taken(state.photo?.taken);
  const shownAt = typeof state.photo?.shownAt === "number" && state.photo.shownAt > 0 ? state.photo.shownAt : 0;
  const position = state.position;
  if (typeof state.playing === "boolean" || typeof state.screen === "string") {
    // A frame that runs its own show (the iPad): the photo that is up, its place in the show, and since when.
    // Every field is optional: with neither a day nor a time there is nothing to say of it. When the next one
    // comes, or why the show stands (the night, the battery, a pause), is "Up next"'s (frameNext).
    if (!date && !shownAt) return "";
    const place = typeof position?.index === "number" ? ` · <span class="num">${grouped(position.index + 1)}${typeof position.total === "number" ? `/${grouped(position.total)}` : ""}</span>` : "";
    return `<span><b>On the frame now</b>${date ? ` · taken ${esc(date)}` : ""}${place}</span>${shownAt ? `<span>since <span class="num">${esc(whenText(shownAt, now))}</span></span>` : ""}`;
  }
  if (date) parts.push(`Taken ${esc(date)}`);
  if (shownAt) parts.push(`shown ${agoHtml(shownAt)}`);
  if (typeof position?.index === "number" && typeof state.playing !== "boolean")
    parts.push(`<span class="num">picture ${grouped(position.index + 1)}${typeof position.total === "number" ? ` of ${grouped(position.total)}` : ""}</span>`);
  return parts.length ? `<span>${parts.join(" · ")}</span>` : "";
}

/**
 * What comes next on a frame, and when (PIXD-219), for a frame that syncs (the Inkplate) or runs its own show (the
 * iPad); an OpenPaper frame's is renders.js's paperNext. Three things, each only as far as it is known:
 *
 *  - `when`: the time of the next change ("21:33", "tomorrow 07:00"; whenHtml), or the one word for why none is
 *    due ("Paused", "Night", "Waiting"). A time that has passed is not said.
 *  - `html`: the lines under it. An Inkplate: the photo chosen in the page with when it comes and the way back to
 *    its own order, else that the next one of its order follows; and when it syncs next, which is when it takes
 *    what is changed here. An iPad: the night and its end (from `screen` and `nightUntil`, never from `playing`,
 *    which stays the day's setting), and that it waits for charging.
 *  - `photo`: the photo to draw small, when the page knows which one comes (a chosen one).
 *
 * @param {any} frame @param {{showing?: any, next?: any}|undefined} rendering `render.frames[name]`
 * @param {number} now @param {number} [total] the album's size: without a photo nothing comes
 * @returns {{when: string, html: string, photo: {guid: string, key: string}|null}} `when` and `html` are HTML
 */
export function frameNext(frame, rendering, now, total = 0) {
  const state = frame.state ?? {};
  const order = frame.settings?.order === "random" ? "The next photo, shuffled" : frame.settings?.order === "date" ? "The next photo by date" : "The next photo";
  const time = (/** @type {number} */ at) => `<span class="num">${esc(whenText(at, now))}</span>`;
  const word = (/** @type {string} */ text) => (text ? `<b>${text}</b>` : "");
  if (frame.capabilities.includes("images")) {
    const next = rendering?.next;
    if (!(total > 0) && !next) return { when: "", html: "", photo: null };
    const due = ahead(rendering?.showing?.nextChangeAt, now) ? whenHtml(rendering.showing.nextChangeAt, now) : "";
    const sync = typeof frame.settings?.sync_at === "string" ? statusItem("Next sync", `<span class="num">${esc(frame.settings.sync_at)}</span>`) : "";
    if (next && typeof next === "object")
      return {
        // Handed: it comes at the frame's next change. Not yet: with its sync, which its own line says.
        when: next.handed ? due : "",
        html: `${nextCaptionHtml(frame, next, total)}${next.handed ? sync : ""}`,
        photo: typeof next.guid === "string" && typeof next.previewKey === "string" ? { guid: next.guid, key: next.previewKey } : null,
      };
    const show = slideshow(frame);
    // Paused, and the frame has it: no change is due. One that waits for the sync is the status line's.
    if (show.own && show.playing === false && !show.waits) return { when: word("Paused"), html: `<span>No change on its own</span>${sync}`, photo: null };
    return { when: due, html: `<span>${order}</span>${sync}`, photo: null };
  }
  // A frame that runs its own show says how it stands; one that says nothing of it (an older release) has no "next".
  if (typeof state.playing !== "boolean" && typeof state.screen !== "string") return { when: "", html: "", photo: null };
  // The night: the screen is off (a dark night) or dim (dimmed, or woken for a while); `nightUntil` is when it ends.
  // Both come from the frame alone: "night now" at the frame is a night outside the hours of its night setting.
  const night = state.screen === "dim" ? "Night (dim)" : state.screen === "off" ? "Night (screen off)" : "";
  const until = night && ahead(state.nightUntil, now) ? ` until ${time(state.nightUntil)}` : "";
  // "Bitte laden" covers the photo (on battery at 5 % or less): the show waits until it charges,
  // also when a wake in the night dims the screen (a dark night reports held "night" instead).
  const held = state.held === "battery";
  const stands = state.screen === "off" ? "Night" : held ? "Waiting" : state.playing === false ? "Paused" : "";
  const lines = [];
  if (!stands && state.playing === true) lines.push(`<span>${order}</span>`);
  if (night) lines.push(`<span>${night}${until}</span>`);
  if (held) lines.push("<span>Waits for charging</span>");
  if (stands === "Paused" && !night) lines.push("<span>No change on its own</span>");
  return { when: word(stands) || (ahead(state.nextAt, now) ? whenHtml(state.nextAt, now) : ""), html: lines.join(""), photo: null };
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
 * The picture an OpenPaper frame's drawing is of, by its photo: what is on
 * the frame now (PIXD-219). A comparison's photo or the test card
 * ("test-card") once the frame has it, else the photo it was given last;
 * what is still to come is drawn beside it, small.
 *
 * @param {any} frame @param {{showing?: any, next?: any}|undefined} rendering `render.frames[name]`
 * @returns {string|null}
 */
function drawnGuid(frame, rendering) {
  if (frame.testCard && !cardWaits(frame)) return frame.comparison?.guid ?? "test-card";
  // A card the frame still has (cardStays): no render pixdcon reports is this picture's.
  if (cardStays(frame)) return null;
  const guid = rendering?.showing?.guid;
  return typeof guid === "string" ? guid : null;
}

/**
 * A test card or a comparison was asked for in the page and the frame does not have it yet: it comes with the
 * frame's next fetch. A comparison says so itself (`offered`, `deliveredAt`); a test card is on its way while the
 * change that asked for it has not gone out (`pictureActions`, newest last: a card whose change is no longer
 * listed is on the frame).
 *
 * @param {any} frame @returns {boolean} false for a frame without a card, and for a card the frame has
 */
export function cardWaits(frame) {
  if (!frame?.testCard) return false;
  const comparison = frame.comparison;
  if (comparison) return !(comparison.offered || typeof comparison.deliveredAt === "number");
  const asked = [...(frame.pictureActions ?? [])].reverse().find((/** @type {any} */ action) => /^test[\s_-]*card/i.test(String(action?.kind ?? "")));
  return Boolean(asked) && !["sent", "delivered", "cancelled"].includes(asked.status);
}

/** A change of the picture asked for in the page, by what it names: a card, or a photo (pixdcon's kinds: src/frames/clients.js pictureTarget). */
const CARD_KIND = /^(?:test[\s_-]*card|comparison)/i;
const PHOTO_KIND = /^(?:photo again|choose|chosen|next|prev|sent photo)/i;

/**
 * A test card or a comparison the frame still has although the page has moved on (PIXD-219). The page chose a
 * photo, or went back to the photos, and that waits for the frame's next fetch: until then the panel keeps the
 * card. pixdcon no longer offers the card (`testCard` is false again), so only the changes tell (`pictureActions`,
 * newest last): one that names a photo still waits, and the last one that reached the frame named a card. A frame
 * that fetched since has no change waiting: what it was given then is on it.
 *
 * @param {any} frame @returns {""|"test card"|"comparison"} which card it still has, "" for none
 */
export function cardStays(frame) {
  if (!frame || frame.testCard) return "";
  const actions = [...(frame.pictureActions ?? [])].reverse();
  const kind = (/** @type {any} */ action) => String(action?.kind ?? "");
  if (!actions.some((action) => action?.status === "pending" && PHOTO_KIND.test(kind(action)))) return "";
  const reached = actions.find((action) => (action?.status === "sent" || action?.status === "delivered") && (CARD_KIND.test(kind(action)) || PHOTO_KIND.test(kind(action))));
  if (!reached || !CARD_KIND.test(kind(reached))) return "";
  return /^comparison/i.test(kind(reached)) ? "comparison" : "test card";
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
  // A card the frame still has, and no picture of it here (the page was opened since): what it is, and until when.
  const stays = frame.type === "openpaper" ? cardStays(frame) : "";
  if (stays) return lines(stays === "comparison" ? "Comparison" : "Test card", "On the frame until its next fetch.");
  // OpenPaper: how the picture's render stands is known, so that is said, whether its preview is asked for or failed.
  const paper = frame.type === "openpaper" && (album?.photos || frame.testCard || rendering?.next || rendering?.showing) ? paperEmptyHtml(frame, rendering, lines) : null;
  if (paper !== null) return paper;
  if (state === "loading") return `<span class="dv-wait">${frame.capabilities.includes("images") ? "Rendering the preview…" : "Loading the photo…"}</span>`;
  if (!frame.capabilities.includes("images"))
    return state === "failed"
      ? lines("Photo not in the album here", "The frame shows a photo pixdcon has no copy of.")
      : lines("No photo reported yet", "The frame says what it shows once its slideshow runs.");
  // No picture was asked for though one is to come: an OpenPaper frame has none before its first fetch. What it gets
  // then is beside the drawing ("Up next"), also a photo sent to a frame without an album.
  if (state === "empty" && frame.type === "openpaper" && (rendering?.next || album?.photos)) return lines("Nothing on it yet", "The frame gets its first picture at its first fetch.");
  if (!album?.set) return lines("No album yet", "Set the album link on the Photos page and this frame gets its pictures.");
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

/** @param {string} guid @param {boolean} [large] @returns {string} the address of a photo's picture: small, as a tile has it, or large */
export function thumbSrc(guid, large = false) {
  return `/api/v2/frames/photos/${encodeURIComponent(guid)}.jpg${large ? "?size=large" : ""}`;
}
