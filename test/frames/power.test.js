// @ts-check
/** PIXD-218: the battery record of the frames, what a picture costs, and the date it is likely empty. */
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stack } from "../helpers/openpaper-stack.js";
import { costOf, FramePower, percentOf, planOf, powerOf, stretches } from "../../src/frames/power.js";

const DAY = 86_400_000;
const START = Date.parse("2026-12-22T08:00:00Z");
/** @param {number} percent @returns {number} the voltage of an alkaline set with that much left */
function voltsFor(percent) {
  let [low, high] = [3.9, 6.5];
  for (let i = 0; i < 40; i++) {
    const middle = (low + high) / 2;
    if (percentOf(middle, "alkaline") < percent) low = middle;
    else high = middle;
  }
  return low;
}
/** A frame that wakes every 15 minutes and draws on two days of three. Its voltage sags while it draws and recovers after.
 * @param {number} days @param {[number, number, number]} cost percent per wake-up, picture and day */
function life(days, [wake, picture, day]) {
  /** @type {import("../../src/frames/power.js").Point[]} */
  const points = [];
  let left = 100, sag = 0, tag = 0;
  for (let i = 0; i < days * 96 && left > 0; i++) {
    const draws = Math.floor(i / 96) % 3 !== 1;
    sag = sag * 0.97 + (draws ? 0.03 : 0);
    points.push({ at: START + i * 900_000, volts: voltsFor(left) - 0.12 * sag, usb: false, charging: false, tag: String(tag) });
    left -= wake + day / 96 + (draws ? picture : 0);
    if (draws) tag++;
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

test("frame battery: how often it wakes and draws follows interval, night and pause", () => {
  assert.deepEqual(planOf({ interval_min: 15, night: null }, false), { wakesPerDay: 96, picturesPerDay: 96, paused: false });
  assert.deepEqual(planOf({ interval_min: 30, night: { start: "23:00", end: "07:00" } }, true), { wakesPerDay: 32, picturesPerDay: 0, paused: true });
  assert.equal(planOf({ interval_min: 1440, night: { start: "23:00", end: "07:00" } }, false).wakesPerDay, 1);
  assert.equal(planOf({ interval_min: 2880, night: null }, false).wakesPerDay, 0.5);
});

test("frame battery: the cost is found from days, not from the sag of a busy hour, and the true date lies in the range told", () => {
  for (const cost of /** @type {Array<[number, number, number]>} */ ([[0.02, 0.05, 0.2], [0.04, 0.1, 0.4], [0.01, 0.03, 0.05]]))
    for (const days of [3, 7, 10]) {
      const { points, left } = life(days, cost);
      if (left < 5) continue;
      const now = points[points.length - 1].at;
      const power = powerOf({ kind: "alkaline", since: START, points }, { ...frame, now });
      const truly = now + (left / (96 * (cost[0] + cost[1]) + cost[2])) * DAY;
      assert.ok(power?.empty);
      const { from, to, likely } = power.empty;
      assert.ok(from <= truly && truly <= to, `${cost} after ${days} days: ${[from, truly, to].map((at) => ((at - now) / DAY).toFixed(1))}`);
      assert.ok(from <= likely && likely <= to);
      const found = costOf(points, "alkaline").cost;
      if (days >= 7) assert.ok(Math.abs(found[0] + found[1] - cost[0] - cost[1]) < 0.3 * (cost[0] + cost[1]), `${cost}: ${found}`);
      assert.deepEqual(power?.learning, days < 5 ? { reason: "few-days", have: 3, need: 5 } : null);
    }
});

test("frame battery: a shorter interval empties it sooner, a pause later", () => {
  const { points } = life(6, [0.02, 0.05, 0.2]);
  const at = (/** @type {number} */ interval_min, paused = false) => powerOf({ kind: "alkaline", since: null, points }, { ...frame, settings: { interval_min, night: null }, paused, now: points[points.length - 1].at })?.empty?.likely ?? 0;
  assert.ok(at(15) < at(15, true) && at(15) < at(60) && at(60) < at(1440));
});

test("frame battery: what cannot be known is not told: the kind of batteries, USB, a silent frame", () => {
  const { points } = life(6, [0.02, 0.05, 0.2]);
  const now = points[points.length - 1].at;
  const unknown = powerOf({ kind: null, since: null, points }, { ...frame, now });
  assert.deepEqual([unknown?.percent, unknown?.empty, unknown?.cost, unknown?.level, unknown?.learning], [null, null, null, "unknown", { reason: "kind" }]);
  const plugged = powerOf({ kind: "alkaline", since: null, points: [...points, { at: now + 1, volts: 6.7, usb: true, charging: false }] }, { ...frame, now });
  assert.deepEqual([plugged?.percent, plugged?.empty, plugged?.learning], [null, null, { reason: "usb" }]);
  const silent = powerOf({ kind: "alkaline", since: null, points }, { ...frame, now: now + 3 * DAY });
  assert.deepEqual([silent?.empty, silent?.learning], [null, { reason: "silent" }]);
  assert.ok(Number(silent?.percent) > 0);
  assert.equal(powerOf({ kind: null, since: null, points: [] }, { ...frame, now }), null);
});

test("frame battery: a charge or another set in between is no saving", () => {
  const { points } = life(4, [0.02, 0.05, 0.2]);
  const later = points.map((p) => ({ ...p, at: p.at + 4 * DAY + 900_000 }));
  assert.equal(stretches([...points, ...later]).length, 2);
  assert.equal(stretches([...points.slice(0, 5), { at: points[5].at, volts: 6.7, usb: true }, ...points.slice(6)]).length, 2);
  const [wake, picture] = costOf([...points, ...later], "alkaline").cost;
  assert.ok(wake + picture > 0.045 && wake + picture < 0.1, `${wake} ${picture}`);
});

test("frame battery: an Inkplate's own percentage and estimate are taken as they are", () => {
  const points = [[90, 285_114], [89, 267_959], [88, 162_918], [88, 181_034]].map(([percent, left], i) => ({ at: START + i * DAY, percent, left, volts: 4.08 }));
  const power = powerOf({ kind: null, since: null, points }, { type: "inkplate", settings: { interval_min: 10 }, paused: false, now: START + 3 * DAY });
  assert.deepEqual([power?.percent, power?.estimated, power?.level, power?.batteries, power?.cost, power?.plan, power?.learning], [88, false, "ok", null, null, null, null]);
  assert.equal(power?.empty?.from, START + 2 * DAY + 162_918 * 60_000);
  assert.equal(power?.empty?.to, START + 285_114 * 60_000);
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
  const { points } = life(1, [0.02, 0.05, 0.2]);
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

test("frame battery: a frame that reports often is recorded when something changed, or every six hours", async () => {
  const power = new FramePower({ dir: await mkdtemp(join(tmpdir(), "power-")), clock: clock(START), logger: quiet().logger });
  await power.load([]);
  for (let i = 0; i < 24 * 60; i++) power.told("ipad", { at: START + i * 60_000, percent: i < 600 ? 98 : 97, charging: false });
  assert.deepEqual(power.curve("ipad").map(({ at, percent }) => [(at - START) / 3_600_000, percent]), [[0, 98], [6, 98], [10, 97], [16, 97], [22, 97]]);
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
