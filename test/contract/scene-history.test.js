/**
 * PIXD-206: a past day on a display. The state alone (state/scene-history.js)
 * on a manual clock, then the route, the view, the scene's context and the
 * render loop together over loopback.
 *
 * Owner: core/state worker.
 */

import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { manualClock, systemClock } from "../../src/core/clock.js";
import { HISTORY_MS, SceneHistory } from "../../src/state/scene-history.js";
import { startStack, waitFor } from "../helpers/harness.js";

process.env.TZ = "Europe/Vienna";

const MINUTE = 60_000;
const NOON = Date.parse("2026-12-22T12:00:00+01:00");
const OFFER = { scene: "s", first: "2020-01-01" };

/** @param {number} [now] */
function world(now = NOON) {
  const clock = manualClock(now);
  /** @type {string[]} */
  const changes = [];
  /** @type {import("../../src/types.js").HistoryView|null} */
  let view = null;
  /** @type {typeof OFFER|null} */
  let offered = OFFER;
  const compute = () => {
    view = history.resolve("d", offered);
    history.deliver("d");
  };
  const history = new SceneHistory({
    clock,
    changed: (device) => {
      changes.push(device);
      compute();
    },
  });
  compute();
  return {
    clock,
    history,
    changes,
    view: () => /** @type {import("../../src/types.js").HistoryView} */ (view),
    /** @param {unknown} day */
    choose(day) {
      history.choose("d", day);
      compute();
    },
    /** @param {typeof OFFER|null} next */
    offer(next) {
      offered = next;
      compute();
    },
  };
}

/** @param {string} token @param {string} [scene] */
const ref = (token, scene = "s") => ({ scene, device: "d", token });

/** A scene instance in service. @param {ReturnType<typeof world>} w @param {string} token @param {string} [scene] */
function serving(w, token, scene) {
  const context = w.history.context(ref(token, scene));
  context.installed();
  return context;
}

/** @param {() => unknown} act @param {number} status @param {string} code */
const refused = (act, status, code) =>
  assert.throws(act, (/** @type {any} */ error) => error.statusCode === status && error.code === code);

test("scene history: only a real past day the scene has is taken; a refused one changes nothing", () => {
  const w = world();
  assert.deepEqual(w.view(), { day: null, until: null, first: "2020-01-01", last: "2026-12-21", state: "today", message: null });
  for (const day of [undefined, "", "2026-2-3", "2026-02-30", "2026-13-01", "03.12.2026", 20261203, {}, ["2026-12-03"], "2026-12-22", "2026-12-23", "2019-12-31", "0000-00-00"])
    refused(() => w.choose(day), 400, "invalid_day");
  assert.equal(w.view().day, null);
  for (const day of ["2020-01-01", "2024-02-29", "2026-12-21"]) {
    w.choose(day);
    assert.equal(w.view().day, day);
  }
  w.offer(null);
  assert.equal(w.view(), null);
  refused(() => w.choose("2026-12-03"), 409, "no_history");
  refused(() => w.choose(null), 409, "no_history");
});

test("scene history: today comes back 30 minutes after the last choice, by the clock alone", async () => {
  const w = world();
  const scene = serving(w, "one");
  /** @type {Array<string|null>} */
  const told = [];
  scene.subscribe((day) => told.push(day));
  w.choose("2026-12-03");
  assert.equal(w.view().state, "loading");
  assert.equal(w.view().until, new Date(NOON + HISTORY_MS).toISOString());
  scene.report({ day: "2026-12-03", state: "ready" });
  await w.clock.advance(20 * MINUTE);
  w.choose("2026-12-03"); // the same day again: longer, and nothing to load
  assert.equal(w.view().state, "ready");
  await w.clock.advance(HISTORY_MS - 1);
  assert.equal(scene.day, "2026-12-03");
  await w.clock.advance(1);
  assert.deepEqual([w.view().day, w.view().until, w.view().state, scene.day], [null, null, "today", null]);
  assert.deepEqual(told, ["2026-12-03", null]);
});

test("scene history: yesterday moves on at local midnight, also over a day of 25 hours; stop() leaves no timer", async () => {
  const w = world(Date.parse("2026-10-24T23:59:00+02:00"));
  assert.equal(w.view().last, "2026-10-23");
  await w.clock.advance(MINUTE);
  assert.equal(w.view().last, "2026-10-24");
  await w.clock.advance(24 * 60 * MINUTE);
  assert.equal(w.view().last, "2026-10-24", "the 25th still has an hour");
  await w.clock.advance(60 * MINUTE);
  assert.equal(w.view().last, "2026-10-25");
  w.history.stop();
  assert.equal(w.clock.pending(), 0);
});

test("scene history: a report counts for the chosen day only, and a day that failed is asked for again on the next choice", () => {
  const w = world();
  const scene = serving(w, "one");
  /** @type {Array<string|null>} */
  const told = [];
  scene.subscribe((day) => told.push(day));
  w.choose("2026-12-03");
  w.choose("2026-12-04");
  scene.report({ day: "2026-12-03", state: "ready" });
  assert.equal(w.view().state, "loading", "the answer of the day before the last choice");
  scene.report({ day: "2026-12-04", state: "failed", message: "no answer" });
  assert.deepEqual([w.view().state, w.view().message], ["failed", "no answer"]);
  w.choose("2026-12-04");
  assert.deepEqual([w.view().state, w.view().message], ["loading", null]);
  assert.deepEqual(told, ["2026-12-03", "2026-12-04", "2026-12-04"]);
  w.choose(null);
  scene.report({ day: "2026-12-04", state: "ready" });
  assert.equal(w.view().state, "today");
});

test("scene history: another scene, a stop and a replaced instance bring today back; a replacement that never served does not", () => {
  const w = world();
  const running = serving(w, "one");
  w.choose("2026-12-03");
  const failed = w.history.context(ref("two"));
  assert.equal(failed.day, "2026-12-03");
  failed.close();
  assert.equal(w.view().day, "2026-12-03");
  running.close();
  assert.equal(w.view().day, null);
  assert.equal(running.day, null);
  running.report({ day: "2026-12-03", state: "ready" });

  const other = serving(w, "three", "t");
  w.choose("2026-12-03");
  assert.equal(other.day, null, "the day belongs to the scene it was chosen for");
  w.offer({ scene: "t", first: "2020-01-01" });
  assert.equal(w.view().day, null);
  w.choose("2026-12-04");
  w.offer(null);
  w.offer({ scene: "t", first: "2020-01-01" });
  assert.equal(w.view().day, null, "stopped and started again");
  w.choose("2026-12-04");
  w.history.back("d");
  assert.equal(w.view().day, null, "another display runtime");
});

test("scene history: of two reloads that overlap, the superseded one neither resets nor speaks for the day its successor shows", () => {
  const w = world();
  const first = serving(w, "one");
  w.choose("2026-12-03");
  const superseded = w.history.context(ref("two"));
  const last = w.history.context(ref("three"));
  last.installed();
  assert.equal(w.view().day, null, "the replaced instance took its day along");
  w.choose("2026-12-04");
  superseded.report({ day: "2026-12-04", state: "failed", message: "from the superseded one" });
  first.report({ day: "2026-12-04", state: "no_data" });
  assert.equal(w.view().state, "loading");
  superseded.close();
  first.close();
  assert.equal(w.view().day, "2026-12-04");
  last.report({ day: "2026-12-04", state: "ready" });
  assert.equal(w.view().state, "ready");
  last.close();
  assert.equal(w.view().day, null);
});

test("scene history: what an instance reports during its init counts once it is installed", () => {
  const w = world();
  w.choose("2026-12-03");
  const scene = w.history.context(ref("one"));
  scene.report({ day: "2026-12-03", state: "ready" });
  assert.equal(w.view().state, "loading");
  scene.installed();
  assert.deepEqual([w.view().day, w.view().state], ["2026-12-03", "ready"]);
});

// --- the whole way ------------------------------------------------------------

/** Real waits for the loops, except for the long ones, which advance() brings. */
function hybridClock() {
  const real = systemClock();
  const long = manualClock(NOON);
  let offset = NOON - Date.now();
  return {
    ...real,
    now: () => Date.now() + offset,
    /** @param {number} ms @param {AbortSignal} [signal] */
    sleep: (ms, signal) => (ms > 5 * MINUTE ? long : real).sleep(ms, signal),
    /** @param {number} ms */
    leap: async (ms) => {
      offset += ms;
      await long.advance(ms);
    },
  };
}

const SOURCE = `const seen = globalThis.__pixd206 ??= { contexts: [], drawn: [] };
export default {
  name: "Past", deviceType: "pixoo", history: { first: "2020-01-01" },
  async init(ctx) { this.ctx = ctx; seen.contexts.push(ctx); await seen.gate?.(seen.contexts.length); ctx.history.subscribe((day) => { if (day) ctx.history.report({ day, state: "ready" }); }); },
  async render(device) { seen.drawn.push(this.ctx.history.day); await device.clear(); if (seen.drawn.at(-1)) await device.drawLineRgba([0, 0], [9, 0], [255, 0, 0, 255]); await device.push(); return 1000; },
};`;

test("scene history: PUT …/history over the running stack", async (t) => {
  const clock = hybridClock();
  /** @type {{contexts: any[], drawn: Array<string|null>, gate: ((instance: number) => Promise<void>|undefined)|null}} gate holds an init */
  const seen = { contexts: [], drawn: [], gate: null };
  /** @type {any} */ (globalThis).__pixd206 = seen;
  t.after(() => delete (/** @type {any} */ (globalThis).__pixd206));
  let file = "";
  const stack = await startStack(t, {
    clock: /** @type {any} */ (clock),
    mqtt: false,
    async prepare({ config, dataDir }) {
      file = join(dataDir, "past.js");
      await writeFile(file, SOURCE);
      config.scenes.past = { path: file };
      config.scenes.past2 = { path: file };
      config.devices[0].scene = "past";
    },
  });
  const url = "/api/v2/devices/pixoo-t";
  /** @param {unknown} body @param {string} [device] */
  const put = (body, device = "pixoo-t") => stack.api(`/api/v2/devices/${device}/history`, { method: "PUT", body });
  const view = () => stack.app.modules.state.view("pixoo-t");
  const drawn = () => seen.drawn.at(-1);
  /** The display shows a picture of a past day. */
  const red = () => stack.pixoo.state().lastFrame?.[0] === 255;
  await waitFor(() => seen.drawn.length > 0, "first frame");
  const configBefore = await readFile(stack.configPath, "utf8");
  /** @type {any[]} */
  const events = [];
  stack.app.modules.state.on("device", (/** @type {any} */ v) => events.push(v));

  await t.test("errors", async () => {
    for (const body of [{}, { day: "2026-12-22" }, { day: "2019-01-01" }, { day: "x" }, { day: 5 }]) {
      const answer = await put(body);
      assert.deepEqual([answer.status, answer.body.code], [400, "invalid_day"], JSON.stringify(body));
    }
    assert.equal((await put({ day: "2026-12-03", more: 1 })).body.code, "invalid_field");
    assert.equal((await put({ day: "2026-12-03" }, "nobody")).status, 404);
    const without = await put({ day: "2026-12-03" }, "ulanzi-t");
    assert.deepEqual([without.status, without.body.code], [409, "no_history"]);
    assert.equal(stack.app.modules.state.view("ulanzi-t").history, null);
    assert.equal(seen.contexts.length, 1);
  });

  await t.test("a day is drawn, published and forgotten after 30 minutes", async () => {
    const rev = view().rev;
    const answer = await put({ day: "2026-12-03" });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.history, { day: "2026-12-03", until: answer.body.history.until, first: "2020-01-01", last: "2026-12-21", state: "ready", message: null });
    assert.ok(Math.abs(Date.parse(answer.body.history.until) - clock.now() - HISTORY_MS) < 5000);
    assert.ok(answer.body.rev > rev);
    assert.deepEqual([...new Set(events.filter((v) => v.name === "pixoo-t" && v.history?.day).map((v) => v.history.state))], ["loading", "ready"]);
    await waitFor(() => drawn() === "2026-12-03", "the past day on the display");
    assert.equal(await readFile(stack.configPath, "utf8"), configBefore);
    await clock.leap(HISTORY_MS + 1000);
    assert.equal(view().history?.day, null);
    await waitFor(() => drawn() === null, "today on the display");
  });

  await t.test("a paused display draws the day, and today again at its end", async () => {
    await stack.api(`${url}/mode`, { method: "PUT", body: { mode: "pause" } });
    await waitFor(() => view().effective.phase === "paused");
    await put({ day: "2026-12-03" });
    await waitFor(() => drawn() === "2026-12-03", "drawn while paused");
    await clock.leap(HISTORY_MS + 1000);
    await waitFor(() => drawn() === null, "no past day stays on a paused display");
    await waitFor(() => view().effective.phase === "paused");
  });

  await t.test("stopped: no history; playing again: today", async () => {
    await stack.api(`${url}/mode`, { method: "PUT", body: { mode: "play" } });
    await put({ day: "2026-12-03" });
    await stack.api(`${url}/mode`, { method: "PUT", body: { mode: "stop" } });
    assert.equal(view().history, null);
    assert.equal((await put({ day: "2026-12-03" })).body.code, "no_history");
    await stack.api(`${url}/mode`, { method: "PUT", body: { mode: "play" } });
    assert.equal(view().history?.state, "today");
  });

  await t.test("another scene and back: today", async () => {
    await put({ day: "2026-12-03" });
    for (const scene of ["past2", "past"]) {
      const answer = await stack.api(`${url}/scene`, { method: "PUT", body: { scene } });
      assert.equal(answer.body.device.history.day, null, scene);
    }
  });

  await t.test("a hot reload replaces the instance: today", async () => {
    await waitFor(() => view().effective.scene === "past" && view().effective.phase === "running");
    await put({ day: "2026-12-03" });
    await waitFor(() => drawn() === "2026-12-03");
    const instances = seen.contexts.length;
    await stack.app.modules.sceneRuntime.invalidate(["past"]);
    await waitFor(() => seen.contexts.length > instances && view().history?.day === null, "back to today");
    await waitFor(() => drawn() === null);
  });

  await t.test("a reload overtaken by the next one ends without touching the day chosen since", async () => {
    const { sceneRuntime } = stack.app.modules;
    const first = seen.contexts.length + 1;
    let finish = () => {};
    seen.gate = (instance) => (instance === first ? new Promise((resolve) => (finish = () => resolve(undefined))) : undefined);
    await sceneRuntime.invalidate(["past"]);
    await waitFor(() => seen.contexts.length === first, "the first reload in its init");
    const loading = [...sceneRuntime.pending];
    await sceneRuntime.invalidate(["past"]);
    await waitFor(() => sceneRuntime.instances.size === 1 && seen.contexts.length === first + 1, "the second reload in service");
    await put({ day: "2026-12-03" });
    await waitFor(() => view().history?.state === "ready" && drawn() === "2026-12-03");
    finish();
    await Promise.allSettled(loading);
    assert.deepEqual([view().history?.day, view().history?.state], ["2026-12-03", "ready"]);
    seen.gate = null;
  });

  await t.test("nothing chosen as the scene: the past day does not stay on the display", async () => {
    await put({ day: "2026-12-03" });
    await waitFor(red, "the past day on the display");
    await stack.api(`${url}/scene`, { method: "PUT", body: { scene: null } });
    await waitFor(() => !red(), "black");
    await waitFor(() => stack.app.modules.previews.get("pixoo-t")?.rgb[0] === 0, "and its preview");
    await stack.api(`${url}/scene`, { method: "PUT", body: { scene: "past" } });
    await waitFor(() => view().effective.phase === "running");
  });

  await t.test("switched off in the config: neither does it then", async () => {
    await put({ day: "2026-12-03" });
    await waitFor(red, "the past day on the display");
    const enable = (/** @type {boolean} */ on) => stack.app.modules.config.updateDevice("pixoo-t", (/** @type {any} */ device) => { device.enabled = on; });
    await enable(false);
    await waitFor(() => !red(), "black");
    await enable(true);
    await waitFor(() => view().effective.phase === "running");
  });

  await t.test("a rebuilt display runtime: today", async () => {
    await put({ day: "2026-12-03" });
    await stack.app.modules.config.updateDevice("pixoo-t", (/** @type {any} */ device) => { device.output = "shadow"; });
    await waitFor(() => view().desired.output === "shadow" && view().history?.day === null);
  });

  await t.test("after a restart: today, and nothing of the day was saved", async () => {
    await put({ day: "2026-12-03" });
    const saved = await readFile(stack.configPath, "utf8");
    assert.ok(!saved.includes("2026-12-03") && !saved.includes('"history"'));
    const again = await startStack(t, { mqtt: false, configText: saved });
    assert.equal(again.app.modules.state.view("pixoo-t").history?.day, null);
  });
});

test("scene history: a declaration without a valid first day breaks the scene, with the reason; none means none", async (t) => {
  const stack = await startStack(t, {
    mqtt: false,
    async prepare({ config, dataDir }) {
      for (const [key, history] of [["bad", '{ first: "soon" }'], ["none", "undefined"], ["good", '{ first: "2020-02-29" }']]) {
        const file = join(dataDir, `${key}.js`);
        await writeFile(file, `export default { history: ${history}, render() { return 1000; } };`);
        config.scenes[key] = { path: file };
      }
    },
  });
  const { scenes } = stack.app.modules;
  assert.match(scenes.get("bad")?.error ?? "", /history\.first/);
  assert.equal(scenes.get("none")?.history, null);
  assert.deepEqual(scenes.get("good")?.history, { first: "2020-02-29" });
});
