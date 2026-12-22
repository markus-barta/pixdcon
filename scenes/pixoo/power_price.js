/**
 * power_price — Pixoo64: what electricity costs, hour by hour (PIXD-203)
 *
 * Markus's POWER_PRICE_RENDERER from Node-RED (hsb1, flow "Pixoo [wz]", 2025-06-05): layout, sizes, colours and
 * pictures are its own.
 *
 *   y 0-9:   clock | house battery, or the date as a calendar page or in figures, or nothing (setting beside_clock, PIXD-215) |
 *            price now in ct/kWh, whole from 10 ct on, one decimal below
 *   y 10-19: solar yield per hour, 1 px per kWh: got (yellow, from the top), forecast (dark, from the bottom); kWh today.
 *            The bars stay inside the panel's darker border, y 11-18: 8 kWh at most (PIXD-213)
 *   y 19-28: sun with the UV index of this hour and the next, moon in its phase
 *   y 21-57: price per hour, one bar of 1 px in 2, from midnight; from 12:00 on, from noon
 *            scale 1 px per ct up to 20 ct, then to 80 ct bright and deep red in turn, 5 ct each: a pair is 10 ct (PIXD-217)
 *            this hour white, with a mark below; the 3 cheapest shown green; hours gone by dimmed
 *            0 ct: a green point on the line; below 0: 1 px per ct to -5 ct, then 1 px per 10 ct in two other greens
 *            from 40 ct on the red blinks, and the highest price still to come stands beside its peak; sun, moon and
 *            UV index give way to it, and the scale's top mark is 80. From -1 ct down the lowest one stands at y 58
 *
 * After 12:00 the solar bars start at noon as well, and sun, moon and yield move 24 px to the left.
 *
 * The solar row has three layouts (setting solar_view, PIXD-207):
 *   total_history  hours, and today's kWh: the one above
 *   now_history    hours, and the kW produced now, orange with a unit of its own, where the kWh stand otherwise
 *   total_now      no hours: kW now on the left, kWh today on the right, at the same place all day
 * While the plant makes nothing, the two layouts with kW give way to the first one (setting solar_at_zero, PIXD-215).
 * The kW are "--" once the battery has not reported for 5 minutes. The forecast's kWh are in the first layout only.
 * Neither they nor the battery's charge are taken from the broker's stored message, or from one whose own Timestamp is
 * older than that.
 *
 * A past day (PIXD-206, chosen beside the display's picture) is drawn as it was at this time of day, with its date in
 * place of the clock: that day's prices and moon, and its solar hours when they were counted here. From noon on the
 * next day's prices follow, as they were known by then. What has no past values is left out: battery, UV index,
 * forecast, kW now. Today's values keep coming in meanwhile, unseen.
 *
 * Data sources:
 *   <price_topic>          Home Assistant EPEX Spot: [{start_time, price_per_kwh}] in EUR, yesterday to tomorrow
 *   https://api.awattar.at/v1/marketdata   the same market price, only while the topic has none for this hour, and for a past day.
 *                          New prices come once a day, at 14:00 for the next day (awattar.at/services/api; 100 requests a day are
 *                          fair use): asked for at 14:01, again only while prices are missing, at most every 30 min (PIXD-214)
 *   <solar_topic>          today's yield in kWh, counting up; the hours are its steps, kept in .state/ with those of the last
 *                          60 days, one file per topic. A day is kept only when its last value came near sunset or later:
 *                          the counter is published when it changes, and one that stopped at noon misses the afternoon
 *   <solar_forecast_topic> 24 values in Wh, one per hour of today (none by default: nothing publishes it yet)
 *   <battery_topic>        {USOC, BatteryCharging, BatteryDischarging, Production_W}: the battery, and what the solar plant makes now
 *   https://air-quality-api.open-meteo.com/v1/air-quality   UV index per hour, as in home.js
 *   homeassistant/sun/sun/elevation   brightness, and day or night for sun and moon
 *
 * The settings take the battery and the UV index away; an empty topic switches its part off as well, so the scene also works where there is no solar plant and no battery.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { drawPixooImage, loadPixooImage } from "../../lib/pixoo-image.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS = resolve(HERE, "power_price-assets/");
const HOUR = 3_600_000;
const MINUTE = 60_000;

const ZERO_Y = 53; // the 0 ct line; bars stand on the row above it
const CHART_X = 12;
const HOURS_SHOWN = 26;
const FULL_BAR_CT = 20;
const PEAK_CT = 40; // from here on the red blinks and the highest price stands there as a figure
const PEAK_Y = 21; // that figure, 5 rows high
const LOW_Y = 58; // the lowest price's
const BATTERY_STALE = 5 * MINUTE;
const PRICES_EVERY = 30 * MINUTE; // at most
const PRICES_NEW = [14, 1]; // a minute after aWATTar has the next day
const UV_RETRY = 5 * MINUTE;
const UV_REFRESH = 30 * MINUTE;
const WEB_TIMEOUT = 8000;
const SAVE_EVERY = 5 * MINUTE;
const BRIGHTNESS_HEARTBEAT = 5 * MINUTE;
const DAYS_KEPT = 60; // past days with their solar hours
const PAST_PRICES_KEPT = 4;
/** This long before sunset the plant may already have made its last step of the day: clouds, or hills in the west. */
const LAST_LIGHT = 2 * HOUR;
const TOPICS = ["price_topic", "solar_topic", "solar_forecast_topic", "battery_topic"];

/** Bars run from the lower colour to the upper one; the fourth value is the bar's alpha. */
const BAR = {
  past: { low: [75, 5, 5], high: [225, 75, 75, 100] },
  future: { low: [75, 5, 5], high: [225, 75, 75, 220] },
  now: { low: [100, 100, 100], high: [255, 255, 255, 220] },
  cheapPast: { low: [0, 75, 0], high: [0, 230, 0, 100] },
  cheap: { low: [0, 75, 0], high: [0, 200, 0, 200] },
};
const FREE = [0, 255, 0];
const ABOVE = [[255, 0, 0], [150, 0, 0]]; // over 20 ct, 5 ct each
const BELOW = [[0, 255, 170], [0, 110, 70]]; // under -5 ct, 10 ct each
const YIELD = [255, 255, 0];
const SOLAR_TOP = 11; // the first row inside the solar panel
const SOLAR_ROWS = 8;
const POWER = [255, 150, 60]; // kW now: never the yellow of the kWh
const PAST_DAY = [255, 176, 0];
const DATE = [200, 200, 200]; // today's: never the amber of a past day
const PAGE = { paper: [190, 190, 190], top: [215, 25, 25], ink: [15, 15, 15] };

// --- values ------------------------------------------------------------------

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const hourOf = (ms) => Math.floor(ms / HOUR);

/** A number from an MQTT payload, or null (Home Assistant says "unknown" and "unavailable"). */
function numberOf(payload) {
  const text = String(payload).trim();
  const value = text === "" ? NaN : Number(text);
  return Number.isFinite(value) ? value : null;
}

function jsonOf(payload) {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

/** Price per hour in ct/kWh from rows of {at, ct}; quarter hours are averaged. @returns {Map<number, number>} */
function byHour(rows) {
  const sums = new Map();
  for (const { at, ct } of rows) {
    if (!Number.isFinite(at) || !Number.isFinite(ct)) continue;
    const sum = sums.get(hourOf(at)) ?? { total: 0, count: 0 };
    sum.total += ct;
    sum.count += 1;
    sums.set(hourOf(at), sum);
  }
  return new Map([...sums].map(([hour, { total, count }]) => [hour, total / count]));
}

const priceOf = (value) => (typeof value === "number" ? value : NaN);

/** Home Assistant's EPEX Spot list, EUR per kWh. */
export function pricesFromTopic(payload) {
  const rows = jsonOf(payload);
  return byHour(Array.isArray(rows) ? rows.map((row) => ({ at: Date.parse(row?.start_time), ct: priceOf(row?.price_per_kwh) * 100 })) : []);
}

/** aWATTar's list, EUR per MWh. */
export function pricesFromAwattar(body) {
  const rows = body?.data;
  return byHour(Array.isArray(rows) ? rows.map((row) => ({ at: row?.start_timestamp, ct: priceOf(row?.marketprice) / 10 })) : []);
}

/** Whether an answer is aWATTar's list at all: an empty one is, and says that there are no prices. */
const isAwattarList = (body) => Array.isArray(body?.data) && body.data.every((row) => Number.isFinite(row?.start_timestamp) && Number.isFinite(row.marketprice));

/**
 * The hours the chart shows: from local midnight, or from noon once it is past, as far as prices are known. Hours are
 * counted in real time, so the day the clocks change has 23 or 25 of them.
 */
export function shownHours(prices, now) {
  const start = new Date(now);
  start.setHours(start.getHours() >= 12 ? 12 : 0, 0, 0, 0);
  const first = hourOf(start.getTime());
  const current = hourOf(now.getTime());
  const shown = [];
  for (let slot = 0; slot < HOURS_SHOWN; slot++) {
    const ct = prices.get(first + slot);
    if (ct !== undefined) shown.push({ slot, ct, past: first + slot < current, now: first + slot === current, cheap: false });
  }
  for (const hour of [...shown].sort((a, b) => a.ct - b.ct || a.slot - b.slot).slice(0, 3)) hour.cheap = true;
  return shown;
}

/** 0 new, 0.5 full, from the mean length of a month: right to about half a day, and the pictures are 28 hours apart. */
export function moonPhase(ms) {
  const months = (ms - Date.UTC(2000, 0, 6, 18, 14)) / 86_400_000 / 29.530588853;
  return months - Math.floor(months);
}

const dayOf = (now) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

/** Local midnight of a day "YYYY-MM-DD", or of the one `later` days after it. */
function startOf(day, later = 0) {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date + later);
}

/** The time of day of `now` on another day. An hour that day does not have is the one after it. */
export function sameTimeOn(day, now) {
  const at = startOf(day);
  at.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
  return at;
}

/** Sunset on a local day, to a few minutes. Without one that day it is noon in the polar night, midnight in summer. */
export function sunset(day, latitude, longitude) {
  const [year, month, date] = day.split("-").map(Number);
  const noon = Date.UTC(year, month - 1, date, 12);
  const rad = Math.PI / 180;
  const n = Math.round((noon - Date.UTC(year, 0, 0, 12)) / 86_400_000);
  const tilt = 23.45 * rad * Math.sin((2 * Math.PI * (284 + n)) / 365);
  const b = (2 * Math.PI * (n - 81)) / 364;
  const equation = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b); // minutes the sun is ahead of the clock
  const half = Math.acos(clamp(-Math.tan(latitude * rad) * Math.tan(tilt), -1, 1)) / rad / 15; // hours
  return noon - (longitude / 15) * HOUR - equation * MINUTE + half * HOUR;
}

/** When a battery status was measured: its own local time, or now when it has none, no real one or one ahead of us. */
function measuredAt(status, now) {
  const parts = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)$/.exec(status.Timestamp)?.slice(1).map(Number);
  if (!parts) return now;
  const [year, month, ...rest] = parts;
  const at = new Date(year, month - 1, ...rest);
  // The hour that comes twice in autumn is taken as the later one.
  const later = new Date(at.getTime() + HOUR);
  return Math.min(now, (later.getHours() === at.getHours() ? later : at).getTime());
}

/**
 * Today's yield per hour from a counter that starts at 0 every day: each step belongs to the hour it was seen in.
 * What was counted before the first value is in the total only, as its hours are not known.
 * `seen` is the time of the last value just published; a `replay` from the broker's store says nothing about when.
 */
export function countSolar(state, kwh, now, replay = false) {
  const day = dayOf(now);
  const same = state?.day === day;
  const hours = same ? [...state.hours] : Array(24).fill(0);
  // The counter may start again a moment after midnight, so yesterday's last value still counts as the one before.
  const last = state?.last ?? null;
  if (last !== null) hours[now.getHours()] += kwh >= last ? kwh - last : kwh;
  return { day, hours, last: kwh, seen: replay ? (same ? state.seen : null) : now.getTime() };
}

function validSolar(state) {
  return typeof state?.day === "string" && Array.isArray(state.hours) && state.hours.length === 24 &&
    state.hours.every((v) => Number.isFinite(v) && v >= 0) && Number.isFinite(state.last);
}

/** The past days of a history file; what is broken in it is left out. @returns {Map<string, {day: string, hours: number[], last: number}>} */
export function keptDays(saved, today) {
  const rows = Array.isArray(saved?.days) ? saved.days : [];
  const good = rows.filter((row) => validSolar(row) && /^\d{4}-\d{2}-\d{2}$/.test(row.day) && row.day < today);
  return new Map(good.sort((a, b) => (a.day < b.day ? -1 : 1)).slice(-DAYS_KEPT).map(({ day, hours, last }) => [day, { day, hours, last }]));
}

// --- drawing -----------------------------------------------------------------

/** A picture whose own alpha is scaled by `alpha` (0-255). */
function picture(d, image, x, y, alpha = 255) {
  if (alpha >= 255) return drawPixooImage(d, image, x, y);
  const { width, height, data, channels } = image;
  for (let i = 0; i < width * height; i++) {
    const at = i * channels;
    d._blendPixel(x + (i % width), y + Math.floor(i / width), data[at], data[at + 1], data[at + 2], (data[at + 3] * alpha) / 255);
  }
}

/** Width of a value as amount() writes it. */
function amountText(value) {
  const abs = Math.abs(value);
  const tenths = Math.round(abs * 10);
  const whole = tenths >= 100 ? String(Math.round(abs)) : String(Math.floor(tenths / 10));
  const digit = tenths >= 100 ? null : String(tenths % 10);
  const minus = value < 0 && tenths > 0;
  // 4, 7 and 9 are open at the lower left: they move 1 px towards the comma.
  const kern = digit !== null && "479".includes(digit) ? 1 : 0;
  return { whole, digit, minus, kern, width: (minus ? 4 : 0) + whole.length * 4 - 1 + (digit === null ? 0 : 6 - kern) };
}

/** "7,4" or "18" ending left of x. The comma is 2 px high. @returns {Promise<number>} its width */
async function amount(d, value, x, y, color) {
  const { whole, digit, minus, kern, width } = amountText(value);
  let left = x - width;
  if (minus) {
    await d.drawTextRgbaAligned("-", [left, y], color, "left");
    left += 4;
  }
  await d.drawTextRgbaAligned(whole, [left, y], color, "left");
  if (digit !== null) {
    left += whole.length * 4;
    await d.drawLineRgba([left, y + 4], [left, y + 5], color);
    await d.drawTextRgbaAligned(digit, [left + 2 - kern, y], color, "left");
  }
  return width;
}

async function drawGrid(d) {
  for (let i = 0; i < 4; i++) await d.drawLineRgba([10, 23 + 10 * i], [62, 23 + 10 * i], [125, 125, 125, 50 + Math.round((i / 3) * 80)]);
  for (let i = 0; i < 5; i++) await d.drawLineRgba([12 + 12 * i, 21], [12 + 12 * i, 55], [125, 125, 125, 70]);
}

/** "3.12." from x on, with the year when it is not this one. The points take 1 px, so the longest fits. */
async function drawDate(d, day, thisYear, x, y, color = PAST_DAY) {
  const [year, month, date] = day.split("-").map(Number);
  const parts = [`${date}`, `${month}`, year === thisYear ? "" : String(year % 100).padStart(2, "0")];
  for (const [i, part] of parts.entries()) {
    await d.drawTextRgbaAligned(part, [x, y], [...color, 255], "left");
    x += part.length * 4;
    if (i < 2) d._blendPixel(x, y + 4, ...color, 255);
    x += 2;
  }
}

/** A page of a tear-off calendar, 9 x 8, where the battery stands otherwise. */
async function drawPage(d, day) {
  for (let y = 0; y < 8; y++) for (let x = 0; x < 9; x++) d._blendPixel(29 + x, 1 + y, ...(y < 2 ? PAGE.top : PAGE.paper), 255);
  const date = String(Number(day.slice(8)));
  await d.drawTextRgbaAligned(date, [date.length === 1 ? 32 : 30, 3], [...PAGE.ink, 255], "left");
}

/** `height` rows from the line up, the topmost at `topAlpha`. */
function drawBar(d, x, height, topAlpha, { low, high }) {
  for (let row = 0; row < height; row++) {
    const top = row === height - 1;
    const f = height > 1 ? row / (height - 1) : 1;
    const [r, g, b] = low.map((v, i) => Math.round(v + (high[i] - v) * f));
    d._blendPixel(x, ZERO_Y - 1 - row, r, g, b, top ? topAlpha : high[3]);
  }
}

/** The rows a price takes above its full bar, 5 ct each up to 80 ct; and below the line, 1 ct each to -5 ct, then 10 ct each. */
const rowsAbove = (ct) => clamp((ct - FULL_BAR_CT) / 5, 0, 12);
const rowsBelow = (ct) => (ct >= -5 ? Math.max(0, -ct) : 5 + Math.min(5, (-ct - 5) / 10));

/** `rows` pixels from y on, up or down; the last one is dimmer the less of it is filled, but always to be seen. */
function drawSteps(d, x, y, up, rows, alpha, colorOf) {
  for (let i = 0; i < Math.ceil(rows - 1e-9); i++) d._blendPixel(x, up ? y - i : y + i, ...colorOf(i), Math.round(alpha * clamp(rows - i, 0.3, 1)));
}

function drawPrices(d, shown, blinkOn) {
  for (const { slot, ct, past, now, cheap } of shown) {
    const x = CHART_X + 2 * slot;
    d._blendPixel(x, ZERO_Y, 0, 0, 0, past ? 70 : 90);
    if (Math.abs(ct) < 0.005) d._blendPixel(x, ZERO_Y, ...FREE, past ? 102 : 255);
    else if (ct < 0) drawSteps(d, x, ZERO_Y + 1, false, rowsBelow(ct), past ? 110 : 255, (i) => (i >= 5 ? BELOW[(i - 5) % 2] : now ? [255, 255, 255] : FREE));
    else {
      const colors = now ? BAR.now : cheap ? (past ? BAR.cheapPast : BAR.cheap) : past ? BAR.past : BAR.future;
      const height = Math.min(ct, FULL_BAR_CT);
      const part = height - Math.floor(height);
      drawBar(d, x, Math.ceil(height), part > 0 ? Math.round(part * colors.high[3]) : colors.high[3], colors);
      drawSteps(d, x, ZERO_Y - 1 - FULL_BAR_CT, true, rowsAbove(ct), past ? 110 : ct >= PEAK_CT && !blinkOn ? 130 : 255, (i) => ABOVE[i % 2]);
    }
    // Below 0 the hour's own white pixels stand where the mark would be.
    if (now && ct > -0.005) {
      d._blendPixel(x, ZERO_Y + 3, 255, 255, 255, 220);
      for (const dx of [-1, 0, 1]) d._blendPixel(x + dx, ZERO_Y + 4, 255, 255, 255, 220);
    }
  }
}

/** The place for a text of `width` nearest to the hour at `x`, 1 px clear of the hours in `taken`, or null. */
function placeBeside(x, width, from, taken) {
  let best = null;
  for (let left = from; left + width <= 64; left++) {
    if (taken.some((at) => at >= left - 1 && at <= left + width)) continue;
    const away = Math.abs(left + (width - 1) / 2 - x);
    if (best === null || away < best.away) best = { left, away };
  }
  return best && best.left;
}

/** The highest and the lowest price of this hour and those to come, as figures, when they are out of the ordinary. */
async function drawExtremes(d, shown) {
  const ahead = shown.filter((hour) => !hour.past);
  if (!ahead.length) return;
  const at = ({ slot }) => CHART_X + 2 * slot;
  const figure = async (hour, y, from, reaches, color) => {
    const text = String(Math.round(hour.ct));
    const left = placeBeside(at(hour), text.length * 4 - 1, from, shown.filter(reaches).map(at));
    if (left !== null) await d.drawTextRgbaAligned(text, [left, y], color, "left");
  };
  const top = ahead.reduce((a, b) => (b.ct > a.ct ? b : a));
  const low = ahead.reduce((a, b) => (b.ct < a.ct ? b : a));
  // A bar reaches a figure when it comes to the row next to it, or further.
  if (top.ct >= PEAK_CT) await figure(top, PEAK_Y, CHART_X, ({ ct }) => ZERO_Y - FULL_BAR_CT - Math.ceil(rowsAbove(ct)) <= PEAK_Y + 5, [255, 70, 70, 255]);
  // So does the mark of this hour.
  if (low.ct <= -1) await figure(low, LOW_Y, 0, ({ ct, now }) => now || ZERO_Y + Math.ceil(rowsBelow(ct)) >= LOW_Y - 1, [0, 255, 120, 255]);
}

function drawBattery(d, images, battery, fade) {
  picture(d, images.battery, 26, 2, 250);
  if (!battery) return;
  // Three rows of ten, filled column by column from the bottom; the last pixel is as bright as it is full.
  const filled = (clamp(battery.percent, 0, 100) / 100) * 30;
  for (let i = 0; i < Math.ceil(filled); i++) d._blendPixel(27 + Math.floor(i / 3), 5 - (i % 3), 0, 255, 0, Math.floor(Math.min(1, filled - i) * 255));
  if (battery.charging) picture(d, images.charging, 38, 2, fade);
  else if (battery.discharging) picture(d, images.discharging, 21, 2, fade);
}

/** One bar of 1 px in 2 per hour, 1 px per kWh, inside the border of the panel. */
function drawSolar(d, hours, forecast, shift) {
  for (let hour = 0; hour < 24; hour++) {
    const due = Math.round(clamp((forecast?.[hour] ?? 0) / 1000, 0, SOLAR_ROWS));
    for (let row = 0; row < due; row++) d._blendPixel(14 - shift + 2 * hour, SOLAR_TOP + SOLAR_ROWS - 1 - row, 5, 5, 0, 245);
    const got = clamp(hours?.[hour] ?? 0, 0, SOLAR_ROWS);
    for (let row = 0; row < Math.ceil(got); row++) d._blendPixel(12 - shift + 2 * hour, SOLAR_TOP + row, 255, 255, 0, got - row >= 1 ? 255 : 25 + Math.round(230 * (got - row)));
  }
}

// --- the scene ---------------------------------------------------------------

export default {
  name: "power_price",
  pretty_name: "Electricity Price",
  description: "Electricity price per hour with the cheapest hours, solar yield, house battery, UV index and moon.",
  deviceType: "pixoo",
  /** Past days can be chosen for the display; awattar.at has prices from this day on. */
  history: { first: "2013-12-22" },

  settingsSchema: {
    beside_clock: {
      type: "enum",
      label: "Next to the clock",
      group: "Show",
      default: "battery",
      options: [
        { value: "battery", label: "House battery, with its charging sign" },
        { value: "page", label: "Calendar page" },
        { value: "date", label: "Date" },
        { value: "nothing", label: "Nothing" },
      ],
    },
    uv_index: { type: "boolean", label: "UV index (from open-meteo.com)", group: "Show", default: true },
    solar_view: {
      type: "enum",
      label: "Solar",
      group: "Show",
      default: "total_history",
      options: [
        { value: "total_history", label: "Total kWh and history" },
        { value: "now_history", label: "Current kW and history" },
        { value: "total_now", label: "Total kWh and current kW" },
      ],
    },
    solar_at_zero: { type: "boolean", label: "At 0 kW, show total kWh and history", group: "Show", default: true },
    bri_day: { type: "int", label: "Day Brightness", group: "Brightness", default: 100, min: 1, max: 100, step: 1 },
    bri_night: { type: "int", label: "Night Brightness", group: "Brightness", default: 7, min: 1, max: 100, step: 1 },
    price_topic: {
      type: "string",
      label: "Price topic (EPEX Spot list, EUR/kWh); empty: from awattar.at",
      group: "Sources",
      default: "homeassistant/sensor/epex_spot_data_market_price/data",
    },
    solar_topic: {
      type: "string",
      label: "Solar yield today topic (kWh); empty: no solar row",
      group: "Sources",
      default: "homeassistant/sensor/solar_production_daily/state",
    },
    solar_forecast_topic: { type: "string", label: "Solar forecast topic (24 hourly values in Wh); empty: none", group: "Sources", default: "" },
    battery_topic: { type: "string", label: "House battery topic (Sonnen status); empty: no battery, no current kW", group: "Sources", default: "home/ke/sonnenbattery/status" },
    uv_lat: { type: "float", label: "UV Latitude", group: "Sources", default: 47.1, min: -90, max: 90, step: 0.1 },
    uv_lon: { type: "float", label: "UV Longitude", group: "Sources", default: 15.47, min: -180, max: 180, step: 0.01 },
  },

  async init(context) {
    this._context = context;
    this._log = context.logger;
    this._images = Object.fromEntries(
      await Promise.all(
        ["header-price", "header-solar", "battery", "cent", "kwh", "kw", "sun", "charging", "discharging"].map(async (name) => [name, await loadPixooImage(resolve(ASSETS, `${name}.png`))]),
      ),
    );
    this._moons = await Promise.all(Array.from({ length: 26 }, (_, i) => loadPixooImage(resolve(ASSETS, "moon", `Moon_${String(i).padStart(2, "0")}.png`))));

    // pixdcon knows a scene's history file by this field name and points it elsewhere for a display it only shadows.
    // The files stand beside it, one per topic (_solarFile); this one is from before that.
    this._boilerStatePath ??= resolve(HERE, ".state", "power_price-solar.json");
    /** Reads and writes of the solar files, one after the other. */
    this._files = Promise.resolve();
    this._savedAt = Date.now();
    this._warned = new Set();

    this._stop = new AbortController();
    this._web = { at: 0, tried: 0, busy: false };
    this._uv = { at: 0, tried: 0, busy: false, hours: new Map() };
    this._elevation = null;
    /** The past day on the display, {day, prices}, or null; prices: {own, both}, the day's and those with the next day's. */
    this._past = null;
    this._pastPrices = new Map();
    this._brightness = { level: null, at: 0 };
    // subscribe() calls back a moment later; the start needs the values now.
    this._configure(context.settings.all());
    this._unsubscribe = context.settings.subscribe((values) => this._configure(values));
    await this._files; // the first picture has its solar hours
    this._startedAt = Date.now();
    this._timer = setInterval(() => this._poll(), 10_000);
    this._poll();
    this._history = context.history;
    this._leaveHistory = context.history?.subscribe((day) => this._showDay(day));
    this._showDay(context.history?.day ?? null);
    this._log.info("[power_price] Scene initialized");
  },

  async destroy(context) {
    this._stop?.abort();
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._unsubscribe?.();
    this._leaveHistory?.();
    context.mqtt.unsubscribeAll();
    await this._save();
  },

  /** The settings, at the start and after each change; a changed topic starts its part anew. */
  _configure(values) {
    const before = this._cfg;
    const cfg = Object.fromEntries(Object.entries(this.settingsSchema).map(([key, field]) => [key, values[key] ?? field.default]));
    for (const key of TOPICS) cfg[key] = String(cfg[key]);
    this._cfg = cfg;
    this._brightness.level = null;
    if (before && (before.uv_lat !== cfg.uv_lat || before.uv_lon !== cfg.uv_lon || before.uv_index !== cfg.uv_index)) this._uv = { at: 0, tried: 0, busy: false, hours: new Map() };
    if (before && TOPICS.every((key) => before[key] === cfg[key])) return;

    // unsubscribeAll() is for good, so an older subscription stays and is not listened to any more.
    const { mqtt } = this._context;
    const turn = (this._turn = (this._turn ?? 0) + 1);
    if (before?.price_topic !== cfg.price_topic) {
      this._prices = new Map();
      this._web = { at: 0, tried: 0, busy: false };
    }
    if (before?.solar_topic !== cfg.solar_topic) {
      if (before) void this._save();
      this._openPlant(cfg.solar_topic.trim());
    }
    this._forecast = null;
    this._battery = null;
    this._production = null;
    const on = (topic, take) => {
      if (topic.trim()) mqtt.subscribe(topic.trim(), (message, _topic, packet) => (turn === this._turn ? take(message, packet?.retain === true) : undefined));
    };
    on(cfg.price_topic, (message) => {
      const prices = pricesFromTopic(message);
      // A list without this hour does not replace one from the web that has it.
      if (prices.size && (prices.has(hourOf(Date.now())) || !this._web.at)) {
        this._prices = prices;
        this._web.at = 0;
      }
    });
    const plant = this._plant;
    on(cfg.solar_topic, (message, replay) => {
      const kwh = numberOf(message);
      if (kwh === null || kwh < 0) return;
      const now = new Date();
      const count = () => {
        const before = plant.solar;
        plant.solar = countSolar(before, kwh, now, replay);
        if (before && before.day < plant.solar.day) this._keepDay(plant, before);
      };
      if (plant.waiting) plant.waiting.push(count);
      else count();
    });
    on(cfg.solar_forecast_topic, (message) => {
      const hours = jsonOf(message);
      this._forecast = Array.isArray(hours) && hours.length === 24 ? { day: dayOf(new Date()), hours: hours.map((v) => (Number.isFinite(v) && v > 0 ? v : 0)) } : null;
    });
    on(cfg.battery_topic, (message, replay) => {
      const status = jsonOf(message);
      if (!status || replay) return;
      const now = Date.now();
      const at = measuredAt(status, now);
      if (now - at > BATTERY_STALE) return;
      if (Number.isFinite(status.USOC)) this._battery = { percent: status.USOC, charging: status.BatteryCharging === true, discharging: status.BatteryDischarging === true, at };
      if (Number.isFinite(status.Production_W)) {
        const kw = Math.max(0, status.Production_W) / 1000;
        // Nothing is made: what would read 0,0. It ends a little higher, so dusk does not flip the layout back and forth.
        this._production = { kw, at, none: kw < 0.05 || (kw < 0.1 && this._production?.none === true) };
      }
    });
    on("homeassistant/sun/sun/elevation", (message) => {
      this._elevation = numberOf(message) ?? this._elevation;
    });
  },

  _warn(what, error) {
    if (this._warned.has(what)) return;
    this._warned.add(what);
    this._log.warn(`[power_price] ${what}: ${error?.message ?? error}`);
  },

  async _json(url) {
    const response = await fetch(url, { signal: AbortSignal.any([this._stop.signal, AbortSignal.timeout(WEB_TIMEOUT)]) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  },

  /** Every 10 s: what is due from the web, and the solar history to its file. */
  _poll() {
    const now = Date.now();
    const { _web: web, _uv: uv, _cfg: cfg } = this;
    // The broker gets a moment to hand over its list before the web is asked.
    const missing = !this._prices.has(hourOf(now)) && (!cfg.price_topic.trim() || now - this._startedAt >= 10_000);
    // The web's list, once it is the one in use, lacks the next day until the afternoon.
    const next = web.at && now >= new Date(now).setHours(...PRICES_NEW, 0, 0) && !this._prices.has(hourOf(new Date(now).setHours(24, 0, 0, 0)));
    if (!web.busy && now - web.tried >= PRICES_EVERY && (missing || next)) void this._fetchPrices(web, now);
    if (cfg.uv_index && !uv.busy && now - uv.tried >= UV_RETRY && now - uv.at >= UV_REFRESH) void this._fetchUv(uv, now);
    if (now - this._savedAt >= SAVE_EVERY) void this._save();
  },

  async _fetchPrices(web, now) {
    Object.assign(web, { busy: true, tried: now });
    try {
      const midnight = new Date(now).setHours(0, 0, 0, 0);
      const prices = pricesFromAwattar(await this._json(`https://api.awattar.at/v1/marketdata?start=${midnight}&end=${midnight + 48 * HOUR}`));
      if (web !== this._web || !prices.has(hourOf(Date.now()))) return;
      this._prices = prices;
      web.at = Date.now();
      this._warned.delete("no prices from awattar.at");
    } catch (error) {
      if (!this._stop.signal.aborted) this._warn("no prices from awattar.at", error);
    } finally {
      web.busy = false;
    }
  },

  /** Whether a day was counted to its end: by the time of its last value, never by that of a save or of the next one. */
  _isWhole({ day, seen }) {
    return Number.isFinite(seen) && seen >= sunset(day, this._cfg.uv_lat, this._cfg.uv_lon) - LAST_LIGHT;
  },

  /** A finished day goes to the kept ones, unless values are missing at its end. */
  _keepDay({ days }, solar) {
    if (!this._isWhole(solar)) return;
    const { day, hours, last } = solar;
    days.delete(day);
    days.set(day, { day, hours, last });
    while (days.size > DAYS_KEPT) days.delete(days.keys().next().value);
  },

  /** The file of one solar topic: displays with different plants never write to the same one. */
  _solarFile(topic) {
    return this._boilerStatePath.replace(/(\.json)?$/, `-${createHash("sha256").update(topic).digest("hex").slice(0, 12)}.json`);
  },

  /** Begin with a solar topic: what its file knows, then the values that came while it was read. */
  _openPlant(topic) {
    /** days: the finished ones with their solar hours, oldest first. waiting: null once the file was read. */
    const plant = { topic, solar: null, days: new Map(), waiting: [], saved: "" };
    this._plant = plant;
    this._files = this._files.then(async () => {
      try {
        const saved = topic ? await this._readPlant(topic) : null;
        const today = dayOf(new Date());
        plant.days = keptDays(saved, today);
        if (validSolar(saved)) {
          const { day, hours, last, seen } = saved;
          if (day === today) plant.solar = { day, hours, last, seen: Number.isFinite(seen) ? seen : null };
          else if (day < today) this._keepDay(plant, { day, hours, last, seen });
        }
      } catch (error) {
        this._warn("solar history not read", error);
      }
      const { waiting } = plant;
      plant.waiting = null;
      for (const count of waiting) count();
    });
  },

  /**
   * What was saved for a topic, or null. The file from before the topics had their own names none: it goes to the
   * first one that asks. Renaming it lets exactly one of several displays have it.
   */
  async _readPlant(topic) {
    const own = this._solarFile(topic);
    const read = async (file) => {
      try {
        return jsonOf(await readFile(file, "utf8")) ?? {};
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    };
    const isOurs = (file) => file?.topic === undefined || file.topic === topic;
    let saved = await read(own);
    const old = saved ? null : await read(this._boilerStatePath);
    if (old && isOurs(old) && (validSolar(old) || Array.isArray(old.days))) {
      await rename(this._boilerStatePath, own).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      saved = await read(own);
    }
    return isOurs(saved) ? saved : null;
  },

  /** The user chose a past day, or null: today. */
  _showDay(day) {
    if (day === null) this._past = null;
    else {
      this._past = { day, prices: this._pastPrices.get(day) ?? null };
      if (this._past.prices) this._history.report({ day, state: "ready" });
      else void this._fetchPast(this._past);
    }
  },

  /** Once per choice: a failure is reported, and tried again only when the user asks. */
  async _fetchPast(past) {
    const { day } = past;
    const [start, next, end] = [0, 1, 2].map((later) => startOf(day, later).getTime());
    try {
      const body = await this._json(`https://api.awattar.at/v1/marketdata?start=${start}&end=${end}`);
      if (!isAwattarList(body)) throw new Error("no price list in the answer");
      const all = pricesFromAwattar(body);
      const until = (last) => new Map([...all].filter(([hour]) => hour >= hourOf(start) && hour < hourOf(last)));
      const prices = { own: until(next), both: until(end) };
      // The user may have chosen again meanwhile, also this very day: then the later choice has its own answer to come.
      if (this._stop.signal.aborted || this._past !== past) return;
      // The chosen day alone decides; without the next one its hours stay empty.
      if (!prices.own.size) return this._history.report({ day, state: "no_data", message: "awattar.at has no prices for this day" });
      this._pastPrices.set(day, prices);
      if (this._pastPrices.size > PAST_PRICES_KEPT) this._pastPrices.delete(this._pastPrices.keys().next().value);
      past.prices = prices;
      this._history.report({ day, state: "ready" });
    } catch (error) {
      if (this._stop.signal.aborted || this._past !== past) return;
      this._log.warn(`[power_price] no prices for ${day} from awattar.at: ${error?.message ?? error}`);
      this._history.report({ day, state: "failed", message: "awattar.at did not answer." });
    }
  },

  async _fetchUv(uv, now) {
    Object.assign(uv, { busy: true, tried: now });
    try {
      const { uv_lat: lat, uv_lon: lon } = this._cfg;
      const body = await this._json(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&hourly=uv_index&timeformat=unixtime&forecast_days=2`);
      const rows = body?.hourly?.time?.map((at, i) => [hourOf(at * 1000), body.hourly.uv_index?.[i]]) ?? [];
      uv.hours = new Map(rows.filter(([, value]) => Number.isFinite(value)));
      uv.at = Date.now();
      this._warned.delete("no UV index");
    } catch (error) {
      if (!this._stop.signal.aborted) this._warn("no UV index", error);
    } finally {
      uv.busy = false;
    }
  },

  /** The plant in use now, to its file. */
  _save() {
    this._savedAt = Date.now();
    const plant = this._plant;
    this._files = this._files.then(async () => {
      if (!plant.solar) return;
      const body = JSON.stringify({ topic: plant.topic, ...plant.solar, days: [...plant.days.values()] });
      if (body === plant.saved) return;
      const file = this._solarFile(plant.topic);
      const temp = `${file}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
      try {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(temp, body, "utf8");
        await rename(temp, file);
        plant.saved = body;
      } catch (error) {
        this._warn("solar history not written", error);
      }
    });
    return this._files;
  },

  async _setBrightness(device, now, day) {
    const { bri_day: high, bri_night: low } = this._cfg;
    const level = this._elevation === null ? (day ? high : low) : Math.round(low + (high - low) * clamp((this._elevation + 6) / 16, 0, 1));
    if (level === this._brightness.level && now - this._brightness.at < BRIGHTNESS_HEARTBEAT) return;
    await device.setBrightness(level);
    this._brightness = { level, at: now };
  },

  /** The solar row, in the layout of the setting (header). `past`: a past day, which has no kW now and no forecast. */
  async _drawSolarRow(device, { solar, forecast, past, shift, ms }) {
    const images = this._images;
    const production = !past && this._production && ms - this._production.at <= BATTERY_STALE ? this._production : null;
    const view = this._cfg.solar_at_zero && production?.none ? "total_history" : this._cfg.solar_view;
    const split = view === "total_now";
    const power = !past && (view === "now_history" || split);
    picture(device, images["header-solar"], 0, 10);
    // The unit first, then the bars, then the figures: a long bar runs over the unit, never over a number.
    if (!split) {
      picture(device, power ? images.kw : images.kwh, shift ? 52 : 13, 13, 250);
      drawSolar(device, solar?.hours, forecast, shift);
    }
    if (power) {
      const right = split ? 17 : shift ? 50 : 11;
      if (split) picture(device, images.kw, right + 2, 13, 250);
      if (production) await amount(device, production.kw, right, 13, [...POWER, 255]);
      else await device.drawTextRgbaAligned("--", [right, 13], [...POWER, 160], "right");
      if (!split) return;
    }
    if (split) {
      picture(device, images.kwh, 50, 13, 250);
      if (solar) await amount(device, solar.last, 48, 13, [...YIELD, 255]);
      else await device.drawTextRgbaAligned("--", [48, 13], [...YIELD, 160], "right");
      return;
    }
    let right = shift ? 50 : 11;
    if (forecast) {
      const width = await amount(device, forecast.reduce((a, b) => a + b, 0) / 1000, shift ? 50 : 62, 13, [5, 5, 5, 255]);
      if (shift) {
        await device.drawTextRgbaAligned("/", [50 - width - 1, 13], [0, 0, 0, 150], "right");
        right = 50 - width - 5;
      }
    }
    if (solar) await amount(device, solar.last, right, 13, [...YIELD, shift ? 255 : 100]);
  },

  async render(device) {
    const real = new Date();
    const ms = real.getTime();
    const byClock = real.getHours() >= 7 && real.getHours() < 19;
    const sunIsUp = this._elevation === null ? byClock : this._elevation > 0;
    // The room is as bright as it is today, whatever day is shown.
    await this._setBrightness(device, ms, sunIsUp);
    // One day for the whole frame, also when another is chosen while it is drawn.
    const past = this._past;
    const now = past ? sameTimeOn(past.day, real) : real;
    // In the morning nobody knew the next day's prices yet: the chart ends at midnight, as it did then.
    const prices = past ? (past.prices?.[now.getHours() >= 12 ? "both" : "own"] ?? new Map()) : this._prices;
    const day = past ? byClock : sunIsUp;
    const images = this._images;
    const shift = now.getHours() >= 12 ? 24 : 0;
    const wave = (period) => Math.abs((((ms % period) / period) * 2) - 1);

    await device.clear();
    await drawGrid(device);
    picture(device, images["header-price"], 0, 0);

    // Clock with its shadow; the colon breathes. A past day has its date there.
    if (past) await drawDate(device, past.day, real.getFullYear(), 5, 2);
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const colon = 25 + Math.round(85 * wave(8000));
    for (const [text, x, alpha, shade] of past ? [] : [[hh, 5, 110, 175], [":", 12, colon, colon], [mm, 15, 110, 175]]) {
      await device.drawTextRgbaAligned(text, [x, 3], [0, 0, 0, shade], "left");
      await device.drawTextRgbaAligned(text, [x, 2], [255, 255, 255, alpha], "left");
    }

    const { beside_clock: beside, battery_topic: batteryTopic, solar_topic: solarTopic, uv_index: showUv } = this._cfg;
    const today = dayOf(now);
    // A past day has its date in place of the clock, and none of these.
    if (!past && beside === "page") await drawPage(device, today);
    else if (!past && beside === "date") {
      // In the middle between the clock and the widest price (45 on; "-9,5" is wider and stands closer).
      const [, month, date] = today.split("-").map(Number);
      await drawDate(device, today, now.getFullYear(), 25 + Math.floor((19 - (4 * `${date}${month}`.length + 3)) / 2), 2, DATE);
    } else if (!past && beside === "battery" && batteryTopic.trim()) drawBattery(device, images, this._battery && ms - this._battery.at <= BATTERY_STALE ? this._battery : null, 10 + Math.floor(245 * wave(10_500)));

    const price = prices.get(hourOf(now.getTime()));
    picture(device, images.cent, 56, 2, 250);
    if (price === undefined) await device.drawTextRgbaAligned("--", [56, 2], [255, 255, 255, 130], "right");
    else await amount(device, price, 56, 2, [255, 255, 255, 255]);

    const { solar: counted, days } = this._plant;
    // A day that ended a moment ago is still the one being counted, until the next one's first value.
    const solar = counted?.day === today ? (!past || this._isWhole(counted) ? counted : null) : ((past && days.get(today)) ?? null);
    const forecast = !past && this._forecast?.day === today ? this._forecast.hours : null;
    if (solarTopic.trim() && (!past || solar)) await this._drawSolarRow(device, { solar, forecast, past, shift, ms });

    const shown = shownHours(prices, now);
    const peak = shown.some((hour) => !hour.past && hour.ct >= PEAK_CT);
    if (!peak) picture(device, images.sun, 32 - shift, 19, day ? 225 : 128);
    if (!peak) picture(device, this._moons[Math.round(((moonPhase(now.getTime()) + 0.5) % 1) * 25)], 58 - shift, 21, day ? 225 : 255);
    if (showUv && !past && !peak) {
      const uv = [this._uv.hours.get(hourOf(ms)), this._uv.hours.get(hourOf(ms) + 1)].map((v) => (v === undefined ? null : Math.round(v)));
      const text = uv[0] === null ? "-" : uv[1] === null || uv[1] === uv[0] ? String(uv[0]) : `${uv[0]}${uv[1] > uv[0] ? "↑" : "↓"}${uv[1]}`;
      await device.drawTextRgbaAligned(text, [43 - shift, 21], [148, 0, 211, day ? 200 : 128], "left");
    }

    drawPrices(device, shown, ms % 1000 < 500);
    await drawExtremes(device, shown);
    for (const [text, x, y, alpha] of [["0", 8, 51, 250], ["10", 8, 41, 220], ["20", 8, 31, 190], peak ? ["80", 8, 21, 160] : ["+", 4, 21, 160]])
      await device.drawTextRgbaAligned(text, [x, y], [155, 155, 155, alpha], "right");

    await device.push();
    return 500;
  },
};
