/**
 * Every order of presses and pending requests of one display's loop (PIXD-223).
 *
 * The loop runs for real. Each request to the display, and the scene before
 * and after its picture, waits until the walk lets it go on, is refused, or a
 * person presses something first. A record beside it says what the person may
 * expect once everything is answered; it knows nothing of the loop's own
 * fields. States that look the same are walked once.
 *
 * Stories with fixed times missed an order in every review; this misses none
 * up to its number of presses. LOOP_PRESSES=4 (or 5) goes further.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DeviceError } from "../../src/core/errors.js";
import { loopRig } from "./runtime-fixture.js";

const MOST = Number(process.env.LOOP_PRESSES ?? 3);
/** All that goes on without an answer or the clock is done by then. */
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** @type {Record<string, {mode?: "play"|"pause"|"stop", scene?: string|null}|null>} null: the brightness, another one each time */
const PRESSES = { stop: { mode: "stop" }, play: { mode: "play" }, pause: { mode: "pause" }, nothing: { scene: null }, red: { scene: "red" }, blue: { scene: "blue" }, clock: { scene: "builtin:clock" }, level: null };
const ANSWER = "answer", REFUSE = "refuse";

/**
 * @typedef {object} Kind
 * @property {string|null} scene @property {"play"|"pause"} mode what it begins with
 * @property {boolean} [noBlank] it has no black picture: a blank fails (AWTRIX 0.98)
 * @property {boolean} [refuse] one request of each path may be refused
 * @property {boolean} [hours] it has screen times
 * @property {string[]} [first] pressed before the walk begins
 */

/** One path from the start: what waits there and what is wrong at its end; null: the state it comes to was seen before. @param {Kind} kind @param {string[]} path @param {Set<string>} seen */
async function walkTo(kind, path, seen) {
  /** What waits. @type {{op: string, go: (how: string) => void}|null} */ let gate = null;
  let gated = true, level = 40;
  const wait = (/** @type {string} */ op) => (gated ? new Promise((/** @type {(how: string) => void} */ go) => { gate = { op, go }; }) : Promise.resolve(ANSWER));
  const display = { on: true, picture: kind.scene ?? "old" };
  // The record. Everything is counted in presses: when the last Stop was given, and when the round began that the picture is from.
  const record = { presses: 0, stop: 0, stopBefore: 0, canTakeBack: false, round: 0, picture: 0 };
  let scene = kind.scene;
  const rig = loopRig(/** @type {any} */ ({ after() {} }), {
    target: { scene: kind.scene, mode: kind.mode, brightnessOverride: level },
    device: kind.hours ? { screenTimes: { from: "06:30", to: "18:00" } } : {},
    render: async (/** @type {any} */ sink) => {
      await wait("before the picture");
      await sink.show({ kind: "frame", frame: { width: 64, height: 64, rgb: new Uint8Array(64 * 64 * 3).fill(4) } });
      await wait("after the picture");
      return 1e9;
    },
  });
  const loop = /** @type {any} */ (rig.loop);
  const { driver, deps } = loop;
  const expect = deps.health.expect.bind(deps.health);
  // Said at the start of each round.
  deps.health.expect = (/** @type {any[]} */ ...args) => { record.round = record.presses; scene = loop.target.scene; return expect(...args); };
  const acquire = deps.scenes.acquire.bind(deps.scenes);
  deps.scenes.acquire = async (/** @type {string} */ key, /** @type {any[]} */ ...rest) => { const { device, ref, renderFrame, release } = await acquire(key, ...rest); return { scene: key, device, ref, renderFrame, release }; };
  /** @type {Record<string, (value: any) => void>} */
  const requests = {
    show: () => { display.picture = scene ?? "?"; record.picture = record.round; },
    activateBuiltin: (value) => { display.picture = value; display.on = true; record.picture = record.round; },
    setPower: (value) => { display.on = value; },
    blank: () => { if (kind.noBlank) throw new DeviceError("404"); display.picture = "black"; },
    reclaim: () => { display.on = true; },
    setBrightness: () => {},
  };
  for (const [op, act] of Object.entries(requests)) {
    const real = driver[op].bind(driver);
    driver[op] = async (/** @type {any} */ value) => {
      if (op === "blank" || op === "setPower" && !value) record.canTakeBack = false;
      if (await wait(op === "setPower" ? `${op} ${value}` : op) === REFUSE) { rig.options.unanswered = 1; throw new DeviceError("refused"); }
      act(value);
      return real(value);
    };
  }
  await turn();
  const go = async (how = ANSWER) => { const waits = gate; gate = null; waits?.go(how); await turn(); };
  const goAll = async () => { for (let i = 0; gate && i < 60; i++) await go(); };
  for (const step of path) {
    if (step === ANSWER || step === REFUSE) { await go(step); continue; }
    record.presses += 1;
    const patch = PRESSES[step], was = loop.target;
    if (patch?.mode === "stop" && was.mode !== "stop") {
      if (record.stop <= record.picture) { record.stopBefore = record.stop; record.canTakeBack = true; }
      record.stop = record.presses;
    }
    if (patch?.scene !== undefined && patch.scene !== was.scene) record.canTakeBack = false;
    // Taken back before anything was turned off, for the same choice: as if it had not been given. With nothing selected it holds,
    // however soon it reached the display.
    if (patch?.mode && patch.mode !== "stop" && was.mode === "stop" && was.scene && record.canTakeBack) { record.stop = record.stopBefore; record.canTakeBack = false; }
    loop.apply(patch ?? { brightnessOverride: level += 1 });
    await turn();
  }
  const waits = /** @type {{op: string}|null} */ (gate)?.op ?? null;
  const { target } = loop;
  const state = JSON.stringify([target.scene, target.mode, waits, display, scene, path.includes(REFUSE), rig.options.unanswered ?? 0, driver.ready,
    record.stop > record.picture, record.stop > record.round, record.stopBefore > record.picture, record.picture === record.round, record.round === record.presses, record.canTakeBack,
    loop.rest, loop.stopsKnown === loop.stops, loop.quietKey, loop.reinit, loop.dark, loop.retry, loop.pausedFrame, loop.errors, loop.lit, loop.probeAt === null, loop.instance?.scene ?? null, loop.appliedNative === level]);
  const known = seen.has(state);
  seen.add(state);
  if (!known) await goAll();
  // After a refusal it tries again by itself.
  if (!known && path.includes(REFUSE)) for (let i = 0; i < 6; i++) { await rig.clock.advance(15_000); await turn(); await goAll(); }
  const dark = target.mode === "stop" || !target.scene && record.stop > record.picture;
  const wrong = gate ? "it never comes to rest"
    : display.on === dark ? `it is ${dark ? "lit" : "dark"}`
      : !dark && target.scene && display.picture !== target.scene ? `it shows ${display.picture}` : null;
  // Thousands of them: the loop ends at its next step, its clock and its display go with it.
  gated = loop.running = false;
  loop.sleeper?.abort();
  rig.health.stop();
  return known ? null : { wrong, waits };
}

/** @param {Kind} kind @param {number} most presses */
async function walk(kind, most) {
  /** @type {Set<string>} */ const seen = new Set();
  /** @type {string[]} */ const wrong = [];
  /** @type {Array<{path: string[], presses: number}>} */ let edge = [{ path: kind.first ?? [], presses: 0 }];
  while (edge.length) {
    /** @type {typeof edge} */ const next = [];
    for (const { path, presses } of edge) {
      const at = await walkTo(kind, path, seen);
      if (!at) continue;
      if (at.wrong) wrong.push(`${path.join(", ")}: ${at.wrong}`);
      if (at.waits) next.push({ path: [...path, ANSWER], presses });
      if (at.waits && !at.waits.includes("the picture") && kind.refuse && !path.includes(REFUSE)) next.push({ path: [...path, REFUSE], presses });
      if (presses < most) for (const press of Object.keys(PRESSES)) next.push({ path: [...path, press], presses: presses + 1 });
    }
    edge = next;
  }
  return { states: seen.size, wrong };
}

/** @type {Array<[string, Kind, number]>} */
const KINDS = [
  ["a scene plays", { scene: "red", mode: "play", noBlank: true }, MOST],
  ["a scene is paused", { scene: "red", mode: "pause" }, MOST],
  ["one of its own modes", { scene: "builtin:clock", mode: "pause", noBlank: true }, MOST],
  ["nothing is selected", { scene: null, mode: "play", noBlank: true }, MOST],
  ["a scene plays and Stop was just given", { scene: "red", mode: "play", noBlank: true, first: ["stop"] }, MOST],
  ["with screen times", { scene: "red", mode: "play", hours: true }, MOST - 1],
  ["a request is refused", { scene: "red", mode: "play", noBlank: true, refuse: true }, MOST - 1],
  ["a request is refused, one of its own modes", { scene: "builtin:clock", mode: "play", refuse: true }, MOST - 1],
];
for (const [name, kind, most] of KINDS)
  test(`loop walk (PIXD-223), ${name}: whatever is pressed in whatever order, a display ends as the last presses ask, dark after a Stop until something chosen is shown`, async (t) => {
    const from = Date.now();
    const { states, wrong } = await walk(kind, most);
    t.diagnostic(`${states} states, ${Date.now() - from} ms`);
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of ${states} states`);
    assert.ok(states > 100);
  });
