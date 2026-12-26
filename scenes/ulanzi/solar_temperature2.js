/**
 * Temperature and solar yield, second version, for an AWTRIX 32x8 display (PIXD-231).
 *
 * solar_temperature (PIXD-228) is the clock of Markus's parents as it always
 * was. This one shows the same values with icons, bars, a curve of the day and
 * transitions, and nearly everything is a setting.
 *
 * Pages, in this order; each has its seconds, 0 leaves it out:
 *   outside, inside, water   temperatures; the tube fills, an arrow says where it went in the last hour
 *   power                    solar power now; the bar is its share of the plant's peak
 *   today                    yield today; the bar runs to the day's goal; gold on the best day so far
 *   curve                    the day's power from sunrise to sunset, 32 columns
 *   forecast                 the yield expected for today, after sunset for tomorrow; whole kWh, only when there is a forecast
 *   total, money, clock      total yield, what today's yield is worth, the time
 *
 * Sources over MQTT, as in the first version, and the same rule: a value that
 * is not current is "--" in grey, never an old number (see solar_temperature.js).
 *
 * Goal and forecast come from Home Assistant (plan_topic, {"goal_kwh", "forecast_today_kwh", "forecast_tomorrow_kwh"};
 * the parents' goal is the best day of the last 30), the goal else from the setting. A blue pixel on the bar of the day
 * is the forecast. Euros: the yield of each hour at aWATTar's market price of that hour (one request a day,
 * api.awattar.at; without VAT and fees), or at a fixed price.
 *
 * Picture: the scene paints 32x8 pixels itself and sends them as one bitmap
 * (AWTRIX "db"; 45 ms on the real display). Transitions need the device's
 * minFrameMs at 80 or so; at the default of 500 the pages change at once.
 *
 * History: today's power in steps of five minutes and the best day are kept in
 * .state/ beside config.json, so that a restart does not lose the curve.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const WIDTH = 32;
const HEIGHT = 8;
const MINUTE = 60_000;
const SILENT = 5 * MINUTE;
const FROZEN = 20 * MINUTE;
const FROZEN_FROM_W = 100;
const SAVE_EVERY = 10 * MINUTE;
const STEP = 5; // minutes per kept power value
const STEPS = (24 * 60) / STEP;
const RECORD_AFTER_DAYS = 7;
const PRICES_EVERY = 30 * MINUTE; // at most, until the day's prices are there
const FRAME = 40; // wanted pause between the frames of a transition, on top of the display's own time
const JERKY = 250; // frames further apart than this are no motion: change at once

// --- colours: 0xRRGGBB ----------------------------------------------------------------------------
const GREY = 0x808080;
const GOLD = 0xffd21a;
const NIGHT = 0x8090c0;
const FORECAST = 0x40a0ff;
const hex = (text, fallback) => (/^#[0-9a-f]{6}$/i.test(String(text)) ? parseInt(String(text).slice(1), 16) : fallback);
const mix = (a, b, share) => {
  const part = (shift) => Math.round(((a >> shift) & 255) + (((b >> shift) & 255) - ((a >> shift) & 255)) * share) << shift;
  return part(16) | part(8) | part(0);
};
const dim = (color, share) => mix(0, color, share);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
/** The colour at a value between rising stops [value, colour]. */
function onScale(stops, value) {
  const next = stops.findIndex(([at]) => value < at);
  if (next === 0) return stops[0][1];
  if (next < 0) return stops[stops.length - 1][1];
  const [[from, a], [to, b]] = [stops[next - 1], stops[next]];
  return mix(a, b, (value - from) / (to - from));
}
const WARMTH = [[-10, 0x4a5cff], [0, 0x1e90ff], [10, 0x20d0c0], [18, 0x40e060], [25, 0xffc020], [32, 0xff5020]];
const WATER = [[20, 0x1e90ff], [38, 0xffc020], [50, 0xff5020]];
const SUNLIGHT = [[0, 0x8a3a00], [0.5, 0xffa000], [1, 0xffee90]];

// --- letters: AWTRIX's own 3x5 forms, the comma one pixel wide -------------------------------------
const GLYPHS = Object.fromEntries(
  Object.entries({
    0: "111/101/101/101/111", 1: "010/110/010/010/111", 2: "111/001/111/100/111", 3: "111/001/111/001/111", 4: "101/101/111/001/001",
    5: "111/100/111/001/111", 6: "111/100/111/101/111", 7: "111/001/010/010/010", 8: "111/101/111/101/111", 9: "111/101/111/001/111",
    "-": "000/000/111/000/000", ".": "0/0/0/0/1", ",": "0/0/0/0/1/1", ":": "0/1/0/1/0", " ": "0/0/0/0/0",
    "°": "11/11/00/00/00", C: "010/101/100/101/010", W: "10001/10001/10001/10101/01010", M: "10001/11011/10101/10001/10001",
    k: "100/101/110/110/101", h: "100/110/101/101/101", "€": "0111/1000/1110/1000/0111",
  }).map(([key, rows]) => [key, rows.split("/")]),
);
const widthOf = (text) => (text ? Array.from(text).reduce((sum, char) => sum + GLYPHS[char][0].length + 1, -1) : 0);

// --- icons, rows 0 to 6; the letters are looked up in the page's colours ----------------------------
const THERMOMETER = [".www.", ".w3w.", ".w2w.", ".w1w.", "wcccw", "wcccw", ".www."];
const HOUSE = ["...r...", "..rrr..", ".rrrrr.", "rrrrrrr", ".w.c.w.", ".w.c.w.", ".wwwww."];
const DROP = ["..c..", "..c..", ".ccc.", ".ccc.", "cwccc", "cwccc", ".ccc."];
const SUN = ["...a...", ".b...b.", "..sss..", "a.sss.a", "..sss..", ".b...b.", "...a..."];
const MOON = ["..mm...", ".mm....", "mm.....", "mm.....", "mmm..m.", ".mmmmm.", "..mmm.."];
const AHEAD = ["....", "s...", ".s..", "..s.", ".s..", "s...", "...."];
const SUM = ["sssss", "s....", ".s...", "..s..", ".s...", "s....", "sssss"];
const COIN = ["..sss..", ".swwss.", "swsssss", "swsssss", "sssssbs", ".ssbbs.", "..sss.."];

const canvas = () => new Array(WIDTH * HEIGHT).fill(0);
const put = (px, x, y, color) => {
  if (x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT) px[y * WIDTH + x] = color;
};
function write(px, x, y, text, color) {
  for (const char of text) {
    GLYPHS[char].forEach((row, dy) => Array.from(row).forEach((bit, dx) => bit === "1" && put(px, x + dx, y + dy, color)));
    x += GLYPHS[char][0].length + 1;
  }
}
const stamp = (px, x, y, icon, colors) => icon.forEach((row, dy) => Array.from(row).forEach((key, dx) => colors[key] !== undefined && put(px, x + dx, y + dy, colors[key])));

const number = (value) => (value === null || value === undefined || value === "" || typeof value === "boolean" || !Number.isFinite(Number(value)) ? null : Number(value));
function objectOf(message) {
  try {
    const value = JSON.parse(String(message));
    return value !== null && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}
const dayOf = (now) => {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};
const stepOf = (now) => Math.floor((new Date(now).getHours() * 60 + new Date(now).getMinutes()) / STEP);

/** Sunrise and sunset of the day in eastern Austria, to a few minutes: the ends of the curve. */
export function daylight(now) {
  const date = new Date(now);
  const utcDay = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const n = Math.round((utcDay - Date.UTC(date.getFullYear(), 0, 1)) / 86_400_000) + 1;
  const [latitude, longitude] = [47, 15.5];
  const rad = Math.PI / 180;
  const tilt = -23.44 * rad * Math.cos((2 * Math.PI * (n + 10)) / 365);
  const b = (2 * Math.PI * (n - 81)) / 364;
  const noon = 12 - longitude / 15 - (9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b)) / 60;
  const half = Math.acos((Math.sin(-0.83 * rad) - Math.sin(latitude * rad) * Math.sin(tilt)) / (Math.cos(latitude * rad) * Math.cos(tilt))) / rad / 15;
  return { rise: utcDay + (noon - half) * 60 * MINUTE, set: utcDay + (noon + half) * 60 * MINUTE };
}

const seconds = (label, value) => ({ type: "int", label: `${label}: seconds (0 leaves it out)`, group: "Pages", default: value, min: 0, max: 120, step: 1 });
const color = (label, value) => ({ type: "color", label, group: "Colours", default: value });
const options = (pairs) => Object.entries(pairs).map(([value, label]) => ({ value, label }));

export default {
  name: "solar_temperature2",
  pretty_name: "Temperature & Solar 2",
  deviceType: "ulanzi",
  description: "Temperatures, solar power, the day's curve and yields, with icons, bars and transitions. Nearly everything is a setting.",

  settingsSchema: {
    outside_s: seconds("Outside temperature", 7),
    inside_s: seconds("Inside temperature", 0),
    water_s: seconds("Hot water", 0),
    power_s: seconds("Solar power now", 8),
    today_s: seconds("Solar yield today", 7),
    curve_s: seconds("Curve of the day", 7),
    forecast_s: seconds("Forecast, when Home Assistant has one", 5),
    total_s: seconds("Total solar yield", 6),
    money_s: seconds("Today's yield in euros", 0),
    clock_s: seconds("Time", 0),
    rest_at_zero: { type: "boolean", label: "Leave out solar power while the sun gives nothing", group: "Pages", default: true },

    align: { type: "enum", label: "Alignment", group: "Look", default: "center", options: options({ center: "Centred", spread: "Value left, unit right", left: "Left", right: "Right" }) },
    icons: { type: "enum", label: "Icons", group: "Look", default: "auto", options: options({ auto: "Where there is room beside the unit", always: "Always, rather without the unit", never: "None" }) },
    units: { type: "boolean", label: "Units (°C, W, kWh)", group: "Look", default: true },
    bars: { type: "boolean", label: "Bar at the bottom for power and yield", group: "Look", default: true },
    trend: { type: "boolean", label: "Arrow when the temperature rises or falls", group: "Look", default: true },
    record: { type: "boolean", label: "Gold on the best day so far (after a week)", group: "Look", default: true },
    decimal_sign: { type: "enum", label: "Decimal sign", group: "Look", default: "comma", options: options({ comma: "Comma: 11,2", point: "Point: 11.2" }) },
    temperature_tenths: { type: "boolean", label: "Temperatures with one decimal", group: "Look", default: true },
    power_unit: { type: "enum", label: "Solar power in", group: "Look", default: "w", options: options({ w: "W: 1840", kw: "kW: 1,8", auto: "W, from 1000 on kW" }) },

    transition: { type: "enum", label: "From page to page", group: "Motion", default: "up", options: options({ up: "Roll up", left: "Push left", fade: "Fade", none: "Change at once" }) },
    transition_ms: { type: "int", label: "Length of that (ms)", group: "Motion", default: 600, min: 200, max: 2000, step: 100 },
    motion: { type: "boolean", label: "The sun twinkles, the colon blinks", group: "Motion", default: true },

    temperature_colors: { type: "enum", label: "Temperatures", group: "Colours", default: "scale", options: options({ scale: "By temperature, blue to red", one: "One colour" }) },
    solar_colors: { type: "enum", label: "Solar power and yield", group: "Colours", default: "smooth", options: options({ smooth: "Red over yellow to green", limits: "Red, above the limit green", one: "One colour (the good one)" }) },
    color_temperature: color("Temperature, when one colour", "#1E90FF"),
    color_good: color("Solar: good", "#00FF00"),
    color_low: color("Solar: little", "#FF0000"),
    color_total: color("Total yield and euros", "#FFDB15"),
    color_clock: color("Time", "#FFFFFF"),
    color_unit: color("Units", "#FFFFD5"),

    good_power_w: { type: "int", label: "Solar power is good from (W)", group: "Scale", default: 1500, min: 1, max: 30000, step: 100 },
    good_today_kwh: { type: "int", label: "The day is good from (kWh)", group: "Scale", default: 5, min: 1, max: 200, step: 1 },
    peak_w: { type: "int", label: "The plant's peak (W), a full bar", group: "Scale", default: 5500, min: 100, max: 30000, step: 100 },
    goal_kwh: { type: "int", label: "Goal for a day (kWh), a full bar, when Home Assistant gives none", group: "Scale", default: 20, min: 1, max: 200, step: 1 },
    price_source: { type: "enum", label: "Worth of a kWh", group: "Scale", default: "awattar", options: options({ awattar: "aWATTar's market price, hour by hour", fixed: "Fixed price" }) },
    cent_per_kwh: { type: "float", label: "Fixed price of a kWh (ct)", group: "Scale", default: 10, min: 0, max: 100, step: 0.1 },

    temperature_topic: { type: "string", label: "Temperature topic (JSON)", group: "Sources", default: "esp32-3/ds18b20/temperature" },
    outside_field: { type: "string", label: "Name of the outside temperature in it", group: "Sources", default: "1" },
    inside_field: { type: "string", label: "Name of the inside temperature in it", group: "Sources", default: "4" },
    water_field: { type: "string", label: "Name of the hot water in it", group: "Sources", default: "6" },
    solar_topic: { type: "string", label: "Solar topic (power_w, today_kwh, total_kwh)", group: "Sources", default: "home/hsb8/solar/status" },
    plan_topic: { type: "string", label: "Goal and forecast topic (goal_kwh, forecast_today_kwh, forecast_tomorrow_kwh)", group: "Sources", default: "home/hsb8/solar/plan" },
  },

  async init(context) {
    this._context = context;
    // pixdcon knows a scene's history file by this field name and points it elsewhere for a display it only shadows.
    this._boilerStatePath ??= resolve(process.env.PIXDCON_CONFIG_PATH ? dirname(process.env.PIXDCON_CONFIG_PATH) : HERE, ".state", "solar_temperature2.json");
    this._files = Promise.resolve();
    this._savedAt = Date.now();
    this._stop = new AbortController();
    this._prices = { day: null, tried: -Infinity, busy: false, hours: new Map() }; // hour's start → ct/kWh
    this._cfg = null;
    this._page = null; // {key, since}: the page on the display
    this._from = null; // the picture it came from
    this._last = null; // the last picture without a transition in it
    this._configure(context.settings.all());
    this._unsubscribe = context.settings.subscribe((values) => this._configure(values));
    await this._files;
  },

  async destroy(context) {
    this._stop?.abort();
    this._unsubscribe?.();
    context.mqtt.unsubscribeAll();
    await this._save();
  },

  _configure(values) {
    const before = this._cfg;
    const cfg = Object.fromEntries(Object.entries(this.settingsSchema).map(([key, field]) => [key, values[key] ?? field.default]));
    for (const key of ["temperature_topic", "outside_field", "inside_field", "water_field", "solar_topic", "plan_topic"]) cfg[key] = String(cfg[key]).trim();
    this._cfg = cfg;
    if (before?.temperature_topic !== cfg.temperature_topic) {
      this._temperature = null;
      this._past = new Map(); // field → [{at, value}] of the last 70 minutes, for the arrow
      this._listen(cfg.temperature_topic, "temperature_topic", (message, at) => this._takeTemperature(message, at));
    }
    if (before?.solar_topic !== cfg.solar_topic) {
      if (before) void this._save();
      this._solar = null;
      this._history = { day: null, steps: [], today: 0, best: 0, days: 0 };
      void this._load(cfg.solar_topic);
      this._listen(cfg.solar_topic, "solar_topic", (message, at) => this._takeSolar(message, at));
    }
    if (before?.plan_topic !== cfg.plan_topic) {
      this._plan = null;
      // It holds for hours, so a retained one is good; it carries no time of its own, hence the day it came.
      this._listen(cfg.plan_topic, "plan_topic", (message, at) => (this._plan = { message, day: dayOf(at) }), true);
    }
  },

  _listen(topic, key, take, retained = false) {
    if (!topic) return;
    this._context.mqtt.subscribe(topic, (payload, _topic, packet) => {
      if ((packet?.retain === true && !retained) || this._cfg[key] !== topic) return;
      const message = objectOf(payload);
      if (message) take(message, Date.now());
    });
  },

  _takeTemperature(message, at) {
    this._temperature = { message, at };
    for (const field of new Set([this._cfg.outside_field, this._cfg.inside_field, this._cfg.water_field])) {
      const value = Object.hasOwn(message, field) ? number(message[field]) : null;
      if (value === null) continue;
      const list = (this._past.get(field) ?? []).filter((one) => at - one.at <= 70 * MINUTE && one.at <= at);
      if (!list.length || at - list[list.length - 1].at >= 5 * MINUTE) list.push({ at, value });
      this._past.set(field, list);
    }
  },

  _takeSolar(message, at) {
    const [power, today, total] = [message.power_w, message.today_kwh, message.total_kwh].map(number);
    const last = this._solar;
    const same = last && last.power === power && last.today === today;
    this._solar = { power, today, total, at, movedAt: same ? last.movedAt : at };
    if (this._solarNow(at)) this._keep(power, today, at);
  },

  // --- history --------------------------------------------------------------------------------------
  _keep(power, today, at) {
    const day = dayOf(at);
    const kept = this._history;
    if (kept.day !== day) {
      if (kept.day !== null && kept.today > 0) {
        kept.best = Math.max(kept.best, kept.today);
        kept.days += 1;
      }
      Object.assign(kept, { day, steps: [], today: 0 });
    }
    // The inverter clears the day's yield some time in the night, so the first message of a day can still carry yesterday's.
    if (today !== null) kept.today = today;
    if (power !== null) {
      const step = stepOf(at);
      const [sum, count] = kept.steps[step] ?? [0, 0];
      kept.steps[step] = [sum + Math.max(0, power), count + 1];
    }
    if (at - this._savedAt >= SAVE_EVERY || at < this._savedAt) void this._save();
  },

  _file(topic) {
    return this._boilerStatePath.replace(/(\.json)?$/, `-${createHash("sha256").update(topic).digest("hex").slice(0, 12)}.json`);
  },

  _load(topic) {
    const into = this._history;
    this._files = this._files.then(async () => {
      if (!topic) return;
      const saved = objectOf(await readFile(this._file(topic), "utf8").catch(() => null));
      if (!saved || into !== this._history) return;
      into.best = Math.max(0, number(saved.best) ?? 0);
      into.days = Math.max(0, number(saved.days) ?? 0);
      // Messages that came while the file was read are newer than it.
      if (into.day !== null && into.day !== saved.day) {
        if (number(saved.today) > 0) Object.assign(into, { best: Math.max(into.best, saved.today), days: into.days + 1 });
        return;
      }
      const steps = Array.isArray(saved.steps) ? saved.steps.slice(0, STEPS).map((one) => (number(one) === null ? undefined : [Math.max(0, one), 1])) : [];
      into.steps.forEach((one, i) => (steps[i] = one));
      Object.assign(into, { day: typeof saved.day === "string" ? saved.day : into.day, steps, today: into.today || (number(saved.today) ?? 0) });
    });
    return this._files;
  },

  _save() {
    this._savedAt = Date.now();
    const kept = this._history;
    const topic = this._cfg?.solar_topic;
    if (!topic || kept.day === null) return this._files;
    const file = this._file(topic);
    this._files = this._files.then(async () => {
      const steps = Array.from({ length: STEPS }, (_, i) => (kept.steps[i] ? Math.round(kept.steps[i][0] / kept.steps[i][1]) : null));
      const temp = `${file}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
      try {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(temp, JSON.stringify({ topic, day: kept.day, today: kept.today, best: kept.best, days: kept.days, steps }), "utf8");
        await rename(temp, file);
      } catch (error) {
        if (!this._warned) this._context.logger?.warn?.(`[solar_temperature2] the day's curve is not kept over a restart: ${error?.message ?? error}`);
        this._warned = true;
      }
    });
    return this._files;
  },

  // --- values as they may be shown ------------------------------------------------------------------
  _solarNow(now) {
    const solar = this._solar;
    if (!solar || now - solar.at > SILENT || (solar.power >= FROZEN_FROM_W && now - solar.movedAt > FROZEN)) return null;
    return solar;
  },
  _degrees(field, now) {
    const { message, at } = this._temperature ?? { message: {}, at: -Infinity };
    return now - at > SILENT || !Object.hasOwn(message, field) ? null : number(message[field]);
  },
  /** 1 rising, -1 falling, 0 neither or not known yet: half a degree against 45 to 70 minutes ago. */
  _direction(field, value, now) {
    const old = (this._past.get(field) ?? []).find((one) => now - one.at >= 45 * MINUTE && now - one.at <= 70 * MINUTE);
    return old && value !== null && Math.abs(value - old.value) >= 0.5 ? Math.sign(value - old.value) : 0;
  },
  _text(value, digits) {
    const text = value.toFixed(digits).replace(/^-(0(\.0*)?)$/, "$1");
    return this._cfg.decimal_sign === "comma" ? text.replace(".", ",") : text;
  },
  _solarColor(value, good) {
    const [low, high] = [hex(this._cfg.color_low, 0xff0000), hex(this._cfg.color_good, 0x00ff00)];
    if (this._cfg.solar_colors === "one") return high;
    if (this._cfg.solar_colors === "limits") return value > good ? high : low;
    return onScale([[0, low], [good / 2, mix(low, high, 0.5) | (Math.max(low >> 16, high >> 16) << 16) | (Math.max((low >> 8) & 255, (high >> 8) & 255) * 0.75 << 8)], [good, high]], value);
  },

  /** The plan's number under this name, above 0; the forecast only on the day it came. */
  _planned(key, now) {
    const { message, day } = this._plan ?? {};
    const value = message && (key === "goal_kwh" || day === dayOf(now)) ? number(message[key]) : null;
    return value > 0 ? value : null;
  },
  /** What to expect: today's yield, after sunset tomorrow's. */
  _expected(now) {
    return this._planned(now < daylight(now).set ? "forecast_today_kwh" : "forecast_tomorrow_kwh", now);
  },

  /** The day's prices from aWATTar, when euros are shown. Never waited for: until they are there it is "--". */
  _fetchPrices(now) {
    const prices = this._prices;
    const day = dayOf(now);
    if (!this._cfg.money_s || this._cfg.price_source !== "awattar" || prices.busy || prices.day === day || (now >= prices.tried && now - prices.tried < PRICES_EVERY)) return;
    Object.assign(prices, { busy: true, tried: now });
    const start = new Date(now).setHours(0, 0, 0, 0);
    const end = new Date(start).setDate(new Date(start).getDate() + 1);
    this._asked = (async () => {
      try {
        const response = await fetch(`https://api.awattar.at/v1/marketdata?start=${start}&end=${end}`, { signal: AbortSignal.any([this._stop.signal, AbortSignal.timeout(10_000)]) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const rows = (await response.json())?.data;
        if (!Array.isArray(rows) || !rows.length || !rows.every((row) => Number.isFinite(row?.start_timestamp) && Number.isFinite(row.marketprice))) throw new Error("no price list in the answer");
        Object.assign(prices, { day, hours: new Map(rows.map((row) => [row.start_timestamp, row.marketprice / 10])) });
      } catch (error) {
        if (!this._stop.signal.aborted) this._context.logger?.warn?.(`[solar_temperature2] no prices from awattar.at: ${error?.message ?? error}`);
      } finally {
        prices.busy = false;
      }
    })();
  },
  /** Euros for today's yield; null while a price is missing. The inverter's count, at the mean price of the power over the hours. */
  _worth(kwh, now) {
    if (this._cfg.price_source === "fixed") return (kwh * this._cfg.cent_per_kwh) / 100;
    const { day, hours } = this._prices;
    if (day !== dayOf(now)) return null;
    let [weight, sum] = [0, 0];
    const steps = this._history.day === day ? this._history.steps : [];
    for (const [i, step] of steps.entries()) {
      if (!step?.[0]) continue;
      const price = hours.get(new Date(now).setHours(Math.floor((i * STEP) / 60), 0, 0, 0));
      if (price === undefined) return null;
      weight += step[0] / step[1];
      sum += (step[0] / step[1]) * price;
    }
    if (!weight && kwh > 0) {
      // Begun after sunset: nothing is known of the day's course, so all its bright hours count the same.
      const { rise, set } = daylight(now);
      for (const [at, price] of hours) if (at >= rise && at < set) [weight, sum] = [weight + 1, sum + price];
      if (!weight) return null;
    }
    return weight ? (kwh * sum) / weight / 100 : 0;
  },

  // --- one page -------------------------------------------------------------------------------------
  /**
   * Icon, value and unit in a row. What does not fit is left out, the icon first, or with "always" the unit first.
   * `widest` is the longest value the page can have: whether there is an icon must not depend on today's number.
   */
  _line(px, { icon, value, widest, color, unit }) {
    const cfg = this._cfg;
    const text = value ?? "--";
    const room = Math.max(widthOf(text), widthOf(widest));
    const wanted = { icon: cfg.icons !== "never" && Boolean(icon), unit: cfg.units };
    const fits = (withIcon, withUnit) => (withIcon ? icon.art[0].length + 1 : 0) + room + (withUnit ? 1 + widthOf(unit) : 0) <= WIDTH;
    const order = cfg.icons === "always" ? [[1, 1], [1, 0], [0, 1], [0, 0]] : [[1, 1], [0, 1], [1, 0], [0, 0]];
    const [withIcon, withUnit] = order.find(([i, u]) => (!i || wanted.icon) && (!u || wanted.unit) && fits(i, u)) ?? [0, 0];
    const widths = [withIcon ? icon.art[0].length : 0, widthOf(text), withUnit ? widthOf(unit) : 0].filter(Boolean);
    const solid = widths.reduce((sum, one) => sum + one, 0);
    const gap = widths.length > 1 && solid + 2 * (widths.length - 1) <= WIDTH ? 2 : 1;
    const all = solid + gap * (widths.length - 1);
    let x = cfg.align === "right" ? WIDTH - all : cfg.align === "center" ? Math.floor((WIDTH - all) / 2) : 0;
    if (withIcon) {
      stamp(px, x, 0, icon.art, value === null ? Object.fromEntries(Object.keys(icon.colors).map((key) => [key, dim(icon.colors[key], 0.35)])) : icon.colors);
      x += icon.art[0].length + gap;
    }
    write(px, x, 1, text, value === null ? GREY : color);
    x += widthOf(text) + gap;
    if (withUnit) write(px, cfg.align === "spread" ? WIDTH - widthOf(unit) : x, 1, unit, hex(cfg.color_unit, 0xffffd5));
    return { end: cfg.align === "spread" ? WIDTH : x + (withUnit ? widthOf(unit) : -gap) };
  },

  _bar(px, share, color) {
    if (!this._cfg.bars) return;
    const length = clamp(share, 0, 1) * WIDTH;
    for (let x = 0; x < WIDTH; x++) put(px, x, 7, mix(dim(color, 0.1), color, clamp(length - x, 0, 1)));
  },

  _drawTemperature(px, now, field, kind) {
    const cfg = this._cfg;
    const value = this._degrees(field, now);
    const shade = cfg.temperature_colors === "one" ? hex(cfg.color_temperature, 0x1e90ff) : onScale(kind === "water" ? WATER : WARMTH, value ?? 0);
    const [low, high] = kind === "water" ? [15, 60] : kind === "inside" ? [15, 27] : [-10, 35];
    const level = clamp(((value ?? low) - low) / (high - low), 0, 1) * 3;
    const colors = { w: 0xa0a0a8, c: shade, r: 0xb04030, ...Object.fromEntries([1, 2, 3].map((i) => [i, dim(shade, clamp(level - i + 1, 0.06, 1))])) };
    const digits = cfg.temperature_tenths ? 1 : 0;
    const { end } = this._line(px, {
      icon: { art: { outside: THERMOMETER, inside: HOUSE, water: DROP }[kind], colors: kind === "water" ? { c: shade, w: 0xffffff } : colors },
      value: value === null ? null : this._text(value, digits),
      widest: { outside: digits ? "-20.0" : "-20", inside: digits ? "20.0" : "20", water: digits ? "50.0" : "50" }[kind],
      color: shade,
      unit: "°C",
    });
    const direction = cfg.trend ? this._direction(field, value, now) : 0;
    if (direction) {
      const [x, tip, base] = [clamp(end - 2, 1, WIDTH - 2), direction > 0 ? 6 : 7, direction > 0 ? 7 : 6];
      const arrow = direction > 0 ? 0xff6030 : 0x40a0ff;
      put(px, x, tip, arrow);
      for (const dx of [-1, 0, 1]) put(px, x + dx, base, arrow);
    }
  },

  _sun(now, strength) {
    const beat = this._cfg.motion && Math.floor(now / 1000) % 2 === 1;
    const core = onScale(SUNLIGHT, 0.35 + 0.5 * strength);
    return { art: SUN, colors: { s: core, a: dim(core, beat ? 0.35 : 0.9), b: dim(core, beat ? 0.9 : 0.35) } };
  },

  _drawPower(px, now) {
    const cfg = this._cfg;
    const watts = this._solarNow(now)?.power ?? null;
    const kilo = cfg.power_unit === "kw" || (cfg.power_unit === "auto" && watts >= 1000);
    const shade = watts === 0 && cfg.solar_colors === "smooth" ? NIGHT : this._solarColor(watts ?? 0, cfg.good_power_w);
    this._line(px, {
      icon: watts === 0 ? { art: MOON, colors: { m: NIGHT } } : this._sun(now, clamp((watts ?? 0) / cfg.peak_w, 0, 1)),
      value: watts === null ? null : kilo ? this._text(watts / 1000, 1) : String(Math.round(watts)),
      widest: cfg.power_unit === "kw" ? "5.5" : "5500",
      color: shade,
      unit: kilo ? "kW" : "W",
    });
    if (watts !== null) this._bar(px, watts / cfg.peak_w, shade);
  },

  _drawToday(px, now) {
    const cfg = this._cfg;
    const kwh = this._solarNow(now)?.today ?? null;
    const { best, days } = this._history;
    const record = cfg.record && days >= RECORD_AFTER_DAYS && best > 0 && kwh > best;
    const shade = record ? GOLD : this._solarColor(kwh ?? 0, cfg.good_today_kwh);
    this._line(px, { icon: this._sun(now, 0.6), value: kwh === null ? null : this._text(kwh, 1), widest: "20.0", color: shade, unit: "kWh" });
    if (kwh !== null) {
      const goal = this._planned("goal_kwh", now) ?? cfg.goal_kwh;
      const expected = this._planned("forecast_today_kwh", now);
      this._bar(px, kwh / goal, shade);
      if (cfg.bars && expected) put(px, clamp(Math.ceil((expected / goal) * WIDTH) - 1, 0, WIDTH - 1), 7, FORECAST);
    }
    if (record && cfg.motion && cfg.bars) put(px, (Math.floor(now / 1000) * 7) % WIDTH, 7, 0xffffff);
  },

  _drawForecast(px, now) {
    const kwh = this._expected(now);
    this._line(px, { icon: { art: AHEAD, colors: { s: FORECAST } }, value: kwh === null ? null : String(Math.round(kwh)), widest: "20", color: FORECAST, unit: "kWh" });
    if (this._cfg.bars && kwh !== null) {
      const length = clamp(kwh / (this._planned("goal_kwh", now) ?? this._cfg.goal_kwh), 0, 1) * WIDTH;
      for (let x = 0; x < length; x += 2) put(px, x, 7, dim(FORECAST, 0.7)); // dotted: not there yet
    }
  },

  /** Mean power per column, null where nothing was measured. */
  _columns(now) {
    const { rise, set } = daylight(now);
    const width = (set - rise) / WIDTH;
    const kept = this._history.day === dayOf(now) ? this._history.steps : [];
    return Array.from({ length: WIDTH }, (_, column) => {
      const [from, to] = [stepOf(rise + column * width), stepOf(rise + (column + 1) * width)];
      const found = kept.slice(from, Math.max(to, from + 1)).filter(Boolean);
      return { at: rise + column * width, until: rise + (column + 1) * width, watts: found.length ? found.reduce((sum, [total, count]) => sum + total / count, 0) / found.length : null };
    });
  },

  _drawCurve(px, now) {
    const columns = this._columns(now);
    const top = Math.max(this._cfg.peak_w * 0.2, ...columns.map((one) => one.watts ?? 0));
    columns.forEach(({ at, until, watts }, x) => {
      const height = ((watts ?? 0) / top) * HEIGHT;
      for (let up = 0; up < HEIGHT; up++) {
        const share = clamp(height - up, 0, 1);
        if (share > 0.05) put(px, x, HEIGHT - 1 - up, dim(onScale(SUNLIGHT, (up + 0.5) / HEIGHT), 0.15 + 0.85 * share));
      }
      if (height <= 0.05) put(px, x, HEIGHT - 1, now < at ? 0x101820 : 0x302010);
      if (now >= at && now < until && !(this._cfg.motion && Math.floor(now / 1000) % 2)) put(px, x, clamp(HEIGHT - Math.ceil(height), 0, HEIGHT - 1), 0xffffff);
    });
  },

  _drawTotal(px, now) {
    const kwh = this._solarNow(now)?.total ?? null;
    const shade = hex(this._cfg.color_total, 0xffdb15);
    const mwh = kwh === null ? null : kwh / 1000;
    this._line(px, { icon: { art: SUM, colors: { s: shade } }, value: mwh === null ? null : this._text(mwh, mwh < 99.95 ? 1 : 0), widest: "99.9", color: shade, unit: "MWh" });
  },

  _drawMoney(px, now) {
    const kwh = this._solarNow(now)?.today ?? null;
    const shade = hex(this._cfg.color_total, 0xffdb15);
    const euros = kwh === null ? null : this._worth(kwh, now);
    this._line(px, { icon: { art: COIN, colors: { s: dim(shade, 0.6), w: shade, b: dim(shade, 0.35) } }, value: euros === null ? null : this._text(euros, euros < 99.995 ? 2 : 0), widest: "9.99", color: shade, unit: "€" });
  },

  _drawClock(px, now) {
    const date = new Date(now);
    const [h, m] = [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, "0"));
    const shade = hex(this._cfg.color_clock, 0xffffff);
    const width = widthOf(`${h}:${m}`);
    const x = { left: 0, spread: 0, right: WIDTH - width }[this._cfg.align] ?? Math.floor((WIDTH - width) / 2);
    write(px, x, 1, h, shade);
    write(px, x + widthOf(h) + 1, 1, ":", dim(shade, this._cfg.motion && Math.floor(now / 1000) % 2 ? 0.25 : 1));
    write(px, x + widthOf(h) + 3, 1, m, shade);
  },

  /** The pages there are now, in their order. */
  _pages(now) {
    const cfg = this._cfg;
    const solar = cfg.solar_topic ? this._solarNow(now) : null;
    const heat = Boolean(cfg.temperature_topic);
    const sun = Boolean(cfg.solar_topic);
    return [
      ["outside", heat, (px) => this._drawTemperature(px, now, cfg.outside_field, "outside")],
      ["inside", heat, (px) => this._drawTemperature(px, now, cfg.inside_field, "inside")],
      ["water", heat, (px) => this._drawTemperature(px, now, cfg.water_field, "water")],
      ["power", sun && !(cfg.rest_at_zero && solar?.power === 0), (px) => this._drawPower(px, now)],
      ["today", sun, (px) => this._drawToday(px, now)],
      ["curve", sun && this._columns(now).some((one) => one.watts > 0), (px) => this._drawCurve(px, now)],
      ["forecast", this._expected(now) !== null, (px) => this._drawForecast(px, now)],
      ["total", sun, (px) => this._drawTotal(px, now)],
      ["money", sun, (px) => this._drawMoney(px, now)],
      ["clock", true, (px) => this._drawClock(px, now)],
    ]
      .map(([key, there, draw]) => ({ key, there, draw, ms: cfg[`${key}_s`] * 1000 }))
      .filter((page) => page.ms > 0);
  },

  async render(device) {
    const now = Date.now();
    const cfg = this._cfg;
    this._fetchPrices(now);
    const all = this._pages(now);
    const pages = all.filter((page) => page.there);
    if (!pages.length) {
      const px = canvas();
      write(px, 12, 1, "--", GREY);
      await device.drawCustom({ draw: [{ db: [0, 0, WIDTH, HEIGHT, px] }] });
      return 5000;
    }

    let page = pages.find((one) => one.key === this._page?.key);
    if (page && now < this._page.since) this._page.since = now; // the time was set back
    if (!page || (pages.length > 1 && now - this._page.since >= page.ms)) {
      // The next one in the order, also when the page of a moment ago is not there any more.
      const order = all.map((one) => one.key);
      const from = order.indexOf(this._page?.key);
      page = pages.find((one) => order.indexOf(one.key) > from) ?? pages[0];
      this._from = this._page ? this._last : null;
      this._page = { key: page.key, since: now };
    }

    const px = canvas();
    page.draw(px);
    this._last = px;
    const passed = now - this._page.since;
    const moving = cfg.transition !== "none" && this._from && passed < cfg.transition_ms && (passed === 0 || now - this._frameAt <= JERKY);
    if (!moving) this._from = null;
    this._frameAt = now;
    await device.drawCustom({ draw: [{ db: [0, 0, WIDTH, HEIGHT, moving ? between(this._from, px, cfg.transition, passed / cfg.transition_ms) : px] }] });
    if (moving) return FRAME;
    const left = pages.length > 1 ? page.ms - passed : 5000;
    return Math.max(1, Math.min(left, cfg.motion ? 1000 - (now % 1000) : 5000));
  },
};

/** A picture on the way from one page to the next; `share` 0 to 1. */
export function between(from, to, kind, share) {
  const eased = share < 0.5 ? 4 * share ** 3 : 1 - (-2 * share + 2) ** 3 / 2;
  if (kind === "fade") return from.map((color, i) => (eased < 0.5 ? dim(color, 1 - 2 * eased) : dim(to[i], 2 * eased - 1)));
  const [dx, dy, size] = kind === "left" ? [1, 0, WIDTH] : [0, 1, HEIGHT];
  const shift = Math.round(eased * size);
  return from.map((_, i) => {
    const [x, y] = [(i % WIDTH) + dx * shift, Math.floor(i / WIDTH) + dy * shift];
    return x < WIDTH && y < HEIGHT ? from[y * WIDTH + x] : to[(y - dy * HEIGHT) * WIDTH + (x - dx * WIDTH)];
  });
}
