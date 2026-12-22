/**
 * A frame's battery, as the page says it (PIXD-219): how full it is, until when it lasts, what a picture costs, the
 * record so far as a quiet curve, and what another interval would do to the last day. pixdcon works all of it out
 * and hands it with each frame of `GET /api/v2/frames` as `power` (PIXD-218):
 *
 *   percent 0…100 or null · estimated · volts · usb · charging · level ok|low|critical|unknown · at
 *   batteries {kind alkaline|lithium|nimh|null, cells, since}, null for a built-in battery
 *   record {from, wakes, pictures} · plan {wakesPerDay, picturesPerDay, paused}
 *   cost {wake, picture, day}, each {percent, low, high}: percent points of a full set
 *   empty {likely, from, to} · learning {reason kind|few-days|usb|silent, have, need}
 *
 * Every field may be missing, and so may `power`: a frame that never said anything of its battery has none
 * (null), and an answer of a pixdcon from before PIXD-218 has no such key; then the page says what the frame's own
 * state says, as it did (powerOf).
 *
 * Nothing is said more exactly than it is known. A day that is weeks away and sure to a few days is a day ("4 Jan");
 * one that is less sure or further away is a part of a month ("early Jan") or a month ("May"). A percentage worked
 * out from a voltage stands beside that voltage. Figures of the first days on new batteries are said to be rough.
 *
 * Pure: values in, words and HTML out; no DOM, no calls, no listeners. Times are the browser's, as the page's
 * clocks are. Everything that comes from pixdcon is escaped here.
 *
 * Owner: UI worker.
 */

import { icon } from "../js/dom.js";
import { clockShort, esc, grouped } from "../js/format.js";
import { MONTHS } from "./dates.js";

const DAY = 86_400_000;

/** How a kind of batteries reads. */
export const KINDS = /** @type {ReadonlyArray<[string, string, string]>} */ ([
  ["alkaline", "Alkaline", "alkaline"],
  ["lithium", "Lithium", "lithium"],
  ["nimh", "Rechargeable (NiMH)", "rechargeable (NiMH)"],
]);

/** @param {unknown} value @returns {number|null} a real number, or null */
const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
/** @param {number} percent @returns {number} 0…100 */
const clamp = (percent) => Math.max(0, Math.min(100, percent));

/**
 * What the page knows of a frame's battery: `power` as pixdcon hands it, or, for an answer without it, what the
 * frame's own state says in the same shape (a percentage the frame reports, or an OpenPaper frame's voltage alone).
 *
 * @param {any} frame a frame of GET /api/v2/frames
 * @returns {any} power, or null: nothing is known of its battery
 */
export function powerOf(frame) {
  const power = frame?.power;
  if (power && typeof power === "object") return power;
  if (power === null) return null;
  const state = frame?.state ?? {};
  const at = num(frame?.lastSeenAt);
  const battery = state.battery ?? {};
  const none = { batteries: null, record: null, cost: null, plan: null, learning: null };
  if (num(battery.pct) !== null) {
    const percent = clamp(Math.round(battery.pct));
    const charging = typeof battery.charging === "boolean" ? battery.charging : null;
    const left = num(battery.leftMin);
    const last = at !== null && left !== null && left > 0 ? at + left * 60_000 : null;
    return {
      percent, estimated: false, volts: num(battery.v), usb: null, charging, at,
      level: charging ? "ok" : percent <= 8 ? "critical" : percent <= 20 ? "low" : "ok",
      empty: last === null ? null : { likely: last, from: last, to: last }, ...none,
    };
  }
  // A voltage alone says no percentage. What the page went by before pixdcon reckoned: 4.2 V or less is low.
  if (num(state.volts) !== null)
    return { percent: null, estimated: true, volts: state.volts, usb: typeof state.usb === "boolean" ? state.usb : null, charging: typeof state.charging === "boolean" ? state.charging : null, at, level: state.volts <= 4.2 ? "low" : "unknown", empty: null, ...none };
  return null;
}

/** @param {any} power @returns {"ok"|"low"|"critical"|"unknown"} how the battery stands; by its percentage when pixdcon does not say */
export function levelOf(power) {
  if (["ok", "low", "critical", "unknown"].includes(power?.level)) return power.level;
  const percent = num(power?.percent);
  if (percent === null) return "unknown";
  return power.charging === true ? "ok" : percent <= 8 ? "critical" : percent <= 20 ? "low" : "ok";
}

/** @param {any} power @returns {string} "70 %", "" while it is not known */
export function percentText(power) {
  const percent = num(power?.percent);
  return percent === null ? "" : `${Math.round(clamp(percent))} %`;
}

/** @param {any} power @returns {string} "6.43 V", "" without a voltage */
export function voltsText(power) {
  const volts = num(power?.volts);
  return volts === null ? "" : `${volts.toFixed(2)} V`;
}

/** @param {any} power @returns {""|"warn"|"bad"} the tone of a level: amber low, red critical */
export function toneOf(power) {
  const level = levelOf(power);
  return level === "critical" ? "bad" : level === "low" ? "warn" : "";
}

/** @param {any} power @returns {boolean} the frame was not heard of for days: what is known of its battery is from then */
export const silent = (power) => power?.learning?.reason === "silent";
/** @param {any} power @returns {boolean} the kind of its batteries was not told yet: nothing can be worked out */
export const asksKind = (power) => Boolean(power?.batteries) && power.batteries.kind === null;
/** @param {any} power @returns {boolean} the figures are typical ones, until this frame has run a few days on its batteries */
export const rough = (power) => power?.learning?.reason === "few-days";

// --- a day that lies ahead, as exactly as it is known ---------------------------------------------------------------

/** @param {number} at @returns {number} the local midnight before it */
function midnight(at) {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * How exactly a day may be said. By how far it is and by how wide its range is, the coarser of the two: a day
 * ("4 Jan") within six weeks and sure to about two; a part of a month ("early Jan") within five months and sure
 * to about ten weeks; else the month.
 *
 * @param {{likely: number, from?: number, to?: number}} empty @param {number} now
 * @returns {"day"|"part"|"month"}
 */
export function precisionOf(empty, now) {
  const lead = empty.likely - now;
  const span = Math.max(0, (num(empty.to) ?? empty.likely) - (num(empty.from) ?? empty.likely));
  if (lead <= 45 * DAY && span <= 16 * DAY) return "day";
  if (lead <= 150 * DAY && span <= 75 * DAY) return "part";
  return "month";
}

/** @param {number} at @param {number} now @returns {boolean} its month's name alone could be taken for another year's: it is eleven months away or more, ahead or behind */
function saysYear(at, now) {
  return Math.abs(at - now) > 330 * DAY;
}

/**
 * A day, as exactly as `precision` says: "4 Jan", "early Jan", "mid-Jan", "late Jan", "May", with its year when it
 * is eleven months away or more ("Dec 2027").
 *
 * @param {number} at @param {"day"|"part"|"month"} precision @param {number} now @param {boolean} [year] say the year (by default: when it is needed)
 * @returns {string}
 */
export function dayLabel(at, precision, now, year = saysYear(at, now)) {
  return dayParts(at, precision, now, year).join("");
}

/**
 * The same day in its two parts, for where they stand above each other (a narrow row of days): what comes before
 * the month ("4 ", "early ", "mid-", "" for a month alone) and the month, with its year when that is said.
 *
 * @param {number} at @param {"day"|"part"|"month"} precision @param {number} now @param {boolean} [year]
 * @returns {[string, string]}
 */
export function dayParts(at, precision, now, year = saysYear(at, now)) {
  const date = new Date(at);
  const month = `${MONTHS[date.getMonth()]}${year ? ` ${date.getFullYear()}` : ""}`;
  if (precision === "day") return [`${date.getDate()} `, month];
  if (precision === "month") return ["", month];
  const day = date.getDate();
  return [day <= 10 ? "early " : day <= 20 ? "mid-" : "late ", month];
}

/**
 * The range of a day in plain words, as exactly as the day itself is said: "between 2 and 7 Jan", "between 28 Dec
 * and 7 Jan", "between late Dec and mid-Jan", "between early and late Jan", "between Apr and Jun". Nothing when
 * both ends read the same: then the day's own words are as wide as its range.
 *
 * @param {{likely: number, from?: number, to?: number}} empty @param {number} now @param {"day"|"part"|"month"} precision
 * @returns {string} "" without a range to say
 */
export function rangeText(empty, now, precision) {
  const from = num(empty.from), to = num(empty.to);
  if (from === null || to === null || to <= from) return "";
  // Before today nothing is "between": the range begins now.
  const start = Math.max(from, now);
  const [a, b] = [new Date(start), new Date(to)];
  // A year is said once, at the end, unless the two ends are in different years: then each says its own.
  const first = dayLabel(start, precision, now, saysYear(to, now) && a.getFullYear() !== b.getFullYear());
  const last = dayLabel(to, precision, now);
  if (first === last) return "";
  // Within one month its name is said once: "between 2 and 7 Jan", "between early and late Jan".
  const sameMonth = a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear();
  if (precision === "day" && sameMonth) return `between ${a.getDate()} and ${last}`;
  if (precision === "part" && sameMonth) return `between ${dayParts(start, "part", now)[0].replace(/[-\s]+$/, "")} and ${last}`;
  return `between ${first} and ${last}`;
}

/**
 * Until when the batteries last, in words: the day pixdcon reckons, as exactly as it is known, and its range.
 *
 *   state "date"   likely a day ahead: "until about 4 Jan" · "Lasts until about 4 Jan" · "most likely between 2 and 7 Jan";
 *                  a part of a month is approximate by itself: "until early Jan"
 *   state "soon"   within about a day: "about a day left"
 *   state "hours"  within hours: "only hours left"
 *   state "past"   the day is behind us: "probably empty by now" (the frame was last heard of before that day; had it
 *                  woken since, pixdcon would have reckoned anew), or nothing is left: "empty"
 *
 * @param {{likely: number, from?: number, to?: number}|null|undefined} empty `power.empty`
 * @param {number} now @param {number|null} [percent] nothing left says "past" whatever the day is
 * @returns {{state: "date"|"soon"|"hours"|"past", label: string, parts: [string, string], about: string, until: string, line: string, range: string}|null}
 *   null without a day. `label`: the day alone, for where there is little room, and `parts` the two it is made of
 *   (dayParts; a word like "tomorrow" is the second alone); `about`: as a sentence says it
 */
export function untilWords(empty, now, percent = null) {
  if (!empty || num(empty.likely) === null) return null;
  const days = (empty.likely - now) / DAY;
  if (percent === 0) return { state: "past", label: "now", parts: ["", "now"], about: "now", until: "empty", line: "Empty", range: "" };
  if (days <= -0.5) {
    const later = num(empty.to) !== null && /** @type {number} */ (empty.to) - now > DAY ? `could last until ${dayLabel(/** @type {number} */ (empty.to), "day", now)}` : "";
    return { state: "past", label: "now", parts: ["", "now"], about: "now", until: "probably empty by now", line: "Probably empty by now", range: later };
  }
  if (days < 1.75) {
    // The day by its name while it has one: hours from a late evening end tomorrow, a day and a half may be the day after.
    const ahead = Math.round((midnight(empty.likely) - midnight(now)) / DAY);
    const label = ahead <= 0 ? "today" : ahead === 1 ? "tomorrow" : dayLabel(empty.likely, "day", now);
    return days < 0.75
      ? { state: "hours", label, parts: ["", label], about: label, until: "only hours left", line: "Only hours left", range: "" }
      : { state: "soon", label, parts: ["", label], about: label, until: "about a day left", line: "About a day left", range: "" };
  }
  const precision = precisionOf(empty, now);
  const parts = dayParts(empty.likely, precision, now);
  const label = parts.join("");
  const about = precision === "part" ? label : `about ${label}`;
  const range = rangeText(empty, now, precision);
  return { state: "date", label, parts, about, until: `until ${about}`, line: `Lasts until ${about}`, range: range ? `most likely ${range}` : "" };
}

// --- what a picture costs, and what another interval would do ------------------------------------------------------

/**
 * A share of a full set of batteries, to the two figures it is known to: "0.08 %", "0.11 %", "5.3 %", "12 %".
 * @param {number} percent @returns {string}
 */
export function costText(percent) {
  if (!Number.isFinite(percent) || percent < 0) return "";
  if (percent === 0) return "0 %";
  const figures = Number(percent.toPrecision(percent < 0.1 ? 1 : 2));
  return `${figures >= 10 ? Math.round(figures) : figures} %`;
}

/** @param {any} one `{percent, low, high}` or nothing @param {"percent"|"low"|"high"} key @returns {number} 0 when it is not known */
const part = (one, key) => num(one?.[key]) ?? num(one?.percent) ?? 0;

/**
 * What a wake-up with a new picture costs: the wake and what the picture adds to it.
 * @param {any} cost `power.cost` @returns {number|null} percent points of a full set; null while neither is known
 */
export function pictureCost(cost) {
  if (!cost?.picture && !cost?.wake) return null;
  return part(cost.wake, "percent") + part(cost.picture, "percent");
}

/**
 * How many pictures a full set of batteries makes, to two figures (1 300, not 1 298): what a picture costs, the
 * other way round.
 * @param {any} cost `power.cost` @returns {number|null}
 */
export function picturesPerSet(cost) {
  const one = pictureCost(cost);
  if (one === null || !(one > 0)) return null;
  return Number((100 / one).toPrecision(2));
}

/**
 * What a day costs as the frame is set now: its sleep, its wake-ups and its pictures.
 * @param {any} power @returns {number|null} percent points a day; null while the costs or the plan are not known
 */
export function dayCost(power) {
  const { cost, plan } = power ?? {};
  if (!cost || !plan || num(plan.wakesPerDay) === null) return null;
  return part(cost.day, "percent") + plan.wakesPerDay * part(cost.wake, "percent") + (num(plan.picturesPerDay) ?? 0) * part(cost.picture, "percent");
}

/** @param {unknown} hhmm "23:00" @returns {number|null} minutes after midnight */
function minutesOf(hhmm) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)/.exec(String(hhmm ?? ""));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * How often an e-paper frame changes its picture in a day: one change every `interval` minutes, and none in the
 * night, where a change that falls into it waits for the night's end (pixdcon's rule: src/frames/playlist.js,
 * framePosition and inNight). The average over four weeks: an interval that does not divide the day has no
 * whole number.
 *
 * @param {unknown} interval minutes @param {{start: string, end: string}|null|undefined} night
 * @returns {number} changes a day; 0 for no interval
 */
export function changesPerDay(interval, night) {
  const step = Number(interval);
  if (!Number.isFinite(step) || step < 1) return 0;
  const [start, end] = [minutesOf(night?.start), minutesOf(night?.end)];
  if (start === null || end === null) return 1440 / step;
  const inNight = (/** @type {number} */ minute) => {
    const local = ((minute % 1440) + 1440) % 1440;
    return start < end ? local >= start && local < end : local >= start || local < end;
  };
  const days = 28;
  let at = end;
  let changes = 0;
  while (at < end + days * 1440) {
    changes += 1;
    at += step;
    if (inNight(at)) at += (((end - at) % 1440) + 1440) % 1440 || 1440;
  }
  return changes / days;
}

/**
 * What another interval would do to the day the batteries are empty.
 *
 * A day costs `cost.day + wakes × cost.wake + pictures × cost.picture` percent points, so the batteries last
 * `percent / that` days (the contract's rule). The day pixdcon reckons for the present interval is taken as it is,
 * and another interval's day stands to it as the two costs of a day stand to each other, counted from the wake-up
 * the percentage was measured at. So the present interval's day here is always pixdcon's own, and the range of
 * each day comes from the range of the costs. While the slideshow is paused a wake-up brings no picture, at any
 * interval.
 *
 * @param {any} power @param {{interval_min?: unknown, night?: any}|null|undefined} settings the frame's settings as they are saved
 * @param {number[]} intervals minutes, each to be reckoned
 * @param {number} now
 * @returns {Array<{interval: number, likely: number, from: number, to: number}>|null} null while the costs, the plan or the day are not known
 */
export function whatIf(power, settings, intervals, now) {
  const { cost, plan, empty } = power ?? {};
  if (!cost || !plan || !empty || !(plan.wakesPerDay > 0) || num(empty.likely) === null) return null;
  // Nothing is left to stretch once the batteries are empty, or should be by now.
  if (untilWords(empty, now, num(power.percent))?.state === "past") return null;
  const base = num(power.at) ?? now;
  // How many of its wake-ups bring a picture (none while it is paused), and pixdcon's own count of them a day.
  const share = Math.max(0, Math.min(1, (num(plan.picturesPerDay) ?? plan.wakesPerDay) / plan.wakesPerDay));
  const reckoned = changesPerDay(settings?.interval_min, settings?.night);
  const scale = reckoned > 0 ? plan.wakesPerDay / reckoned : 1;
  const aDay = (/** @type {number} */ wakes, /** @type {"percent"|"low"|"high"} */ key) => part(cost.day, key) + wakes * (part(cost.wake, key) + share * part(cost.picture, key));
  if (!(aDay(plan.wakesPerDay, "percent") > 0)) return null;
  // Never further than five years: a cost of nothing a day would never end.
  const far = now + 5 * 365 * DAY;
  const day = (/** @type {number} */ known, /** @type {number} */ wakes, /** @type {"percent"|"low"|"high"} */ key) => {
    const other = aDay(wakes, key);
    return other > 0 ? Math.min(far, base + ((known - base) * aDay(plan.wakesPerDay, key)) / other) : far;
  };
  return intervals.map((interval) => {
    const wakes = changesPerDay(interval, settings?.night) * scale;
    return {
      interval,
      likely: day(empty.likely, wakes, "percent"),
      from: day(num(empty.from) ?? empty.likely, wakes, "high"),
      to: day(num(empty.to) ?? empty.likely, wakes, "low"),
    };
  });
}

/**
 * Under the choices of the interval: until when the batteries last with each. A line that says what the days are,
 * and a day under each choice, the chosen one marked; a choice without a day (Custom, while another is chosen)
 * has none.
 *
 * @param {Array<{interval: number, likely: number, from: number, to: number}|null>|null} days one per choice, in the choices' order; null: nothing to say
 * @param {number} chosen the index of the chosen one @param {number} now
 * @param {{paused?: boolean, rough?: boolean}} [view] rough: the days rest on typical figures still ("until roughly")
 * @returns {string} HTML, "" for nothing
 */
export function whatIfHtml(days, chosen, now, view = {}) {
  if (!days || !days.some(Boolean)) return "";
  const cells = days
    .map((day, i) => {
      // The day in its two parts: one line where the row is wide, the month under what comes before it where it is narrow.
      const words = day ? untilWords(day, now) : null;
      return `<span${i === chosen ? ' class="on"' : ""}>${words ? `<span class="wi-a">${esc(words.parts[0])}</span><span class="wi-b">${esc(words.parts[1])}</span>` : ""}</span>`;
    })
    .join("");
  const lead = `${view.paused ? "While it is paused, the batteries last until" : "The batteries last until"} ${view.rough ? "roughly" : "about"}`;
  return `<span class="wi-h">${gaugeHtml(null)}<span>${lead}</span></span><span class="wi-r" style="--n:${days.length}">${cells}</span>`;
}

// --- the indicator: in the page's head, in the list, and large -----------------------------------------------------

/**
 * A battery's outline, filled as far as it is full; empty while that is not known.
 *
 * The drawing is centred in its box, measured with its strokes (1.5 wide, frames.css): body and cap reach from 1 to
 * 25 of the box's 26 and from 0.75 to 13.25 of its 14; the fill keeps 2 from the body on three sides and grows to
 * the right.
 *
 * @param {number|null|undefined} percent @param {string} [cls] a class beside "bat" @returns {string} HTML
 */
export function gaugeHtml(percent, cls = "") {
  const known = num(percent) !== null;
  const width = known ? Math.max(1.5, (16 * clamp(/** @type {number} */ (percent))) / 100) : 0;
  return `<svg class="bat${cls ? ` ${cls}` : ""}" viewBox="0 0 26 14" aria-hidden="true"><rect class="bat-o" x="1.75" y="1.5" width="20" height="11" rx="2.5"/><path class="bat-o" d="M24.25 5v4"/>${known ? `<rect class="bat-f" x="3.75" y="3.5" width="${width.toFixed(1)}" height="7" rx="1"/>` : ""}</svg>`;
}

/** @param {number} at @param {number} now @returns {string} "18 Dec, 20:41", today only the time */
function sinceText(at, now) {
  return midnight(at) === midnight(now) ? clockShort(at) : `${dateText(at, now)}, ${clockShort(at)}`;
}

/** @param {number} at @param {number} now @returns {string} "16 Dec"; with its year only when it is eleven months away or more (a record that began in December is "16 Dec" in January too) */
function dateText(at, now) {
  return dayLabel(at, "day", now);
}

/**
 * What the indicator says beside the percentage, shortest first: that it charges, that it was not heard of, that it
 * is low, until when it lasts.
 *
 * @param {any} power @param {number} now @returns {string} text, "" for nothing
 */
export function powerDetail(power, now) {
  if (silent(power)) return num(power.at) !== null ? `last heard ${dateText(power.at, now)}` : "not heard of";
  if (power.charging === true) return "charging";
  const level = levelOf(power);
  const words = untilWords(power.empty, now, num(power.percent));
  if (num(power.percent) === 0) return "empty";
  if (power.usb === true) return "on USB";
  // A day that is behind us says it all ("probably empty by now"); else how low it is, and until when it lasts.
  if (words?.state === "past") return words.until;
  return [level === "critical" ? "almost empty" : level === "low" ? "low" : "", words?.until ?? ""].filter(Boolean).join(" · ");
}

/**
 * The charge in a frame's head (the Display Admin's status chips): the battery, how full, and until when it lasts.
 * A link to the fuller place on the frame's page. While the kind of its batteries is not told it asks for that;
 * on USB without a percentage it says so; a voltage alone is said as that.
 *
 * @param {any} power `powerOf(frame)` @param {number} now @param {string} href the frame's Battery section
 * @returns {string} HTML of one chip, "" when nothing is known
 */
export function powerChipHtml(power, now, href) {
  if (!power) return "";
  const tone = silent(power) ? "" : toneOf(power);
  const open = `<a class="chip chip-pw${tone ? ` ${tone}` : ""}${silent(power) ? " off" : ""}" href="${esc(href)}"${voltsText(power) && percentText(power) ? ` title="${esc(voltsText(power))}"` : ""}><span class="vh">Battery</span>`;
  const detail = (/** @type {string} */ text) => (text ? `<span class="chip-d">${esc(text)}</span>` : "");
  if (percentText(power)) return `${open}${gaugeHtml(power.percent)}${power.charging === true ? icon("bolt") : ""}<span class="num">${percentText(power)}</span>${detail(powerDetail(power, now))}</a>`;
  if (asksKind(power)) return `${open}${gaugeHtml(null)}<span>Which batteries?</span>${detail(voltsText(power))}</a>`;
  if (power.usb === true) return `${open}${icon("plug")}<span>On USB</span>${detail(power.charging === true ? "charging" : "")}</a>`;
  return voltsText(power) ? `${open}${gaugeHtml(null)}<span class="num">${voltsText(power)}</span>${detail(levelOf(power) === "low" ? "low" : "")}</a>` : "";
}

/**
 * The charge in the list of displays: the battery and its percentage, a bolt while it charges, a plug on USB
 * without a percentage. Nothing while nothing is known.
 *
 * @param {{battery: number|null, charging?: boolean, usb?: boolean, level?: string}} entry a display's entry (displays-model.js)
 * @returns {string} HTML
 */
export function rowBatteryHtml(entry) {
  if (entry.battery === null) return entry.usb ? `${icon("plug")}<span class="vh">On USB</span>` : "";
  const tone = entry.level === "critical" ? " bad" : entry.level === "low" ? " warn" : "";
  return `<span class="rb${tone}"><span class="vh">Battery</span>${gaugeHtml(entry.battery)}${entry.charging ? icon("bolt") : ""}${entry.battery} %</span>`;
}

// --- the fuller place: a section of the frame's page ---------------------------------------------------------------

/**
 * The section's head: how full, large, with its voltage; and beside it until when it lasts with the range of that
 * day, or why there is no day to say.
 *
 * @param {any} power @param {number} now @returns {string} HTML
 */
export function powerTopHtml(power, now) {
  const tone = silent(power) ? "" : toneOf(power);
  const level = levelOf(power);
  const percent = percentText(power);
  const tag =
    silent(power) ? "" : power.charging === true ? `<span class="pw-tag">${icon("bolt")}Charging</span>`
    : num(power.percent) === 0 ? '<span class="pw-tag">Empty</span>'
    : level === "critical" ? '<span class="pw-tag">Almost empty</span>' : level === "low" ? '<span class="pw-tag">Low</span>' : "";
  const volts = voltsText(power);
  // The figure: the percentage; without one that the frame is on USB, else its voltage, which is then all that is known.
  const alone = !percent && power.usb !== true && Boolean(volts);
  const figure = percent
    ? `<b class="pw-pct num">${Math.round(clamp(power.percent))}<small> %</small></b>`
    : power.usb === true ? `<b class="pw-pct pw-word">On USB</b>` : alone ? `<b class="pw-pct pw-word num">${volts}</b>` : "";
  const left = `<div class="pw-fig${tone ? ` ${tone}` : ""}${silent(power) ? " off" : ""}">${gaugeHtml(percent ? power.percent : null, "lg")}${figure}${tag}${volts && !alone ? `<span class="pw-v num"${power.estimated && percent ? ' title="The percentage is worked out from this voltage"' : ""}>${volts}</span>` : ""}</div>`;
  // Beside it, each thing once: what the figure and its tag say already ("Charging", "Empty", "On USB") is not said
  // again. A headline, and lines under it; any may be missing.
  /** @type {string[]} */
  let said = ["", ""];
  const words = untilWords(power.empty, now, num(power.percent));
  if (silent(power)) said = [num(power.at) !== null ? `No word since ${sinceText(power.at, now)}` : "No word from the frame for days", percent ? `It was at ${percent} then.` : ""];
  else if (asksKind(power) || power.charging === true || num(power.percent) === 0) said = ["", ""];
  // A day that is behind us rests on an old measurement (a frame that woke since has a new day): say how old.
  else if (words?.state === "past") said = [words.line, [num(power.at) !== null && now - power.at > 6 * 3_600_000 ? `It was at ${percent} on ${sinceText(power.at, now)}` : "", words.range].filter(Boolean).join("; ")];
  else if (words) said = [words.line, words.range, power.plan?.paused ? "while the slideshow is paused" : ""];
  else if (power.usb === true) said = ["", percent ? "" : "Its charge cannot be measured while it is plugged in."];
  // Its colour is the urgency of the day: hours, or a day of batteries that are almost empty, as the gauge beside it.
  const urgent = silent(power) || !words ? "" : words.state === "past" || words.state === "hours" || (words.state === "soon" && level === "critical") ? " bad" : words.state === "soon" ? " warn" : "";
  const under = said.slice(1).filter(Boolean);
  const right = said[0] || under.length ? `<div class="pw-until${urgent}">${said[0] ? `<b>${esc(said[0])}</b>` : ""}${under.map((line) => `<span>${esc(line)}</span>`).join("")}</div>` : "";
  return `${left}${right}`;
}

/**
 * Under the head: that the figures are still rough, and for how long.
 * @param {any} power @returns {string} HTML, "" for nothing
 */
export function powerNoteHtml(power) {
  if (!rough(power)) return "";
  const have = Math.max(0, num(power.learning.have) ?? 0);
  const need = Math.max(1, num(power.learning.need) ?? 1);
  const days = (/** @type {number} */ n) => `${Number(n.toFixed(1))} ${n === 1 ? "day" : "days"}`;
  return `${icon("info")}<span>Rough for now: typical figures for such a frame. They become this frame's own after ${days(need)} on these batteries (${days(Math.min(have, need))} so far).</span><span class="fa-meter" aria-hidden="true"><i style="width:${Math.round((100 * Math.min(have, need)) / need)}%"></i></span>`;
}

/**
 * What it costs: a new picture, a wake-up without one, and a day as the frame is set now. Each only when it is
 * known; the range and what it rests on are the pointer's.
 *
 * @param {any} power @returns {string} HTML of a dl's rows, "" when nothing is known
 */
export function powerCostsHtml(power) {
  const { cost, plan } = power ?? {};
  if (!cost) return "";
  const rows = [];
  const between = (/** @type {number} */ low, /** @type {number} */ high, /** @type {string} */ rests) => esc(`Between ${costText(low)} and ${costText(high)} of a full set${rests}`);
  const picture = pictureCost(cost);
  if (picture !== null && picture > 0) {
    const set = picturesPerSet(cost);
    const n = num(cost.picture?.n);
    rows.push(`<div title="${between(part(cost.wake, "low") + part(cost.picture, "low"), part(cost.wake, "high") + part(cost.picture, "high"), n === null ? "" : `, from ${grouped(n)} ${n === 1 ? "picture" : "pictures"}`)}"><dt>A new picture</dt><dd><b class="num">${costText(picture)}</b>${set === null ? "" : `<span>about ${grouped(set)} from a full set</span>`}</dd></div>`);
  }
  if (cost.wake && part(cost.wake, "percent") > 0) {
    const n = num(cost.wake.n);
    rows.push(`<div title="${between(part(cost.wake, "low"), part(cost.wake, "high"), n === null ? "" : `, from ${grouped(n)} ${n === 1 ? "wake-up" : "wake-ups"}`)}"><dt>A wake-up without one</dt><dd><b class="num">${costText(part(cost.wake, "percent"))}</b></dd></div>`);
  }
  const day = dayCost(power);
  if (day !== null && day > 0) {
    const pictures = Math.round(num(plan.picturesPerDay) ?? 0);
    const wakes = Math.round(plan.wakesPerDay);
    const what = plan.paused || pictures === 0 ? `${grouped(wakes)} ${wakes === 1 ? "wake-up" : "wake-ups"}, no new picture` : `${grouped(pictures)} ${pictures === 1 ? "picture" : "pictures"}`;
    rows.push(`<div${cost.day ? ` title="${esc(`${costText(part(cost.day, "percent"))} of it for a day asleep`)}"` : ""}><dt>A day as it is set</dt><dd><b class="num">${costText(day)}</b><span>${what}</span></dd></div>`);
  }
  return rows.join("");
}

/** @param {any} batteries `power.batteries` @returns {string} "4 alkaline batteries", "Batteries" while their kind is not told */
export function batteriesText(batteries) {
  const kind = KINDS.find(([id]) => id === batteries?.kind)?.[2];
  const cells = num(batteries?.cells);
  if (!kind) return cells ? `${cells} ${cells === 1 ? "battery" : "batteries"}` : "Batteries";
  return cells ? `${cells} ${kind} ${cells === 1 ? "battery" : "batteries"}` : `${kind.charAt(0).toUpperCase()}${kind.slice(1)} batteries`;
}

/**
 * Which batteries are in the frame, since when, and the two things a person tells of them: their kind, and that
 * new ones were put in. While the kind is not told this is the question for it; "New batteries put in" asks
 * first, in place, with the kind of the new ones. Of a built-in battery there is nothing to tell: nothing.
 *
 * @param {any} power @param {string} name the frame @param {number} now
 * @param {{ask?: string, busy?: boolean, kind?: string|null}} [view] `ask`: the open question, "kind" or "fresh"; `kind`: the
 *   kind chosen in the question about new batteries
 * @returns {string} HTML
 */
export function powerBatteriesHtml(power, name, now, view = {}) {
  const batteries = power?.batteries;
  if (!batteries) return "";
  const frame = esc(name);
  const off = view.busy ? ' aria-disabled="true"' : "";
  const kinds = (/** @type {string} */ act, /** @type {string|null|undefined} */ pressed) =>
    KINDS.map(([id, label]) => `<button class="btn" type="button" data-act="${act}" data-name="${frame}" data-kind="${id}"${pressed === undefined ? "" : ` aria-pressed="${id === pressed}"`}${off}>${label}</button>`).join("");
  if (view.ask === "fresh")
    return `<div class="fx-confirm pw-ask" role="group" aria-label="New batteries"><span>New batteries put in? The charge counts from 100 % again, and the record starts anew.</span><span class="pw-kinds" role="group" aria-label="Their kind">${kinds("pw-pick", view.kind ?? batteries.kind)}</span><span class="fx-confirm-b"><button class="btn" type="button" data-act="pw-no" data-name="${frame}"${off}>Cancel</button><button class="btn primary" type="button" data-act="pw-fresh-yes" data-name="${frame}"${off}>${view.busy ? icon("spinner") : ""}New batteries are in</button></span></div>`;
  if (batteries.kind === null || view.ask === "kind")
    return `<div class="pw-ask pw-q" role="group" aria-label="Which batteries are in it?"><span><b>Which batteries are in it?</b>${batteries.kind === null ? " Then pixdcon can tell how full they are and how long they last." : ""}</span><span class="pw-kinds">${kinds("pw-kind-set", view.ask === "kind" ? batteries.kind : undefined)}${view.ask === "kind" ? `<button class="btn" type="button" data-act="pw-no" data-name="${frame}"${off}>Cancel</button>` : ""}</span></div>`;
  const since = num(batteries.since);
  return `<p class="pw-b-t"><b>${esc(batteriesText(batteries))}</b>${since === null ? "" : `<span>in since ${esc(dateText(since, now))}</span>`}</p><span class="pw-b-a"><button class="link" type="button" data-act="pw-kind" data-name="${frame}"${off}>Another kind</button><button class="btn" type="button" data-act="pw-fresh" data-name="${frame}"${off}>New batteries put in</button></span>`;
}

/**
 * What a screen reader hears of the battery when it changes: how it stands, never a figure that moves by itself.
 * @param {any} power @returns {string}
 */
export function powerLiveText(power) {
  if (!power) return "";
  if (silent(power)) return "The frame was not heard of for days.";
  if (power.charging === true) return "The frame is charging.";
  if (asksKind(power)) return "The kind of its batteries is not told yet.";
  if (num(power.percent) === 0) return "The battery is empty.";
  const level = levelOf(power);
  return level === "critical" ? "The battery is almost empty." : level === "low" ? "The battery is low." : power.usb === true ? "The frame is on USB." : "";
}

// --- the record so far, as a quiet curve ---------------------------------------------------------------------------

/**
 * @typedef {object} Curve what the curve is drawn from
 * @property {"%"|"V"} unit percent when the record has any, else the voltage
 * @property {number} t0 @property {number} t1 the times at the plot's left and right edge
 * @property {number} v0 @property {number} v1 the values at its lower and upper edge
 * @property {Array<{at: number, value: number, x: number, y: number}>} points what was measured, oldest first; x and y in percent of the plot
 * @property {{at: number, value: number, x: number, y: number}|null} last the newest of them
 * @property {{x: number, y: number, at: number, inside: boolean, from: number, to: number}|null} end where the reckoned line leaves
 *   the plot: at the day the batteries are empty (`inside`), or at the right edge when that day lies beyond it; from, to: the range of
 *   that day on the lower edge, in percent of the plot
 * @property {{likely: number, from?: number, to?: number}|null} empty
 */

/**
 * The record's curve, worked out: the scale, the points, and where the reckoned line to the day the batteries are
 * empty runs. The record has at least a quarter of the plot's width: a day that lies further ahead is beyond the
 * right edge, and the line leaves the plot towards it. A record of less than six hours is no curve yet (new
 * batteries: a dot in a corner and a flat line would say nothing).
 *
 * @param {Array<{at: number, volts?: number|null, percent?: number|null}>|null|undefined} points `GET …/power` points, oldest first
 * @param {any} power @param {number} now
 * @returns {Curve|null} null with less than two points to draw, or less than six hours between the first and the last
 */
export function curveOf(points, power, now) {
  const all = (points ?? []).filter((point) => num(point?.at) !== null);
  const unit = all.some((point) => num(point.percent) !== null) ? "%" : "V";
  const measured = all.map((point) => ({ at: point.at, value: unit === "%" ? num(point.percent) : num(point.volts) })).filter((point) => point.value !== null);
  if (measured.length < 2) return null;
  const t0 = measured[0].at;
  const lastAt = measured[measured.length - 1].at;
  const span = lastAt - t0;
  if (span < 6 * 3_600_000) return null;
  // A reckoned line only to a day that lies ahead, of now and of the newest measurement, and not of a frame that
  // fell silent: a day that is behind us is no place the line could still reach.
  const empty = unit === "%" && power?.empty && num(power.empty.likely) !== null && power.empty.likely > Math.max(lastAt, now) && !silent(power) ? power.empty : null;
  const ahead = empty ? Math.max(empty.likely, num(empty.to) ?? empty.likely) - lastAt : 0;
  const t1 = lastAt + (empty ? Math.max(span * 0.12, Math.min(ahead * 1.04, span * 3)) : 0);
  const values = measured.map((point) => /** @type {number} */ (point.value));
  const [low, high] = [Math.min(...values), Math.max(...values)];
  const [v0, v1] = unit === "%" ? [0, 100] : [Math.floor((low - 0.05) * 10) / 10, Math.ceil((high + 0.05) * 10) / 10];
  const x = (/** @type {number} */ at) => (100 * (at - t0)) / (t1 - t0);
  const y = (/** @type {number} */ value) => 100 - (100 * (value - v0)) / (v1 - v0);
  const drawn = measured.map((point) => ({ at: point.at, value: /** @type {number} */ (point.value), x: x(point.at), y: y(/** @type {number} */ (point.value)) }));
  const last = drawn[drawn.length - 1];
  /** @type {Curve["end"]} */
  let end = null;
  if (empty) {
    const inside = empty.likely <= t1;
    // Where the straight line from the last measurement to nothing left meets the right edge, when the day is beyond it.
    const at = inside ? empty.likely : t1;
    const value = inside ? 0 : last.value * (1 - (t1 - last.at) / (empty.likely - last.at));
    end = { x: x(at), y: y(value), at, inside, from: Math.max(last.x, Math.min(100, x(num(empty.from) ?? empty.likely))), to: Math.min(100, x(num(empty.to) ?? empty.likely)) };
  }
  return { unit, t0, t1, v0, v1, points: drawn, last, end, empty };
}

/** @param {number} n @returns {string} a coordinate, short */
const at1 = (n) => String(Math.round(n * 10) / 10);

/**
 * The curve as the page draws it: hairlines for full, half and empty, the record as a line over a faint wash, its
 * newest point as a dot with its value, and from there the reckoned line, dashed, to the day the batteries are
 * empty, whose range lies on the lower edge. The lines are one SVG stretched over the plot; the dot and every word
 * are elements over it, so nothing of them is stretched. A table of the days says the same without a picture; it
 * stands in a box that is out of sight (a table itself cannot be clipped to nothing: it would lengthen the page).
 *
 * @param {Curve|null} curve @param {number} now
 * @returns {string} HTML, "" without a curve
 */
export function curveHtml(curve, now) {
  if (!curve) return "";
  const { points, last, end, unit } = curve;
  const sx = (/** @type {number} */ x) => at1(x * 10);
  const line = points.map((point, i) => `${i ? "L" : "M"}${sx(point.x)} ${at1(point.y)}`).join("");
  const area = `${line}L${sx(/** @type {any} */ (last).x)} 100L${sx(points[0].x)} 100Z`;
  const value = (/** @type {number} */ v) => (unit === "%" ? `${Math.round(v)} %` : `${v.toFixed(2)} V`);
  const words = unit === "%" && curve.empty ? untilWords(curve.empty, now, null) : null;
  // The scale's ends: a voltage to the tenth it was rounded to (curveOf), so it is no wider than "100 %".
  const marks = unit === "%" ? [[0, "100 %"], [50, "50"], [100, "0"]] : [[0, `${curve.v1.toFixed(1)} V`], [100, `${curve.v0.toFixed(1)} V`]];
  // The start's day, and "now" under the newest point when that is not at the start's own place.
  const lx = /** @type {any} */ (last).x;
  // Under the plot: the record's first day; "now" under the newest point; the day the batteries are empty where the
  // reckoned line ends, or at the right edge with an arrow when that day is beyond it. "now" gives way where the
  // day's words would run into it: always when the two are closer than a quarter of the plot, and in a narrow plot
  // (class "near", the stylesheet's) when they are closer than half of it. The dot and its value say where now is.
  // The newest measurement is "now" while it is no older than a day and a half; else it has its day (a frame that
  // was not heard of since).
  const newest = now - /** @type {any} */ (last).at <= 1.5 * DAY ? "now" : dateText(/** @type {any} */ (last).at, now);
  const ticks = [`<span class="pw-x" style="left:0">${esc(dateText(curve.t0, now))}</span>`];
  const gap = end ? (end.inside ? end.x : 100) - lx : 100;
  if (end && gap >= 25) ticks.push(`<span class="pw-x mid${gap < 50 ? " near" : ""}" style="left:${at1(lx)}%">${esc(newest)}</span>`);
  if (end && words) ticks.push(end.inside ? `<span class="pw-x end${end.x > 82 ? " r" : ""}" style="left:${at1(end.x)}%">${esc(words.about)}</span>` : `<span class="pw-x end r" style="left:100%">${esc(words.about)} →</span>`);
  if (!end) ticks.push(`<span class="pw-x end r" style="left:100%">${esc(newest)}</span>`);
  const said = `${unit === "%" ? "Charge" : "Voltage"} since ${dateText(curve.t0, now)}: from ${value(points[0].value)} to ${value(/** @type {any} */ (last).value)}${words && words.state === "date" ? `; reckoned to last ${words.until}` : ""}.`;
  // One row a day, the day's last measurement: the same record for whoever does not see the curve.
  /** @type {Map<number, {at: number, value: number}>} */
  const byDay = new Map();
  for (const point of points) byDay.set(midnight(point.at), point);
  const rows = [...byDay.values()].slice(-60).map((point) => `<tr><td>${esc(dateText(point.at, now))}</td><td>${esc(value(point.value))}</td></tr>`).join("");
  // (data-act: no action, the name by which the page finds the plot again when it draws the curve anew, so the
  // keyboard stays on it: frames.js keepFocus.)
  return `<div class="pw-plot" role="img" tabindex="0" data-act="pw-plot" aria-label="${esc(said)}" data-unit="${unit}">
    <svg class="pw-svg" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <path class="pw-grid" d="M0 0H1000${unit === "%" ? "M0 50H1000" : ""}M0 100H1000"/>
      <path class="pw-area" d="${area}"/>
      ${end ? `<path class="pw-proj" d="M${sx(lx)} ${at1(/** @type {any} */ (last).y)}L${sx(end.x)} ${at1(end.y)}"/>` : ""}
      ${end && end.to > end.from ? `<path class="pw-span" d="M${sx(end.from)} 100H${sx(end.to)}"/>` : ""}
      <path class="pw-line" d="${line}"/>
    </svg>
    ${marks.map(([top, text]) => `<span class="pw-y" style="top:${top}%">${esc(String(text))}</span>`).join("")}
    ${end && end.inside ? `<i class="pw-end" style="left:${at1(end.x)}%"></i>` : ""}
    <i class="pw-dot" style="left:${at1(lx)}%;top:${at1(/** @type {any} */ (last).y)}%"></i>
    <span class="pw-val${lx > 86 ? " r" : ""}" style="left:${at1(lx)}%;top:${at1(/** @type {any} */ (last).y)}%">${esc(value(/** @type {any} */ (last).value))}</span>
    <i class="pw-cross" hidden></i><i class="pw-at" hidden></i><span class="pw-tip" hidden></span>
  </div>
  <div class="pw-axis" aria-hidden="true">${ticks.join("")}</div>
  <div class="vh"><table><caption>${unit === "%" ? "Charge" : "Voltage"} by day</caption><thead><tr><th>Day</th><th>${unit === "%" ? "Charge" : "Voltage"}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/**
 * What the curve says at one place: the measurement nearest to it, or, right of the newest one, what the reckoned
 * line says of that day. For the pointer's crosshair and the keyboard's.
 *
 * @param {Curve} curve @param {number} fraction 0 at the plot's left edge, 1 at its right
 * @param {number} now
 * @returns {{x: number, y: number, value: string, when: string, reckoned: boolean}} x, y in percent of the plot
 */
export function curveAt(curve, fraction, now) {
  const at = curve.t0 + Math.max(0, Math.min(1, fraction)) * (curve.t1 - curve.t0);
  const value = (/** @type {number} */ v) => (curve.unit === "%" ? `${Math.round(v)} %` : `${v.toFixed(2)} V`);
  const last = /** @type {NonNullable<Curve["last"]>} */ (curve.last);
  if (curve.end && curve.empty && at > last.at + (curve.t1 - curve.t0) / 200) {
    // On the reckoned line: no more exact than a day.
    const reach = Math.min(at, curve.empty.likely);
    const left = last.value * (1 - (reach - last.at) / (curve.empty.likely - last.at));
    return { x: (100 * (reach - curve.t0)) / (curve.t1 - curve.t0), y: 100 - (100 * (left - curve.v0)) / (curve.v1 - curve.v0), value: `about ${value(left)}`, when: dateText(reach, now), reckoned: true };
  }
  let nearest = curve.points[0];
  for (const point of curve.points) if (Math.abs(point.at - at) < Math.abs(nearest.at - at)) nearest = point;
  return { x: nearest.x, y: nearest.y, value: value(nearest.value), when: sinceText(nearest.at, now), reckoned: false };
}

/**
 * What a frame's record was asked for: it is asked anew when this changes (another wake-up, other batteries).
 * @param {any} power @returns {string}
 */
export function powerSig(power) {
  return power ? JSON.stringify([power.at ?? null, power.record?.wakes ?? null, power.batteries?.kind ?? null, power.batteries?.since ?? null, power.percent ?? null]) : "";
}
