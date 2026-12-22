// @ts-check
/** PIXD-218: the battery record of the frames, what a picture costs, and the date it is likely empty. */
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stack } from "../helpers/openpaper-stack.js";
import { framePosition } from "../../src/frames/playlist.js";
import { costOf, FramePower, percentOf, planOf, powerOf, stretches } from "../../src/frames/power.js";

const DAY = 86_400_000;
const START = Date.parse("2026-12-22T08:00:00Z");
/** @param {number} percent @returns {number} the voltage of an alkaline set with that much left */
function voltsFor(percent) {
  let [low, high] = [3.9, 6.7];
  for (let i = 0; i < 40; i++) {
    const middle = (low + high) / 2;
    if (percentOf(middle, "alkaline") < percent) low = middle;
    else high = middle;
  }
  return low;
}
/** A frame's life in phases of so many days at an interval, drawing or not. Its voltage sags while it is busy and recovers after.
 * @param {Array<[number, number, boolean]>} phases @param {[number, number, number]} cost percent per wake-up, picture and day
 * @param {{sag?: number, start?: number}} [o] volts at 96 pictures a day */
function life(phases, [wake, picture, day], { sag = 0.12, start = 95 } = {}) {
  /** @type {import("../../src/frames/power.js").Point[]} */
  const points = [];
  let [left, tag, busy, at] = [start, 0, 0, START];
  for (const [days, interval, draws] of phases)
    for (let k = 0; k < (days * 1440) / interval && left > 0; k++) {
      points.push({ at, volts: voltsFor(left) - (sag * busy) / 96, usb: false, charging: false, tag: String(tag) });
      left -= wake + (day * interval) / 1440 + (draws ? picture : 0);
      if (draws) tag++;
      busy = (busy + (draws ? 3 : 0)) * Math.exp(-interval / 480);
      at += interval * 60_000;
    }
  return { points, left };
}
const frame = { type: "openpaper", settings: { interval_min: 15, night: null }, paused: false };
const clock = (/** @type {number} */ at) => /** @type {any} */ ({ at, now() { return this.at; } });
/** @returns {{said: string[], logger: any}} */
const quiet = () => { const said = /** @type {string[]} */ ([]); const log = (/** @type {string} */ text) => said.push(text); return { said, logger: { info: log, warn: log, error: log, debug: log } }; };

test("frame battery (PIXD-218): percent falls with the voltage, for each kind, from full to empty", () => {
  for (const kind of /** @type {const} */ (["alkaline", "lithium", "nimh"])) {
    assert.equal(percentOf(7.2, kind), 100);
    assert.equal(percentOf(3.9, kind), 0);
    let before = 100;
    for (let volts = 7.2; volts > 3.9; volts -= 0.01) {
      const percent = percentOf(volts, kind);
      assert.ok(percent <= before && percent >= 0, `${kind} ${volts.toFixed(2)}`);
      before = percent;
    }
  }
});

test("frame battery: how often it wakes and draws is what the schedule does, with night hours, pause and long intervals", () => {
  for (const interval_min of [5, 15, 60, 180, 500, 720, 1000, 1440])
    for (const night of [null, { start: "23:00", end: "07:00" }, { start: "13:00", end: "14:30" }]) {
      let at = START;
      let count = 0;
      while ((at = framePosition({ shownAt: at, now: at, intervalMin: interval_min, night, tz: "Europe/Vienna" }).nextAt ?? Infinity) < START + 20 * DAY) count++;
      const { picturesPerDay } = planOf({ interval_min, night }, false);
      assert.ok(Math.abs(count / 20 - picturesPerDay) <= Math.max(0.2, picturesPerDay * 0.03), `${interval_min} ${night?.start}: ${count / 20} ${picturesPerDay}`);
    }
  assert.deepEqual(planOf({ interval_min: 30, night: { start: "23:00", end: "07:00" } }, true), { wakesPerDay: 32, picturesPerDay: 0, paused: true });
  assert.deepEqual(planOf({ interval_min: 2880, night: null }, false), { wakesPerDay: 1, picturesPerDay: 0.5, paused: false }, "a sleep is never longer than a day");
});

test("frame battery: the true date lies in the range told, also after a change of pace and with a deep sag", () => {
  /** @type {Array<[Array<[number, number, boolean]>, {sag?: number, start?: number}]>} */
  const lives = [
    [[[7, 15, true]], {}], [[[1, 15, true], [1, 15, false], [4, 15, true]], {}], [[[30, 1440, true]], {}],
    [[[15, 60, true], [15, 1440, true]], {}], [[[15, 60, true], [15, 1440, true]], { sag: 0.4 }], [[[3, 15, true], [20, 180, true]], {}],
  ];
  for (const cost of /** @type {Array<[number, number, number]>} */ ([[0.02, 0.055, 0.45], [0.01, 0.03, 0.2]]))
    for (const [phases, o] of lives) {
      const { points, left } = life(phases, cost, o);
      const now = points[points.length - 1].at;
      const [, interval_min] = phases[phases.length - 1];
      const power = powerOf({ kind: "alkaline", since: START, points }, { ...frame, settings: { interval_min, night: null }, now });
      const truly = now + (left / ((1440 / interval_min) * (cost[0] + cost[1]) + cost[2])) * DAY;
      const said = `${cost} ${JSON.stringify(phases)} ${JSON.stringify(o)}`;
      assert.ok(power?.empty, said);
      const { from, to, likely } = power.empty;
      assert.ok(from <= truly && truly <= to, `${said}: ${[from, truly, to].map((at) => ((at - now) / DAY).toFixed(1))}`);
      assert.ok(from <= likely && likely <= to);
      assert.ok(Math.abs(Number(power.percent) - left) < 6, `${said}: ${power.percent} for ${left.toFixed(0)}`);
    }
});

test("frame battery: the first days say that they are rough; a full set teaches nothing before its voltage falls", () => {
  const learning = (/** @type {ReturnType<typeof life>} */ { points }) => powerOf({ kind: "alkaline", since: null, points }, { ...frame, now: points[points.length - 1].at })?.learning;
  assert.deepEqual(learning(life([[3, 15, true]], [0.02, 0.05, 0.4])), { reason: "few-days", have: 2, need: 5 });
  assert.equal(learning(life([[7, 15, true]], [0.02, 0.05, 0.4])), null);
  const full = Array.from({ length: 30 }, (_, i) => ({ at: START + i * DAY, volts: 6.8 - i * 0.003, usb: false, tag: String(i) }));
  const power = powerOf({ kind: "alkaline", since: null, points: full }, { ...frame, settings: { interval_min: 1440, night: null }, now: START + 29 * DAY });
  assert.deepEqual([power?.percent, power?.learning?.reason, power?.learning?.have], [100, "few-days", 0]);
  const typical = costOf([], "alkaline").cost;
  assert.deepEqual(costOf(full, "alkaline").cost, typical);
  // Eight hours a day on USB: no day can be compared with another.
  const plugged = Array.from({ length: 8 * 24 }, (_, i) => ({ at: START + i * 3_600_000, volts: i % 24 < 16 ? 6.2 : 6.7, usb: i % 24 >= 16, tag: String(i) }));
  assert.equal(costOf(plugged, "alkaline").days, 0);
});

test("frame battery: below the voltage at which the frame stops it is empty, whatever the last days said and the kind is", () => {
  const points = [4.72, 4.68, 4.64, 4.3, 3.99].map((volts, i) => ({ at: START + i * DAY, volts, usb: false, tag: String(i) }));
  for (const kind of /** @type {const} */ (["alkaline", null])) {
    const power = powerOf({ kind, since: null, points }, { ...frame, now: START + 4 * DAY });
    assert.deepEqual([power?.percent, power?.level, power?.empty?.to], [0, "critical", START + 4 * DAY]);
  }
  const falling = powerOf({ kind: "alkaline", since: null, points: points.slice(0, 4) }, { ...frame, now: START + 3 * DAY });
  assert.ok(Number(falling?.percent) <= 5, `${falling?.percent}`);
});

test("frame battery: many stretches cost no time", () => {
  let at = START;
  const points = Array.from({ length: 20_000 }, (_, i) => ({ at: (at += 3_600_000), volts: i % 24 < 20 ? 6.3 : 6.7, usb: i % 24 >= 20, tag: String(i) }));
  const before = performance.now();
  costOf(points, "alkaline");
  assert.ok(performance.now() - before < 500);
});

test("frame battery: a shorter interval empties it sooner, a pause later", () => {
  const { points } = life([[7, 15, true]], [0.02, 0.05, 0.4]);
  const at = (/** @type {number} */ interval_min, paused = false) => powerOf({ kind: "alkaline", since: null, points }, { ...frame, settings: { interval_min, night: null }, paused, now: points[points.length - 1].at })?.empty?.likely ?? 0;
  assert.ok(at(15) < at(15, true) && at(15) < at(60) && at(60) < at(1440));
});

test("frame battery: what cannot be known is not told: the kind of batteries, USB, a silent frame", () => {
  const { points } = life([[7, 15, true]], [0.02, 0.05, 0.4]);
  const now = points[points.length - 1].at;
  const unknown = powerOf({ kind: null, since: null, points }, { ...frame, now });
  assert.deepEqual([unknown?.percent, unknown?.empty, unknown?.cost, unknown?.level, unknown?.learning], [null, null, null, "unknown", { reason: "kind" }]);
  const plugged = powerOf({ kind: "alkaline", since: null, points: [...points, { at: now + 1, volts: 6.7, usb: true, charging: false }] }, { ...frame, now });
  assert.deepEqual([plugged?.percent, plugged?.empty, plugged?.learning], [null, null, { reason: "usb" }]);
  const silent = powerOf({ kind: "alkaline", since: null, points }, { ...frame, now: now + 3 * DAY });
  assert.deepEqual([silent?.empty, silent?.cost, silent?.learning], [null, null, { reason: "silent" }]);
  assert.ok(Number(silent?.percent) > 0);
  assert.equal(powerOf({ kind: null, since: null, points: [] }, { ...frame, now }), null);
});

test("frame battery: a charge or another set in between is no saving", () => {
  const { points } = life([[4, 15, true]], [0.02, 0.05, 0.4]);
  const later = points.map((p) => ({ ...p, at: p.at + 4 * DAY + 900_000 }));
  assert.equal(stretches([...points, ...later]).length, 2);
  assert.equal(stretches([...points.slice(0, 5), { at: points[5].at, volts: 6.7, usb: true }, ...points.slice(6)]).length, 2);
  const [wake, picture] = costOf([...points, ...later], "alkaline").cost;
  assert.ok(wake + picture > 0.05 && wake + picture < 0.1, `${wake} ${picture}`);
});

test("frame battery: an Inkplate's own percentage and estimate are taken as they are", () => {
  const points = [[90, 285_114], [89, 267_959], [88, 162_918], [88, 181_034]].map(([percent, left], i) => ({ at: START + i * DAY, percent, left, volts: 4.08 }));
  const power = powerOf({ kind: null, since: null, points }, { type: "inkplate", settings: { interval_min: 10 }, paused: false, now: START + 3 * DAY });
  assert.deepEqual([power?.percent, power?.estimated, power?.level, power?.batteries, power?.cost, power?.plan, power?.learning], [88, false, "ok", null, null, null, null]);
  assert.equal(power?.empty?.from, START + 2 * DAY + 162_918 * 60_000);
  assert.equal(power?.empty?.to, START + 285_114 * 60_000);
  const charged = [...[0, 1, 2].map((i) => ({ at: START + i * DAY, percent: 5 - i, left: 1440 })), { at: START + 2.5 * DAY, percent: 99, left: 300_000 }];
  assert.equal(powerOf({ kind: null, since: null, points: charged }, { type: "inkplate", settings: {}, paused: false, now: START + 3 * DAY })?.empty?.from, START + 2.5 * DAY + 300_000 * 60_000, "nothing from before the charge");
});

test("frame battery: the record survives a restart and a line torn by a power cut; new batteries start it anew, and keep their kind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "power-"));
  const { logger, said } = quiet();
  const time = clock(START);
  const open = async () => { const power = new FramePower({ dir, clock: time, logger }); await power.load(["op", "ink"]); return power; };
  const client = { type: "openpaper", settings: { interval_min: 15, night: null } };
  let power = await open();
  assert.equal(power.of("op", client), null);
  await power.batteries("op", { kind: "alkaline" });
  assert.equal(power.of("op", client)?.learning?.reason, "few-days", "told before it woke");
  const { points } = life([[1, 15, true]], [0.02, 0.05, 0.4]);
  for (const point of points) { power.woke("op", point); power.woke("op", point); }
  power.woke("op", { at: START + 2 * DAY });
  await power.stop();
  const file = join(dir, "power", "op.jsonl");
  await appendFile(file, '{"at":17979');
  time.at = points[points.length - 1].at;
  power = await open();
  const read = power.of("op", client);
  assert.equal(read?.record.wakes, 96);
  assert.equal(read?.record.pictures, 95);
  assert.equal(read?.batteries?.kind, "alkaline");
  assert.equal((await readFile(file, "utf8")).split("\n").filter((line) => line && !line.endsWith("}")).length, 0, "the torn line is gone");
  assert.equal(power.curve("op", 40).length, 40);
  assert.equal(power.curve("op", 40)[39].at, points[95].at);
  await power.batteries("op", { fresh: true });
  power.woke("op", { at: time.at + 900_000, volts: 6.4, usb: false });
  await power.stop();
  power = await open();
  assert.deepEqual([power.of("op", client)?.record.wakes, power.of("op", client)?.batteries], [1, { kind: "alkaline", cells: 4, since: time.at }]);
  power.forget("op");
  await power.stop();
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.deepEqual(said, []);
  await writeFile(join(dir, "power", "ink.jsonl"), "nonsense\n[1]\nnull\n");
  assert.equal((await open()).of("ink", { type: "inkplate", settings: {} }), null);
});

test("frame battery: a frame that reports often is recorded when something changed, or every hour", async () => {
  const power = new FramePower({ dir: await mkdtemp(join(tmpdir(), "power-")), clock: clock(START), logger: quiet().logger });
  await power.load([]);
  for (let i = 0; i < 4 * 60; i++) power.told("ipad", { at: START + i * 60_000, percent: i < 90 ? 98 : 97, charging: false });
  assert.deepEqual(power.curve("ipad").map(({ at, percent }) => [(at - START) / 3_600_000, percent]), [[0, 98], [1, 98], [1.5, 97], [2.5, 97], [3.5, 97]]);
  await power.stop();
});

test("frame battery: a real frame's wake-ups through the API: one point each, a drawn picture counted, kind and new batteries told", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 15, night: null });
  const wake = (/** @type {number} */ millivolts, usb = "0") => s.device.wake({ headers: { "X-OpenPaper-USB-Connected": usb, "X-OpenPaper-Battery-Millivolts": String(millivolts), "X-OpenPaper-Charging": "0" } });
  const view = async () => (await s.call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "paper").power;
  assert.equal(await view(), null, "it never woke");
  for (let i = 0; i < 5; i++) {
    await wake(6400 - 5 * i);
    s.clock.advance(15 * 60_000);
  }
  const learning = await view();
  assert.deepEqual([learning.percent, learning.volts, learning.learning], [null, 6.38, { reason: "kind" }]);
  const { points } = (await s.call("GET", "/api/v2/frames/clients/paper/power")).body;
  assert.deepEqual(points.map((/** @type {any} */ p) => p.volts), [6.4, 6.395, 6.39, 6.385, 6.38]);
  assert.ok(points.filter((/** @type {any} */ p) => p.drew).length >= 4, "it drew at its wake-ups");
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/power", { batteries: { kind: "potato" } })).status, 400);
  assert.equal((await s.call("POST", "/api/v2/frames/clients/paper/power", {})).status, 400);
  const told = (await s.call("POST", "/api/v2/frames/clients/paper/power", { batteries: { kind: "alkaline" } })).body.power;
  assert.ok(told.percent > 90 && told.empty.from < told.empty.likely && told.empty.likely < told.empty.to);
  await s.restart();
  assert.deepEqual((await view()).percent, told.percent);
  await wake(6700, "1");
  assert.deepEqual((await view()).learning, { reason: "usb" });
  const fresh = (await s.call("POST", "/api/v2/frames/clients/paper/power", { batteries: { fresh: true } })).body.power;
  assert.deepEqual([fresh.percent, fresh.record.wakes, fresh.batteries.kind], [null, 0, "alkaline"]);
  assert.equal((await s.call("GET", "/api/v2/frames/clients/nobody/power")).status, 404);
});

test("frame battery: a place that cannot be written never keeps the frames from starting; what the page says is refused then, not lost", async () => {
  const dir = await mkdtemp(join(tmpdir(), "power-"));
  await writeFile(join(dir, "power"), "in the way");
  const { said, logger } = quiet();
  const power = new FramePower({ dir, clock: clock(START), logger });
  await power.load(["op"]);
  power.woke("op", { at: START, volts: 6.2, usb: false });
  await power.stop();
  const client = { type: "openpaper", settings: { interval_min: 15 } };
  assert.equal(power.of("op", client)?.volts, 6.2);
  assert.ok(said.length >= 2);
  await assert.rejects(power.batteries("op", { fresh: true }));
  assert.equal(power.of("op", client)?.record.wakes, 1, "the record is not started anew");
});

test("frame battery: an Inkplate's report without a battery repeats no old reading; a failed fetch is no picture; a name used again starts anew", async (t) => {
  const s = await stack(t);
  const { clients } = s.frames();
  clients.clients.set("ink", /** @type {any} */ ({ ...structuredClone(clients.get("paper")), type: "inkplate", commands: [], tokenSha256: "" }));
  clients.report("ink", { battery: { v: 4.1, pct: 70, left_min: 9000 } });
  s.clock.advance(7 * 3_600_000);
  clients.report("ink", { done: [] });
  assert.equal(clients.power.curve("ink").length, 1);
  const { power } = clients;
  ["a", "", "b"].forEach((tag, i) => power.woke("paper", { at: START + i * 1000, volts: 6.2, usb: false, tag }));
  assert.equal(power.of("paper", clients.get("paper"))?.record.pictures, 1);
  await s.call("DELETE", "/api/v2/frames/clients/paper");
  await power.stop();
  await writeFile(join(s.dir, "power", "paper.jsonl"), '{"at":1,"volts":5}\n{"at":2}\n');
  await s.call("POST", "/api/v2/frames/openpaper", { name: "paper", room: "Room" });
  await s.restart();
  assert.equal(s.frames().clients.power.of("paper", s.frames().clients.get("paper")), null);
});
