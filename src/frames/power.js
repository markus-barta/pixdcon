// @ts-check
/**
 * The battery record of the photo frames (PIXD-218): one line per wake-up, and what follows from it.
 *
 * `power/<name>.jsonl`, appended to and never rewritten but to shorten it: a point per wake-up, and a line when other
 * batteries are put in. A torn last line (power cut) is passed over.
 *
 * OpenPaper sends a voltage, measured as it wakes and before its Wi-Fi is on. From it and the kind of batteries comes
 * a percentage. Frequent pictures push the voltage down further than the charge, and it recovers while the frame
 * rests: that sag is worked out beside the cost (costOf), which starts from typical figures and moves to this frame's
 * own as days are recorded. Inkplate and iPad send a percentage of their own; it is recorded as it is.
 *
 * The record is a help, never a condition: a frame gets its pictures also when nothing here can be read or written.
 */
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { minutesOf } from "./playlist.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CELLS = 4;
const WALK_DAYS = 30;
/** Points kept per frame: 200 days of a wake-up every quarter of an hour. */
const MAX_POINTS = 20_000;
/** A frame that says its own percentage often is recorded at most this often, unless it or the charging changed. */
const OWN_EVERY_MS = HOUR;
/** On batteries the voltage recovers by less than this at rest; more, from one wake-up to the next, is another set or a charge. */
const JUMP_VOLTS = 0.12;
/** The frame does not draw below this, whatever the batteries are. */
const CUTOFF_VOLTS = 4;
/** Compared days, and percent points spent in them, before the figures count as this frame's own; never asked for longer than two weeks. */
const LEARN_DAYS = 5;
const LEARN_PERCENT = 3;
/** How long the voltage takes to follow how busy the frame is. */
const SAG_MS = 8 * HOUR;
/** A frame's own percentage does not rise by this much without a charge. */
const OWN_CHARGED = 5;
const LOW = 20;
const CRITICAL = 8;

/** @typedef {"alkaline"|"lithium"|"nimh"} Kind */
/** One wake-up. `tag`: the picture the frame says it holds, so another one at the next wake-up was drawn in between.
 * `left`: the minutes a frame says it has left.
 * @typedef {{at: number, volts?: number, percent?: number, usb?: boolean, charging?: boolean, rssi?: number, wakeup?: string, tag?: string, left?: number}} Point */
/** @typedef {{kind: Kind|null, since: number|null, points: Point[]}} Record */
/** @typedef {{percent: number, low: number, high: number}} Cost */
/** @typedef {{wakesPerDay: number, picturesPerDay: number, paused: boolean}} Plan */

/** Per kind: the voltage of a rested cell with the percentage left, and what a set holds, in joules. Typical curves, a full
 * cell at the top of what data sheets allow a new one:
 * alkaline falls all the way and is told well by its voltage; the other two stay flat for long, so `unsure` (percent
 * points, one standard deviation) is larger.
 * @type {globalThis.Record<Kind, {curve: Array<[number, number]>, joules: number, unsure: number}>} */
export const KINDS = {
  alkaline: { curve: [[1.65, 100], [1.6, 94], [1.5, 80], [1.4, 55], [1.3, 30], [1.2, 14], [1.1, 5], [1, 0]], joules: 39_600, unsure: 6 },
  lithium: { curve: [[1.75, 100], [1.7, 85], [1.65, 60], [1.6, 35], [1.5, 12], [1.4, 5], [1, 0]], joules: 61_000, unsure: 15 },
  nimh: { curve: [[1.4, 100], [1.33, 85], [1.29, 60], [1.25, 35], [1.2, 15], [1.1, 4], [1, 0]], joules: 34_500, unsure: 12 },
};
/** Typical figures for a 13.3 inch Spectra 6 frame with an ESP32, in joules, with how unsure they are. They meet what
 * makers say: 40 to 50 days at a picture an hour on 3 Ah for one frame with this panel, six months at a picture a day
 * for the OpenPaper. */
const TYPICAL = { wake: [8, 6], picture: [22, 12], day: [185, 120] };
/** Percent points the voltage sags for each picture a day the frame is made to draw. */
const TYPICAL_SAG = [0.08, 0.1];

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

/** The same with some of the unknowns held at least at a floor: one that would fall below is put there, and the others are
 * worked out again. @param {number[][]} a @param {number[]} b @param {number[]} floor */
function solveAbove(a, b, floor) {
  /** @type {Set<number>} */
  const held = new Set();
  for (;;) {
    const free = b.map((_, i) => i).filter((i) => !held.has(i));
    const x = [...floor];
    if (free.length)
      solve(free.map((i) => free.map((j) => a[i][j])), free.map((i) => b[i] - [...held].reduce((sum, j) => sum + a[i][j] * floor[j], 0)))
        .x.forEach((value, k) => { x[free[k]] = value; });
    const low = free.filter((i) => x[i] < floor[i]);
    if (!low.length) return x;
    for (const i of low) held.add(i);
  }
}

/**
 * What a wake-up, a picture and a day cost, in percent points of a set, and how far the voltage sags when the frame is
 * busy. The percentage at each day's middle is the start of its stretch, less the wake-ups, pictures and days since,
 * less the sag; the unknown figures start as typical ones, each as unsure as it is, and the days move them. Only
 * differences within a stretch count: where it began is not known. A voltage above the curve's end is no evidence that
 * nothing was spent, so such a day is left out.
 *
 * @param {Point[]} points @param {Kind} kind
 */
export function costOf(points, kind) {
  const { joules, unsure, curve } = KINDS[kind];
  const typical = [...[TYPICAL.wake, TYPICAL.picture, TYPICAL.day].map(([mean, sd]) => [(mean / joules) * 100, (sd / joules) * 100]), TYPICAL_SAG];
  const noise = (unsure / 2) ** 2;
  const a = typical.map(([, sd], i) => typical.map((_, j) => (i === j ? 1 / sd ** 2 : 0)));
  const b = typical.map(([mean, sd]) => mean / sd ** 2);
  let wakes = 0;
  let pictures = 0;
  let days = 0;
  let load = 0;
  for (const run of stretches(points)) {
    let drawn = 0;
    load = 0;
    /** Per day: wake-ups, pictures and days since the stretch began, how busy the frame is (pictures a day), percent. @type {Map<number, number[][]>} */
    const byDay = new Map();
    run.forEach((p, i) => {
      if (i) {
        const draws = drew(run[i - 1], p);
        load = load * Math.exp((run[i - 1].at - p.at) / SAG_MS) + (draws ? DAY / SAG_MS : 0);
        if (draws) drawn++;
      }
      const day = Math.floor((p.at - run[0].at) / DAY);
      const volts = p.volts ?? 0;
      const row = [i, drawn, (p.at - run[0].at) / DAY, load, volts / CELLS >= curve[0][0] ? NaN : percentOf(volts, kind)];
      const list = byDay.get(day);
      if (list) list.push(row);
      else byDay.set(day, [row]);
    });
    pictures += drawn;
    wakes += run.length - 1 - drawn;
    const rows = [...byDay.values()].filter((list) => list.every((row) => !Number.isNaN(row[4])))
      .map((list) => [0, 1, 2, 3, 4].map((k) => median(list.map((row) => row[k]))));
    if (rows.length < 2) continue;
    days += rows[rows.length - 1][2] - rows[0][2];
    const middle = [0, 1, 2, 3, 4].map((k) => rows.reduce((sum, row) => sum + row[k], 0) / rows.length);
    for (const row of rows) {
      const x = [0, 1, 2, 3].map((k) => middle[k] - row[k]);
      for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) a[i][j] += (x[i] * x[j]) / noise;
        b[i] += (x[i] * (row[4] - middle[4])) / noise;
      }
    }
  }
  // Nothing costs less than nothing: at least a tenth of the typical figure. The sag may be none.
  const x = solveAbove(a, b, typical.map(([mean], i) => (i < 3 ? mean / 10 : 0)));
  const spread = solve(a, b).inverse;
  return { cost: x.slice(0, 3), sag: x[3], load, spread, typical: typical.slice(0, 3).map(([mean]) => mean), wakes, pictures, days };
}

/** A new picture was drawn between two wake-ups. A frame that holds none after a failed fetch (empty tag) drew none. @param {Point} before @param {Point} after */
const drew = (before, after) => before.tag !== undefined && !!after.tag && before.tag !== after.tag;

/** How often a frame wakes and draws, as it is set now: a month of its schedule walked through, in which a change that
 * would fall into the night waits for its end (playlist.js). A sleep is never longer than a day.
 * @param {{interval_min?: unknown, night?: unknown}} settings @param {boolean} paused @returns {Plan} */
export function planOf(settings, paused) {
  const interval = Math.max(1, Number(settings.interval_min) || 60);
  const night = /** @type {{start: string, end: string}|null} */ (settings.night ?? null);
  const dark = night ? (minutesOf(night.end) - minutesOf(night.start) + 1440) % 1440 : 0;
  let changes = 1440 / interval;
  if (dark) {
    // Minutes since a night's end; the last `dark` of each day are night.
    let at = 0;
    let count = 0;
    while (at < WALK_DAYS * 1440) {
      at += interval;
      if (at % 1440 >= 1440 - dark) at = Math.ceil(at / 1440) * 1440;
      count++;
    }
    changes = count / (at / 1440);
  }
  return { wakesPerDay: Math.max(1, changes), picturesPerDay: paused ? 0 : changes, paused };
}

/** When a frame that was last heard of then counts as silent. @param {number} at */
const silentFrom = (at) => at + 3 * DAY;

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
  const silent = now >= silentFrom(last.at);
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
    // The frame's own estimate swings from sync to sync: the range is what it said in the last two weeks, since its last charge.
    let since = points.length - 1;
    while (since > 0 && onBatteries(points[since - 1]) && (points[since].percent ?? 0) - (points[since - 1].percent ?? 0) < OWN_CHARGED && last.at - points[since - 1].at < 14 * DAY) since--;
    const left = points.slice(since).filter((p) => p.left !== undefined && p.left > 0).map((p) => p.at + Number(p.left) * 60_000);
    if (left.length && last.left !== undefined && last.left > 0 && onBatteries(last))
      empty = { likely: Math.round(median(left)), from: Math.min(...left), to: Math.max(...left) };
  } else if (last.usb === true || last.charging === true) learning = { reason: record.kind === null ? "kind" : "usb" };
  else if ((last.volts ?? 0) < CUTOFF_VOLTS) {
    percent = 0;
    empty = { likely: last.at, from: last.at, to: last.at };
  } else if (record.kind === null) learning = { reason: "kind" };
  else {
    const { kind } = record;
    const { cost: [wake, picture, day], sag, load, spread, typical, wakes, pictures: drawn, days } = costOf(points, kind);
    // Single readings jump a little. The last hours are one reading, a frame that wakes once a day has only its last.
    const recent = points.slice(-5).filter((p) => onBatteries(p) && p.volts !== undefined && last.at - p.at < SAG_MS && Math.abs(p.volts - (last.volts ?? 0)) < JUMP_VOLTS);
    percent = Math.min(100, percentOf(median(recent.map((p) => p.volts ?? 0)), kind) + sag * load);
    /** @param {number} mean @param {number} i @returns {Cost} */
    const told = (mean, i) => {
      const sd = 1.28 * Math.sqrt(Math.max(0, spread[i][i]));
      return { percent: round(mean, 4), low: round(Math.max(0, mean - sd), 4), high: round(mean + sd, 4) };
    };
    cost = { wake: { ...told(wake, 0), n: wakes }, picture: { ...told(picture, 1), n: drawn }, day: told(day, 2) };
    const rate = [plan?.wakesPerDay ?? 0, plan?.picturesPerDay ?? 0, 1];
    /** @param {number[]} each */
    const perDay = (each) => rate.reduce((sum, times, i) => sum + times * each[i], 0);
    const daily = perDay([wake, picture, day]);
    let spreadOf = 0;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) spreadOf += rate[i] * rate[j] * spread[i][j];
    const sd = 1.28 * Math.sqrt(Math.max(0, spreadOf));
    /** @param {number} left @param {number} each */
    const date = (left, each) => Math.round(last.at + (Math.max(0, left) / each) * DAY);
    const off = 1.28 * KINDS[kind].unsure;
    empty = {
      likely: date(percent, daily),
      from: date(percent - off, daily + sd),
      to: date(Math.min(100, percent + off), Math.max(daily - sd, daily / 3)),
    };
    const need = Math.min(14, Math.max(LEARN_DAYS, Math.ceil(LEARN_PERCENT / perDay(typical))));
    if (days < need) learning = { reason: "few-days", have: Math.floor(days * 10) / 10, need };
  }
  if (silent) {
    learning = { reason: "silent" };
    empty = null;
    cost = null;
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
    try {
      await mkdir(this.dir, { recursive: true });
    } catch (error) {
      this.deps.logger.warn(`[Frames] there is no place for the battery records, they last until the next restart: ${String(error)}`);
    }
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
    const number = (/** @type {unknown} */ value) => value === undefined || Number.isFinite(value);
    if (![line.volts, line.percent, line.left].every(number) || (line.volts === undefined && line.percent === undefined)) return;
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

  /** What the page says about the batteries. It counts once it is written, and fails if it cannot be.
   * @param {string} name @param {{kind?: Kind, fresh?: boolean}} batteries */
  async batteries(name, batteries) {
    const line = { at: this.deps.clock.now(), batteries };
    const written = this.writing.then(() => appendFile(this.#file(name), `${JSON.stringify(line)}\n`, { mode: 0o600 }));
    this.writing = written.catch(() => {});
    await written;
    this.#take(this.#record(name), line);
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
    const key = JSON.stringify([last?.at ?? 0, record.points.length, record.kind, record.since, client.settings.interval_min, client.settings.night, client.paused === true, last !== undefined && now >= silentFrom(last.at)]);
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
