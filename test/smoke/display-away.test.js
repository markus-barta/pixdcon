/**
 * PIXD-223: a Pixoo that goes away, refuses its level or whose pixdcon has a
 * clock that jumps, at random moments between random commands. Whatever
 * happened: a while later the display is as it was asked for last, and what
 * pixdcon sends has come to rest.
 *
 * The real render loop and the real driver; the display and the clock are here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { manualClock } from "../../src/core/clock.js";
import { createPixooDriver } from "../../src/drivers/pixoo-driver.js";
import { HealthModel } from "../../src/health/health-model.js";
import { PreviewStore } from "../../src/render/preview-store.js";
import { RenderLoop } from "../../src/render/render-loop.js";
import { deviceEntry, flush, healthConfig, logger, StubMqtt } from "./runtime-fixture.js";

const SEEDS = Number(process.env.PIXDCON2_AWAY_SEEDS) || 30;
/** Only the kind of story there was first: no pause, a frame every five seconds. */
const OLD = process.env.PIXDCON2_AWAY_OLD === "1";
const FROM = Number(process.env.PIXDCON2_AWAY_FROM) || 1;
/** Stories that ended wrong before PIXD-223 was through its fourth review. */
const TOLD = [71, 81, 92, 98, 122, 127, 139, 178, 252, 300, 326, 895, 1500, 4499, 4682, 5203, 5412, 6657, 6727, 7156, 8066, 8916, 8993, 9195];
const ONLY = process.env.PIXDCON2_AWAY_SEED;

/** @param {number} seed @returns {() => number} 0 to 1 */
const randomOf = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** A Pixoo as far as its screen goes. @param {() => number} now @param {boolean} says at a probe whether its screen is on (PIXD-225) */
function display(now, says) {
  const it = {
    says, away: false, closes: false, refuses: false,
    on: true, channel: 0, level: 100, picture: "own",
    // What pixdcon cannot know, or never looked after, is not asked of it below.
    /** Requests that got no answer while it was away. */
    missed: 0,
    /** Away and back between two requests, and its screen not switched since. */
    unseen: false,
    /** Turned on again since the last stop, with its level. */
    whole: true,
    /** pixdcon asked it since it was turned on and had its level, and heard nothing else than that it is on. */
    seen: false,
    /** What its screen was last switched to. */
    lit: true,
    /** Turned on; the level is still to come. */
    waking: false,
    /** It went away while it was on for good: nothing is sent again then for a built-in or no scene, only for the frames of a scene. */
    loose: true,
    /** The picture of a scene may stay: no stop since. Or a new start nobody saw brought its own. */
    dirty: true,
    /** @type {Array<{at: number, op: string, value: any}>} */
    log: [],
    /** @param {any} body @param {AbortSignal} signal */
    async answer(body, signal) {
      const op = body.Command.split("/")[1];
      if (it.away) {
        it.missed += 1;
        if (it.closes) throw new TypeError("fetch failed");
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      }
      it.log.push({ at: now(), op, value: body.OnOff ?? body.SelectIndex ?? body.Brightness ?? null });
      if (op === "OnOffScreen") {
        it.on = it.lit = it.waking = body.OnOff === 1;
        it.dirty = it.on && (it.dirty || it.unseen);
        it.unseen = false;
        it.seen = false;
        it.missed = 0;
        if (!it.on) it.whole = false;
        if (!it.whole) it.loose = false;
      }
      if (op === "SetIndex") it.channel = body.SelectIndex;
      if (op === "SetBrightness") {
        if (it.refuses) return { error_code: 7 };
        it.level = body.Brightness;
        if (it.waking) Object.assign(it, { whole: true, waking: false, loose: false });
      }
      if (op === "SendHttpGif") {
        it.dirty = Buffer.from(body.PicData, "base64").some((byte) => byte > 0);
        it.picture = it.dirty ? "frame" : "black";
      }
      if (op === "GetAllConf" && says) return { error_code: 0, LightSwitch: it.on ? 1 : 0 };
      return { error_code: 0 };
    },
    leaves() {
      if (it.seen) it.loose = true;
      Object.assign(it, { away: true, waking: false, missed: 0 });
    },
    /** @param {boolean} on */
    returns(on) {
      // The cloud channel, as a real one after a power cut. One that says that it is off is asked before pixdcon is done with it.
      Object.assign(it, { away: false, on, channel: 1, level: 100, picture: "own", unseen: it.missed === 0 && (it.seen || on || !says) });
      if (it.unseen && it.lit) it.loose = true;
    },
  };
  return it;
}

/** @param {import("node:test").TestContext} t @param {number} seed @param {boolean} says @param {boolean} old */
async function play(t, seed, says, old) {
  const random = randomOf(seed);
  const modes = old ? ["stop", "play"] : ["stop", "play", "pause"];
  const everyMs = old ? 5_000 : [500, 5_000, 90_000][seed % 3];
  const pick = (/** @type {any[]} */ list) => list[Math.floor(random() * list.length)];
  const manual = manualClock();
  let set = 0;
  const clock = { ...manual, now: () => manual.now() + set };
  const it = display(manual.now, says);
  const stub = t.mock.method(globalThis, "fetch", async (/** @type {string} */ _url, /** @type {any} */ init) => {
    const answer = await it.answer(JSON.parse(init.body), init.signal);
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  });
  const health = new HealthModel({ clock, logger, config: () => healthConfig });
  const device = deviceEntry("p", "pixoo", "display");
  health.register("p", { shadow: false, powerCycleMax: 0, plugTopic: null });
  const driver = createPixooDriver({ name: "p", address: "display", logger, clock });
  const { probe } = driver;
  driver.probe = async () => { const answer = await probe(); it.seen = it.on && it.whole && it.missed === 0; return answer; };
  const scene = {
    scene: "red", device: "p", ref: { scene: "red", device: "p", token: "one" },
    async renderFrame() { await sink.show({ kind: "frame", frame: { width: 64, height: 64, rgb: new Uint8Array(64 * 64 * 3).fill(4) } }); return everyMs; },
    async release() {},
  };
  /** @type {any} */
  let sink;
  const target = { scene: pick(["red", "builtin:clock", null]), mode: "play", brightnessOverride: 48 };
  const loop = new RenderLoop(/** @type {any} */ ({
    device: { ...device, output: "drive" }, driver, health, previews: new PreviewStore({ clock, logger }), mqtt: new StubMqtt(), clock, logger,
    scenes: { async acquire() { return scene; }, async release() {}, isCurrent: () => true },
    createSurface: async (/** @type {any} */ _, /** @type {any} */ surface) => { sink = surface; return { deviceName: "p" }; },
    report() {}, pastDay: () => null,
  }), /** @type {any} */ ({ ...target }));
  /** @type {string[]} */
  const story = [];
  const say = (/** @type {string} */ what) => story.push(`${((manual.now() - begun) / 1000).toFixed(1)} s: ${what}`);
  const begun = manual.now();
  let read = begun + 60_000;
  /** Half a second at a time, with the reading of the telemetry once a minute as in production. @param {number} ms */
  const pass = async (ms) => {
    for (const end = manual.now() + ms; manual.now() < end;) {
      await manual.advance(Math.min(500, end - manual.now()));
      if (manual.now() >= read) { read += 60_000; void driver.readTelemetry().catch(() => {}); }
      if (it.away && manual.now() >= back) { it.returns(random() < 0.7); say(`back, ${it.on ? "on" : "off"}`); }
      await flush();
    }
  };
  let back = 0;
  const leave = () => {
    if (it.away) return;
    it.leaves(); it.closes = random() < 0.3;
    back = manual.now() + 1_000 + random() * pick([3_000, 15_000, 60_000]);
    say(`away for ${((back - manual.now()) / 1000).toFixed(1)} s${it.closes ? ", closed" : ""}`);
  };
  const ask = (/** @type {any} */ patch) => { Object.assign(target, patch); say(JSON.stringify(patch)); loop.apply(patch); };
  const events = [
    leave,
    () => ask({ mode: pick(modes) }),
    () => ask({ mode: "stop" }),
    () => ask({ scene: pick(["red", "builtin:clock", null]) }),
    () => ask({ brightnessOverride: pick([20, 48, 70]) }),
    () => { set += pick([-3_600_000, 3_600_000, -40_000]); say("the clock is set"); },
    () => { it.refuses = !it.refuses; say(it.refuses ? "refuses levels" : "takes levels"); },
  ];
  try {
    loop.start(); await flush(); await pass(2_000);
    for (let i = 0; i < 6; i += 1) { pick(events)(); await pass(random() * pick([2_000, 12_000, 50_000])); }
    // What was asked last, perhaps while the display is away, or it goes away right after.
    if (random() < 0.7) { ask({ mode: "stop" }); await pass(random() * 15_000); }
    ask({ mode: pick(old ? ["stop", "play", "play"] : ["stop", "play", "play", "pause"]) });
    await pass(random() * 3_000);
    if (random() < 0.6) leave();
    await pass(random() * 30_000);
    it.refuses = false; say("nothing more happens");
    await pass(150_000);
    const from = it.log.length;
    await pass(65_000);
    const late = it.log.slice(from).filter((entry) => entry.op !== "GetAllConf");
    const told = `seed ${seed}${old ? ", old" : ""}${says ? ", says whether it is on" : ""}\n  ${story.join("\n  ")}\n  asked for ${JSON.stringify(target)}, is ${JSON.stringify({ on: it.on, level: it.level, channel: it.channel, picture: it.picture })}`;
    const switches = late.filter((entry) => entry.op !== "SendHttpGif" && entry.op !== "ResetHttpGifId");
    assert.deepEqual(switches, [], `nothing is switched again and again: ${told}`);
    if (target.mode === "stop") {
      // One that says that it is on is turned off, whether anybody saw it go or not.
      if (!it.unseen || says) assert.equal(it.on, false, `dark: ${told}`);
      assert.deepEqual(late, [], `and left alone: ${told}`);
    } else if (target.scene === "red" && target.mode === "play") {
      if (!it.unseen) assert.deepEqual([it.on, it.level, it.channel, it.picture], [true, target.brightnessOverride, 3, "frame"], told);
    } else if (!it.loose) {
      assert.deepEqual([it.on, it.level], [true, target.brightnessOverride], told);
      if (target.scene === "red") assert.deepEqual([it.channel, it.picture], [3, "frame"], told);
      else if (target.scene) assert.equal(it.channel, 0, told);
      else if (!it.dirty) assert.deepEqual([it.channel, it.picture], [3, "black"], told);
    }
    return { mode: target.mode, scene: target.scene, asked: target.mode === "stop" ? !it.unseen || says : target.scene === "red" && target.mode === "play" ? !it.unseen : !it.loose };
  } finally {
    const stopped = loop.stop({ deadlineMs: 5 }); await manual.advance(6); await stopped; await driver.close();
    stub.mock.restore();
  }
}

test("PIXD-223: whatever happens between a display and pixdcon, it is as it was asked for last, and is then left alone", async (t) => {
  /** @type {Record<string, number>} */
  const asked = {};
  /** @type {string[]} */
  const wrong = [];
  const seeds = ONLY ? [Number(ONLY)] : [...new Set([...TOLD, ...Array.from({ length: SEEDS }, (_, i) => FROM + i)])];
  const stories = seeds.flatMap((seed) => (OLD || TOLD.includes(seed) ? [true] : []).concat(OLD ? [] : [false])
    .flatMap((old) => [false, true].map((says) => ({ seed, says, old }))));
  for (const { seed, says, old } of stories) {
    let end;
    try { end = await play(t, seed, says, old); }
    catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      wrong.push(error.message);
      continue;
    }
    const kind = end.mode === "stop" ? "stop" : String(end.scene);
    if (end.asked) asked[kind] = (asked[kind] ?? 0) + 1;
  }
  assert.equal(wrong.length, 0, `${wrong.length} stories end wrong\n${wrong.slice(0, 5).join("\n")}${wrong.slice(5).map((each) => `\n${each.split("\n")[0]}`).join("")}`);
  // That it looked, and did not excuse itself each time.
  if (!ONLY) for (const kind of ["stop", "red", "builtin:clock", "null"]) assert.ok((asked[kind] ?? 0) >= 3, `${kind}: ${JSON.stringify(asked)}`);
});
