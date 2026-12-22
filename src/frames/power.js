// @ts-check
/**
 * The battery record of the photo frames (PIXD-218): one line per wake-up, and what follows from it.
 *
 * `power/<name>.jsonl`, appended to and never rewritten but to shorten it: a point per wake-up, and a line when other
 * batteries are put in. A torn last line (power cut) is passed over.
 *
 * OpenPaper sends a voltage, measured as it wakes and before its Wi-Fi is on. From it and the kind of batteries comes
 * a percentage. Frequent pictures push the voltage down further than the charge, and it recovers while the frame
 * rests, so a few hours say little about the cost of a picture: the difference between days does. That is why the
 * cost starts from typical figures and moves to this frame's own as days are recorded (costOf). Inkplate and iPad
 * send a percentage of their own; it is recorded as it is.
 */
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { minutesOf } from "./playlist.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CELLS = 4;
/** Points kept per frame: 200 days of a wake-up every quarter of an hour. */
const MAX_POINTS = 20_000;
/** A frame that says its own percentage often is recorded at most this often, unless something changed. */
const OWN_EVERY_MS = 6 * HOUR;
/** On batteries the voltage recovers by less than this at rest; more, from one wake-up to the next, is another set or a charge. */
const JUMP_VOLTS = 0.12;
/** Days on batteries after which this frame's own measurements outweigh the typical figures. */
const LEARN_DAYS = 5;
const LOW = 20;
const CRITICAL = 8;

/** @typedef {"alkaline"|"lithium"|"nimh"} Kind */
/** One wake-up. `tag`: the picture the frame says it holds, so another one at the next wake-up was drawn in between.
 * `left`: the minutes a frame says it has left.
 * @typedef {{at: number, volts?: number, percent?: number, usb?: boolean, charging?: boolean, rssi?: number, wakeup?: string, tag?: string, left?: number}} Point */
/** @typedef {{kind: Kind|null, since: number|null, points: Point[]}} Record */
/** @typedef {{percent: number, low: number, high: number}} Cost */
/** @typedef {{wakesPerDay: number, picturesPerDay: number, paused: boolean}} Plan */

/** Per kind: the voltage of a rested cell with the percentage left, and what a set holds, in joules. Typical curves:
 * alkaline falls all the way and is told well by its voltage; the other two stay flat for long, so `unsure` (percent
 * points, one standard deviation) is larger.
 * @type {globalThis.Record<Kind, {curve: Array<[number, number]>, joules: number, unsure: number}>} */
export const KINDS = {
  alkaline: { curve: [[1.6, 100], [1.5, 80], [1.4, 55], [1.3, 30], [1.2, 14], [1.1, 5], [1, 0]], joules: 39_600, unsure: 6 },
  lithium: { curve: [[1.75, 100], [1.7, 85], [1.65, 60], [1.6, 35], [1.5, 12], [1.4, 5], [1, 0]], joules: 61_000, unsure: 15 },
  nimh: { curve: [[1.4, 100], [1.33, 85], [1.29, 60], [1.25, 35], [1.2, 15], [1.1, 4], [1, 0]], joules: 34_500, unsure: 12 },
};
/** Typical figures for a 13.3 inch Spectra 6 frame with an ESP32, in joules, with how unsure they are: one with this
 * panel is said to last 40 to 50 days at a picture an hour on 3 Ah, the OpenPaper six months at a picture a day. */
const TYPICAL = { wake: [10, 6], picture: [25, 12], day: [100, 80] };

/** @param {unknown} kind @returns {kind is Kind} */
export const isKind = (kind) => typeof kind === "string" && Object.hasOwn(KINDS, kind);

/** @param {number} volts of the whole set @param {Kind} kind @returns {number} 0…100 */
export function percentOf(volts, kind) {
  const cell = volts / CELLS;
  const { curve } = KINDS[kind];
  if (cell >= curve[0][0]) return 100;
  for (let i = 1; i < curve.length; i++) {
    const [v, percent] = curve[i];
    const [above, more] = curve[i - 1];
    if (cell >= v) return percent + ((cell - v) / (above - v)) * (more - percent);
  }
  return 0;
}

/** @param {number[]} values */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** @param {Point} p */
const onBatteries = (p) => p.usb !== true && p.charging !== true;

/** The points on batteries, in stretches in which nothing was charged or exchanged. @param {Point[]} points */
export function stretches(points) {
  /** @type {Point[][]} */
  const all = [];
  /** @type {Point|null} */
  let last = null;
  for (const p of points) {
    if (p.volts === undefined) continue;
    if (onBatteries(p)) {
      if (last && last.volts !== undefined && p.volts - last.volts < JUMP_VOLTS) all[all.length - 1].push(p);
      else all.push([p]);
      last = p;
    } else last = null;
  }
  return all;
}

/** Solve a·x = b for a small symmetric matrix, and give its inverse. @param {number[][]} a @param {number[]} b */
function solve(a, b) {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i], ...row.map((_, j) => (i === j ? 1 : 0))]);
  for (let i = 0; i < n; i++) {
    let best = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(m[r][i]) > Math.abs(m[best][i])) best = r;
    [m[i], m[best]] = [m[best], m[i]];
    const pivot = m[i][i];
    for (let c = i; c < m[i].length; c++) m[i][c] /= pivot;
    for (let r = 0; r < n; r++) {
      const factor = m[r][i];
      if (r !== i && factor) for (let c = i; c < m[r].length; c++) m[r][c] -= factor * m[i][c];
    }
  }
  return { x: m.map((row) => row[n]), inverse: m.map((row) => row.slice(n + 1)) };
}

/**
 * What a wake-up, a picture and a day cost, in percent points of a set. The percentage at each day's middle is the
 * start of its stretch, less the wake-ups, pictures and days since; the unknown costs start as typical ones, each as
 * unsure as it is, and the days move them. Within a day the voltage follows how busy the frame is, not only its charge.
 *
 * @param {Point[]} points @param {Kind} kind
 */
export function costOf(points, kind) {
  const { joules, unsure } = KINDS[kind];
  const typical = [TYPICAL.wake, TYPICAL.picture, TYPICAL.day].map(([mean, sd]) => [(mean / joules) * 100, (sd / joules) * 100]);
  let wakes = 0;
  let pictures = 0;
  let days = 0;
  /** One row per day of a stretch: its number, wake-ups, pictures and days since the stretch began, percent. @type {Array<[number, number, number, number, number]>} */
  const rows = [];
  const runs = stretches(points);
  runs.forEach((run, s) => {
    let drawn = 0;
    /** @type {Map<number, Array<[number, number, number, number]>>} */
    const byDay = new Map();
    run.forEach((p, i) => {
      if (i && drew(run[i - 1], p)) drawn++;
      const day = Math.floor((p.at - run[0].at) / DAY);
      byDay.set(day, [...(byDay.get(day) ?? []), [i, drawn, (p.at - run[0].at) / DAY, percentOf(p.volts ?? 0, kind)]]);
    });
    for (const list of byDay.values())
      rows.push([s, ...(/** @type {[number, number, number, number]} */ ([0, 1, 2, 3].map((k) => median(list.map((one) => one[k])))))]);
    wakes += run.length;
    pictures += drawn;
    days += (run[run.length - 1].at - run[0].at) / DAY;
  });
  const n = 3 + runs.length;
  const a = Array.from({ length: n }, () => new Array(n).fill(0));
  const b = new Array(n).fill(0);
  typical.forEach(([mean, sd], i) => {
    a[i][i] += 1 / sd ** 2;
    b[i] += mean / sd ** 2;
  });
  // Where a stretch starts is not known beforehand.
  for (let s = 3; s < n; s++) a[s][s] += 1e-4;
  // A day's middle is off by about 3 percent points: the frame was busier or colder than on another.
  for (const [s, w, p, d, percent] of rows) {
    /** @type {Array<[number, number]>} */
    const terms = [[0, -w], [1, -p], [2, -d], [3 + s, 1]];
    for (const [i, x] of terms) {
      for (const [j, y] of terms) a[i][j] += (x * y) / 9;
      b[i] += (x * percent) / 9;
    }
  }
  const { x, inverse } = solve(a, b);
  // Nothing costs less than nothing: at least a tenth of the typical figure.
  const cost = typical.map(([mean], i) => Math.max(x[i], mean / 10));
  return { cost, spread: inverse.slice(0, 3).map((row) => row.slice(0, 3)), unsure, wakes, pictures, days };
}

/** A new picture was drawn between two wake-ups. @param {Point} before @param {Point} after */
const drew = (before, after) => before.tag !== undefined && after.tag !== undefined && before.tag !== after.tag;

/** How often a frame wakes and draws, as it is set now. @param {{interval_min?: unknown, night?: unknown}} settings @param {boolean} paused @returns {Plan} */
export function planOf(settings, paused) {
  const interval = Math.max(1, Number(settings.interval_min) || 60);
  const night = /** @type {{start: string, end: string}|null} */ (settings.night ?? null);
  const dark = night ? (minutesOf(night.end) - minutesOf(night.start) + 1440) % 1440 : 0;
  const wakesPerDay = interval >= 1440 - dark ? 1440 / Math.max(1440, interval) : (1440 - dark) / interval;
  return { wakesPerDay, picturesPerDay: paused ? 0 : wakesPerDay, paused };
}

/** @param {number} n @param {number} digits */
const round = (n, digits) => Number(n.toFixed(digits));

/**
 * What the page shows of a frame's battery.
 *
 * @param {Record} record @param {{type: string, settings: {interval_min?: unknown, night?: unknown}, paused: boolean, now: number}} frame
 */
export function powerOf(record, { type, settings, paused, now }) {
  const { points } = record;
  const last = points[points.length - 1];
  const own = type !== "openpaper";
  if (!last) {
    // Told which batteries are in, or that they are new, and not woken since: the page has something to say already.
    if (own || (record.kind === null && record.since === null)) return null;
    return {
      percent: null, estimated: true, volts: null, usb: null, charging: null, level: "unknown", at: null,
      batteries: { kind: record.kind, cells: CELLS, since: record.since },
      record: { from: record.since, wakes: 0, pictures: 0 },
      cost: null, plan: planOf(settings, paused), empty: null,
      learning: record.kind === null ? { reason: "kind" } : { reason: "few-days", have: 0, need: LEARN_DAYS },
    };
  }
  let pictures = 0;
  for (let i = 1; i < points.length; i++) if (drew(points[i - 1], points[i])) pictures++;
  const usb = last.usb ?? null;
  const charging = last.charging ?? null;
  const plan = own ? null : planOf(settings, paused);
  const silent = now - last.at > Math.max(2 * DAY, plan ? (3 * DAY) / plan.wakesPerDay : 0);
  /** @type {number|null} */
  let percent = null;
  /** @type {{wake: Cost & {n: number}, picture: Cost & {n: number}, day: Cost}|null} */
  let cost = null;
  /** @type {{likely: number, from: number, to: number}|null} */
  let empty = null;
  /** @type {{reason: "kind"|"few-days"|"usb"|"silent", have?: number, need?: number}|null} */
  let learning = null;
  if (own) {
    percent = last.percent ?? null;
    // The frame's own estimate swings from sync to sync: the range is what it said in the last two weeks.
    const left = points.filter((p) => p.left !== undefined && p.left > 0 && onBatteries(p) && last.at - p.at < 14 * DAY)
      .map((p) => p.at + Number(p.left) * 60_000);
    if (left.length && last.left !== undefined && last.left > 0 && onBatteries(last))
      empty = { likely: Math.round(median(left)), from: Math.min(...left), to: Math.max(...left) };
  } else if (record.kind === null) learning = { reason: "kind" };
  else if (last.usb === true || last.charging === true) learning = { reason: "usb" };
  else {
    const { kind } = record;
    const runs = stretches(points);
    percent = percentOf(median(runs[runs.length - 1].slice(-5).map((p) => p.volts ?? 0)), kind);
    const { cost: [wake, picture, day], spread, unsure, wakes, days } = costOf(points, kind);
    /** @param {number} mean @param {number} i @returns {Cost} */
    const told = (mean, i) => {
      const sd = 1.28 * Math.sqrt(Math.max(0, spread[i][i]));
      return { percent: round(mean, 4), low: round(Math.max(0, mean - sd), 4), high: round(mean + sd, 4) };
    };
    cost = { wake: { ...told(wake, 0), n: wakes }, picture: { ...told(picture, 1), n: pictures }, day: told(day, 2) };
    const rate = [plan?.wakesPerDay ?? 0, plan?.picturesPerDay ?? 0, 1];
    const daily = rate[0] * wake + rate[1] * picture + rate[2] * day;
    let spreadOf = 0;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) spreadOf += rate[i] * rate[j] * spread[i][j];
    const sd = 1.28 * Math.sqrt(Math.max(0, spreadOf));
    /** @param {number} left @param {number} perDay */
    const date = (left, perDay) => Math.round(last.at + (Math.max(0, left) / perDay) * DAY);
    const off = 1.28 * unsure;
    empty = {
      likely: date(percent, daily),
      from: date(percent - off, daily + sd),
      to: date(Math.min(100, percent + off), Math.max(daily - sd, daily / 3)),
    };
    if (days < LEARN_DAYS) learning = { reason: "few-days", have: round(days, 1), need: LEARN_DAYS };
  }
  if (silent) {
    learning = { reason: "silent" };
    empty = null;
  }
  return {
    percent: percent === null ? null : Math.round(Math.max(0, Math.min(100, percent))),
    estimated: !own,
    volts: last.volts ?? null,
    usb, charging,
    level: percent === null ? "unknown" : percent <= CRITICAL ? "critical" : percent <= LOW ? "low" : "ok",
    at: last.at,
    batteries: own ? null : { kind: record.kind, cells: CELLS, since: record.since },
    record: { from: points[0].at, wakes: points.length, pictures },
    cost, plan, empty, learning,
  };
}

export class FramePower {
  /** @param {{dir: string, clock: import("../types.js").Clock, logger: import("../types.js").Logger}} deps */
  constructor(deps) {
    this.deps = deps;
    this.dir = join(deps.dir, "power");
    /** @type {Map<string, Record>} */
    this.records = new Map();
    /** The last answer per frame, with what it was worked out from. @type {Map<string, {key: string, power: ReturnType<typeof powerOf>}>} */
    this.answers = new Map();
    /** Writes, one after the other. @type {Promise<void>} */
    this.writing = Promise.resolve();
  }

  /** @param {string} name */
  #file(name) {
    return join(this.dir, `${name}.jsonl`);
  }

  /** @param {string} name @returns {Record} */
  #record(name) {
    let record = this.records.get(name);
    if (!record) this.records.set(name, (record = { kind: null, since: null, points: [] }));
    return record;
  }

  /** Read the records of these frames. One that cannot be read starts anew, and its file is kept. @param {Iterable<string>} names */
  async load(names) {
    await mkdir(this.dir, { recursive: true });
    for (const name of names) {
      let text;
      try {
        text = await readFile(this.#file(name), "utf8");
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT")
          this.deps.logger.warn(`[Frames] the battery record of ${name} could not be read: ${String(error)}`);
        continue;
      }
      const record = this.#record(name);
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          this.#take(record, JSON.parse(line));
        } catch {
          // A line cut short by a power cut.
        }
      }
      // A torn last line must not swallow the next one; and a long file is shortened here, not while it is in use.
      if (!text.endsWith("\n") || text.split("\n").length > MAX_POINTS * 1.5) this.#rewrite(name);
    }
    await this.writing;
  }

  /** @param {Record} record @param {any} line */
  #take(record, line) {
    if (!line || typeof line !== "object" || !Number.isFinite(line.at)) return;
    if (line.batteries) {
      if (isKind(line.batteries.kind)) record.kind = line.batteries.kind;
      if (line.batteries.fresh === true) {
        record.since = line.at;
        record.points = [];
      }
      return;
    }
    record.points.push(line);
    if (record.points.length > MAX_POINTS) record.points.splice(0, record.points.length - MAX_POINTS);
  }

  /** @param {() => Promise<void>} work */
  #write(work) {
    this.writing = this.writing.then(work).catch((error) =>
      this.deps.logger.warn(`[Frames] the battery record could not be written: ${String(error)}`));
  }

  /** @param {string} name @param {object} line */
  #append(name, line) {
    this.#take(this.#record(name), line);
    this.#write(() => appendFile(this.#file(name), `${JSON.stringify(line)}\n`, { mode: 0o600 }));
  }

  /** @param {string} name */
  #rewrite(name) {
    const { kind, since, points } = this.#record(name);
    const lines = [
      ...(kind || since !== null ? [{ at: since ?? points[0]?.at ?? 0, batteries: { ...(kind ? { kind } : {}), ...(since !== null ? { fresh: true } : {}) } }] : []),
      ...points,
    ];
    this.#write(async () => {
      const temp = `${this.#file(name)}.tmp-${process.pid}`;
      await writeFile(temp, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), { mode: 0o600 });
      await rename(temp, this.#file(name));
    });
  }

  /** An OpenPaper woke up. Its request comes several times per wake-up: `at` tells them apart. @param {string} name @param {Point} point */
  woke(name, point) {
    if (point.volts === undefined) return;
    const { points } = this.#record(name);
    const last = points[points.length - 1];
    if (last && point.at <= last.at) return;
    this.#append(name, point);
  }

  /** A frame with its own percentage reported. @param {string} name @param {Point} point */
  told(name, point) {
    if (point.percent === undefined) return;
    const { points } = this.#record(name);
    const last = points[points.length - 1];
    if (last && (point.at <= last.at || (point.percent === last.percent && point.charging === last.charging && point.at - last.at < OWN_EVERY_MS))) return;
    this.#append(name, point);
  }

  /** What the page says about the batteries. @param {string} name @param {{kind?: Kind, fresh?: boolean}} batteries */
  async batteries(name, batteries) {
    this.#append(name, { at: this.deps.clock.now(), batteries });
    await this.writing;
  }

  /** A removed frame's record goes with it. @param {string} name */
  forget(name) {
    this.records.delete(name);
    this.answers.delete(name);
    this.#write(() => unlink(this.#file(name)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    }));
  }

  /** @param {string} name @param {{type: string, settings: {interval_min?: unknown, night?: unknown}, paused?: boolean}} client */
  of(name, client) {
    const record = this.records.get(name);
    if (!record) return null;
    const now = this.deps.clock.now();
    const last = record.points[record.points.length - 1];
    const key = JSON.stringify([last?.at ?? 0, record.points.length, record.kind, record.since, client.settings.interval_min, client.settings.night, client.paused === true, Math.floor(now / HOUR)]);
    const known = this.answers.get(name);
    if (known?.key === key) return known.power;
    const power = powerOf(record, { type: client.type, settings: client.settings, paused: client.paused === true, now });
    this.answers.set(name, { key, power });
    return power;
  }

  /** The curve for the page, oldest first, thinned evenly. @param {string} name @param {number} [most] */
  curve(name, most = 400) {
    const { points, kind } = this.#record(name);
    const step = Math.max(1, (points.length - 1) / (most - 1));
    const picked = points.length <= most ? points.map((_, i) => i) : Array.from({ length: most }, (_, i) => Math.round(i * step));
    return picked.map((i) => {
      const p = points[i];
      const percent = p.percent ?? (kind && p.volts !== undefined && onBatteries(p) ? Math.round(percentOf(p.volts, kind)) : null);
      return { at: p.at, volts: p.volts ?? null, percent, usb: p.usb ?? p.charging ?? null, drew: i + 1 < points.length && drew(p, points[i + 1]) };
    });
  }

  async stop() {
    await this.writing;
  }
}
