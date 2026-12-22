/**
 * What the page says of a frame's battery (web/frames/battery.js; PIXD-219): how full, until when it lasts and how
 * exactly that is said, what a picture costs, what another interval would do to the last day, the indicator in the
 * head and in the list, the fuller section and its curve. Pure: `power` as pixdcon hands it in, words and HTML out.
 *
 * Owner: UI worker.
 */

process.env.TZ = "Europe/Vienna";

import assert from "node:assert/strict";
import test from "node:test";

// Written against the browser, loaded by a path the typecheck does not follow (as test/frames/parts.test.js does).
/** @type {any} */
const battery = await import(new URL("../../web/frames/battery.js", import.meta.url).href);
const {
  KINDS, asksKind, batteriesText, costText, curveAt, curveHtml, curveOf, dayCost, dayLabel, dayParts, gaugeHtml, levelOf, percentText, pictureCost,
  picturesPerSet, powerBatteriesHtml, powerChipHtml, powerCostsHtml, powerDetail, powerLiveText, powerNoteHtml, powerOf, powerSig, powerTopHtml, precisionOf,
  rangeText, recordSig, rough, rowBatteryHtml, silent, toneOf, untilWords, voltsText, whatIfHtml,
} = battery;
/** The Display Admin's list entry of a frame (its battery, its level, whether it charges). @type {any} */
const { frameEntry } = await import(new URL("../../web/js/view/displays-model.js", import.meta.url).href);

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** @param {string} iso a local time, "2027-01-05T09:00" @returns {number} */
const at = (iso) => new Date(`${iso}:00+01:00`).getTime();
/** A Tuesday evening, ten days before the year's end. */
const NOW = at("2026-12-22T21:00");
/** Text of a piece of HTML: no pictures, no tags. @param {string} html */
const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** What a wake-up, a picture and a day asleep cost, as pixdcon measured them. */
const COST = { wake: { percent: 0.017, low: 0.012, high: 0.023, n: 22 }, picture: { percent: 0.06, low: 0.052, high: 0.069, n: 268 }, day: { percent: 0.4, low: 0.3, high: 0.55 } };
/** An OpenPaper frame's battery on an ordinary day: 70 %, every 15 minutes by day, empty in about two weeks. @param {any} [more] @returns {any} */
const power = (more = {}) => ({
  percent: 70, estimated: true, volts: 6.43, usb: false, charging: false, level: "ok", at: NOW - 4 * MIN,
  batteries: { kind: "alkaline", cells: 4, since: at("2026-12-16T18:50") },
  record: { from: at("2026-12-16T18:50"), wakes: 390, pictures: 380 },
  cost: COST,
  plan: { wakesPerDay: 64, picturesPerDay: 64, paused: false },
  empty: { likely: at("2027-01-05T09:00"), from: at("2027-01-02T12:00"), to: at("2027-01-07T20:00") },
  learning: null,
  ...more,
});
/** The same frame in the states the page has words for. */
const STATES = {
  normal: power(),
  rough: power({ percent: 93, volts: 6.56, batteries: { kind: "alkaline", cells: 4, since: NOW - 1.5 * DAY }, record: { from: NOW - 1.5 * DAY, wakes: 96, pictures: 93 }, empty: { likely: at("2027-01-06T12:00"), from: at("2026-12-29T12:00"), to: at("2027-01-16T12:00") }, learning: { reason: "few-days", have: 1.5, need: 5 } }),
  kind: power({ percent: null, level: "unknown", batteries: { kind: null, cells: 4, since: null }, cost: null, empty: null, learning: { reason: "kind" } }),
  low: power({ percent: 17, volts: 5.21, level: "low", empty: { likely: at("2026-12-26T02:00"), from: at("2026-12-25T10:00"), to: at("2026-12-26T20:00") } }),
  critical: power({ percent: 6, volts: 4.74, level: "critical", empty: { likely: NOW + 1.1 * DAY, from: NOW + 0.9 * DAY, to: NOW + 1.4 * DAY } }),
  usb: power({ percent: null, usb: true, volts: 6.76, level: "unknown", empty: null, learning: { reason: "usb" } }),
  charging: power({ percent: 64, usb: true, charging: true, volts: 5.6, batteries: { kind: "nimh", cells: 4, since: at("2026-11-22T10:00") }, empty: null, learning: { reason: "usb" } }),
  silent: power({ percent: 4, volts: 4.6, level: "critical", at: at("2026-12-18T20:23"), empty: null, learning: { reason: "silent" } }),
  full: power({ percent: 100, volts: 6.6, empty: { likely: NOW + 18.8 * DAY, from: NOW + 15.5 * DAY, to: NOW + 22.7 * DAY } }),
  zero: power({ percent: 0, volts: 4.21, level: "critical", empty: { likely: NOW - 2 * HOUR, from: NOW - 5 * HOUR, to: NOW } }),
  past: power({ percent: 3, volts: 4.5, level: "critical", at: at("2026-12-21T00:02"), empty: { likely: at("2026-12-21T14:00"), from: at("2026-12-21T09:00"), to: at("2026-12-21T21:00") } }),
  paused: power({ plan: { wakesPerDay: 64, picturesPerDay: 0, paused: true }, empty: { likely: at("2027-02-07T12:00"), from: at("2027-01-25T12:00"), to: at("2027-02-24T12:00") } }),
  // A frame with its own battery (Inkplate, iPad): pixdcon reckons no costs and no plan for it.
  builtIn: { percent: 88, estimated: false, volts: 4.08, usb: false, charging: false, level: "ok", at: NOW - 23 * MIN, batteries: null, record: { from: at("2026-12-01T03:30"), wakes: 21, pictures: 0 }, cost: null, plan: null, empty: { likely: at("2027-04-27T12:00"), from: at("2027-04-03T12:00"), to: at("2027-05-28T12:00") }, learning: null },
};

test("battery: what the page knows of it is pixdcon's `power`; an answer without that key says what the frame's own state says, and null says nothing is known", () => {
  const given = power();
  assert.equal(powerOf({ power: given, state: { volts: 3 } }), given, "pixdcon's own, untouched");
  assert.equal(powerOf({ power: null, state: { volts: 6.4, battery: { pct: 50 } } }), null, "pixdcon says it knows none: the frame's state is not asked instead");
  assert.equal(powerOf({}), null);
  assert.equal(powerOf(undefined), null);
  // Before PIXD-218 (no such key): a percentage the frame reports (iPad, Inkplate), with what else it said.
  assert.deepEqual(powerOf({ lastSeenAt: NOW, state: { battery: { pct: 97.6, charging: true, v: 4.18 } } }), {
    percent: 98, estimated: false, volts: 4.18, usb: null, charging: true, at: NOW, level: "ok", empty: null, batteries: null, record: null, cost: null, plan: null, learning: null,
  });
  assert.deepEqual(
    [20, 21, 8, 9, 0, 140].map((pct) => { const p = powerOf({ state: { battery: { pct } } }); return [p.percent, p.level]; }),
    [[20, "low"], [21, "ok"], [8, "critical"], [9, "low"], [0, "critical"], [100, "ok"]],
  );
  // PIXD-219 r2 (14): an Inkplate without a battery fitted reports a negative percentage. It has none, which is not
  // an empty one at "0 %, almost empty": nothing is known, as pixdcon reads it (src/frames/power.js powerOf).
  assert.deepEqual([-1, -3, -0.5].map((pct) => powerOf({ lastSeenAt: NOW, state: { battery: { pct, v: 0.4, charging: false } } })), [null, null, null]);
  assert.equal(powerChipHtml(powerOf({ state: { battery: { pct: -1 } } }), NOW, "#/x"), "", "and so it has no chip");
  assert.equal(powerOf({ state: { battery: { pct: 5, charging: true } } }).level, "ok", "charging is not low");
  // The minutes an Inkplate says it has left are a day to say, without a range.
  assert.deepEqual(powerOf({ lastSeenAt: NOW, state: { battery: { pct: 60, leftMin: 2880 } } }).empty, { likely: NOW + 2 * DAY, from: NOW + 2 * DAY, to: NOW + 2 * DAY });
  assert.equal(powerOf({ state: { battery: { pct: 60, leftMin: 2880 } } }).empty, null, "not without knowing when it said so");
  // An OpenPaper frame's voltage alone is no percentage: low at 4.2 V or less, as the page went by before.
  assert.deepEqual(powerOf({ lastSeenAt: NOW, state: { volts: 6.43, usb: false, charging: false } }), {
    percent: null, estimated: true, volts: 6.43, usb: false, charging: false, at: NOW, level: "unknown", empty: null, batteries: null, record: null, cost: null, plan: null, learning: null,
  });
  assert.deepEqual([4.2, 4.21].map((volts) => powerOf({ state: { volts } }).level), ["low", "unknown"]);
  assert.equal(powerOf({ state: { volts: "6.4" } }), null, "a voltage is a number");
});

test("battery: its level is pixdcon's; without one it follows the percentage (low at 20, almost empty at 8), and a charging battery is never low", () => {
  assert.deepEqual(["ok", "low", "critical", "unknown"].map((level) => levelOf({ level, percent: 1 })), ["ok", "low", "critical", "unknown"]);
  assert.deepEqual([100, 21, 20, 9, 8, 0].map((percent) => levelOf({ percent })), ["ok", "ok", "low", "low", "critical", "critical"]);
  assert.deepEqual([levelOf({ percent: 5, charging: true }), levelOf({ percent: null }), levelOf({}), levelOf(null), levelOf({ level: "fine", percent: 12 })], ["ok", "unknown", "unknown", "unknown", "low"]);
  assert.deepEqual([toneOf({ level: "ok" }), toneOf({ level: "low" }), toneOf({ level: "critical" }), toneOf({ level: "unknown" }), toneOf(null)], ["", "warn", "bad", "", ""]);
  assert.deepEqual([percentText({ percent: 69.5 }), percentText({ percent: 0 }), percentText({ percent: 104 }), percentText({ percent: -2 }), percentText({ percent: null }), percentText(null), percentText({ percent: "70" })], ["70 %", "0 %", "100 %", "0 %", "", "", ""]);
  assert.deepEqual([voltsText({ volts: 6.427 }), voltsText({ volts: 4 }), voltsText({ volts: null }), voltsText(undefined)], ["6.43 V", "4.00 V", "", ""]);
  assert.deepEqual([silent(STATES.silent), silent(STATES.normal), asksKind(STATES.kind), asksKind(STATES.normal), asksKind(STATES.builtIn), rough(STATES.rough), rough(STATES.usb)], [true, false, true, false, false, true, false]);
});

test("battery: a day ahead is said as exactly as it is known: a day within six weeks and sure to about two, a part of a month within five months, else the month", () => {
  const empty = (/** @type {number} */ lead, /** @type {number} */ span) => ({ likely: NOW + lead * DAY, from: NOW + (lead - span / 2) * DAY, to: NOW + (lead + span / 2) * DAY });
  assert.deepEqual(
    [[14, 5], [45, 16], [46, 5], [14, 17], [150, 75], [151, 10], [60, 76], [300, 0]].map(([lead, span]) => precisionOf(empty(lead, span), NOW)),
    ["day", "day", "part", "part", "part", "month", "month", "month"],
  );
  assert.equal(precisionOf({ likely: NOW + 10 * DAY }, NOW), "day", "no range: as sure as its day");
  // The words: a day, the part of a month by its thirds, a month; the year only eleven months away or more.
  assert.deepEqual(
    [dayLabel(at("2027-01-04T09:00"), "day", NOW), dayLabel(at("2027-01-10T09:00"), "part", NOW), dayLabel(at("2027-01-11T09:00"), "part", NOW), dayLabel(at("2027-01-20T09:00"), "part", NOW), dayLabel(at("2027-01-21T09:00"), "part", NOW), dayLabel(at("2027-05-17T09:00"), "month", NOW)],
    ["4 Jan", "early Jan", "mid-Jan", "mid-Jan", "late Jan", "May"],
  );
  assert.deepEqual(
    [dayLabel(NOW + 329 * DAY, "month", NOW), dayLabel(NOW + 331 * DAY, "month", NOW), dayLabel(at("2027-12-04T09:00"), "day", NOW), dayLabel(at("2028-01-08T09:00"), "part", NOW), dayLabel(at("2027-01-04T09:00"), "day", NOW, true)],
    ["Nov", "Nov 2027", "4 Dec 2027", "early Jan 2028", "4 Jan 2027"],
  );
  // The same day in its two parts, for a narrow row where the months stand in a line of their own.
  assert.deepEqual(
    [dayParts(at("2027-01-04T09:00"), "day", NOW), dayParts(at("2027-02-08T09:00"), "part", NOW), dayParts(at("2027-03-15T09:00"), "part", NOW), dayParts(at("2027-04-25T09:00"), "part", NOW), dayParts(at("2027-05-17T09:00"), "month", NOW), dayParts(at("2027-12-04T09:00"), "day", NOW)],
    [["4 ", "Jan"], ["early ", "Feb"], ["mid-", "Mar"], ["late ", "Apr"], ["", "May"], ["4 ", "Dec 2027"]],
  );
  for (const [when, precision] of /** @type {Array<[number, string]>} */ ([[at("2027-01-04T09:00"), "day"], [at("2027-02-08T09:00"), "part"], [at("2027-03-15T09:00"), "part"], [at("2027-05-17T09:00"), "month"]]))
    assert.equal(dayParts(when, precision, NOW).join(""), dayLabel(when, precision, NOW));
});

test("battery: the range of the day in plain words, as exactly as the day itself; a year is said once, and nothing when both ends read the same", () => {
  const range = (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ precision) => rangeText({ likely: (at(from) + at(to)) / 2, from: at(from), to: at(to) }, NOW, precision);
  assert.equal(range("2027-01-02T12:00", "2027-01-07T20:00", "day"), "between 2 and 7 Jan");
  // Across the year's end: the two months say which year is meant, no year is written.
  assert.equal(range("2026-12-28T12:00", "2027-01-04T20:00", "day"), "between 28 Dec and 4 Jan");
  assert.equal(range("2026-12-29T12:00", "2027-01-16T12:00", "part"), "between late Dec and mid-Jan");
  // Within one month its name is said once.
  assert.equal(range("2027-01-04T12:00", "2027-01-27T12:00", "part"), "between early and late Jan");
  assert.equal(range("2027-01-12T12:00", "2027-01-27T12:00", "part"), "between mid and late Jan");
  assert.equal(range("2027-01-04T12:00", "2027-01-16T12:00", "part"), "between early and mid-Jan");
  assert.equal(range("2027-12-02T12:00", "2027-12-28T12:00", "part"), "between early and late Dec 2027");
  assert.equal(range("2027-04-02T12:00", "2027-07-01T12:00", "month"), "between Apr and Jul");
  // Far enough for a year: once, at the end; each end its own when the range crosses a year's end.
  assert.equal(range("2027-11-20T12:00", "2027-12-28T12:00", "month"), "between Nov and Dec 2027");
  assert.equal(range("2027-10-20T12:00", "2028-02-01T12:00", "month"), "between Oct 2027 and Feb 2028");
  assert.equal(range("2027-12-27T12:00", "2028-01-03T12:00", "day"), "between 27 Dec 2027 and 3 Jan 2028");
  // Both ends read the same: the day's own words are as wide as its range.
  assert.equal(range("2027-01-02T08:00", "2027-01-02T20:00", "day"), "");
  assert.equal(range("2027-02-01T12:00", "2027-02-09T12:00", "part"), "");
  assert.equal(range("2027-05-02T12:00", "2027-05-29T12:00", "month"), "");
  // Nothing is "between" a day that is behind us: the range begins today.
  assert.equal(rangeText({ likely: NOW + 2 * DAY, from: NOW - 3 * DAY, to: NOW + 5 * DAY }, NOW, "day"), "between 22 and 27 Dec");
  // No range to say.
  assert.deepEqual([rangeText({ likely: NOW + DAY }, NOW, "day"), rangeText({ likely: NOW, from: NOW + DAY, to: NOW + DAY }, NOW, "day"), rangeText({ likely: NOW, from: NOW + 2 * DAY, to: NOW + DAY }, NOW, "day")], ["", "", ""]);
});

test("battery: until when it lasts, in words: a date with its range, about a day, hours, or that it should be empty; never more exact than it is known", () => {
  assert.deepEqual(untilWords(power().empty, NOW, 70), {
    state: "date", label: "5 Jan", parts: ["5 ", "Jan"], about: "about 5 Jan", until: "until about 5 Jan", line: "Lasts until about 5 Jan", range: "most likely between 2 and 7 Jan",
  });
  // A part of a month is approximate by itself: no "about" before it.
  assert.deepEqual(untilWords(STATES.paused.empty, NOW, 70), {
    state: "date", label: "early Feb", parts: ["early ", "Feb"], about: "early Feb", until: "until early Feb", line: "Lasts until early Feb", range: "most likely between late Jan and late Feb",
  });
  assert.deepEqual(untilWords(STATES.rough.empty, NOW, 93), {
    state: "date", label: "early Jan", parts: ["early ", "Jan"], about: "early Jan", until: "until early Jan", line: "Lasts until early Jan", range: "most likely between late Dec and mid-Jan",
  });
  assert.deepEqual(untilWords(STATES.builtIn.empty, NOW, 88), {
    state: "date", label: "late Apr", parts: ["late ", "Apr"], about: "late Apr", until: "until late Apr", line: "Lasts until late Apr", range: "most likely between early Apr and late May",
  });
  const far = untilWords({ likely: at("2027-12-10T12:00"), from: at("2027-10-20T12:00"), to: at("2028-02-01T12:00") }, NOW, 99);
  assert.deepEqual([far.label, far.line, far.range], ["Dec 2027", "Lasts until about Dec 2027", "most likely between Oct 2027 and Feb 2028"]);
  // A day without a range is said alone.
  assert.equal(untilWords({ likely: at("2027-01-05T09:00") }, NOW).range, "");
  // About a day: named by its day, which is tomorrow from a morning and may be the day after from an evening.
  const morning = at("2026-12-22T08:00");
  assert.deepEqual(untilWords({ likely: morning + 1.1 * DAY }, morning, 6), { state: "soon", label: "tomorrow", parts: ["", "tomorrow"], about: "tomorrow", until: "about a day left", line: "About a day left", range: "" });
  assert.deepEqual([untilWords({ likely: NOW + 1.1 * DAY }, NOW, 6).label, untilWords({ likely: NOW + 1.7 * DAY }, NOW, 6).label, untilWords({ likely: morning + 0.8 * DAY }, morning, 6).label], ["tomorrow", "24 Dec", "tomorrow"]);
  assert.equal(untilWords({ likely: NOW + 1.75 * DAY }, NOW, 6).state, "date", "from a day and three quarters on it is a date");
  // Hours: today, or tomorrow when they run past midnight.
  assert.deepEqual(untilWords({ likely: NOW + 2 * HOUR }, NOW, 2), { state: "hours", label: "today", parts: ["", "today"], about: "today", until: "only hours left", line: "Only hours left", range: "" });
  assert.deepEqual([untilWords({ likely: NOW + 5 * HOUR }, NOW, 2).label, untilWords({ likely: NOW - 11 * HOUR }, NOW, 2).state, untilWords({ likely: NOW + 17.9 * HOUR }, NOW, 2).state, untilWords({ likely: NOW + 18 * HOUR }, NOW, 2).state], ["tomorrow", "hours", "hours", "soon"]);
  // The day is behind us by half a day or more: a frame that woke since would have a new day, so it is probably empty.
  assert.deepEqual(untilWords(STATES.past.empty, NOW, 3), { state: "past", label: "now", parts: ["", "now"], about: "now", until: "probably empty by now", line: "Probably empty by now", range: "" });
  assert.equal(untilWords({ likely: NOW - DAY, from: NOW - 2 * DAY, to: NOW + 2 * DAY }, NOW, 3).range, "could last until 24 Dec", "its range still reaches ahead: said");
  assert.equal(untilWords({ likely: NOW - DAY, from: NOW - 2 * DAY, to: NOW + 0.9 * DAY }, NOW, 3).range, "");
  // Nothing left is "Empty", whatever the day is.
  assert.deepEqual(untilWords(power().empty, NOW, 0), { state: "past", label: "now", parts: ["", "now"], about: "now", until: "empty", line: "Empty", range: "" });
  // No day, no words.
  assert.deepEqual([untilWords(null, NOW), untilWords(undefined, NOW), untilWords({}, NOW), untilWords({ likely: "soon" }, NOW)], [null, null, null, null]);
});

test("battery: a cost is a share of a full set, to the two figures it is known to; a picture's cost is its wake-up and what the picture adds", () => {
  assert.deepEqual(
    [0.077, 0.11, 0.017, 0.4, 5.328, 9.96, 12.4, 100, 0.004, 0].map(costText),
    ["0.08 %", "0.11 %", "0.02 %", "0.4 %", "5.3 %", "10 %", "12 %", "100 %", "0.004 %", "0 %"],
  );
  assert.deepEqual([costText(-1), costText(Number.NaN), costText(Number.POSITIVE_INFINITY)], ["", "", ""]);
  assert.ok(Math.abs(pictureCost(COST) - 0.077) < 1e-12);
  assert.equal(picturesPerSet(COST), 1300, "about 1 300 pictures from a full set (100 / 0.077 = 1 298.7, to two figures)");
  assert.ok(Math.abs(dayCost(power()) - (0.4 + 64 * 0.017 + 64 * 0.06)) < 1e-12, "a day: its sleep, its wake-ups, its pictures");
  assert.ok(Math.abs(dayCost(STATES.paused) - (0.4 + 64 * 0.017)) < 1e-12, "paused: no picture");
  // Only one of the two is known: the other counts nothing.
  assert.deepEqual([pictureCost({ picture: { percent: 0.06 } }), pictureCost({ wake: { percent: 0.017 } }), pictureCost({}), pictureCost(null), picturesPerSet({}), picturesPerSet({ wake: { percent: 0 } })], [0.06, 0.017, null, null, null, null]);
  assert.deepEqual([dayCost(STATES.builtIn), dayCost({ cost: COST }), dayCost({ cost: COST, plan: {} }), dayCost(null)], [null, null, null, null]);
});

test("battery, under the interval's choices: a day under each as pixdcon said it, the chosen one marked, in two parts so a narrow row has the months in a line of their own", () => {
  // Until when the batteries last with each interval is pixdcon's answer (GET …/power?intervals=): the page words
  // each day and reckons none (PIXD-219 r2, 1; test/frames/power.test.js pins the answer).
  assert.deepEqual([battery.whatIf, battery.changesPerDay], [undefined, undefined]);
  /** A day as pixdcon answers it. @param {number} days from now */
  const day = (days) => ({ likely: NOW + days * DAY, from: NOW + days * 0.8 * DAY, to: NOW + days * 1.2 * DAY });
  // Every 30 minutes 25 days, hourly 44, every 3 hours 83, twice a day 130, once a day 151: further away, less exact.
  const days = [day(25), day(44), day(83), day(130), day(151), power().empty];
  const html = whatIfHtml(days, 5, NOW);
  assert.equal(text(html), "The batteries last until about 16 Jan early Feb mid- Mar early May May 5 Jan");
  assert.match(html, /^<span class="wi-h"><svg class="bat"[^>]*>.*?<\/svg><span>The batteries last until about<\/span><\/span><span class="wi-r" style="--n:6">/);
  assert.match(html, /<span><span class="wi-a">16 <\/span><span class="wi-b">Jan<\/span><\/span><span><span class="wi-a">early <\/span><span class="wi-b">Feb<\/span><\/span><span><span class="wi-a">mid-<\/span><span class="wi-b">Mar<\/span><\/span>/);
  assert.match(html, /<span><span class="wi-a"><\/span><span class="wi-b">May<\/span><\/span><span class="on"><span class="wi-a">5 <\/span><span class="wi-b">Jan<\/span><\/span><\/span>$/);
  assert.equal(html.match(/class="on"/g)?.length, 1);
  // A choice without a day (Custom, while another is chosen; a number pixdcon was not asked about yet) keeps its place, empty.
  assert.match(whatIfHtml([...days.slice(0, 5), null], 0, NOW), /^.*<span class="on"><span class="wi-a">16 <\/span><span class="wi-b">Jan<\/span><\/span>.*<span><\/span><\/span>$/);
  assert.match(whatIfHtml([null, null, null, null, null, power().empty], 5, NOW), /--n:6">(?:<span><\/span>){5}<span class="on"><span class="wi-a">5 <\/span><span class="wi-b">Jan<\/span><\/span><\/span>$/, "the days of the others come in as pixdcon says them");
  // Paused, and while the figures are typical ones, the line says so.
  assert.match(whatIfHtml(days, 5, NOW, { paused: true }), /<span>While it is paused, the batteries last until about<\/span>/);
  assert.match(whatIfHtml(days, 5, NOW, { rough: true }), /<span>The batteries last until roughly<\/span>/);
  assert.match(whatIfHtml(days, 5, NOW, { paused: true, rough: true }), /<span>While it is paused, the batteries last until roughly<\/span>/);
  // About a day or hours left: the day's name. Near the end the days differ by the interval (a slower pace leaves
  // days where the present one leaves none): each cell says its own.
  assert.match(whatIfHtml([{ likely: NOW + 5 * HOUR, from: NOW, to: NOW + DAY }], 0, NOW), /<span class="wi-a"><\/span><span class="wi-b">tomorrow<\/span>/);
  const near = whatIfHtml([{ likely: NOW - DAY, from: NOW - 2 * DAY, to: NOW }, { likely: NOW + 2 * HOUR, from: NOW, to: NOW + DAY }, { likely: NOW + 3.2 * DAY, from: NOW + 2 * DAY, to: NOW + 4 * DAY }], 0, NOW);
  assert.deepEqual([...near.matchAll(/<span class="wi-b">([^<]*)<\/span>/g)].map(([, word]) => word), ["now", "today", "Dec"]);
  // Nothing to say: no days at all, none known, or none of them ahead (the batteries are empty with every interval).
  assert.deepEqual([whatIfHtml(null, 0, NOW), whatIfHtml([], 0, NOW), whatIfHtml([null, null], 0, NOW)], ["", "", ""]);
  assert.equal(whatIfHtml([{ likely: NOW - DAY, from: NOW - 2 * DAY, to: NOW }, { likely: NOW - 2 * DAY, from: NOW - 3 * DAY, to: NOW - DAY }], 0, NOW), "");
});

test("battery, the indicator: an outline filled as far as it is full; in the head a link to the fuller place that says the charge and until when", () => {
  const fill = (/** @type {unknown} */ percent) => /<rect class="bat-f" x="3\.75" y="3\.5" width="([\d.]+)" height="7" rx="1"\/>/.exec(gaugeHtml(percent))?.[1] ?? null;
  assert.deepEqual([100, 70, 50, 10, 4, 0, 140, -5].map(fill), ["16.0", "11.2", "8.0", "1.6", "1.5", "1.5", "16.0", "1.5"], "never less than a sliver, never past the end");
  assert.deepEqual([fill(null), fill(undefined), fill("70")], [null, null, null], "empty while it is not known");
  // The drawing is centred in its 26 × 14 box, measured with its 1.5 strokes: body and cap reach from 1 to 25 and
  // from 0.75 to 13.25 (in the browser: off its box's centre by 0 px either way); the full fill keeps 2 from the
  // body on every side; the cap stands at the body's mid height.
  assert.match(gaugeHtml(100), /^<svg class="bat" viewBox="0 0 26 14" aria-hidden="true"><rect class="bat-o" x="1\.75" y="1\.5" width="20" height="11" rx="2\.5"\/><path class="bat-o" d="M24\.25 5v4"\/><rect class="bat-f" x="3\.75" y="3\.5" width="16\.0" height="7" rx="1"\/><\/svg>$/);
  const [left, right, top, bottom] = [1.75 - 0.75, 24.25 + 0.75, 1.5 - 0.75, 12.5 + 0.75];
  assert.deepEqual([(left + right) / 2, (top + bottom) / 2, 3.75 - 1.75, 21.75 - (3.75 + 16), 3.5 - 1.5, 12.5 - 10.5, (5 + 9) / 2], [13, 7, 2, 2, 2, 2, 7]);
  assert.match(gaugeHtml(50, "lg"), /^<svg class="bat lg" /);

  const href = "#/displays/~openpaper/battery";
  const chip = (/** @type {any} */ one) => powerChipHtml(one, NOW, href);
  assert.match(chip(STATES.normal), /^<a class="chip chip-pw" href="#\/displays\/~openpaper\/battery" title="6\.43 V"><span class="vh">Battery<\/span><svg class="bat".*?<\/svg><span class="num">70 %<\/span><span class="chip-d">until about 5 Jan<\/span><\/a>$/);
  assert.deepEqual(
    Object.fromEntries(Object.entries(STATES).map(([name, one]) => [name, text(chip(one))])),
    {
      normal: "Battery 70 % until about 5 Jan",
      rough: "Battery 93 % until early Jan",
      kind: "Battery Which batteries? 6.43 V",
      low: "Battery 17 % low · until about 26 Dec",
      critical: "Battery 6 % almost empty · about a day left",
      usb: "Battery On USB",
      charging: "Battery 64 % charging",
      silent: "Battery 4 % last heard 18 Dec",
      full: "Battery 100 % until about 10 Jan",
      zero: "Battery 0 % empty",
      past: "Battery 3 % probably empty by now",
      paused: "Battery 70 % until early Feb",
      builtIn: "Battery 88 % until late Apr",
    },
  );
  // Its colour is the level's; a frame that fell silent is dimmed, not coloured; a charging one has its bolt.
  assert.deepEqual(
    Object.fromEntries(Object.entries(STATES).map(([name, one]) => [name, /^<a class="([^"]+)"/.exec(chip(one))?.[1]])),
    { normal: "chip chip-pw", rough: "chip chip-pw", kind: "chip chip-pw", low: "chip chip-pw warn", critical: "chip chip-pw bad", usb: "chip chip-pw", charging: "chip chip-pw", silent: "chip chip-pw off", full: "chip chip-pw", zero: "chip chip-pw bad", past: "chip chip-pw bad", paused: "chip chip-pw", builtIn: "chip chip-pw" },
  );
  assert.match(chip(STATES.charging), /<\/svg><svg class="i[^"]*"[^>]*><use href="#i-bolt"\/><\/svg><span class="num">64 %<\/span>/);
  assert.match(chip(STATES.usb), /<use href="#i-plug"\/><\/svg><span>On USB<\/span><\/a>$/);
  // PIXD-219 r2 (13): a frame that was not heard of for days keeps what it said last, also that it was on USB and
  // charging. That was so then: the chip, the section and the list say no "charging" and no "On USB" of it now,
  // show no bolt and no plug, and are dimmed, with when it was last heard of.
  const quiet = { at: at("2026-12-18T20:23"), empty: null, learning: { reason: "silent" } };
  const wasCharging = power({ ...quiet, percent: 64, usb: true, charging: true });
  const wasOnUsb = power({ ...quiet, percent: null, usb: true, charging: false });
  assert.equal(text(chip(wasCharging)), "Battery 64 % last heard 18 Dec");
  assert.equal(text(chip(wasOnUsb)), "Battery 6.43 V last heard 18 Dec");
  for (const one of [wasCharging, wasOnUsb]) {
    assert.match(chip(one), /^<a class="chip chip-pw off" /);
    assert.doesNotMatch(chip(one), /i-bolt|i-plug|charging|On USB/);
    assert.doesNotMatch(powerTopHtml(one, NOW), /i-bolt|i-plug|Charging|On USB|plugged in/);
    assert.match(text(powerTopHtml(one, NOW)), /No word since 18 Dec, 20:23/);
  }
  assert.equal(text(powerTopHtml(wasCharging, NOW)), "64 % 6.43 V No word since 18 Dec, 20:23 It was at 64 % then.");
  assert.equal(text(powerTopHtml(wasOnUsb, NOW)), "6.43 V No word since 18 Dec, 20:23");
  // The Display Admin's list: no bolt and no plug for it either (its last percentage and its level are as they were).
  const listed = (/** @type {any} */ one) => { const { battery: percent, charging, usb } = frameEntry({ name: "x", type: "openpaper", capabilities: ["images", "battery"], power: one }); return [percent, charging, usb]; };
  assert.deepEqual([listed(wasCharging), listed(wasOnUsb), listed(STATES.silent)], [[64, false, false], [null, false, false], [4, false, false]]);
  assert.deepEqual([listed(STATES.charging), listed(STATES.usb), listed(STATES.low)], [[64, true, true], [null, false, true], [17, false, false]]);
  assert.doesNotMatch(rowBatteryHtml(frameEntry({ name: "x", type: "openpaper", capabilities: ["images", "battery"], power: wasCharging })), /i-bolt|i-plug/);
  assert.equal(rowBatteryHtml(frameEntry({ name: "x", type: "openpaper", capabilities: ["images", "battery"], power: wasOnUsb })), "");
  // A voltage alone (an answer from before pixdcon reckoned): said as that, low when it is.
  assert.equal(text(chip(powerOf({ state: { volts: 6.43 } }))), "Battery 6.43 V");
  assert.equal(text(chip(powerOf({ state: { volts: 4.1 } }))), "Battery 4.10 V low");
  assert.match(chip(powerOf({ state: { volts: 4.1 } })), /^<a class="chip chip-pw warn" /);
  // A percentage the frame reports itself has no voltage to point to; nothing known, no chip.
  assert.doesNotMatch(chip(powerOf({ state: { battery: { pct: 98 } } })), / title=/);
  assert.deepEqual([chip(null), chip({ percent: null, volts: null })], ["", ""]);
  // What stands beside the percentage, alone.
  assert.deepEqual([powerDetail(STATES.normal, NOW), powerDetail(STATES.usb, NOW), powerDetail(power({ usb: true }), NOW), powerDetail(power({ learning: { reason: "silent" }, at: null }), NOW)], ["until about 5 Jan", "on USB", "on USB", "not heard of"]);
  assert.match(powerChipHtml(STATES.normal, NOW, 'x"><script>'), /href="x&quot;&gt;&lt;script&gt;"/);
});

test("battery, the list of displays: the battery and its percentage; amber or red by its level, a bolt while it charges, a plug on USB without a percentage", () => {
  assert.equal(rowBatteryHtml({ battery: 70, level: "ok" }), `<span class="rb"><span class="vh">Battery</span>${gaugeHtml(70)}70 %</span>`);
  assert.match(rowBatteryHtml({ battery: 17, level: "low" }), /^<span class="rb warn">/);
  assert.match(rowBatteryHtml({ battery: 6, level: "critical" }), /^<span class="rb bad">/);
  assert.match(rowBatteryHtml({ battery: 64, charging: true, level: "ok" }), /<\/svg><svg class="i[^"]*"[^>]*><use href="#i-bolt"\/><\/svg>64 %<\/span>$/);
  assert.equal(text(rowBatteryHtml({ battery: null, usb: true })), "On USB");
  assert.match(rowBatteryHtml({ battery: null, usb: true }), /<use href="#i-plug"\/>/);
  assert.deepEqual([rowBatteryHtml({ battery: null }), rowBatteryHtml({ battery: null, usb: false, charging: true })], ["", ""]);
});

test("battery, the section's head: how full, large, with its voltage; beside it until when with the range; each thing said once", () => {
  const top = (/** @type {any} */ one) => text(powerTopHtml(one, NOW));
  assert.deepEqual(
    Object.fromEntries(Object.entries(STATES).map(([name, one]) => [name, top(one)])),
    {
      normal: "70 % 6.43 V Lasts until about 5 Jan most likely between 2 and 7 Jan",
      rough: "93 % 6.56 V Lasts until early Jan most likely between late Dec and mid-Jan",
      kind: "6.43 V",
      low: "17 % Low 5.21 V Lasts until about 26 Dec most likely between 25 and 26 Dec",
      critical: "6 % Almost empty 4.74 V About a day left",
      usb: "On USB 6.76 V Its charge cannot be measured while it is plugged in.",
      charging: "64 % Charging 5.60 V",
      silent: "4 % 4.60 V No word since 18 Dec, 20:23 It was at 4 % then.",
      full: "100 % 6.60 V Lasts until about 10 Jan most likely between 7 and 14 Jan",
      zero: "0 % Empty 4.21 V",
      past: "3 % Almost empty 4.50 V Probably empty by now It was at 3 % on 21 Dec, 00:02",
      paused: "70 % 6.43 V Lasts until early Feb most likely between late Jan and late Feb while the slideshow is paused",
      builtIn: "88 % 4.08 V Lasts until late Apr most likely between early Apr and late May",
    },
  );
  // The figure's colour is the level's, the line's is the urgency of its day: hours, or a day of batteries that are almost empty.
  const tones = (/** @type {any} */ one) => [/<div class="pw-fig([^"]*)"/.exec(powerTopHtml(one, NOW))?.[1], /<div class="pw-until([^"]*)"/.exec(powerTopHtml(one, NOW))?.[1] ?? null];
  assert.deepEqual(
    Object.fromEntries(Object.entries(STATES).map(([name, one]) => [name, tones(one)])),
    { normal: ["", ""], rough: ["", ""], kind: ["", null], low: [" warn", ""], critical: [" bad", " bad"], usb: ["", ""], charging: ["", null], silent: [" off", ""], full: ["", ""], zero: [" bad", null], past: [" bad", " bad"], paused: ["", ""], builtIn: ["", ""] },
  );
  assert.equal(tones(power({ percent: 30, empty: { likely: NOW + 1.1 * DAY } }))[1], " warn", "a day left of batteries that are not almost empty");
  assert.equal(tones(power({ percent: 30, empty: { likely: NOW + 3 * HOUR } }))[1], " bad");
  // The percentage is a figure with a small sign; a percentage worked out from the voltage says so at that voltage.
  assert.match(powerTopHtml(STATES.normal, NOW), /<b class="pw-pct num">70<small> %<\/small><\/b><span class="pw-v num" title="The percentage is worked out from this voltage">6\.43 V<\/span>/);
  assert.doesNotMatch(powerTopHtml(STATES.builtIn, NOW), /worked out/);
  assert.match(powerTopHtml(STATES.charging, NOW), /<span class="pw-tag"><svg class="i[^"]*"[^>]*><use href="#i-bolt"\/><\/svg>Charging<\/span>/);
  // No percentage (the kind of the batteries is not told, or pixdcon does not reckon yet): an empty battery, and the
  // voltage is the figure, since it is all that is known.
  assert.match(powerTopHtml(STATES.kind, NOW), /^<div class="pw-fig"><svg class="bat lg" viewBox="0 0 26 14" aria-hidden="true"><rect class="bat-o"[^>]*\/><path class="bat-o"[^>]*\/><\/svg><b class="pw-pct pw-word num">6\.43 V<\/b><\/div>$/);
  assert.equal(top(powerOf({ state: { volts: 4.1 } })), "4.10 V Low");
  assert.match(powerTopHtml(STATES.usb, NOW), /<b class="pw-pct pw-word">On USB<\/b><span class="pw-v num">6\.76 V<\/span>/, "on USB the voltage stands beside");
  // A frame on USB whose charge is measured says so at the figure only.
  assert.equal(top(power({ usb: true, empty: null })), "70 % 6.43 V");
  // A frame that was not heard of, and when that is not known either.
  assert.equal(top(power({ learning: { reason: "silent" }, at: null, percent: null })), "6.43 V No word from the frame for days");
  // A day that is behind us and still has a range ahead.
  assert.equal(top(power({ percent: 3, level: "critical", at: NOW - 2 * DAY, empty: { likely: NOW - DAY, from: NOW - 1.5 * DAY, to: NOW + 2 * DAY } })), "3 % Almost empty 6.43 V Probably empty by now It was at 3 % on 20 Dec, 21:00; could last until 24 Dec");
});

test("battery, the section's rows: that the figures are still rough and for how long; what a picture, a wake-up and a day cost; the batteries and what is told of them", () => {
  assert.equal(text(powerNoteHtml(STATES.rough)), "Rough for now: typical figures for such a frame. They become this frame's own after 5 days on these batteries (1.5 days so far).");
  assert.match(powerNoteHtml(STATES.rough), /<span class="fa-meter" aria-hidden="true"><i style="width:30%"><\/i><\/span>$/);
  assert.match(text(powerNoteHtml(power({ learning: { reason: "few-days", have: 1, need: 1 } }))), /after 1 day on these batteries \(1 day so far\)/);
  assert.match(powerNoteHtml(power({ learning: { reason: "few-days", have: 9, need: 5 } })), /\(5 days so far\).*width:100%/, "never more than it needs");
  assert.match(powerNoteHtml(power({ learning: { reason: "few-days" } })), /after 1 day on these batteries \(0 days so far\).*width:0%/);
  assert.deepEqual([powerNoteHtml(STATES.normal), powerNoteHtml(STATES.kind), powerNoteHtml(STATES.silent), powerNoteHtml(null)], ["", "", "", ""]);

  assert.equal(text(powerCostsHtml(STATES.normal)), "A new picture 0.08 % about 1 300 from a full set A wake-up without one 0.02 % A day as it is set 5.3 % 64 pictures");
  assert.equal(text(powerCostsHtml(STATES.paused)), "A new picture 0.08 % about 1 300 from a full set A wake-up without one 0.02 % A day as it is set 1.5 % 64 wake-ups, no new picture");
  // What each rests on is the pointer's: its range, and from how many it was measured.
  assert.deepEqual([...powerCostsHtml(STATES.normal).matchAll(/<div title="([^"]+)">/g)].map(([, title]) => title), [
    "Between 0.06 % and 0.09 % of a full set, from 268 pictures",
    "Between 0.01 % and 0.02 % of a full set, from 22 wake-ups",
    "0.4 % of it for a day asleep",
  ]);
  assert.match(powerCostsHtml(STATES.normal), /^<div title="[^"]+"><dt>A new picture<\/dt><dd><b class="num">0\.08 %<\/b><span>about 1 300 from a full set<\/span><\/dd><\/div><div /);
  // Only what is known: no plan, no day; one picture a day, one wake-up.
  assert.equal(text(powerCostsHtml({ cost: COST, plan: null })), "A new picture 0.08 % about 1 300 from a full set A wake-up without one 0.02 %");
  assert.match(text(powerCostsHtml(power({ plan: { wakesPerDay: 1, picturesPerDay: 1 } }))), /A day as it is set 0\.48 % 1 picture$/);
  assert.match(text(powerCostsHtml(power({ plan: { wakesPerDay: 1, picturesPerDay: 0, paused: true } }))), /A day as it is set 0\.42 % 1 wake-up, no new picture$/);
  assert.match(powerCostsHtml(power({ cost: { ...COST, picture: { percent: 0.06, low: 0.05, high: 0.07, n: 1 } } })), /from 1 picture"/);
  assert.deepEqual([powerCostsHtml(STATES.kind), powerCostsHtml(STATES.builtIn), powerCostsHtml(null), powerCostsHtml({ cost: {} })], ["", "", "", ""]);

  assert.deepEqual(KINDS.map((/** @type {string[]} */ kind) => kind.slice(0, 2)), [["alkaline", "Alkaline"], ["lithium", "Lithium"], ["nimh", "Rechargeable (NiMH)"]]);
  assert.deepEqual(
    [batteriesText({ kind: "alkaline", cells: 4 }), batteriesText({ kind: "nimh", cells: 4 }), batteriesText({ kind: "lithium", cells: 1 }), batteriesText({ kind: "lithium" }), batteriesText({ kind: null, cells: 4 }), batteriesText({ kind: null, cells: 1 }), batteriesText({ kind: "zinc" }), batteriesText(null)],
    ["4 alkaline batteries", "4 rechargeable (NiMH) batteries", "1 lithium battery", "Lithium batteries", "4 batteries", "1 battery", "Batteries", "Batteries"],
  );
  assert.deepEqual(
    [STATES.normal, STATES.charging, STATES.kind, STATES.low, STATES.critical, STATES.zero, STATES.usb, STATES.silent, STATES.builtIn, null].map(powerLiveText),
    ["", "The frame is charging.", "The kind of its batteries is not told yet.", "The battery is low.", "The battery is almost empty.", "The battery is empty.", "The frame is on USB.", "The frame was not heard of for days.", "", ""],
  );
});

test("battery, the batteries: which are in it and since when; the question for their kind while it is not told; another kind and new batteries ask in place", () => {
  const bat = (/** @type {any} */ one, /** @type {any} */ view = undefined) => powerBatteriesHtml(one, "openpaper", NOW, view);
  // As it stands: what is in it, and the two things a person tells of them.
  assert.equal(
    bat(STATES.normal),
    '<p class="pw-b-t"><b>4 alkaline batteries</b><span>in since 16 Dec</span></p><span class="pw-b-a"><button class="link" type="button" data-act="pw-kind" data-name="openpaper">Another kind</button><button class="btn" type="button" data-act="pw-fresh" data-name="openpaper">New batteries put in</button></span>',
  );
  assert.equal(text(bat(power({ batteries: { kind: "lithium", cells: 4, since: null } }))), "4 lithium batteries Another kind New batteries put in");
  // A battery that is built in: nothing to tell.
  assert.deepEqual([bat(STATES.builtIn), bat(null), bat({})], ["", "", ""]);
  // The kind was never told: the frame asks, once, with three answers and why it asks.
  const asks = bat(STATES.kind);
  assert.equal(text(asks), "Which batteries are in it? Then pixdcon can tell how full they are and how long they last. Alkaline Lithium Rechargeable (NiMH)");
  assert.match(asks, /^<div class="pw-ask pw-q" role="group" aria-label="Which batteries are in it\?">/);
  assert.deepEqual([...asks.matchAll(/<button class="btn" type="button" data-act="pw-kind-set" data-name="openpaper" data-kind="([a-z]+)">/g)].map(([, kind]) => kind), ["alkaline", "lithium", "nimh"]);
  assert.doesNotMatch(asks, /aria-pressed|pw-no|pw-fresh/, "no kind is the present one, and there is nothing to go back to");
  // "Another kind": the same question, the present kind marked, and a way back.
  const another = bat(STATES.normal, { ask: "kind" });
  assert.equal(text(another), "Which batteries are in it? Alkaline Lithium Rechargeable (NiMH) Cancel");
  assert.deepEqual([...another.matchAll(/data-kind="([a-z]+)" aria-pressed="(true|false)"/g)].map(([, kind, on]) => [kind, on]), [["alkaline", "true"], ["lithium", "false"], ["nimh", "false"]]);
  assert.match(another, /<button class="btn" type="button" data-act="pw-no" data-name="openpaper">Cancel<\/button><\/span><\/div>$/);
  // "New batteries put in" asks first: what it does, the kind of the new ones (the present one until another is picked), and yes or no.
  const fresh = bat(STATES.normal, { ask: "fresh" });
  assert.equal(text(fresh), "New batteries put in? The record starts anew. Alkaline Lithium Rechargeable (NiMH) Cancel New batteries are in");
  assert.match(fresh, /^<div class="fx-confirm pw-ask" role="group" aria-label="New batteries">/);
  assert.deepEqual([...fresh.matchAll(/data-act="pw-pick" data-name="openpaper" data-kind="([a-z]+)" aria-pressed="(true|false)"/g)].map(([, kind, on]) => [kind, on]), [["alkaline", "true"], ["lithium", "false"], ["nimh", "false"]]);
  assert.deepEqual([...bat(STATES.normal, { ask: "fresh", kind: "nimh" }).matchAll(/data-kind="([a-z]+)" aria-pressed="true"/g)].map(([, kind]) => kind), ["nimh"]);
  assert.match(fresh, /<button class="btn" type="button" data-act="pw-no" data-name="openpaper">Cancel<\/button><button class="btn primary" type="button" data-act="pw-fresh-yes" data-name="openpaper">New batteries are in<\/button><\/span><\/div>$/);
  // While a word about them is on its way every button says so (the page takes no click of it), and the one that sends turns.
  const busy = bat(STATES.normal, { ask: "fresh", busy: true });
  assert.equal(busy.match(/<button /g)?.length, busy.match(/aria-disabled="true"/g)?.length);
  assert.match(busy, /data-act="pw-fresh-yes" data-name="openpaper" aria-disabled="true"><svg class="i[^>]*><use href="#i-spinner"\/><\/svg>New batteries are in/);
  for (const html of [bat(STATES.normal, { busy: true }), bat(STATES.kind, { busy: true }), bat(STATES.normal, { ask: "kind", busy: true })]) assert.equal(html.match(/<button /g)?.length, html.match(/aria-disabled="true"/g)?.length);
  // A frame's name is pixdcon's: escaped.
  assert.match(bat(STATES.normal, {}).replace("openpaper", "x"), /data-name="x"/);
  assert.match(powerBatteriesHtml(STATES.normal, 'a"b<c', NOW), /data-name="a&quot;b&lt;c"/);
});

/** A record: a point every `step`, from `from` to `to`, falling evenly from `p0` to `p1`. @returns {any[]} */
const record = (/** @type {number} */ from, /** @type {number} */ to, /** @type {number} */ p0, /** @type {number} */ p1, n = 13) =>
  Array.from({ length: n }, (_, i) => ({ at: Math.round(from + ((to - from) * i) / (n - 1)), percent: Math.round((p0 + ((p1 - p0) * i) / (n - 1)) * 10) / 10, volts: 6.6 - (0.2 * i) / (n - 1), usb: false, drew: true }));

test("battery, the record's curve: the record and from its newest point the reckoned line to the day the batteries are empty; the record keeps a quarter of the plot", () => {
  const from = at("2026-12-16T18:50");
  const points = record(from, NOW - 4 * MIN, 100, 70);
  const curve = curveOf(points, STATES.normal, NOW);
  assert.deepEqual([curve.unit, curve.t0, curve.v0, curve.v1, curve.points.length], ["%", from, 0, 100, 13]);
  assert.deepEqual([curve.points[0].x, curve.points[0].y, curve.last.value, curve.last.y], [0, 0, 70, 30]);
  // The day lies within three times the record: it is inside the plot, a little left of its right edge; its range lies on the lower edge.
  assert.equal(curve.end.inside, true);
  assert.equal(curve.end.y, 100);
  assert.ok(curve.end.x > curve.last.x && curve.end.x < 100);
  assert.ok(curve.end.from > curve.last.x && curve.end.from < curve.end.x && curve.end.to > curve.end.x && curve.end.to <= 100);
  assert.ok(Math.abs(curve.last.x - (100 * (NOW - 4 * MIN - from)) / (curve.t1 - from)) < 1e-9);
  // A day far beyond: the record keeps a quarter of the plot, and the line leaves by the right edge where it stands then.
  const far = curveOf(points, STATES.paused, NOW);
  assert.ok(Math.abs(far.last.x - 25) < 1e-9);
  assert.deepEqual([far.end.inside, far.end.x], [false, 100]);
  const left = 70 * (1 - (far.t1 - far.last.at) / (STATES.paused.empty.likely - far.last.at));
  assert.ok(Math.abs(far.end.y - (100 - left)) < 1e-9 && far.end.y > 30 && far.end.y < 100);
  // A day close by (a low battery): the plot ends a little after it, never at the newest point itself.
  const near = curveOf(record(from, NOW - 4 * MIN, 100, 6), STATES.critical, NOW);
  assert.ok(near.last.x < 90 && near.end.inside && near.end.x > near.last.x);
  // No reckoned line: no day, a day that is behind us, a frame that fell silent, a record in volts.
  for (const [name, one] of Object.entries({ usb: STATES.usb, charging: STATES.charging, past: STATES.past, zero: STATES.zero, silent: { ...STATES.silent, empty: power().empty } })) {
    const none = curveOf(points, one, NOW);
    assert.deepEqual([none.end, none.t1, none.last.x], [null, NOW - 4 * MIN, 100], name);
  }
  // Without a percentage anywhere the record is its voltage, on a scale of tenths round what was measured.
  const volts = curveOf(points.map((point) => ({ ...point, percent: null })), STATES.kind, NOW);
  assert.deepEqual([volts.unit, volts.v0, volts.v1, volts.end], ["V", 6.3, 6.7, null]);
  assert.ok(Math.abs(volts.points[0].value - 6.6) < 1e-9 && Math.abs(volts.last.value - 6.4) < 1e-9);
  // Points without what is drawn are left out; less than two leave no curve.
  assert.equal(curveOf([...points, { at: NOW, percent: null }, { percent: 50 }, null], STATES.normal, NOW).points.length, 13);
  assert.deepEqual([curveOf([], STATES.normal, NOW), curveOf(null, STATES.normal, NOW), curveOf([points[0]], STATES.normal, NOW), curveOf(undefined, null, NOW)], [null, null, null, null]);
  // New batteries: a record of less than six hours is no curve yet (a dot in a corner and a flat line say nothing).
  assert.equal(curveOf([{ at: NOW - 5 * MIN, percent: 100 }, { at: NOW - MIN, percent: 100 }], STATES.full, NOW), null);
  assert.equal(curveOf(record(NOW - 6 * HOUR + MIN, NOW, 100, 98), STATES.full, NOW), null);
  const young = curveOf(record(NOW - 6 * HOUR, NOW, 100, 98), STATES.full, NOW);
  assert.ok(Math.abs(young.last.x - 25) < 1e-9, "from six hours on, with its quarter of the plot");
  assert.equal(curveHtml(curveOf([{ at: NOW - 5 * MIN, percent: 100 }, { at: NOW - MIN, percent: 100 }], STATES.full, NOW), NOW), "");
});

test("battery, the curve as the page draws it: lines in one stretched picture, the newest value and the days as words over it, and the same record as a table", () => {
  const from = at("2026-12-16T18:50");
  const points = record(from, NOW - 4 * MIN, 100, 70);
  const html = curveHtml(curveOf(points, STATES.normal, NOW), NOW);
  // What a screen reader is told in place of the picture, and the plot's name for the page (it keeps the keyboard when drawn anew).
  assert.match(html, /^<div class="pw-plot" role="img" tabindex="0" data-act="pw-plot" aria-label="Charge since 16 Dec: from 100 % to 70 %; reckoned to last until about 5 Jan\." data-unit="%">/);
  assert.match(html, /<svg class="pw-svg" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">/);
  assert.match(html, /<path class="pw-grid" d="M0 0H1000M0 50H1000M0 100H1000"\/>/);
  assert.match(html, /<path class="pw-area" d="M0 0L[^"]+L[\d.]+ 100L0 100Z"\/>\s*<path class="pw-proj" d="M[\d.]+ 30L[\d.]+ 100"\/>\s*<path class="pw-span" d="M[\d.]+ 100H[\d.]+"\/>\s*<path class="pw-line" d="M0 0L[^"]+"\/>/);
  assert.equal(text(html.slice(0, html.indexOf('<div class="vh"><table>'))), "100 % 50 0 70 % 16 Dec now about 5 Jan");
  assert.match(html, /<i class="pw-end" style="left:[\d.]+%"><\/i>\s*<i class="pw-dot" style="left:[\d.]+%;top:30%"><\/i>\s*<span class="pw-val" style="left:[\d.]+%;top:30%">70 %<\/span>\s*<i class="pw-cross" hidden><\/i><i class="pw-at" hidden><\/i><span class="pw-tip" hidden><\/span>/);
  assert.match(html, /<div class="pw-axis" aria-hidden="true"><span class="pw-x" style="left:0">16 Dec<\/span><span class="pw-x mid" style="left:[\d.]+%">now<\/span><span class="pw-x end r" style="left:[\d.]+%">about 5 Jan<\/span><\/div>/);
  // The table: a row a day, the day's last measurement.
  const rows = [.../<tbody>(.*?)<\/tbody>/.exec(html)?.[1].matchAll(/<tr><td>([^<]+)<\/td><td>([^<]+)<\/td><\/tr>/g) ?? []].map(([, day, value]) => [day, value]);
  assert.deepEqual(rows, [["16 Dec", "100 %"], ["17 Dec", "95 %"], ["18 Dec", "90 %"], ["19 Dec", "85 %"], ["20 Dec", "80 %"], ["21 Dec", "75 %"], ["22 Dec", "70 %"]]);
  // The table stands in a box that is out of sight: a table that is itself clipped keeps its height and lengthens the page under a short card.
  assert.match(html, /<div class="vh"><table><caption>Charge by day<\/caption><thead><tr><th>Day<\/th><th>Charge<\/th><\/tr><\/thead><tbody>.*<\/tbody><\/table><\/div>$/);
  assert.doesNotMatch(html, /<table class=/);

  const axis = (/** @type {string} */ drawn) => text(/<div class="pw-axis" aria-hidden="true">(.*?)<\/div>/.exec(drawn)?.[1] ?? "");
  // A day beyond the plot: at the right edge, with an arrow; "now" has all the room.
  const far = curveHtml(curveOf(points, STATES.paused, NOW), NOW);
  assert.equal(axis(far), "16 Dec now early Feb →");
  assert.match(far, /<span class="pw-x mid" style="left:25%">now<\/span><span class="pw-x end r" style="left:100%">early Feb →<\/span>/);
  assert.doesNotMatch(far, /pw-end|pw-span/, "its day and that day's range are not on the plot");
  // The day close to the newest point: "now" gives way to it (the dot and its value say where now is); a little
  // further and it gives way only in a narrow plot (class "near", frames.css).
  const low = curveHtml(curveOf(record(at("2026-12-06T09:00"), NOW - 4 * MIN, 100, 17), STATES.low, NOW), NOW);
  assert.equal(axis(low), "6 Dec about 26 Dec");
  const critical = curveHtml(curveOf(record(from, NOW - 4 * MIN, 100, 6), STATES.critical, NOW), NOW);
  assert.equal(axis(critical), "16 Dec tomorrow");
  assert.match(critical, /aria-label="Charge since 16 Dec: from 100 % to 6 %\."/, "about a day left is no date to reckon to");
  const young = curveHtml(curveOf(record(NOW - 5 * DAY, NOW - 4 * MIN, 100, 70), power({ empty: { likely: NOW + 5 * DAY, from: NOW + 4 * DAY, to: NOW + 6 * DAY } }), NOW), NOW);
  assert.match(young, /<span class="pw-x mid near" style="left:[\d.]+%">now<\/span>/);
  assert.match(critical, /<span class="pw-val" style="left:80\.7%;top:94%">6 %<\/span>/, "the value beside its dot, above the reckoned line");
  // No reckoned line: the plot ends at the newest measurement, which is "now" while it is no older than a day and a half.
  const usb = curveHtml(curveOf(points.map((point) => ({ ...point, percent: null })), STATES.usb, NOW), NOW);
  assert.equal(axis(usb), "16 Dec now");
  assert.match(usb, /aria-label="Voltage since 16 Dec: from 6\.60 V to 6\.40 V\." data-unit="V"/);
  assert.match(usb, /<path class="pw-grid" d="M0 0H1000M0 100H1000"\/>/, "no half on a scale of volts");
  assert.equal(text(usb.slice(0, usb.indexOf('<div class="vh"><table>'))), "6.7 V 6.3 V 6.40 V 16 Dec now");
  assert.doesNotMatch(usb, /pw-proj|pw-span|pw-end/);
  // At the right edge the value stands left of its dot (over a ground of its own, frames.css).
  assert.match(usb, /<i class="pw-dot" style="left:100%;top:[\d.]+%"><\/i>\s*<span class="pw-val r" style="left:100%;top:[\d.]+%">6\.40 V<\/span>/);
  assert.match(usb, /<caption>Voltage by day<\/caption>/);
  // A frame that fell silent: its newest measurement has its day.
  const silentAt = at("2026-12-18T20:23");
  assert.equal(axis(curveHtml(curveOf(record(at("2026-11-28T10:00"), silentAt, 100, 4), STATES.silent, NOW), NOW)), "28 Nov 18 Dec");
  assert.equal(axis(curveHtml(curveOf(record(at("2026-12-02T10:00"), at("2026-12-21T00:02"), 100, 3), STATES.past, NOW), NOW)), "2 Dec 21 Dec");
  // A record that began in another year keeps its plain day (a year only eleven months away or more).
  const january = at("2027-01-03T12:00");
  assert.equal(axis(curveHtml(curveOf(record(from, january - HOUR, 100, 30), power({ percent: 30, empty: { likely: january + 6 * DAY } }), january), january)), "16 Dec now about 9 Jan");
  assert.match(curveHtml(curveOf(record(at("2025-11-03T12:00"), NOW - HOUR, 100, 30), power({ percent: 30, empty: null }), NOW), NOW), /<span class="pw-x" style="left:0">3 Nov 2025<\/span>/);
  assert.equal(curveHtml(null, NOW), "");
  // Nothing unfinished, in any state.
  for (const [name, one] of Object.entries(STATES)) assert.doesNotMatch(curveHtml(curveOf(points, one, NOW), NOW), /undefined|NaN|Infinity|\[object/, name);
});

test("battery, the curve's crosshair: the measurement nearest to its place; right of the newest one what the reckoned line says of that day, no more exact than a day", () => {
  const from = at("2026-12-16T18:50");
  const points = record(from, NOW - 4 * MIN, 100, 70);
  const curve = curveOf(points, STATES.normal, NOW);
  assert.deepEqual(curveAt(curve, 0, NOW), { x: 0, y: 0, value: "100 %", when: "16 Dec, 18:50", reckoned: false });
  const newest = curveAt(curve, curve.last.x / 100, NOW);
  assert.deepEqual([newest.value, newest.when, newest.reckoned, newest.y], ["70 %", "20:56", false, 30], "today: only its time");
  const third = curveAt(curve, curve.points[4].x / 100 + 0.001, NOW);
  assert.deepEqual([third.value, third.x, third.reckoned], [`${Math.round(points[4].percent)} %`, curve.points[4].x, false], "the nearest measurement, at its own place");
  // On the reckoned line.
  const half = curveAt(curve, (curve.last.x + curve.end.x) / 200, NOW);
  assert.deepEqual([half.value, half.reckoned, half.when], ["about 35 %", true, "29 Dec"]);
  assert.ok(Math.abs(half.y - 65) < 0.01);
  const edge = curveAt(curve, 1, NOW);
  assert.deepEqual([edge.value, edge.when, edge.reckoned, Math.round(edge.y)], ["about 0 %", "5 Jan", true, 100], "never past the day the batteries are empty");
  assert.ok(Math.abs(edge.x - curve.end.x) < 1e-9);
  // Out of the plot is its edge.
  assert.deepEqual([curveAt(curve, -3, NOW).value, curveAt(curve, 9, NOW).value], ["100 %", "about 0 %"]);
  // A record in volts, and one without a reckoned line: always a measurement.
  const volts = curveOf(points.map((point) => ({ ...point, percent: null })), STATES.usb, NOW);
  assert.deepEqual([curveAt(volts, 1, NOW).value, curveAt(volts, 1, NOW).reckoned, curveAt(volts, 0, NOW).value], ["6.40 V", false, "6.60 V"]);
});

test("battery: the record is asked for anew when the frame woke or its batteries changed, and every piece is finished and well formed in every state", async () => {
  assert.equal(powerSig(null), "");
  assert.equal(powerSig(power()), powerSig(power()), "the same battery asks nothing anew");
  const sigs = [power(), power({ at: NOW }), power({ percent: 69 }), power({ record: { ...power().record, wakes: 391 } }), power({ batteries: { ...power().batteries, kind: "lithium" } }), power({ batteries: { ...power().batteries, since: NOW } })].map(powerSig);
  assert.equal(new Set(sigs).size, sigs.length);
  assert.equal(powerSig(power({ volts: 6.2, level: "low" })), powerSig(power()), "what does not change the record asks nothing");
  // … and anew when the frame is set another way, which the days of the other intervals follow: its own day and
  // its plan say so (another interval, another night, a pause, one photo left to show).
  const set = [power(), power({ empty: { ...power().empty, likely: power().empty.likely + DAY } }), power({ plan: { ...power().plan, wakesPerDay: 32 } }), power({ plan: { ...power().plan, picturesPerDay: 0 } }), power({ plan: { ...power().plan, paused: true } })].map(powerSig);
  assert.equal(new Set(set).size, set.length);
  // Which batteries a record is of: their kind, and since when they are in. Nothing else makes it another record.
  assert.deepEqual([recordSig(power()) === recordSig(power({ at: NOW, percent: 12, record: { from: 1, wakes: 9, pictures: 9 } })), recordSig(null), recordSig(STATES.builtIn)], [true, "", "[null,null]"]);
  assert.equal(new Set([power(), power({ batteries: { ...power().batteries, kind: "lithium" } }), power({ batteries: { ...power().batteries, since: NOW } })].map(recordSig)).size, 3);

  const points = record(at("2026-12-16T18:50"), NOW - 4 * MIN, 100, 70);
  const prettier = await import("prettier");
  for (const [name, one] of Object.entries(STATES)) {
    // (The days of the other intervals as pixdcon would say them: later with a longer interval; none where it says none.)
    const days = one.empty ? [{ ...one.empty, likely: one.empty.likely + 11 * DAY }, { ...one.empty, likely: one.empty.likely + 30 * DAY }, one.empty] : [null, null, null];
    const pieces = {
      chip: powerChipHtml(one, NOW, "#/displays/~x/battery"),
      row: rowBatteryHtml({ battery: one.percent, level: levelOf(one), usb: one.usb === true, charging: one.charging === true }),
      top: powerTopHtml(one, NOW),
      note: `<p>${powerNoteHtml(one)}</p>`,
      costs: `<dl>${powerCostsHtml(one)}</dl>`,
      batteries: powerBatteriesHtml(one, "x", NOW),
      asked: powerBatteriesHtml(one, "x", NOW, { ask: "kind" }) + powerBatteriesHtml(one, "x", NOW, { ask: "fresh", busy: true }),
      curve: curveHtml(curveOf(points, one, NOW), NOW),
      whatIf: whatIfHtml(days, 2, NOW, { paused: one.plan?.paused === true, rough: rough(one) }),
    };
    for (const [piece, html] of Object.entries(pieces)) {
      assert.doesNotMatch(html, /undefined|NaN|Infinity|\[object Object\]|>null<|="null"/, `${name}: ${piece}`);
      await assert.doesNotReject(prettier.format(`<div>${html}</div>`, { parser: "html" }), `${name}: ${piece}`);
      for (const [tag] of html.matchAll(/<button [^>]*>/g)) assert.match(tag, / type="button"/, `${name}: ${piece}`);
      for (const [tag] of html.matchAll(/<svg class="(?:i|bat)[^>]*>/g)) assert.match(tag, /aria-hidden="true"/, `${name}: ${piece}`);
    }
  }
});
