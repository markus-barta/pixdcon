/**
 * power_price — Pixoo64: what electricity costs, hour by hour (PIXD-203)
 *
 * Markus's POWER_PRICE_RENDERER from Node-RED (hsb1, flow "Pixoo [wz]", 2025-06-05): layout, sizes, colours and
 * pictures are its own.
 *
 *   y 0-9:   clock | house battery | price now in ct/kWh, whole from 10 ct on, one decimal below
 *   y 10-19: solar yield per hour, 1 px per kWh: got (yellow, from the top), forecast (dark, from the bottom); kWh today
 *   y 19-28: sun with the UV index of this hour and the next, moon in its phase
 *   y 21-57: price per hour, one bar of 1 px in 2, from midnight; from 12:00 on, from noon
 *            scale 1 px per ct up to 20 ct, then one blinking red pixel per further 10 ct
 *            this hour white, with a mark below; the 3 cheapest shown green; hours gone by dimmed
 *            0 ct: a green point on the line; below 0: one green point under it per 10 ct
 *
 * After 12:00 the solar bars start at noon as well, and sun, moon and yield move 24 px to the left.
 *
 * Data sources:
 *   <price_topic>          Home Assistant EPEX Spot: [{start_time, price_per_kwh}] in EUR, yesterday to tomorrow
 *   https://api.awattar.at/v1/marketdata   the same market price, only while the topic has none for this hour
 *   <solar_topic>          today's yield in kWh, counting up; the hours are its steps, kept in .state/
 *   <solar_forecast_topic> 24 values in Wh, one per hour of today (none by default: nothing publishes it yet)
 *   <battery_topic>        {USOC, BatteryCharging, BatteryDischarging}
 *   https://air-quality-api.open-meteo.com/v1/air-quality   UV index per hour, as in home.js
 *   homeassistant/sun/sun/elevation   brightness, and day or night for sun and moon
 *
 * The settings switch the battery and the UV index off; an empty topic switches its part off as well, so the scene also works where there is no solar plant and no battery.
 */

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
const BATTERY_STALE = 5 * MINUTE;
const WEB_RETRY = 5 * MINUTE;
const WEB_REFRESH = 30 * MINUTE;
const UV_REFRESH = 30 * MINUTE;
const WEB_TIMEOUT = 8000;
const SAVE_EVERY = 5 * MINUTE;
const BRIGHTNESS_HEARTBEAT = 5 * MINUTE;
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

/**
 * Today's yield per hour from a counter that starts at 0 every day: each step belongs to the hour it was seen in.
 * What was counted before the first value is in the total only, as its hours are not known.
 */
export function countSolar(state, kwh, now) {
  const day = dayOf(now);
  const same = state?.day === day;
  const hours = same ? [...state.hours] : Array(24).fill(0);
  // The counter may start again a moment after midnight, so yesterday's last value still counts as the one before.
  const last = state?.last ?? null;
  if (last !== null) hours[now.getHours()] += kwh >= last ? kwh - last : kwh;
  return { day, hours, last: kwh };
}

function validSolar(state) {
  return typeof state?.day === "string" && Array.isArray(state.hours) && state.hours.length === 24 &&
    state.hours.every((v) => Number.isFinite(v) && v >= 0) && Number.isFinite(state.last);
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

/** `height` rows from the line up, the topmost at `topAlpha`. */
function drawBar(d, x, height, topAlpha, { low, high }) {
  for (let row = 0; row < height; row++) {
    const top = row === height - 1;
    const f = height > 1 ? row / (height - 1) : 1;
    const [r, g, b] = low.map((v, i) => Math.round(v + (high[i] - v) * f));
    d._blendPixel(x, ZERO_Y - 1 - row, r, g, b, top ? topAlpha : high[3]);
  }
}

function drawPrices(d, shown, blinkOn) {
  for (const { slot, ct, past, now, cheap } of shown) {
    const x = CHART_X + 2 * slot;
    d._blendPixel(x, ZERO_Y, 0, 0, 0, past ? 70 : 90);
    if (Math.abs(ct) < 0.005) d._blendPixel(x, ZERO_Y, ...FREE, past ? 102 : 255);
    else if (ct < 0)
      for (let i = 0; i < Math.ceil(Math.min(-ct, 50) / 10); i++) d._blendPixel(x, ZERO_Y + 1 + 2 * i, ...FREE, past ? 102 : 255);
    else {
      const colors = now ? BAR.now : cheap ? (past ? BAR.cheapPast : BAR.cheap) : past ? BAR.past : BAR.future;
      const height = Math.min(ct, FULL_BAR_CT);
      const part = height - Math.floor(height);
      drawBar(d, x, Math.ceil(height), part > 0 ? Math.round(part * colors.high[3]) : colors.high[3], colors);
      for (let i = 0; i < Math.floor((Math.min(ct, 100) - FULL_BAR_CT) / 10); i++) d._blendPixel(x, ZERO_Y - 1 - FULL_BAR_CT - i, 255, 0, 0, blinkOn ? 255 : 125);
    }
    if (now) {
      d._blendPixel(x, ZERO_Y + 3, 255, 255, 255, 220);
      for (const dx of [-1, 0, 1]) d._blendPixel(x + dx, ZERO_Y + 4, 255, 255, 255, 220);
    }
  }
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

/** One bar of 1 px in 2 per hour, 1 px per kWh. */
function drawSolar(d, hours, forecast, shift) {
  for (let hour = 0; hour < 24; hour++) {
    const due = Math.round(clamp((forecast?.[hour] ?? 0) / 1000, 0, 10));
    for (let row = 0; row < due; row++) d._blendPixel(14 - shift + 2 * hour, 19 - row, 5, 5, 0, 245);
    const got = clamp(hours?.[hour] ?? 0, 0, 10);
    for (let row = 0; row < Math.ceil(got); row++) d._blendPixel(12 - shift + 2 * hour, 10 + row, 255, 255, 0, got - row >= 1 ? 255 : 25 + Math.round(230 * (got - row)));
  }
}

// --- the scene ---------------------------------------------------------------

export default {
  name: "power_price",
  pretty_name: "Electricity Price",
  description: "Electricity price per hour with the cheapest hours, solar yield, house battery, UV index and moon.",
  deviceType: "pixoo",

  settingsSchema: {
    show_battery: { type: "boolean", label: "House battery, with its charging sign", group: "Show", default: true },
    uv_index: { type: "boolean", label: "UV index (from open-meteo.com)", group: "Show", default: true },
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
    battery_topic: { type: "string", label: "House battery topic (Sonnen status); empty: no battery", group: "Sources", default: "home/ke/sonnenbattery/status" },
    uv_lat: { type: "float", label: "UV Latitude", group: "Sources", default: 47.1, min: -90, max: 90, step: 0.1 },
    uv_lon: { type: "float", label: "UV Longitude", group: "Sources", default: 15.47, min: -180, max: 180, step: 0.01 },
  },

  async init(context) {
    this._context = context;
    this._log = context.logger;
    this._images = Object.fromEntries(
      await Promise.all(
        ["header-price", "header-solar", "battery", "cent", "kwh", "sun", "charging", "discharging"].map(async (name) => [name, await loadPixooImage(resolve(ASSETS, `${name}.png`))]),
      ),
    );
    this._moons = await Promise.all(Array.from({ length: 26 }, (_, i) => loadPixooImage(resolve(ASSETS, "moon", `Moon_${String(i).padStart(2, "0")}.png`))));

    // pixdcon knows a scene's history file by this field name and points it elsewhere for a display it only shadows.
    this._boilerStatePath ??= resolve(HERE, ".state", "power_price-solar.json");
    this._solar = null;
    this._savedAt = Date.now();
    this._warned = new Set();
    try {
      const saved = jsonOf(await readFile(this._boilerStatePath, "utf8"));
      if (validSolar(saved) && saved.day === dayOf(new Date())) this._solar = saved;
    } catch (error) {
      if (error.code !== "ENOENT") this._warn("solar history not read", error);
    }

    this._stop = new AbortController();
    this._web = { at: 0, tried: 0, busy: false };
    this._uv = { at: 0, tried: 0, busy: false, hours: new Map() };
    this._elevation = null;
    this._brightness = { level: null, at: 0 };
    // subscribe() calls back a moment later; the start needs the values now.
    this._configure(context.settings.all());
    this._unsubscribe = context.settings.subscribe((values) => this._configure(values));
    this._startedAt = Date.now();
    this._timer = setInterval(() => this._poll(), 10_000);
    this._poll();
    this._log.info("[power_price] Scene initialized");
  },

  async destroy(context) {
    this._stop?.abort();
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._unsubscribe?.();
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
    if (before && before.solar_topic !== cfg.solar_topic) this._solar = null;
    this._forecast = null;
    this._battery = null;
    const on = (topic, take) => {
      if (topic.trim()) mqtt.subscribe(topic.trim(), (message) => (turn === this._turn ? take(message) : undefined));
    };
    on(cfg.price_topic, (message) => {
      const prices = pricesFromTopic(message);
      // A list without this hour does not replace one from the web that has it.
      if (prices.size && (prices.has(hourOf(Date.now())) || !this._web.at)) {
        this._prices = prices;
        this._web.at = 0;
      }
    });
    on(cfg.solar_topic, (message) => {
      const kwh = numberOf(message);
      if (kwh !== null && kwh >= 0) this._solar = countSolar(this._solar, kwh, new Date());
    });
    on(cfg.solar_forecast_topic, (message) => {
      const hours = jsonOf(message);
      this._forecast = Array.isArray(hours) && hours.length === 24 ? { day: dayOf(new Date()), hours: hours.map((v) => (Number.isFinite(v) && v > 0 ? v : 0)) } : null;
    });
    on(cfg.battery_topic, (message) => {
      const status = jsonOf(message);
      if (Number.isFinite(status?.USOC)) this._battery = { percent: status.USOC, charging: status.BatteryCharging === true, discharging: status.BatteryDischarging === true, at: Date.now() };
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
    if (!web.busy && now - web.tried >= WEB_RETRY && (missing || (web.at && now - web.at >= WEB_REFRESH))) void this._fetchPrices(web, now);
    if (cfg.uv_index && !uv.busy && now - uv.tried >= WEB_RETRY && now - uv.at >= UV_REFRESH) void this._fetchUv(uv, now);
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

  async _save() {
    this._savedAt = Date.now();
    const body = JSON.stringify(this._solar);
    if (!this._solar || body === this._savedBody) return;
    const temp = `${this._boilerStatePath}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await mkdir(dirname(this._boilerStatePath), { recursive: true });
      await writeFile(temp, body, "utf8");
      await rename(temp, this._boilerStatePath);
      this._savedBody = body;
    } catch (error) {
      this._warn("solar history not written", error);
    }
  },

  async _setBrightness(device, now, day) {
    const { bri_day: high, bri_night: low } = this._cfg;
    const level = this._elevation === null ? (day ? high : low) : Math.round(low + (high - low) * clamp((this._elevation + 6) / 16, 0, 1));
    if (level === this._brightness.level && now - this._brightness.at < BRIGHTNESS_HEARTBEAT) return;
    await device.setBrightness(level);
    this._brightness = { level, at: now };
  },

  async render(device) {
    const now = new Date();
    const ms = now.getTime();
    const day = this._elevation === null ? now.getHours() >= 7 && now.getHours() < 19 : this._elevation > 0;
    await this._setBrightness(device, ms, day);
    const images = this._images;
    const shift = now.getHours() >= 12 ? 24 : 0;
    const wave = (period) => Math.abs((((ms % period) / period) * 2) - 1);

    await device.clear();
    await drawGrid(device);
    picture(device, images["header-price"], 0, 0);

    // Clock with its shadow; the colon breathes.
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const colon = 25 + Math.round(85 * wave(8000));
    for (const [text, x, alpha, shade] of [[hh, 5, 110, 175], [":", 12, colon, colon], [mm, 15, 110, 175]]) {
      await device.drawTextRgbaAligned(text, [x, 3], [0, 0, 0, shade], "left");
      await device.drawTextRgbaAligned(text, [x, 2], [255, 255, 255, alpha], "left");
    }

    const { show_battery: showBattery, battery_topic: batteryTopic, solar_topic: solarTopic, uv_index: showUv } = this._cfg;
    if (showBattery && batteryTopic.trim()) drawBattery(device, images, this._battery && ms - this._battery.at <= BATTERY_STALE ? this._battery : null, 10 + Math.floor(245 * wave(10_500)));

    const price = this._prices.get(hourOf(ms));
    picture(device, images.cent, 56, 2, 250);
    if (price === undefined) await device.drawTextRgbaAligned("--", [56, 2], [255, 255, 255, 130], "right");
    else await amount(device, price, 56, 2, [255, 255, 255, 255]);

    if (solarTopic.trim()) {
      const today = dayOf(now);
      const solar = this._solar?.day === today ? this._solar : null;
      const forecast = this._forecast?.day === today ? this._forecast.hours : null;
      picture(device, images["header-solar"], 0, 10);
      picture(device, images.kwh, shift ? 52 : 13, 13, 250);
      drawSolar(device, solar?.hours, forecast, shift);
      let right = shift ? 50 : 11;
      if (forecast) {
        const width = await amount(device, forecast.reduce((a, b) => a + b, 0) / 1000, shift ? 50 : 62, 13, [5, 5, 5, 255]);
        if (shift) {
          await device.drawTextRgbaAligned("/", [50 - width - 1, 13], [0, 0, 0, 150], "right");
          right = 50 - width - 5;
        }
      }
      if (solar) await amount(device, solar.last, right, 13, shift ? [255, 255, 0, 255] : [255, 255, 0, 100]);
    }

    picture(device, images.sun, 32 - shift, 19, day ? 225 : 128);
    picture(device, this._moons[Math.round(((moonPhase(ms) + 0.5) % 1) * 25)], 58 - shift, 21, day ? 225 : 255);
    if (showUv) {
      const uv = [this._uv.hours.get(hourOf(ms)), this._uv.hours.get(hourOf(ms) + 1)].map((v) => (v === undefined ? null : Math.round(v)));
      const text = uv[0] === null ? "-" : uv[1] === null || uv[1] === uv[0] ? String(uv[0]) : `${uv[0]}${uv[1] > uv[0] ? "↑" : "↓"}${uv[1]}`;
      await device.drawTextRgbaAligned(text, [43 - shift, 21], [148, 0, 211, day ? 200 : 128], "left");
    }

    drawPrices(device, shownHours(this._prices, now), ms % 1000 < 500);
    for (const [text, x, y, alpha] of [["0", 8, 51, 250], ["10", 8, 41, 220], ["20", 8, 31, 190], ["+", 4, 21, 160]])
      await device.drawTextRgbaAligned(text, [x, y], [155, 155, 155, alpha], "right");

    await device.push();
    return 500;
  },
};
