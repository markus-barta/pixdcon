/** Fake-device smoke: W3's runtime against loopback fakes and injected scenes. */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { startFakePixoo } from "../../dev/fake-pixoo.js";
import { DeviceError, SceneError } from "../../src/core/errors.js";
import { createPixooDriver } from "../../src/drivers/pixoo-driver.js";
import { AWTRIX_CLEANUP_RETRY_MS, createAwtrixDriver, screenToFrame } from "../../src/drivers/awtrix-driver.js";
import { systemClock, manualClock } from "../../src/core/clock.js";
import { HealthModel } from "../../src/health/health-model.js";
import { TelemetryCollector } from "../../src/health/telemetry.js";
import { PreviewStore } from "../../src/render/preview-store.js";
import { createTopics } from "../../src/mqtt/topics.js";
import { deferred, deviceEntry, flush, healthConfig, logger, loopRig, nextFrameReport, owedOnRig, rig, StubMqtt, until } from "./runtime-fixture.js";

test("both fakes receive frames of their scenes within 2 s of the start", async (t) => {
  const r = await rig(t);
  await until(() => r.previews.get("p") && r.health.get("u")?.state === "online", "frames of both scenes", 2000);
  assert.equal(r.pixoo.state().lastFrame?.[0], 3);
  assert.deepEqual(r.awtrix.state().apps["pixdcon_u"], { text: "3", color: "#00FF00" });
  assert.equal(r.previews.get("p")?.rgb[0], 3);
});

test("switching the scene of one display changes its frames and leaves the other display untouched", async (t) => {
  const r = await rig(t);
  await until(() => r.pixoo.state().frames === 1 && r.awtrix.state().updates === 1);
  r.choose("p", { scene: { scene: "blue" } });
  await until(() => r.pixoo.state().lastFrame?.[0] === 9);
  assert.equal(r.awtrix.state().updates, 1);
  assert.equal(r.tokens.get("p"), 1, "a scene choice does not rebuild the driver");
  assert.equal(r.released.length, 1);
});

test("a display that is offline at the start does not delay the UI or the other display", async (t) => {
  const r = await rig(t, { offline: true });
  await until(() => r.health.get("u")?.state === "online");
  assert.ok(r.scheduler.status().lastWatchdogAt);
  assert.equal(r.scheduler.status().loopsAlive, 2);
  await until(() => r.health.get("p")?.lastError?.kind === "device");
  assert.equal(r.health.get("u")?.state, "online");
});

test("display unplugged: stale after 30 s without a good frame, offline after 2 min, online again after the first good frame", async (t) => {
  const r = await rig(t);
  await until(() => r.previews.get("p"));
  await r.pixoo.setOffline(true);
  await r.clock.advance(500); await until(() => r.health.get("p")?.lastError !== null);
  await r.clock.advance(29500); assert.equal(r.health.get("p")?.state, "stale");
  await r.clock.advance(90000); assert.equal(r.health.get("p")?.state, "offline");
  await r.pixoo.setOffline(false);
  r.scheduler.loop("p")?.retryNow();
  await until(() => r.pixoo.state().frames > 1 && r.health.get("p")?.state === "online");
  assert.equal(r.health.get("p")?.state, "online");
});

test("health is by the clock, literally: 29 999 ms after the last good frame online, 30 000 ms stale, 119 999 ms stale, 120 000 ms offline", async (t) => {
  const r = loopRig(t, { delay: 200000 }); await flush();
  assert.equal(r.health.get("p")?.state, "online");
  await r.clock.advance(29999); assert.equal(r.health.get("p")?.state, "online");
  await r.clock.advance(1); assert.equal(r.health.get("p")?.state, "stale");
  await r.clock.advance(89999); assert.equal(r.health.get("p")?.state, "stale");
  await r.clock.advance(1); assert.equal(r.health.get("p")?.state, "offline");
});

test("health has no exception for a slow scene: a scene that returns a 45 s delay is stale from 30 s after its frame until the next one", async (t) => {
  const r = loopRig(t, { delay: 45000 }); await flush();
  await r.clock.advance(30000); assert.equal(r.health.get("p")?.state, "stale");
  await r.clock.advance(14999); assert.equal(r.health.get("p")?.state, "stale");
  await r.clock.advance(1); assert.equal(r.health.get("p")?.state, "online");
  assert.equal(r.loop.status().frameCount, 2);
});

test("a quiet display (paused, stopped, built-in mode, no scene) is judged by probes every 10 s with the same two thresholds", async (t) => {
  for (const target of [{ mode: "pause" }, { mode: "stop" }, { scene: "builtin:clock" }, { scene: null }]) {
    const r = loopRig(t, { target }); await flush();
    await r.clock.advance(10000); assert.ok(r.calls.some((c) => c.op === "probe"));
    assert.ok(["online", "idle"].includes(r.health.get("p")?.state ?? ""));
    r.options.probeError = new DeviceError("unplugged");
    await r.clock.advance(29999); assert.notEqual(r.health.get("p")?.state, "stale");
    await r.clock.advance(1); assert.equal(r.health.get("p")?.state, "stale");
    await r.clock.advance(90000); assert.equal(r.health.get("p")?.state, "offline");
  }
});

test("PIXD-206: when the scene goes, a past day on the display is replaced by black, once, also when the display answers only later; today's last picture stays", async (t) => {
  for (const pastDay of ["2026-12-03", null]) {
    const r = loopRig(t, { delay: 200000, pastDay }); await flush();
    const blanks = () => r.calls.filter((c) => c.op === "blank").length;
    assert.equal(r.renders(), 1);
    r.options.pastDay = null; // with the scene, its history ends
    r.options.blankError = new DeviceError("unplugged");
    r.loop.apply({ scene: null }); await flush();
    assert.equal(blanks(), pastDay ? 1 : 0);
    assert.equal(r.previews.get("p")?.rgb[0], 4, "nothing the display did not take is shown as its picture");
    r.options.blankError = null;
    await r.clock.advance(10000); await flush();
    assert.equal(blanks(), pastDay ? 2 : 0);
    assert.equal(r.previews.get("p")?.rgb[0], pastDay ? 0 : 4);
    await r.clock.advance(60000);
    assert.equal(blanks(), pastDay ? 2 : 0);
    assert.equal(r.loop.status().phase, "idle");
  }
});

/** A rig whose Pixoo shows a past day, still chosen. @param {import("node:test").TestContext} t @param {any} [options] */
async function pastRig(t, options = {}) {
  const r = await rig(t, { delay: 200000, start: false, timeoutMs: 3000, ...options });
  r.states.get("p").history = { day: "2026-12-03" };
  await r.scheduler.start();
  await until(() => r.scheduler.loop("p")?.showsPast === true && r.pixoo.state().lastFrame?.[0] === 3, "the past day on the display");
  const [p, u] = r.devices;
  return {
    ...r,
    red: () => r.pixoo.state().lastFrame?.[0],
    /** @param {any} patch null: removed */
    change: (patch) => r.change(patch ? [{ ...p, ...patch }, u] : [u], patch ? { devicesChanged: { p: Object.keys(patch) } } : { devicesRemoved: ["p"] }),
  };
}
const shadowed = (/** @type {string} */ reason) => ({ output: { mode: "shadow", requested: reason === "config" ? "shadow" : "drive", reason } });

for (const [what, patch] of /** @type {Array<[string, any]>} */ ([["preview only", shadowed("config")], ["disabled", { enabled: false }], ["removed", null]]))
  test(`PIXD-206: a runtime gives up its display (${what}): the past day is blanked first`, async (t) => {
    const r = await pastRig(t);
    r.change(patch);
    await until(() => r.red() === 0, "black");
    assert.equal(r.pixoo.state().frames, 2, "and nothing after it");
  });

test("PIXD-206: v1 took the display back: nothing more is sent to it", async (t) => {
  for (const reason of ["v1_owner", "ownership_unknown"]) {
    const r = await pastRig(t);
    r.change(shadowed(reason));
    await until(() => r.tokens.get("p") === 2);
    await until(() => r.previews.get("p")?.source === "simulated");
    assert.deepEqual([r.pixoo.state().frames, r.red()], [1, 3], reason);
  }
});

test("PIXD-206: a graceful shutdown leaves no past day on the display, although it is still chosen; today's picture stays", async (t) => {
  const r = await pastRig(t);
  await r.scheduler.stop({ deadlineMs: 2500 });
  assert.equal(r.red(), 0);
  const today = await rig(t, { delay: 200000 });
  await until(() => today.pixoo.state().frames === 1);
  await today.scheduler.stop({ deadlineMs: 2500 });
  assert.equal(today.pixoo.state().lastFrame?.[0], 3);
});

test("PIXD-206: a display that does not answer holds up a shutdown no longer than its budget", async (t) => {
  const r = await pastRig(t, { timeoutMs: 60000 });
  r.pixoo.setHang(true);
  let stopped = false;
  const stopping = r.scheduler.stop({ deadlineMs: 2500 }).then(() => { stopped = true; });
  await r.clock.advance(2499); await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(stopped, false, "it waits for the black picture");
  await r.clock.advance(1);
  await until(() => stopped, "stopped", 1000);
  await stopping;
});

test("PIXD-206: a display put on hold, its address in doubt, is sent nothing more", async (t) => {
  const r = await pastRig(t);
  r.change({ enabled: false, held: true });
  await until(() => !r.scheduler.loop("p"), "retired");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([r.pixoo.state().frames, r.red()], [1, 3]);
});

test("PIXD-206: a built-in mode after a past day leaves no past preview for the time after it, and its own picture alone", async (t) => {
  const r = loopRig(t, { delay: 200000, pastDay: "2026-12-03" }); await flush();
  r.options.pastDay = null;
  r.loop.apply({ scene: "builtin:clock" }); await flush();
  assert.equal(r.previews.get("p")?.rgb[0], 0);
  r.loop.apply({ scene: null }); await flush();
  assert.equal(r.previews.get("p")?.rgb[0], 0);
  assert.equal(r.calls.filter((c) => c.op === "blank").length, 0);
});

test("PIXD-206: a scene that fails once today is back leaves black, not the past day; while the day is chosen, its last picture stays", async (t) => {
  const r = loopRig(t, { delay: 1000, pastDay: "2026-12-03" }); await flush();
  const blanks = () => r.calls.filter((c) => c.op === "blank").length;
  r.options.render = async () => { throw new Error("broken"); };
  await r.clock.advance(1000); await flush();
  assert.deepEqual([r.loop.status().phase, blanks()], ["retrying", 0]);
  r.options.pastDay = null;
  r.loop.redraw();
  await r.clock.advance(1000); await flush();
  assert.equal(blanks(), 1);
  await r.clock.advance(20000); await flush();
  assert.equal(blanks(), 1);
});

test("PIXD-206: a redraw asked for while a frame is drawn is not slept over", async (t) => {
  const held = deferred();
  const r = loopRig(t, { delay: 200000 }); await flush();
  r.options.render = async () => { await held.promise; return 200000; };
  await r.clock.advance(200000); await flush();
  assert.equal(r.renders(), 2, "the second frame is being drawn");
  r.loop.redraw();
  held.resolve(undefined); await flush();
  assert.equal(r.renders(), 3, "and the third follows at once");
  await r.clock.advance(100000); await flush();
  assert.equal(r.renders(), 3, "after which the scene's delay counts again");
});

test("quiet to play starts a fresh health window without rewriting the last accepted frame", async (t) => {
  for (const hasFrame of [true, false]) {
    const r = loopRig(t, { target: hasFrame ? { mode: "pause" } : { scene: null } });
    await flush(); await r.clock.advance(180000);
    const previous = r.health.get("p")?.lastFrameAt;
    const held = deferred();
    r.options.render = async (/** @type {any} */ sink) => {
      await held.promise;
      await sink.show({ kind: "frame", frame: { width: 64, height: 64, rgb: new Uint8Array(12288) } });
      return 200000;
    };
    r.loop.apply({ scene: "red", mode: "play" }); await flush();
    assert.equal(r.health.get("p")?.state, hasFrame ? "online" : "starting");
    assert.equal(r.health.get("p")?.lastFrameAt, previous);
    await r.clock.advance(29999); assert.equal(r.health.get("p")?.state, hasFrame ? "online" : "starting");
    await r.clock.advance(1); assert.equal(r.health.get("p")?.state, "stale");
    await r.clock.advance(89999); assert.equal(r.health.get("p")?.state, "stale");
    await r.clock.advance(1); assert.equal(r.health.get("p")?.state, "offline");
    held.resolve(null); await flush();
    assert.equal(r.health.get("p")?.state, "online");
    await r.clock.advance(29999); assert.equal(r.health.get("p")?.state, "online");
    await r.clock.advance(1); assert.equal(r.health.get("p")?.state, "stale", "the later accepted frame starts the clock");
  }
});

test("fake Pixoo null error_code is success for initialization, frames, probes and telemetry", async (t) => {
  const pixoo = await startFakePixoo({ successCode: null }); t.after(() => pixoo.stop());
  const clock = manualClock(); let pausing = false;
  const driver = createPixooDriver({ name: "p", address: pixoo.address, clock: { ...clock, sleep(ms, signal) { if (ms === 100) pausing = true; return clock.sleep(ms, signal); } }, logger });
  t.after(() => driver.close());
  const init = driver.init(); await until(() => pausing); await clock.advance(100); await init;
  assert.equal(driver.ready, true);
  await driver.show({ kind: "frame", frame: { width: 64, height: 64, rgb: new Uint8Array(12288).fill(5) } });
  await driver.probe(); const telemetry = await driver.readTelemetry();
  assert.equal(pixoo.state().frames, 1); assert.equal(telemetry.reachable, true);
  pixoo.failNext(1, "Channel/GetAllConf");
  await assert.rejects(driver.probe(), /Pixoo error_code 1/);
  assert.equal(driver.ready, false);
});

test("display hangs (accepts, never answers): the same timing, last error 'Pixoo HTTP timeout after 5000ms'", async (t) => {
  const fakeClock = manualClock();
  const r = await rig(t, { start: false });
  const driver = createPixooDriver({ name: "p", address: r.pixoo.address, clock: fakeClock, logger });
  t.after(() => driver.close());
  r.pixoo.setHang(true);
  const pending = driver.probe();
  const rejected = assert.rejects(pending, { message: "Pixoo HTTP timeout after 5000ms", timeout: true });
  await flush(); await fakeClock.advance(5000); await rejected;
  assert.equal(driver.ready, false);
  const h = r.health;
  h.register("p", { shadow: false, powerCycleMax: 10, plugTopic: null }); h.expect("p", { framesDue: true, hasScene: true }); h.frameOk("p");
  h.renderFailed("p", new DeviceError("Pixoo HTTP timeout after 5000ms"));
  await r.clock.advance(30000); assert.equal(h.get("p")?.state, "stale");
  await r.clock.advance(90000); assert.equal(h.get("p")?.state, "offline");
  assert.equal(h.get("p")?.lastError?.message, "Pixoo HTTP timeout after 5000ms");
});

test("a scene that throws is a scene error: the display stays reachable, no power cycle, the last good frame stays", async (t) => {
  const options = { device: { powerCyclePlugin: { topic: "plug" } }, render: /** @type {any} */ (null) };
  const r = loopRig(t, options); await flush();
  const frame = r.previews.get("p")?.rgb;
  options.render = async () => { throw new SceneError("bad scene"); };
  await r.clock.advance(200000);
  assert.equal(r.health.get("p")?.reason, "scene_error");
  assert.equal(r.health.get("p")?.lastError?.kind, "scene");
  assert.ok(r.calls.some((c) => c.op === "probe"));
  assert.equal(r.mqtt.messages.length, 0);
  assert.deepEqual(r.previews.get("p")?.rgb, frame);
});

test("backoff 1, 2, 4, 8, 16, 30 s with a probe every 10 s; a display that answers ends the wait", async (t) => {
  const error = new DeviceError("unplugged");
  const r = loopRig(t, { deviceError: error, probeError: error }); await flush();
  const start = r.clock.now();
  await r.clock.advance(61000);
  assert.deepEqual(r.calls.filter((c) => c.op === "show").map((c) => c.at - start), [0, 1000, 3000, 7000, 15000, 31000, 61000]);
  assert.deepEqual(r.calls.filter((c) => c.op === "probe").slice(0, 4).map((c) => c.at - start), [25000, 41000, 51000, 61000]);
  r.options.probeError = null; r.options.deviceError = null;
  await r.clock.advance(10000);
  assert.equal(r.health.get("p")?.state, "online");
});

test("10 failed renders with a plug configured: OFF, 10 s, ON, 30 s on the plug topic, then a re-init", async (t) => {
  const error = new DeviceError("no device");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } }); await flush();
  await r.clock.advance(151000);
  assert.deepEqual(r.mqtt.messages.map((m) => [m.topic, m.payload]), [["plug", '{"state":"OFF"}']]);
  await r.clock.advance(9999); assert.equal(r.mqtt.messages.length, 1);
  await r.clock.advance(1); assert.equal(r.mqtt.messages[1]?.payload, '{"state":"ON"}');
  const before = r.calls.filter((c) => c.op === "reclaim").length;
  await r.clock.advance(29999); assert.equal(r.calls.filter((c) => c.op === "reclaim").length, before);
  await r.clock.advance(1); assert.ok(r.calls.filter((c) => c.op === "reclaim").length > before);
});

test("power cycles used up: slow probing goes on and 'Retry now' starts over", async (t) => {
  const error = new DeviceError("no device");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { maxPowerCycles: 0, powerCyclePlugin: { topic: "plug" } } }); await flush();
  await r.clock.advance(151000); assert.equal(r.loop.status().phase, "exhausted");
  const probes = r.calls.filter((c) => c.op === "probe").length;
  await r.clock.advance(59999); assert.equal(r.calls.filter((c) => c.op === "probe").length, probes);
  await r.clock.advance(1); assert.equal(r.calls.filter((c) => c.op === "probe").length, probes + 1);
  r.options.deviceError = null; r.options.probeError = null;
  r.loop.retryNow(); r.loop.retryNow(); await flush();
  assert.equal(r.loop.status().phase, "running");
  assert.equal(r.mqtt.messages.length, 0);
});

test("pause holds one frame, stop blanks and switches off, play takes the display back", async (t) => {
  const r = await rig(t); await until(() => r.pixoo.state().frames === 1);
  r.choose("p", { mode: { value: "pause" } }); await until(() => r.pixoo.state().frames === 2);
  await r.clock.advance(2000); assert.equal(r.pixoo.state().frames, 2);
  r.choose("p", { mode: { value: "stop" } }); await until(() => !r.pixoo.state().screenOn);
  assert.ok(r.pixoo.state().lastFrame?.every((v) => v === 0));
  r.choose("p", { mode: { value: "play" } }); await until(() => r.pixoo.state().screenOn && r.pixoo.state().lastFrame?.[0] === 3);
  assert.equal(r.released.length, 0, "pause and stop keep the scene instance");
});

test("PIXD-225: a stopped Pixoo that restarts, seen or unseen, is dark again after the next probe; one that stays dark gets nothing but probes", async (t) => {
  const r = await rig(t, { timeoutMs: 5000 }); await until(() => r.pixoo.state().frames === 1);
  r.choose("p", { mode: { value: "stop" } }); await until(() => r.scheduler.loop("p")?.status().phase === "stopped");
  const asleep = () => until(() => r.scheduler.loop("p")?.status().nextWakeAt, "the loop sleeps until its next probe");
  const probed = async () => { await asleep(); const n = r.pixoo.state().requests.length; await r.clock.advance(10000); await until(() => r.pixoo.state().requests.length > n); await asleep(); };
  let sent = r.pixoo.state().requests.length;
  await probed(); await probed();
  assert.deepEqual([...new Set(r.pixoo.state().requests.slice(sent))], ["Channel/GetAllConf"]);

  r.pixoo.restart();
  assert.deepEqual([r.pixoo.state().screenOn, r.pixoo.state().channel], [true, 1]);
  await probed(); await until(() => !r.pixoo.state().screenOn, "dark after a restart nobody noticed");

  await r.pixoo.setOffline(true);
  for (let i = 0; i < 30 && r.health.get("p")?.state !== "offline"; i++) { await asleep(); await r.clock.advance(10000); await flush(); }
  assert.equal(r.health.get("p")?.state, "offline");
  r.pixoo.restart(); await asleep(); await r.pixoo.setOffline(false);
  await probed();
  await until(() => !r.pixoo.state().screenOn, "dark after an outage");
  assert.equal(r.scheduler.loop("p")?.status().phase, "stopped");

  r.choose("p", { mode: { value: "play" } }); await until(() => r.pixoo.state().screenOn && r.pixoo.state().channel === 3 && r.pixoo.state().lastFrame?.[0] === 3);
  r.choose("p", { mode: { value: "pause" } }); await until(() => r.scheduler.loop("p")?.status().phase === "paused");
  sent = r.pixoo.state().requests.length;
  await probed(); await probed();
  assert.equal(r.pixoo.state().screenOn, true, "a display that shows something is never turned off");
  assert.ok(!r.pixoo.state().requests.slice(sent).includes("Channel/OnOffScreen"));
});

test("PIXD-229: a stopped Ulanzi that restarts and says that its matrix is on is dark again after the next probe", async (t) => {
  const r = await rig(t, { timeoutMs: 5000 }); await until(() => Object.keys(r.awtrix.state().apps).length === 1);
  r.choose("u", { mode: { value: "stop" } }); await until(() => r.scheduler.loop("u")?.status().phase === "stopped");
  assert.equal(r.awtrix.state().power, false);
  const asleep = () => until(() => r.scheduler.loop("u")?.status().nextWakeAt, "the loop sleeps until its next probe");
  await asleep();
  // As it is after a power cut.
  await fetch(`http://${r.awtrix.address}/api/power`, { method: "POST", body: JSON.stringify({ power: true }) });
  assert.equal(r.awtrix.state().power, true);
  await r.clock.advance(10000); await until(() => !r.awtrix.state().power);
  await asleep();
  const sent = r.awtrix.state().requests.length;
  await r.clock.advance(10000); await until(() => r.awtrix.state().requests.length > sent); await asleep();
  assert.ok(!r.awtrix.state().requests.slice(sent).some((request) => request.includes("/api/power")), "and left alone");
});

test("PIXD-225: the built-in black is dark again after a restart, another built-in mode is left alone", async (t) => {
  const r = await rig(t, { timeoutMs: 5000 }); await until(() => r.pixoo.state().frames === 1);
  r.choose("p", { scene: { scene: "builtin:black" } }); await until(() => !r.pixoo.state().screenOn);
  await until(() => r.scheduler.loop("p")?.status().phase === "builtin");
  const asleep = () => until(() => r.scheduler.loop("p")?.status().nextWakeAt, "the loop sleeps until its next probe");
  await asleep(); r.pixoo.restart(); await r.clock.advance(10000); await until(() => !r.pixoo.state().screenOn);
  r.choose("p", { scene: { scene: "builtin:clock" } }); await until(() => r.pixoo.state().screenOn && r.pixoo.state().channel === 0);
  await asleep();
  const sent = r.pixoo.state().requests.length;
  await r.clock.advance(10000); await until(() => r.pixoo.state().requests.length > sent); await asleep();
  assert.deepEqual([...new Set(r.pixoo.state().requests.slice(sent))], ["Channel/GetAllConf"]);
});

test("PIXD-225: a display that says nothing about its screen is turned off once; one that says on for good is tried at every probe, with one line in the log", async (t) => {
  for (const [screenOn, offs] of /** @type {const} */ ([[undefined, 1], [null, 1], [false, 1], [true, 4]])) {
    const r = loopRig(t, { target: { mode: "stop" } });
    /** @type {string[]} */
    const lines = [];
    r.loop.deps.logger = { ...r.loop.deps.logger, warn: (/** @type {any} */ line) => { lines.push(String(line)); } };
    r.loop.driver.probe = async () => ({ at: "", screenOn });
    await flush();
    for (let i = 0; i < 3; i++) { await r.clock.advance(10000); await flush(); }
    assert.deepEqual(r.calls.filter((call) => call.op === "power").map((call) => call.value), Array(offs).fill(false), String(screenOn));
    assert.equal(lines.length, screenOn ? 1 : 0, String(screenOn));
  }
});

test("PIXD-225: commands that keep cutting the wait short do not put the probe off", async (t) => {
  const r = loopRig(t, { target: { mode: "stop" } });
  const probe = r.loop.driver.probe;
  r.loop.driver.probe = async () => ({ ...await probe(), screenOn: true });
  await flush();
  for (let i = 0; i < 12; i++) { await r.clock.advance(5000); r.loop.apply({ brightnessOverride: 20 + i }); await flush(); }
  const at = (/** @type {string} */ op) => r.calls.filter((call) => call.op === op).map((call) => call.at);
  const start = at("power")[0];
  assert.deepEqual(at("probe").map((time) => time - start), [10000, 20000, 30000, 40000, 50000, 60000]);
  assert.equal(at("power").length, 7, "off at the start and after each probe that found it on");
  assert.ok(r.calls.every((call) => call.op !== "power" || call.value === false));
});

test("PIXD-225: two device entries for one display: the stopped one does not turn off what the other shows", async (t) => {
  const pixoo = await rig(t, { start: false }).then((r) => r.pixoo);
  const r = await rig(t, { timeoutMs: 5000, devices: [deviceEntry("p", "pixoo", pixoo.address), deviceEntry("q", "pixoo", pixoo.address)] });
  await until(() => pixoo.state().frames >= 2);
  r.choose("p", { mode: { value: "stop" } }); await until(() => r.scheduler.loop("p")?.status().phase === "stopped");
  r.choose("q", { mode: { value: "stop" } }); await until(() => r.scheduler.loop("q")?.status().phase === "stopped");
  r.choose("q", { mode: { value: "pause" } }); await until(() => r.scheduler.loop("q")?.status().phase === "paused" && pixoo.state().screenOn);
  const sent = pixoo.state().requests.length;
  for (let i = 0; i < 3; i++) {
    await until(() => r.scheduler.loop("p")?.status().nextWakeAt && r.scheduler.loop("q")?.status().nextWakeAt);
    const before = pixoo.state().requests.length;
    await r.clock.advance(10000); await until(() => pixoo.state().requests.length >= before + 2);
  }
  await until(() => r.scheduler.loop("p")?.status().nextWakeAt && r.scheduler.loop("q")?.status().nextWakeAt, "every answer is in");
  assert.deepEqual([...new Set(pixoo.state().requests.slice(sent))], ["Channel/GetAllConf"]);
  assert.equal(pixoo.state().screenOn, true);
});

test("PIXD-225: a lit display gets its off also while everything else fails and brightness commands keep coming", async (t) => {
  /** @param {any} target @param {any} [options] @param {boolean} [slowBlank] */
  const story = async (target, options, slowBlank) => {
    const r = loopRig(t, options);
    const { probe, blank } = r.loop.driver;
    r.loop.driver.probe = async () => ({ ...await probe(), screenOn: true });
    if (slowBlank) r.loop.driver.blank = async () => { await blank(); await r.clock.sleep(5000); throw new DeviceError("timeout"); };
    await flush(); r.loop.apply(target); await flush();
    for (let i = 0; i < 24; i++) { await r.clock.advance(4999); r.loop.apply({ brightnessOverride: 20 + i }); await flush(); await r.clock.advance(1); await flush(); }
    if (slowBlank) assert.ok(r.calls.filter((call) => call.op === "blank").length > 1, "black was cut short again and again");
    return r.calls.filter((call) => call.op === "power").map((call) => call.value);
  };
  const refused = { brightnessError: new DeviceError("refused") };
  for (const offs of [await story({ mode: "stop" }, {}, true), await story({ scene: "builtin:black" }, refused)]) {
    assert.ok(offs.length >= 5, `${offs.length} times in two minutes`);
    assert.ok(offs.every((on) => on === false));
  }
});

test("PIXD-225: in the waits after errors the probe comes when it is due; an off that is refused does not hold up play", async (t) => {
  const r = loopRig(t, { target: { scene: "builtin:black", brightnessOverride: 40 }, brightnessError: new DeviceError("refused") });
  const { probe, setPower } = r.loop.driver;
  let lit = true;
  r.loop.driver.probe = async () => ({ ...await probe(), screenOn: lit });
  const start = r.clock.now();
  await flush();
  for (let i = 0; i < 40; i++) { await r.clock.advance(1000); await flush(); }
  const offs = r.calls.filter((call) => call.op === "power").map((call) => call.at - start);
  assert.deepEqual(offs, [10000, 20000, 30000, 40000]);

  // The off is on its way when play comes, and then it is refused.
  const held = deferred();
  r.loop.driver.setPower = async (on) => { await setPower(on); if (!on) { await held.promise; throw new DeviceError("refused"); } };
  await r.clock.advance(10000); await flush();
  assert.equal(r.calls.at(-1)?.op, "power");
  r.options.brightnessError = undefined; lit = false;
  r.loop.apply({ scene: "red", mode: "play" }); held.resolve(null); await flush();
  assert.equal(r.loop.status().phase, "running", "at once, not after the rest of the wait");
});

test("PIXD-225: another scene that comes while the off is on its way is probed every 10 s from then on", async (t) => {
  const held = deferred();
  const r = loopRig(t, { target: { scene: "builtin:black" } }); await flush();
  const { probe, setPower } = r.loop.driver;
  r.loop.driver.probe = async () => ({ ...await probe(), screenOn: true });
  r.loop.driver.setPower = async (on) => { await setPower(on); await held.promise; };
  await r.clock.advance(10000); await flush();
  assert.equal(r.calls.at(-1)?.op, "power");
  r.loop.apply({ scene: "builtin:clock" }); held.resolve(null); await flush();
  const from = r.clock.now();
  for (let i = 0; i < 3; i++) { await r.clock.advance(10000); await flush(); }
  assert.deepEqual(r.calls.filter((call) => call.op === "probe" && call.at > from).map((call) => call.at - from), [10000, 20000, 30000]);
  assert.equal(r.calls.filter((call) => call.op === "power").length, 1, "the clock is left alone");
});

test("PIXD-225: an entry that shares its display is recognised however the address is written, also one that only previews; a disabled one is not", async (t) => {
  const shadow = { output: { mode: /** @type {const} */ ("shadow"), requested: /** @type {const} */ ("drive"), reason: /** @type {const} */ ("v1_owner") } };
  for (const [address, patch, shared] of /** @type {const} */ ([["10.0.0.20:80", {}, true], ["10.0.0.20", {}, true], ["10.0.0.21", {}, false], ["10.0.0.20:81", {}, false], ["10.0.0.20", { enabled: false }, false]])) {
    const r = await rig(t, { devices: [deviceEntry("p", "pixoo", "10.0.0.20", shadow), deviceEntry("q", "pixoo", address, { ...shadow, ...patch })] });
    assert.equal(r.scheduler.loop("p")?.deps.shared?.(), shared, `${address} ${JSON.stringify(patch)}`);
  }
  // Another entry takes the display while the probe is on its way.
  const held = deferred();
  const r = loopRig(t, { target: { mode: "stop" } });
  r.loop.driver.probe = async () => { await held.promise; return { at: "", screenOn: true }; };
  await flush(); await r.clock.advance(10000); await flush();
  r.loop.deps.shared = () => true; held.resolve(null); await flush();
  assert.equal(r.calls.filter((call) => call.op === "power").length, 1);
});

test("PIXD-223: a stopped entry whose display was away does not turn off what another entry shows on it; it gets its off once it is alone again", async (t) => {
  const r = loopRig(t, { target: { mode: "stop" } });
  const offs = () => r.calls.filter((call) => call.op === "power").map((call) => call.value);
  let shared = true;
  r.loop.deps.shared = () => shared;
  await flush();
  assert.deepEqual(offs(), [false]);
  r.options.probeError = new DeviceError("away");
  for (let i = 0; i < 3; i++) { await r.clock.advance(10000); await flush(); }
  assert.ok(r.loop.driver.unanswered);
  r.options.probeError = undefined;
  for (let i = 0; i < 6; i++) { await r.clock.advance(10000); await flush(); }
  assert.deepEqual(offs(), [false]);
  shared = false;
  for (let i = 0; i < 4; i++) { await r.clock.advance(10000); await flush(); }
  assert.deepEqual(offs(), [false, false]);
});

test("PIXD-225: play that arrives while the probe is on its way is not turned off and not reported; black that is refused for good is reported once", async (t) => {
  /** @type {string[]} */
  const lines = [];
  const listen = (/** @type {ReturnType<typeof loopRig>} */ r) => { r.loop.deps.logger = { ...r.loop.deps.logger, warn: (/** @type {any} */ line) => { lines.push(String(line)); } }; };
  const held = deferred();
  const r = loopRig(t, { target: { mode: "stop" } }); listen(r);
  r.loop.driver.probe = async () => { await held.promise; return { at: "", screenOn: true }; };
  await flush(); await r.clock.advance(10000); await flush();
  r.loop.apply({ mode: "play" }); held.resolve(null); await flush();
  assert.equal(r.loop.status().phase, "running");
  assert.equal(r.calls.filter((call) => call.op === "power").length, 1);
  assert.equal(lines.length, 0);

  const b = loopRig(t, { target: { mode: "stop" }, blankError: new DeviceError("no black") }); listen(b);
  b.loop.driver.probe = async () => ({ at: "", screenOn: true });
  await flush();
  for (let i = 0; i < 5; i++) { await b.clock.advance(10000); await flush(); }
  assert.equal(b.calls.filter((call) => call.op === "power").length, 6);
  assert.deepEqual(lines.map((line) => line.replace(/^.*?p: /, "").split(":")[0]), ["stop blank failed", "lit although it should be dark; turning it off"]);
});

test("stop still powers off when the fake rejects /api/draw and stop errors never cycle the plug", async (t) => {
  const r = await rig(t, { start: false });
  r.devices[1].powerCyclePlugin = { topic: "plug" };
  await r.scheduler.start(); await until(() => r.awtrix.state().updates > 0);
  r.awtrix.failNext(100, "POST /api/draw");
  r.choose("u", { mode: { value: "stop" } });
  await until(() => r.scheduler.loop("u")?.status().phase === "stopped");
  assert.equal(r.awtrix.state().power, false);
  const requests = r.awtrix.state().requests;
  assert.ok(requests.lastIndexOf("POST /api/power") > requests.lastIndexOf("POST /api/draw"));
  await r.clock.advance(400000);
  assert.equal(r.mqtt.messages.length, 0);
  assert.equal(r.scheduler.loop("u")?.status().powerCycleCount, 0);

  // Even failures of the power-off itself must never open the breaker.
  r.awtrix.failNext(100, "POST /api/power");
  r.choose("u", { scene: { scene: "blue" } }); await flush();
  for (let i = 0; i < 12; i++) {
    const before = r.awtrix.state().requests.length;
    await r.clock.advance(30000);
    await until(() => r.awtrix.state().requests.length > before);
  }
  assert.equal(r.mqtt.messages.length, 0);
  assert.equal(r.scheduler.loop("u")?.deviceErrors, 0);
});

test("built-in mode: the fake shows the firmware channel or app and receives no frames", async (t) => {
  const r = await rig(t); await until(() => r.pixoo.state().frames > 0 && r.awtrix.state().updates > 0);
  r.choose("p", { scene: { scene: "builtin:clock" } }); r.choose("u", { scene: { scene: "builtin:time" } });
  await until(() => r.pixoo.state().channel === 0 && r.awtrix.state().currentApp === "Time");
  const counts = [r.pixoo.state().frames, r.awtrix.state().updates];
  await r.clock.advance(20000); assert.deepEqual([r.pixoo.state().frames, r.awtrix.state().updates], counts);
  r.choose("p", { scene: { scene: "red" } }); await until(() => r.pixoo.state().channel === 3);
});

test("brightness override: applied at once; cleared: the scene's last level is applied again", async (t) => {
  const r = loopRig(t, { render: async (/** @type {any} */ sink) => { await sink.requestBrightness(17); await sink.show({ kind: "frame", frame: { width: 64, height: 64, rgb: new Uint8Array(12288) } }); return 45000; } }); await flush();
  assert.equal(r.loop.status().appliedBrightness, 17);
  r.loop.apply({ brightnessOverride: 80 }); await flush(); assert.equal(r.loop.status().appliedBrightness, 80);
  r.loop.apply({ brightnessOverride: null }); await flush(); assert.equal(r.loop.status().appliedBrightness, 17);
  assert.deepEqual(r.calls.filter((c) => c.op === "brightness").map((c) => c.value), [17, 80, 17]);
});

test("mode and brightness from retained controls are applied before the first frame", async (t) => {
  const r = loopRig(t, { target: { mode: "pause", brightnessOverride: 73 } }); await flush();
  const show = r.calls.findIndex((c) => c.op === "show");
  assert.ok(r.calls.findIndex((c) => c.op === "brightness" && c.value === 73) < show);
  await r.clock.advance(20000); assert.equal(r.renders(), 1);
});

test("shadow output: scenes render and previews update, the fake receives no request, the broker no message", async (t) => {
  const r = await rig(t, { start: false });
  for (const device of r.devices) device.output = { mode: "shadow", requested: "shadow", reason: "config" };
  await r.scheduler.start(); await until(() => r.previews.list().length === 2);
  assert.equal(r.previews.get("u")?.source, "simulated");
  assert.equal(r.health.get("p")?.state, "shadow");
  assert.equal(r.pixoo.state().requests.length + r.awtrix.state().requests.length + r.mqtt.messages.length, 0);
});

test("interlocked device (config.json says drive, v1 still lists it): the same as shadow, for driver, telemetry, discovery, availability and the plug", async (t) => {
  let telemetryStarts = 0;
  const r = await rig(t, { start: false, telemetry: { start() { telemetryStarts++; }, stop() {} } });
  for (const device of r.devices) { device.output = { mode: "shadow", requested: "drive", reason: "v1_owner" }; device.powerCyclePlugin = { topic: "plug" }; }
  await r.scheduler.start(); await until(() => r.previews.list().length === 2);
  await r.clock.advance(200000);
  assert.equal(telemetryStarts, 0);
  assert.equal(r.pixoo.state().requests.length + r.awtrix.state().requests.length + r.mqtt.messages.length, 0);
});

test("v1 releases a display (publishes its list without it): that device alone is rebuilt with the real driver and starts to render", async (t) => {
  const r = await rig(t, { start: false });
  for (const device of r.devices) device.output = { mode: "shadow", requested: "drive", reason: "v1_owner" };
  await r.scheduler.start(); await until(() => r.previews.list().length === 2);
  const devices = r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, output: { mode: "drive", requested: "drive", reason: null } } : d);
  r.change(devices, { devicesChanged: { p: ["output"] } });
  await until(() => r.pixoo.state().frames > 0);
  assert.equal(r.tokens.get("p"), 2); assert.equal(r.tokens.get("u"), 1);
  assert.equal(r.awtrix.state().requests.length, 0);
});

test("a scene that calls device.setChannel(index) reaches the fake Pixoo as Channel/SetIndex with that index, through the driver queue", async (t) => {
  const r = await rig(t, { render: async (/** @type {string} */ _, /** @type {string} */ device, /** @type {any} */ surface) => { if (device === "p") await surface.channel(7); return null; } });
  await until(() => r.pixoo.state().channel === 7);
  assert.equal(r.scheduler.loop("p")?.driver.ready, true);
  const requests = r.pixoo.state().requests;
  assert.ok(requests.lastIndexOf("Channel/SetIndex") > requests.indexOf("Draw/ResetHttpGifId"));
});

test("changing one device in config.json restarts that device only", async (t) => {
  const r = await rig(t); await until(() => r.pixoo.state().frames > 0 && r.awtrix.state().updates > 0);
  const u = r.scheduler.loop("u"); const oldFrame = r.previews.get("p");
  r.change(r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, minFrameMs: 750 } : d), { devicesChanged: { p: ["minFrameMs"] } });
  await until(() => r.tokens.get("p") === 2);
  assert.equal(r.scheduler.loop("u"), u); assert.ok(r.previews.get("p")?.seq === oldFrame?.seq);
  assert.equal(r.scheduler.loop("p")?.deps.device.minFrameMs, 750);
});

test("a blob overlay that patches minFrameMs and the plug of one device restarts that device only, with the new values; config.json is untouched", async (t) => {
  const r = await rig(t); await until(() => r.pixoo.state().frames > 0);
  const before = structuredClone(r.devices);
  const changed = r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, minFrameMs: 901, powerCyclePlugin: { topic: "new-plug", offWaitMs: 17 }, blobKeys: ["minFrameMs", "powerCyclePlugin"] } : d);
  r.change(changed, { devicesChanged: { p: ["minFrameMs", "powerCyclePlugin", "blobKeys"] } });
  await until(() => r.tokens.get("p") === 2);
  assert.equal(r.scheduler.loop("p")?.deps.device.powerCyclePlugin?.topic, "new-plug");
  assert.equal(r.scheduler.loop("p")?.deps.device.minFrameMs, 901);
  assert.equal(r.tokens.get("u"), 1); assert.deepEqual(r.devices, before);
});

test("a device that exists only in the blob overlay runs like any other and stops when the blob is cleared", async (t) => {
  const r = await rig(t); await until(() => r.awtrix.state().updates > 0);
  const added = { ...r.devices[1], name: "blob-only", origin: "blob", savedScene: null };
  r.change([...r.devices, added], { devicesAdded: ["blob-only"] });
  await until(() => r.scheduler.loop("blob-only"));
  assert.equal(r.scheduler.loop("blob-only")?.status().phase, "idle");
  r.change(r.devices, { devicesRemoved: ["blob-only"] });
  await until(() => !r.scheduler.loop("blob-only"));
  assert.equal(r.tokens.get("u"), 1);
});

test("legacy app cleanup on the fake AWTRIX: every other custom app is deleted once, ours stays", async (t) => {
  const r = await rig(t, { start: false });
  r.awtrix.seedApps({ old: {}, second: {}, pixdcon_u: { text: "ours" } });
  const driver = createAwtrixDriver({ name: "u", address: r.awtrix.address, clock: systemClock(), logger, cleanupLegacyApps: true }); t.after(() => driver.close());
  await driver.init(); assert.deepEqual(Object.keys(r.awtrix.state().apps), ["pixdcon_u"]);
  const count = r.awtrix.state().requests.length;
  await driver.init(); assert.deepEqual(r.awtrix.state().requests.slice(count), ["GET /api/stats"]);
});



test("scheduler in order: a runtime change with a rev that is not higher than the one applied is dropped; desired events of one device are applied in the order they arrive, each device in its own queue", async (t) => {
  const r = await rig(t); await until(() => r.pixoo.state().frames > 0);
  r.change(r.devices, { devicesChanged: { p: ["address"] } }, 1);
  await flush(); assert.equal(r.tokens.get("p"), 1);
  r.choose("p", { scene: { scene: "blue" } }); r.choose("p", { scene: { scene: "red" } });
  await flush(); assert.equal(r.scheduler.loop("p")?.target.scene, "red");
  const slow = deferred();
  const pQueue = r.scheduler.queues.get("p");
  void pQueue?.run("hold", () => slow.promise);
  r.choose("p", { mode: { value: "stop" } }); r.choose("u", { scene: { scene: "builtin:time" } });
  await until(() => r.awtrix.state().currentApp === "Time");
  assert.equal(r.scheduler.loop("p")?.target.mode, "play");
  slow.resolve(null); await until(() => r.scheduler.loop("p")?.target.mode === "stop");
});

test("telemetry in order: a read that comes back after its device was stopped or rebuilt publishes nothing and counts as no contact; the poll timer only decides when a read starts", async () => {
  const clock = manualClock(); const mqtt = new StubMqtt(); const health = new HealthModel({ clock, logger, config: () => healthConfig });
  health.register("u", { shadow: false, powerCycleMax: 0, plugTopic: null });
  const held = deferred(); let reads = 0;
  const driver = /** @type {any} */ ({ info: { drives: true }, readTelemetry() { reads++; return held.promise; } });
  const collector = new TelemetryCollector(/** @type {any} */ ({ mqtt, topics: createTopics(), clock, logger, health, intervalMs: () => 1000, haDiscovery: true, discovery: { ulanzi: () => [{ topic: "discovery", payload: {} }] } }));
  collector.start({ name: "u", type: "ulanzi", address: "127.0.0.1" }, driver);
  await clock.advance(10000); assert.equal(reads, 1);
  collector.stop("u"); held.resolve({ uid: "old" }); await flush();
  assert.equal(mqtt.messages.length, 0); assert.equal(health.get("u")?.lastContactAt, null);
  assert.equal(clock.pending(), 0); assert.equal(mqtt.listenerCount("connect"), 0);
});

test("previews in order: the screen read-back of a replaced driver never overwrites a newer frame", async () => {
  const clock = manualClock(); const previews = new PreviewStore({ clock, logger }); const held = deferred();
  const stop = previews.feedFromDevice("u", /** @type {any} */ ({ readScreen: () => held.promise }), 1000);
  stop();
  const frame = { width: 32, height: 8, rgb: new Uint8Array(768).fill(7) };
  previews.put("u", frame, "simulated");
  held.resolve({ ...frame, rgb: new Uint8Array(768).fill(1) }); await flush();
  assert.equal(previews.get("u")?.rgb[0], 7); assert.equal(previews.get("u")?.seq, 1); assert.equal(clock.pending(), 0);
});

test("drivers in order: a request that timed out is reported once; its late answer is ignored and does not make the driver ready", async (t) => {
  for (const type of ["pixoo", "ulanzi"]) {
    let finish = () => {};
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" }); res.write('{"error_code":');
      finish = () => res.end("0}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(null)));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const driver = (type === "pixoo" ? createPixooDriver : createAwtrixDriver)({ name: "x", address: `127.0.0.1:${port}`, clock: systemClock(), logger, timeoutMs: 25 });
    t.after(() => driver.close());
    await assert.rejects(driver.init(), (error) => error instanceof DeviceError && error.timeout);
    finish(); await flush(); assert.equal(driver.ready, false);
  }
});

test("health timers: the 1 s re-derive and the probe only move a display towards stale and offline by the clock; only an accepted frame or an answered probe moves it back", async () => {
  const clock = manualClock(); const h = new HealthModel({ clock, logger, config: () => healthConfig }); h.start();
  try {
    h.register("p", { shadow: false, powerCycleMax: 1, plugTopic: null }); h.expect("p", { framesDue: true, hasScene: true });
    assert.equal(h.get("p")?.state, "starting");
    await clock.advance(30000); assert.equal(h.get("p")?.state, "stale");
    await clock.advance(90000); assert.equal(h.get("p")?.state, "offline");
    h.contactOk("p"); assert.equal(h.get("p")?.state, "offline", "contact cannot replace an active scene frame");
    h.frameOk("p"); assert.equal(h.get("p")?.state, "online");
    h.expect("p", { framesDue: false, hasScene: false });
    await clock.advance(120000); assert.equal(h.get("p")?.state, "offline");
    h.contactOk("p"); assert.equal(h.get("p")?.state, "idle");
  } finally { h.stop(); }
});

test("fake AWTRIX read-back accepts RGB, packed, hex and nested screens; brightness and built-ins reject invalid values", async (t) => {
  const r = await rig(t, { start: false });
  const driver = createAwtrixDriver({ name: "u", address: r.awtrix.address, clock: systemClock(), logger }); t.after(() => driver.close());
  await driver.init(); await driver.setBrightness(500); assert.equal(r.awtrix.state().brightness, 255);
  await assert.rejects(driver.setBrightness(NaN), DeviceError); assert.equal(driver.ready, false);
  await assert.rejects(driver.activateBuiltin("builtin:Time"), DeviceError);
  for (const screen of [new Array(768).fill(7), new Array(256).fill(0x070707), new Array(8).fill(new Array(32).fill("#070707")), new Array(256).fill([7, 7, 7])])
    assert.deepEqual(screenToFrame(screen)?.rgb, new Uint8Array(768).fill(7));
  assert.equal(screenToFrame([1, 2]), null);
  const frame = { width: 32, height: 8, rgb: new Uint8Array(768).fill(12) };
  await driver.show({ kind: "frame", frame }); assert.deepEqual((await driver.readScreen?.())?.rgb, frame.rgb);
});

test("render pacing: every scene result and a failed brightness retry obey the frame floor", async (t) => {
  for (const delay of [undefined, null, 0, -1, NaN]) {
    const r = loopRig(t, { delay }); await flush();
    await r.clock.advance(499); assert.equal(r.renders(), 1);
    await r.clock.advance(1); assert.equal(r.renders(), 2);
  }
  const r = loopRig(t, { brightnessError: new DeviceError("brightness failed"), target: { brightnessOverride: 70 } }); await flush();
  assert.equal(r.loop.status().appliedBrightness, null);
  r.options.brightnessError = null;
  await r.clock.advance(1000); assert.equal(r.loop.status().appliedBrightness, 70);
});

test("controller health follows watchdog, driven displays, config and broker measurements", async () => {
  const clock = manualClock(); const h = new HealthModel({ clock, logger, config: () => healthConfig });
  const inputs = { watchdogAt: new Date(clock.now()).toISOString(), watchdogIntervalMs: 1000, mqtt: /** @type {any} */ ({ state: "disabled" }), configValid: true, restartRequired: false };
  assert.equal(h.controller(inputs).status, "ok");
  h.register("p", { shadow: false, powerCycleMax: 0, plugTopic: null });
  await clock.advance(30000); inputs.watchdogAt = new Date(clock.now()).toISOString();
  assert.deepEqual(h.controller(inputs), { status: "degraded", reasons: ["display_stale:p"] });
  await clock.advance(2001); assert.equal(h.controller(inputs).status, "failed");
});

test("fake AWTRIX cleanup retries only failed entries, completes the sweep, and stays done across driver rebuilds", async (t) => {
  const r = await rig(t, { start: false });
  r.awtrix.seedApps({ old: {}, other: {}, pixdcon_u: {} });
  r.awtrix.failNext(1, "POST /api/custom?name=old");
  const options = { name: "u", address: r.awtrix.address, clock: r.clock, logger, cleanupLegacyApps: true };
  const driver = createAwtrixDriver(options); t.after(() => driver.close());
  await driver.init();
  assert.deepEqual(Object.keys(r.awtrix.state().apps).sort(), ["old", "pixdcon_u"]);
  assert.equal(driver.ready, true, "cleanup does not control readiness");
  await driver.show({ kind: "app", app: { text: "new" } });
  assert.deepEqual(Object.keys(r.awtrix.state().apps).sort(), ["old", "pixdcon_u"]);
  await r.clock.advance(AWTRIX_CLEANUP_RETRY_MS - 1);
  assert.ok(r.awtrix.state().apps.old);
  await r.clock.advance(1); await until(() => !r.awtrix.state().apps.old);
  await driver.probe(); // Queue barrier: the cleanup response must be consumed before rebuilding.
  assert.equal(driver.ready, true); assert.deepEqual(Object.keys(r.awtrix.state().apps), ["pixdcon_u"]);
  const count = r.awtrix.state().requests.length;
  const replacement = createAwtrixDriver(options); t.after(() => replacement.close()); await replacement.init();
  assert.deepEqual(r.awtrix.state().requests.slice(count), ["GET /api/stats"]);
});

test("unfinished AWTRIX cleanup leaves one custom request per frame and never rewrites brightness", async (t) => {
  for (const route of ["GET /list", "POST /api/custom?name=old"]) {
    const r = await rig(t, { start: false, render: async (/** @type {string} */ _, /** @type {string} */ name, /** @type {any} */ surface) => {
      if (name === "u") await surface.brightness(44);
      await surface.paint(3); return null;
    } });
    r.devices[1].cleanupLegacyApps = true;
    r.awtrix.seedApps({ old: {}, pixdcon_u: {} }); r.awtrix.failNext(100, route);
    await r.scheduler.start(); await until(() => r.scheduler.loop("u")?.status().frameCount === 1);
    const baseline = r.awtrix.state().requests.length;
    for (let i = 2; i <= 6; i++) {
      await r.clock.advance(500);
      await until(() => r.scheduler.loop("u")?.status().frameCount === i);
    }
    assert.equal(r.scheduler.loop("u")?.driver.ready, true);
    const later = r.awtrix.state().requests.slice(baseline);
    assert.equal(later.filter((request) => request === "POST /api/custom").length, 5);
    assert.equal(later.filter((request) => request === "POST /api/switch").length, 5);
    assert.ok(later.every((request) => ["POST /api/custom", "POST /api/switch", "GET /api/screen"].includes(request)));
    assert.equal(r.awtrix.state().requests.filter((request) => request === "POST /api/settings").length, 1);
    assert.equal(r.awtrix.state().requests.filter((request) => request === "GET /list").length, 1);
    assert.ok(r.awtrix.state().apps.old);
  }
});

test("AWTRIX cleanup has one slow retry timer, survives a failed list, and cancels on close", async (t) => {
  const r = await rig(t, { start: false });
  r.awtrix.seedApps({ old: {}, pixdcon_u: {} }); r.awtrix.failNext(2, "GET /list");
  const driver = createAwtrixDriver({ name: "u", address: r.awtrix.address, clock: r.clock, logger, cleanupLegacyApps: true });
  t.after(() => driver.close()); await driver.init();
  await driver.init(); // explicit re-init must not restart an unfinished sweep early
  assert.equal(driver.ready, true);
  assert.equal(r.awtrix.state().requests.filter((request) => request === "GET /list").length, 1);
  await r.clock.advance(AWTRIX_CLEANUP_RETRY_MS);
  await until(() => r.awtrix.state().requests.filter((request) => request === "GET /list").length === 2);
  await driver.probe(); // the retry has left the serialized queue and armed its next timer
  assert.equal(driver.ready, true);
  await r.clock.advance(AWTRIX_CLEANUP_RETRY_MS - 1);
  assert.equal(r.awtrix.state().requests.filter((request) => request === "GET /list").length, 2);
  await driver.close(); const count = r.awtrix.state().requests.length;
  await r.clock.advance(2 * AWTRIX_CLEANUP_RETRY_MS);
  assert.equal(r.awtrix.state().requests.length, count);
  assert.ok(r.awtrix.state().apps.old);
});

test("fake drivers keep compound frame writes serialized, preserve reset and switch best effort behavior, and clear readiness on failures", async (t) => {
  const r = await rig(t, { start: false });
  const p = createPixooDriver({ name: "p", address: r.pixoo.address, clock: systemClock(), logger }); t.after(() => p.close()); await p.init();
  const frame = { width: 64, height: 64, rgb: new Uint8Array(12288).fill(33) };
  const before = r.pixoo.state().requests.length;
  await Promise.all([p.show({ kind: "frame", frame }), p.selectChannel?.(6), p.setBrightness(0)]);
  assert.deepEqual(r.pixoo.state().requests.slice(before), ["Draw/ResetHttpGifId", "Draw/SendHttpGif", "Channel/SetIndex", "Channel/SetBrightness"]);
  assert.equal(r.pixoo.state().brightness, 1); assert.equal(p.ready, true);
  r.pixoo.failNext(1, "Draw/ResetHttpGifId");
  await p.show({ kind: "frame", frame }); assert.equal(r.pixoo.state().frames, 2); assert.equal(p.ready, false);
  await p.show({ kind: "frame", frame }); assert.equal(p.ready, true); assert.equal(r.pixoo.state().lastPicId, 3);
  const u = createAwtrixDriver({ name: "u", address: r.awtrix.address, clock: systemClock(), logger }); t.after(() => u.close()); await u.init();
  r.awtrix.failNext(1, "POST /api/switch");
  await u.show({ kind: "app", app: { text: "saved" } }); assert.equal(u.ready, false);
  assert.deepEqual(r.awtrix.state().apps["pixdcon_u"], { text: "saved" });
  await assert.rejects(u.activateBuiltin("builtin:unknown"), DeviceError);
});

test("fake drivers close queued work and cancel a hung telemetry read without waiting for its deadline", async (t) => {
  const r = await rig(t, { start: false });
  const driver = createAwtrixDriver({ name: "u", address: r.awtrix.address, clock: systemClock(), logger });
  await driver.init(); r.awtrix.setHang(true);
  const abort = new AbortController();
  const read = driver.readTelemetry({ signal: abort.signal });
  const cancelled = assert.rejects(read, /cancelled/);
  await flush(); abort.abort(); await cancelled;
  r.awtrix.setHang(false); await driver.setBrightness(22); assert.equal(r.awtrix.state().brightness, 22);
  r.awtrix.setHang(true);
  const hung = assert.rejects(driver.readTelemetry(), /cancelled/);
  const queued = assert.rejects(driver.setPower(false), /closed/);
  await flush(); await driver.close(); await hung; await queued;
  assert.equal(driver.ready, false); assert.equal(r.awtrix.state().power, true);
});

test("telemetry on fake displays publishes native snapshots, repeats discovery on reconnect and follows interval changes", async (t) => {
  const r = await rig(t, { start: false });
  let intervalMs = 2000;
  const topics = createTopics({ baseTopic: "test" });
  const p = createPixooDriver({ name: "p", address: r.pixoo.address, clock: systemClock(), logger }); t.after(() => p.close());
  const u = createAwtrixDriver({ name: "u", address: r.awtrix.address, clock: systemClock(), logger }); t.after(() => u.close());
  r.health.register("p", { shadow: false, powerCycleMax: 0, plugTopic: null }); r.health.register("u", { shadow: false, powerCycleMax: 0, plugTopic: null });
  const discovery = { pixoo: () => [{ topic: "discovery/p", payload: { id: "p" } }], ulanzi: () => [{ topic: "discovery/u", payload: { id: "u" } }] };
  const collector = new TelemetryCollector(/** @type {any} */ ({ mqtt: r.mqtt, topics, health: r.health, intervalMs: () => intervalMs, haDiscovery: true, discovery, clock: r.clock, logger })); t.after(() => collector.stopAll());
  collector.start({ name: "p", type: "pixoo", address: r.pixoo.address }, p); collector.start({ name: "u", type: "ulanzi", address: r.awtrix.address }, u);
  await until(() => r.mqtt.messages.length === 4);
  assert.equal(collector.latest("p")?.brightness, 50); assert.equal(collector.latest("p")?.reachable, true);
  assert.equal(collector.latest("u")?.bat, 100); assert.equal(r.health.get("u")?.apSsid, "awtrix_fake01");
  assert.ok(r.mqtt.messages.every((m) => m.options.retain));
  r.mqtt.emit("connect", { connection: 2 }); await until(() => r.mqtt.messages.length === 8);
  assert.equal(r.mqtt.messages.filter((m) => m.topic.startsWith("discovery/")).length, 4);
  const before = r.mqtt.messages.length;
  await r.clock.advance(1000); await flush(); assert.equal(r.mqtt.messages.length, before);
  intervalMs = 1000; await r.clock.advance(1000); await until(() => r.mqtt.messages.length === before + 4);
  await r.awtrix.setOffline(true); await r.pixoo.setOffline(true);
  const goodU = collector.latest("u");
  await r.clock.advance(1000); await until(() => collector.latest("p")?.reachable === false);
  assert.deepEqual(collector.latest("u"), goodU);
  assert.equal(collector.latest("p")?.brightness, null);
});

test("preview snapshots copy accepted pixels, keep unchanged-frame age and sequence, and preserve the v1 envelope", async () => {
  const clock = manualClock(); const previews = new PreviewStore({ clock, logger });
  const events = []; previews.on("frame", (frame) => events.push(frame));
  const rgb = new Uint8Array(12288).fill(8); const frame = { width: 64, height: 64, rgb };
  previews.put("p", frame, "runtime"); rgb[0] = 9;
  assert.equal(previews.get("p")?.rgb[0], 8);
  const exposed = previews.get("p"); if (exposed) exposed.rgb[0] = 1;
  assert.equal(previews.get("p")?.rgb[0], 8);
  rgb[0] = 8; await clock.advance(500); previews.put("p", frame, "runtime");
  assert.equal(events.length, 1); assert.equal(previews.get("p")?.seq, 2);
  await clock.advance(500); previews.put("p", frame, "runtime"); assert.equal(events.length, 2);
  assert.deepEqual(previews.toV1().p, { width: 64, height: 64, data: Buffer.from(rgb).toString("base64"), source: "runtime", intervalMs: 0, updatedAt: new Date(clock.now()).toISOString() });
  previews.put("p", { width: 64, height: 64, rgb: new Uint8Array(1) }, "runtime"); assert.equal(previews.get("p")?.seq, 3);
});

test("mode changes during a stop request and scene failures cannot strand the new target in an old wait", async (t) => {
  const heldPower = deferred();
  const stopped = loopRig(t, { target: { mode: "stop" } });
  stopped.loop.driver.setPower = async () => { await heldPower.promise; };
  await flush(); stopped.loop.apply({ mode: "play" }); heldPower.resolve(null); await flush();
  assert.equal(stopped.loop.status().phase, "running"); assert.equal(stopped.renders(), 1);
  const heldRender = deferred();
  const r = loopRig(t, { render: () => heldRender.promise }); await flush();
  r.loop.apply({ mode: "stop" }); heldRender.reject(new SceneError("old target")); await flush();
  assert.equal(r.loop.status().phase, "stopped"); assert.equal(r.health.get("p")?.lastError, null);
});

test("PIXD-221: stop, play, and stop again before the first frame is out: the screen that play turned on goes off again", async (t) => {
  for (const scene of ["red", "builtin:clock"]) {
    const held = deferred();
    /** @type {boolean[]} what the screen was, one entry per change of it */
    const screen = [true];
    const turn = (/** @type {boolean} */ on) => { if (screen.at(-1) !== on) screen.push(on); };
    const r = loopRig(t, { target: { mode: "stop", scene }, render: () => held.promise });
    r.loop.driver.setPower = async (on) => { turn(on); };
    r.loop.driver.reclaim = async () => { turn(true); };
    // On at once; its answer comes later.
    r.loop.driver.activateBuiltin = async () => { turn(true); await held.promise; };
    await flush();
    assert.deepEqual(screen, [true, false], scene);
    r.loop.apply({ mode: "play" }); await flush();
    assert.deepEqual(screen, [true, false, true], `${scene}: play turned it on`);
    r.loop.apply({ mode: "stop" }); held.resolve(null); await flush();
    assert.equal(r.loop.status().phase, "stopped", scene);
    assert.deepEqual(screen, [true, false, true, false], `${scene}: turned off again`);
  }
});

test("PIXD-223: a stopped display that was away gets the power-off again when it answers, once, and nothing that could light it up; with nothing to show the old picture goes before the screen is on again", async (t) => {
  for (const scene of ["red", null]) {
    const r = loopRig(t, { target: { scene } }); await flush();
    const sent = () => r.calls.filter((call) => call.op !== "probe").map((call) => [call.op, call.op === "show" ? null : call.value]);
    r.loop.apply({ mode: "stop" }); await flush();
    r.calls.length = 0;
    await r.clock.advance(60_000);
    assert.deepEqual(sent(), [], "it answers all the time: nothing");
    r.options.probeError = new DeviceError("away");
    await r.clock.advance(60_000);
    assert.deepEqual([sent(), r.loop.status().phase], [[], "stopped"]);
    r.options.probeError = undefined;
    await r.clock.advance(60_000);
    assert.deepEqual([sent(), r.loop.status().phase], [[["power", false]], "stopped"]);
    r.calls.length = 0;
    r.loop.apply({ mode: "play" }); await flush();
    assert.deepEqual(sent().slice(0, scene ? 2 : 3), scene ? [["reclaim", null], ["show", null]] : [["init", null], ["blank", null], ["power", true]], String(scene));
  }
});

test("PIXD-223: scenes and levels chosen behind the dark screen do not put off the probe that notices a display was away", async (t) => {
  const r = loopRig(t, { target: { scene: "red" } }); await flush();
  r.loop.apply({ mode: "stop" }); await flush();
  r.calls.length = 0;
  r.options.probeError = new DeviceError("away");
  for (const patch of [{ scene: "builtin:clock" }, { brightnessOverride: 20 }, { scene: "red" }, { brightnessOverride: 30 }]) {
    await r.clock.advance(4_000);
    r.loop.apply(patch); await flush();
  }
  r.options.probeError = undefined;
  await r.clock.advance(20_000);
  assert.deepEqual(r.calls.filter((call) => call.op !== "probe" && call.op !== "release").map((call) => [call.op, call.value]), [["power", false]]);
  assert.equal(r.calls.filter((call) => call.op === "probe").length, 3, "one probe every ten seconds, as without the changes");
});

test("PIXD-223: a level the display refuses is tried again alone; what turned the screen on is not sent again", async (t) => {
  for (const [scene, on] of /** @type {const} */ ([["builtin:clock", "builtin"], [null, "power"], ["red", "reclaim"]])) {
    const r = loopRig(t, { target: { scene, brightnessOverride: 48 } }); await flush();
    r.loop.apply({ mode: "stop" }); await flush();
    r.calls.length = 0;
    r.options.brightnessError = new DeviceError("no level");
    r.loop.apply({ mode: "play" }); await flush();
    await r.clock.advance(60_000);
    const refused = r.calls.filter((call) => call.op === "brightness").length;
    assert.ok(refused > 1, String(scene));
    assert.equal(r.calls.filter((call) => call.op === on).length, 1, `${scene}: on, once`);
    r.options.brightnessError = undefined;
    await r.clock.advance(60_000);
    assert.equal(r.calls.filter((call) => call.op === "brightness").length, refused + 1, `${scene}: and its level in the end`);
    assert.equal(r.calls.filter((call) => call.op === on).length, 1, `${scene}: still once`);
  }
});

test("PIXD-223: a display that missed any request while it was stopped is turned off again, once; and gets a new blank before the morning", async (t) => {
  const r = loopRig(t, { target: { scene: null }, unanswered: 0 }); await flush();
  const sent = () => r.calls.splice(0).filter((call) => call.op !== "probe").map((call) => [call.op, call.value]);
  r.loop.apply({ mode: "stop" }); await flush();
  assert.deepEqual(sent(), [["blank", null], ["power", false]]);
  // The telemetry's, or a read of the screen: the loop's own probes are all answered.
  r.options.unanswered = 1;
  await r.clock.advance(60_000);
  assert.deepEqual(sent(), [["power", false]]);
  r.loop.apply({ mode: "play" }); await flush();
  assert.deepEqual(sent(), [["init", null], ["blank", null], ["power", true]]);
  r.loop.apply({ mode: "stop" }); await flush();
  sent();
  r.options.unanswered = 2;
  r.loop.apply({ mode: "play" }); await flush();
  assert.deepEqual(sent(), [["init", null], ["blank", null], ["power", true]], "also when the morning comes before the next probe");
});

test("PIXD-223: a clock that is set back does not put off the probe of a stopped display", async (t) => {
  const r = loopRig(t, { target: { scene: "red" } }); await flush();
  r.loop.apply({ mode: "stop" }); await flush();
  await r.clock.advance(4_000);
  const now = r.loop.deps.clock.now;
  r.loop.deps.clock = { ...r.loop.deps.clock, now: () => now() - 3_600_000 };
  r.calls.length = 0;
  r.loop.apply({ scene: "builtin:clock" }); await flush();
  await r.clock.advance(20_000);
  assert.equal(r.calls.filter((call) => call.op === "probe").length, 2);

  // Nothing is chosen meanwhile: the wait that is under way ends when it would have.
  const quiet = loopRig(t, { target: { mode: "stop" } }); await flush();
  const start = quiet.clock.now();
  await quiet.clock.advance(14_000); await flush();
  const before = quiet.loop.deps.clock.now;
  quiet.loop.deps.clock = { ...quiet.loop.deps.clock, now: () => before() - 3_600_000 };
  for (let i = 0; i < 17; i++) { await quiet.clock.advance(1_000); await flush(); }
  assert.deepEqual(quiet.calls.filter((call) => call.op === "probe").map((call) => call.at - start), [10_000, 20_000, 30_000]);
});

test("PIXD-223: a clock that is set back while the loop waits after an error does not put off the probe of a display that should be dark", async (t) => {
  const r = loopRig(t, { target: { scene: "builtin:black", brightnessOverride: 40 }, brightnessError: new DeviceError("refused") });
  await flush(); await r.clock.advance(3_000); await flush();
  const now = r.loop.deps.clock.now;
  r.loop.deps.clock = { ...r.loop.deps.clock, now: () => now() - 3_600_000 };
  r.calls.length = 0;
  for (let i = 0; i < 30; i++) { await r.clock.advance(1_000); await flush(); }
  assert.ok(r.calls.filter((call) => call.op === "probe").length >= 2);
});

test("PIXD-223: a stopped display that started anew unnoticed and says that it is on gets a new blank before the morning, when no scene would replace its picture", async (t) => {
  const r = loopRig(t, { target: { scene: null, mode: "stop" } });
  const { probe, setPower } = r.loop.driver;
  await flush();
  let on = true;
  r.loop.driver.probe = async () => ({ ...await probe(), screenOn: on });
  r.loop.driver.setPower = async (value) => { on = value; await setPower(value); };
  r.calls.length = 0;
  for (let i = 0; i < 3; i++) { await r.clock.advance(10_000); await flush(); }
  r.loop.apply({ mode: "play" }); await flush();
  assert.deepEqual(r.calls.filter((call) => call.op !== "probe").map((call) => [call.op, call.value]), [["power", false], ["init", null], ["blank", null], ["power", true]]);
});

test("PIXD-223: a display that left its level unanswered right after it was turned on gets it alone, and is asked: whatever it says, all of it comes once more, and once only", async (t) => {
  const twice = (/** @type {string} */ on) => [on, "brightness", on, "brightness"];
  for (const [scene, screenOn, expected] of /** @type {const} */ ([
    ["builtin:clock", undefined, twice("builtin")], ["builtin:clock", false, twice("builtin")], ["builtin:clock", true, twice("builtin")],
    [null, undefined, ["blank", "power", "brightness", "blank", "power", "brightness"]], [null, false, ["blank", "power", "brightness", "blank", "power", "brightness"]], [null, true, ["blank", "power", "brightness", "blank", "power", "brightness"]],
    ["red", undefined, twice("reclaim")],
  ])) {
    const r = loopRig(t, { target: { scene, brightnessOverride: 48 }, unanswered: 0, screenOn: true }); await flush();
    r.loop.apply({ mode: "stop" }); await flush();
    r.calls.length = 0;
    r.options.screenOn = screenOn;
    const { setBrightness } = r.loop.driver;
    r.loop.driver.setBrightness = async () => { r.options.unanswered += 1; throw new DeviceError("away", { timeout: true }); };
    r.loop.apply({ mode: "play" }); await flush();
    r.loop.driver.setBrightness = setBrightness;
    const sent = () => r.calls.map((call) => call.op).filter((op) => !["probe", "show", "init"].includes(op));
    for (let i = 0; i < 15; i++) { await r.clock.advance(1_000); await flush(); }
    r.options.screenOn = screenOn === undefined ? undefined : true;
    for (let i = 0; i < 60; i++) { await r.clock.advance(1_000); await flush(); }
    assert.deepEqual(sent(), expected, `${scene}, says ${screenOn}`);
  }
});

test("PIXD-223: a scene is given the display back after any request it missed, also when the driver is ready again by then, and also after a refused level", async (t) => {
  for (const refused of [false, true]) {
    const r = loopRig(t, { target: { brightnessOverride: 48 }, unanswered: 0, delay: 1_000 }); await flush();
    if (refused) {
      r.options.brightnessError = new DeviceError("refused");
      r.loop.apply({ brightnessOverride: 20 }); await flush();
    }
    // It was asked after it was turned on: from here on only the frames bring it back.
    for (let i = 0; !refused && i < 15; i++) { await r.clock.advance(1_000); await flush(); }
    r.calls.length = 0;
    r.options.unanswered = 1;
    r.options.brightnessError = undefined;
    for (let i = 0; i < 20; i++) { await r.clock.advance(1_000); await flush(); }
    assert.equal(r.calls.filter((call) => call.op === "reclaim").length, 1, `refused before: ${refused}`);
    assert.ok(r.calls.filter((call) => call.op === "show").length > 10);
  }
});

test("PIXD-223: whatever a display shows, it is asked once after it was turned on, also between the frames of a scene, and turned on again when it says that it is off; after that it is left alone", async (t) => {
  for (const [scene, mode, on] of /** @type {const} */ ([["red", "play", "reclaim"], ["red", "pause", "reclaim"], ["builtin:clock", "play", "builtin"], ["builtin:clock", "pause", "builtin"], [null, "play", "power"]]))
    for (const delay of [500, 90_000]) {
      const r = loopRig(t, { target: { scene, brightnessOverride: 48 }, unanswered: 0, screenOn: true, delay }); await flush();
      const count = (/** @type {string} */ op) => r.calls.filter((call) => call.op === op && call.value !== false).length;
      const pass = async (/** @type {number} */ seconds) => { for (let i = 0; i < seconds; i++) { await r.clock.advance(1_000); await flush(); } };
      const told = `${scene}, ${mode}, a frame every ${delay} ms`;
      r.loop.apply({ mode: "stop" }); await flush(); await pass(3);
      r.calls.length = 0;
      r.loop.apply({ mode }); await flush();
      await pass(3);
      r.options.screenOn = false;
      await pass(7);
      assert.equal(count(on), 2, `${told}: off when it is asked, so on again`);
      assert.equal(count("brightness"), 2, `${told}: with its level`);
      if (scene === "red") assert.ok(r.calls.map((call) => call.op).lastIndexOf("show") > r.calls.map((call) => call.op).lastIndexOf("reclaim"), `${told}: and its picture`);
      r.options.screenOn = true;
      await pass(10);
      const frames = count("show");
      await pass(40);
      if (scene === "red" && (delay > 60_000 || mode === "pause")) assert.equal(count("show"), frames, `${told}: no frame for the asking`);
      r.options.screenOn = false;
      await pass(60);
      assert.equal(count(on), 2, `${told}: it was on, and somebody turned it off`);
      if (scene) { r.loop.apply({ scene: null, mode: "play" }); await flush(); await pass(30); }
      assert.equal(count("power"), scene ? 0 : 2, `${told}: also not when nothing is chosen instead`);
    }
});

test("PIXD-223: a clock that is paused right after it was turned on is still asked", async (t) => {
  const r = loopRig(t, { target: { scene: "builtin:clock", brightnessOverride: 48 }, unanswered: 0, screenOn: true }); await flush();
  r.loop.apply({ mode: "stop" }); await flush();
  r.loop.apply({ mode: "play" }); await flush();
  await r.clock.advance(500);
  r.loop.apply({ mode: "pause" }); await flush();
  r.options.screenOn = false;
  r.calls.length = 0;
  await r.clock.advance(10_000); await flush();
  assert.deepEqual(r.calls.map((call) => call.op), ["probe", "builtin", "brightness"]);
});

test("PIXD-223: as long as the level is owed a display is not through with being turned on: off by then, or away, it is turned on again", async (t) => {
  for (const scene of ["builtin:clock", null])
    for (const says of [true, false]) {
      const r = loopRig(t, { target: { scene, brightnessOverride: 48 }, unanswered: 0, screenOn: says ? true : undefined }); await flush();
      const on = () => r.calls.filter((call) => call.op === (scene ? "builtin" : "power") && call.value !== false).length;
      r.loop.apply({ mode: "stop" }); await flush();
      r.calls.length = 0;
      r.options.brightnessError = new DeviceError("refused");
      r.loop.apply({ mode: "play" }); await flush();
      for (let i = 0; i < 40; i++) { await r.clock.advance(1_000); await flush(); }
      assert.equal(on(), 1, "a refused level alone turns nothing on again");
      if (says) r.options.screenOn = false; else r.options.unanswered = 1;
      for (let i = 0; i < 12; i++) { await r.clock.advance(1_000); await flush(); }
      r.options.brightnessError = undefined;
      if (says) r.options.screenOn = true;
      for (let i = 0; i < 60; i++) { await r.clock.advance(1_000); await flush(); }
      assert.ok(on() >= 2, `${scene}, says: ${says}`);
      assert.equal(r.calls.filter((call) => ["builtin", "power", "brightness"].includes(call.op)).at(-1)?.op, "brightness", "and its level after that");
      const { length } = r.calls.filter((call) => call.op !== "probe");
      for (let i = 0; i < 60; i++) { await r.clock.advance(1_000); await flush(); }
      assert.equal(r.calls.filter((call) => call.op !== "probe").length, length, "then it is at rest");
    }
});

test("PIXD-223: a display that is on, but leaves a request unanswered each time its picture is chosen, is not started anew for ever; it keeps its level, and a new choice counts anew", async (t) => {
  for (const scene of ["builtin:clock", null]) {
    const r = loopRig(t, { target: { scene, brightnessOverride: 48 }, unanswered: 0, screenOn: true }); await flush();
    r.loop.apply({ mode: "stop" }); await flush();
    const { setBrightness, setPower, activateBuiltin } = r.loop.driver;
    let busy = false;
    r.loop.driver.setPower = async (value) => { busy = value; await setPower(value); };
    r.loop.driver.activateBuiltin = async (value) => { busy = true; await activateBuiltin(value); };
    r.loop.driver.setBrightness = async (value) => {
      if (busy) { busy = false; r.options.unanswered += 1; throw new DeviceError("busy", { timeout: true }); }
      await setBrightness(value);
    };
    const on = () => r.calls.filter((call) => call.op === (scene ? "builtin" : "power") && call.value !== false).length;
    for (let round = 0; round < 2; round++) {
      r.calls.length = 0;
      r.loop.apply({ mode: "play" }); await flush();
      if (round) { r.loop.apply({ mode: "stop" }); await flush(); r.calls.length = 0; r.loop.apply({ mode: "play" }); await flush(); }
      for (let i = 0; i < 200; i++) { await r.clock.advance(1_000); await flush(); }
      assert.equal(on(), 6, `${scene}: once, and five times more`);
      assert.equal(r.calls.filter((call) => call.op !== "probe").at(-1)?.op, "brightness", "and it has its level");
      const { length } = r.calls.filter((call) => call.op !== "probe");
      for (let i = 0; i < 120; i++) { await r.clock.advance(1_000); await flush(); }
      assert.equal(r.calls.filter((call) => call.op !== "probe").length, length, "then it is at rest");
    }
  }
});

test("PIXD-223: a request that is not answered while the display is being turned on counts, whoever sent it: the black picture comes again", async (t) => {
  const r = loopRig(t, { target: { scene: null }, unanswered: 0, screenOn: true }); await flush();
  r.loop.apply({ mode: "stop" }); await flush();
  r.calls.length = 0;
  const { setPower } = r.loop.driver;
  // The telemetry, in the queue between the black picture and the screen: the display started anew meanwhile.
  r.loop.driver.setPower = async (value) => { r.loop.driver.setPower = setPower; r.options.unanswered = 1; await setPower(value); };
  r.loop.apply({ mode: "play" }); await flush();
  await r.clock.advance(10_000); await flush();
  assert.deepEqual(r.calls.map((call) => call.op), ["init", "blank", "power", "probe", "init", "blank", "power"]);
  await r.clock.advance(60_000); await flush();
  assert.equal(r.calls.filter((call) => call.op === "power").length, 2);
});

test("PIXD-223: a stop that comes while a playing display is asked does not wait for the next frame, nor in the wait after an error", async (t) => {
  for (const deviceError of [undefined, new DeviceError("no frame")]) {
    const r = loopRig(t, { target: {}, unanswered: 0, screenOn: true, delay: 90_000, deviceError }); await flush();
    const { probe } = r.loop.driver;
    const held = Promise.withResolvers();
    // It does not answer in the end: an answer would end the wait after an error anyway.
    r.loop.driver.probe = async () => { await held.promise; if (deviceError) throw new DeviceError("away"); return probe(); };
    // After errors until one waits longer than the ten seconds.
    for (let i = 0; i < (deviceError ? 26 : 10); i++) { await r.clock.advance(1_000); await flush(); }
    r.loop.apply({ mode: "stop" }); await flush();
    held.resolve(undefined); await flush();
    assert.equal(r.loop.status().phase, "stopped", deviceError ? "after an error" : "between two frames");
  }
});

test("PIXD-223: a stop that could not blank the display does it before the screen is on again, and a display that takes no blank comes on all the same", async (t) => {
  for (const [scene, on] of /** @type {const} */ ([["red", "reclaim"], [null, "power"]]))
    for (const never of [false, true]) {
      const r = loopRig(t, { target: { scene } }); await flush();
      r.calls.length = 0;
      r.options.blankError = new DeviceError("no");
      r.loop.apply({ mode: "stop" }); await flush();
      assert.equal(r.loop.status().phase, "stopped");
      if (!never) r.options.blankError = undefined;
      r.loop.apply({ mode: "play" }); await flush();
      assert.deepEqual(r.calls.map((call) => call.op).filter((op) => op !== "init").slice(0, 4), ["blank", "power", "blank", on]);
      r.options.blankError = undefined;
      r.loop.apply({ mode: "stop" }); await flush();
      r.calls.length = 0;
      r.loop.apply({ mode: "play" }); await flush();
      const ops = r.calls.map((call) => call.op);
      assert.deepEqual(ops.slice(0, ops.indexOf(on)), scene ? [] : ["init", "blank"], "a stop that did blank it leaves nothing to do; with nothing to show it is black all the same");
      assert.ok(!ops.slice(ops.indexOf(on)).includes("blank"));
    }
});

test("PIXD-223: with screen times the level is sent once, after the screen is on; another scene behind a dark screen sends nothing", async (t) => {
  for (const scene of ["builtin:clock", null]) {
    const r = loopRig(t, { device: { screenTimes: { from: "06:30", to: "18:00" } }, target: { scene, brightnessOverride: 40 } }); await flush();
    assert.deepEqual(r.calls.map((call) => [call.op, call.value]), [...(scene ? [["builtin", scene]] : [["init", null], ["blank", null], ["power", true]]), ["brightness", 40]], String(scene));
    r.loop.apply({ mode: "stop" }); await flush();
    r.calls.length = 0;
    r.loop.apply({ scene: "red" }); await flush();
    r.loop.apply({ scene: "builtin:clock" }); await flush();
    assert.equal(r.calls.length, 0);
    r.loop.apply({ mode: "play" }); await flush();
    assert.deepEqual(r.calls.map((call) => [call.op, call.value]), [["builtin", "builtin:clock"], ["brightness", 40]]);
  }
});

test("PIXD-221: pause instead of a stop whose power-off is still on its way takes the display back; a built-in mode gets its level again after a stop", async (t) => {
  const held = deferred();
  const r = loopRig(t, { target: { brightnessOverride: 40 } }); await flush();
  const setPower = r.loop.driver.setPower;
  r.loop.driver.setPower = async (on) => { await setPower(on); await held.promise; };
  r.loop.apply({ mode: "stop" }); await flush();
  r.loop.apply({ mode: "pause" }); held.resolve(null); await flush();
  assert.equal(r.loop.status().phase, "paused");
  const ops = () => r.calls.map((call) => call.op);
  assert.ok(ops().lastIndexOf("reclaim") > ops().lastIndexOf("power"), "turned on again");

  const b = loopRig(t, { target: { scene: "builtin:clock", brightnessOverride: 40 } }); await flush();
  assert.deepEqual(b.calls.map((call) => call.op), ["brightness", "builtin"]);
  b.loop.apply({ mode: "stop" }); await flush();
  b.loop.apply({ mode: "play" }); await flush();
  assert.deepEqual(b.calls.slice(2).map((call) => [call.op, call.value]), [["blank", null], ["power", false], ["builtin", "builtin:clock"], ["brightness", 40]]);
});

test("PIXD-221: a display with nothing to show that was turned off by a stop is turned on again, with its level, once; one that never was is left alone", async (t) => {
  const r = loopRig(t, { target: { scene: null, brightnessOverride: 40 } }); await flush();
  const ops = () => r.calls.map((call) => [call.op, call.value]);
  assert.deepEqual(ops(), [["brightness", 40]]);
  for (const mode of /** @type {const} */ (["play", "pause"])) {
    r.calls.length = 0;
    r.loop.apply({ mode: "stop" }); await flush();
    r.loop.apply({ mode }); await flush();
    r.loop.apply({ mode: "play" }); await flush();
    assert.deepEqual(ops(), [["blank", null], ["power", false], ["init", null], ["blank", null], ["power", true], ["brightness", 40]], mode);
    assert.equal(r.loop.status().phase, "idle");
  }
  // With screen times the loop before this one may have turned it off, and the morning passed while pixdcon was down.
  const b = loopRig(t, { device: { screenTimes: { from: "06:30", to: "18:00" } }, target: { scene: null, brightnessOverride: 40 } }); await flush();
  const on = () => b.calls.filter((call) => call.op === "power").map((call) => call.value);
  assert.deepEqual(on(), [true]);
  b.loop.apply({ mode: "pause" }); await flush();
  assert.deepEqual(on(), [true], "once");
});

test("a paused runtime applies brightness without another frame and adopts a ready replacement at the next probe boundary", async (t) => {
  const r = loopRig(t, { target: { mode: "pause" } });
  await flush();
  assert.equal(r.loop.status().phase, "paused");
  r.loop.apply({ brightnessOverride: 88 });
  await flush();
  assert.equal(r.calls.filter((call) => call.op === "brightness").at(-1)?.value, 88);
  assert.equal(r.renders(), 1);
  const old = r.loop.instance;
  assert.ok(old);
  const replacement = { ...old, ref: { ...old.ref, token: "replacement" } };
  r.loop.deps.scenes.acquire = async () => replacement;
  r.loop.deps.scenes.isCurrent = (instance) => instance === replacement;
  await r.clock.advance(9999);
  assert.equal(r.renders(), 1);
  assert.equal(r.calls.filter((call) => call.op === "release").length, 0);
  await r.clock.advance(1);
  await flush();
  assert.equal(r.renders(), 2);
  assert.equal(r.loop.instance, replacement);
  assert.equal(r.calls.filter((call) => call.op === "release").length, 1);
  assert.equal(r.loop.status().phase, "paused");
});

test("an interrupted power cycle still sends ON and a broker outage consumes no cycle attempt", async (t) => {
  const error = new DeviceError("offline");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } }); await flush();
  await r.clock.advance(151000); assert.equal(r.mqtt.messages.length, 1);
  const stopping = r.loop.stop(); await flush(); assert.deepEqual(await stopping, { clean: true });
  assert.deepEqual(r.mqtt.messages.map((m) => m.payload), ['{"state":"OFF"}', '{"state":"ON"}']);
  const offline = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } });
  offline.mqtt.connected = false; await flush(); await offline.clock.advance(200000);
  assert.equal(offline.loop.status().powerCycleCount, 0); assert.equal(offline.mqtt.messages.length, 0);
});

test("uncertain OFF outcomes still owe ON, and reconnect retries ON until confirmed", async (t) => {
  for (const outcome of /** @type {const} */ (["timeout", "offline", "sent"])) {
    const error = new DeviceError("offline");
    const r = loopRig(t, { deviceError: error, probeError: error, device: { maxPowerCycles: 1, powerCyclePlugin: { topic: "plug" } } });
    r.mqtt.outcomes = [outcome, "timeout", "confirmed"];
    await flush(); await r.clock.advance(151000);
    assert.equal(r.loop.plugOnOwed, true); assert.equal(r.loop.status().powerCycleCount, 1);
    await r.clock.advance(10000);
    assert.deepEqual(r.mqtt.messages.map((m) => m.payload), ['{"state":"OFF"}', '{"state":"ON"}']);
    assert.equal(r.loop.plugOnOwed, true, "a timeout of ON cannot forgive the debt");
    await r.clock.advance(999); assert.equal(r.mqtt.messages.length, 2);
    r.mqtt.emit("connect", { connection: ++r.mqtt.connection }); await flush();
    assert.equal(r.mqtt.messages.length, 3); assert.equal(r.loop.plugOnOwed, false);
    assert.equal(r.loop.status().powerCycleCount, 1);
  }
});

test("only a certainly unsent OFF error owes no ON and consumes no power cycle", async (t) => {
  const error = new DeviceError("offline");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } });
  r.mqtt.outcomes = ["error"]; await flush(); await r.clock.advance(151000);
  assert.equal(r.loop.plugOnOwed, false); assert.equal(r.loop.status().powerCycleCount, 0);
  assert.deepEqual(r.mqtt.messages.map((m) => m.payload), ['{"state":"OFF"}']);
});

test("offline owed ON retries wait thirty seconds, commands wait, and reconnect wakes immediately", async (t) => {
  const error = new DeviceError("offline");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } });
  await flush(); await r.clock.advance(151000);
  r.mqtt.connected = false;
  await r.clock.advance(10000);
  const count = r.mqtt.messages.length;
  r.loop.apply({ mode: "stop" }); r.loop.retryNow(); await flush();
  await r.clock.advance(29999);
  assert.equal(r.mqtt.messages.length, count);
  assert.equal(r.calls.filter((c) => c.op === "power").length, 0, "Stop waits for ON");
  await r.clock.advance(1); assert.equal(r.mqtt.messages.length, count + 1);
  r.mqtt.connected = true;
  r.mqtt.emit("connect", { connection: ++r.mqtt.connection }); await flush();
  assert.equal(r.loop.plugOnOwed, false);
  await r.clock.advance(30000);
  assert.equal(r.loop.status().phase, "stopped");
});

test("reconnect during plug OFF preserves the full ten-second off wait", async (t) => {
  const error = new DeviceError("offline");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } });
  await flush(); await r.clock.advance(151000 + 500);
  r.mqtt.emit("connect", { connection: ++r.mqtt.connection }); await flush();
  assert.deepEqual(r.mqtt.messages.map((m) => m.payload), ['{"state":"OFF"}']);
  await r.clock.advance(9499); assert.equal(r.mqtt.messages.length, 1);
  await r.clock.advance(1); assert.equal(r.mqtt.messages[1]?.payload, '{"state":"ON"}');
});

test("apply, retryNow and reloadScene cut the OFF wait short, then await confirmed ON", async (t) => {
  for (const command of ["apply", "retryNow", "reloadScene"]) {
    const error = new DeviceError("offline");
    const r = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } });
    await flush(); await r.clock.advance(151000 + 500);
    const renders = r.renders();
    r.mqtt.outcomes = ["timeout", "confirmed"];
    if (command === "apply") r.loop.apply({ mode: "pause" });
    else if (command === "retryNow") r.loop.retryNow();
    else r.loop.reloadScene();
    await flush();
    assert.deepEqual(r.mqtt.messages.map((m) => m.payload), ['{"state":"OFF"}', '{"state":"ON"}'], command);
    assert.equal(r.loop.plugOnOwed, true);
    await r.clock.advance(999);
    assert.equal(r.renders(), renders, command);
    assert.equal(r.mqtt.messages.length, 2);
    await r.clock.advance(1);
    assert.equal(r.loop.plugOnOwed, false);
  }
});

test("failed ON retries on the clock and cannot enter exhausted or send another OFF while owed", async (t) => {
  const error = new DeviceError("offline");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { maxPowerCycles: 1, powerCyclePlugin: { topic: "plug" } } });
  r.mqtt.outcomes = ["confirmed", ...Array(400).fill("error")];
  await flush(); await r.clock.advance(151000 + 10000 + 300000);
  assert.equal(r.loop.status().phase, "retrying"); assert.equal(r.loop.plugOnOwed, true);
  assert.equal(r.health.facts.get("p")?.powerCycles.exhausted, false);
  assert.equal(r.loop.status().powerCycleCount, 1);
  assert.equal(r.mqtt.messages.filter((m) => m.payload === '{"state":"OFF"}').length, 1);
  assert.ok(r.mqtt.messages.filter((m) => m.payload === '{"state":"ON"}').length > 100);
  r.mqtt.outcomes = ["confirmed"];
  r.mqtt.emit("connect", { connection: ++r.mqtt.connection }); await flush();
  assert.equal(r.loop.plugOnOwed, false);
});

test("stop retries an owed ON within its deadline, including reconnect, and bounds an unconfirmed ON", async (t) => {
  for (const confirms of [true, false]) {
    const error = new DeviceError("offline");
    const r = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } });
    r.mqtt.outcomes = ["timeout", ...Array(20).fill("offline")];
    await flush(); await r.clock.advance(151000);
    const stopping = r.loop.stop({ deadlineMs: 3500 }); await flush();
    assert.equal(r.mqtt.messages[1]?.payload, '{"state":"ON"}');
    await r.clock.advance(1000); assert.equal(r.mqtt.messages.length, 3);
    if (confirms) {
      r.mqtt.outcomes = ["confirmed"];
      r.mqtt.emit("connect", { connection: ++r.mqtt.connection }); await flush();
      assert.deepEqual(await stopping, { clean: true }); assert.equal(r.loop.plugOnOwed, false);
    } else {
      await r.clock.advance(2500); assert.deepEqual(await stopping, { clean: false });
      const count = r.mqtt.messages.length;
      r.mqtt.emit("connect", { connection: ++r.mqtt.connection });
      await r.clock.advance(10000); assert.equal(r.mqtt.messages.length, count);
      assert.equal(r.loop.plugOnOwed, true);
    }
    assert.equal(r.mqtt.listenerCount("connect"), 0);
  }
});

test("shutdown waits for an uncertain OFF in flight before restoring ON and bounds a hung ON", async (t) => {
  const error = new DeviceError("offline");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } });
  const off = deferred(); const publish = r.mqtt.publish.bind(r.mqtt);
  r.mqtt.publish = async (topic, payload, options) => {
    const result = await publish(topic, payload, options);
    if (payload === '{"state":"OFF"}') await off.promise;
    return result;
  };
  r.mqtt.outcomes = ["timeout", "confirmed"];
  await flush(); await r.clock.advance(151000);
  const stopping = r.loop.stop(); await flush();
  assert.equal(r.mqtt.messages.length, 1, "ON must not overtake the outstanding OFF");
  off.resolve(null); await flush(); assert.deepEqual(await stopping, { clean: true });
  assert.equal(r.mqtt.messages[1]?.payload, '{"state":"ON"}');

  const hung = loopRig(t, { deviceError: error, probeError: error, device: { powerCyclePlugin: { topic: "plug" } } });
  const on = deferred(); const send = hung.mqtt.publish.bind(hung.mqtt);
  hung.mqtt.publish = async (topic, payload, options) => {
    const result = await send(topic, payload, options);
    if (payload === '{"state":"ON"}') await on.promise;
    return result;
  };
  hung.mqtt.outcomes = ["confirmed", "timeout"];
  await flush(); await hung.clock.advance(161000);
  const bounded = hung.loop.stop({ deadlineMs: 2500 });
  await hung.clock.advance(2500); assert.deepEqual(await bounded, { clean: false });
  on.resolve(null); await flush();
  assert.equal(hung.mqtt.messages.length, 2); assert.equal(hung.mqtt.listenerCount("connect"), 0);
});

test("good probes during backoff preserve rejected-frame errors, cycle at ten, and exhaust again without a new OFF", async (t) => {
  const r = loopRig(t, { deviceError: new DeviceError("frame rejected"), device: { maxPowerCycles: 1, powerCyclePlugin: { topic: "plug" } } });
  await flush(); await r.clock.advance(64999);
  assert.equal(r.mqtt.messages.length, 0);
  assert.equal(r.loop.deviceErrors, 9);
  await r.clock.advance(1);
  assert.equal(r.renders(), 10);
  assert.deepEqual(r.mqtt.messages.map((m) => m.payload), ['{"state":"OFF"}']);
  await r.clock.advance(10000 + 30000 + 65000);
  assert.equal(r.loop.status().phase, "exhausted");
  assert.equal(r.loop.status().powerCycleCount, 1);
  const frames = r.renders();
  await r.clock.advance(60000);
  assert.equal(r.renders(), frames + 1, "the exhausted good probe grants one more round");
  assert.equal(r.loop.deviceErrors, 1);
  await r.clock.advance(65000);
  assert.equal(r.loop.status().phase, "exhausted");
  assert.equal(r.mqtt.messages.filter((m) => m.payload === '{"state":"OFF"}').length, 1);
});

test("good probes preserve the cycle budget; play while playing and retryNow are manual retries", async (t) => {
  const error = new DeviceError("offline");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { maxPowerCycles: 1, powerCyclePlugin: { topic: "plug" } } });
  await flush(); await r.clock.advance(151000 + 40000 + 151000);
  assert.equal(r.loop.status().phase, "exhausted"); assert.equal(r.loop.status().powerCycleCount, 1);
  r.options.probeError = null;
  const frames = r.renders(); await r.clock.advance(60000);
  assert.ok(r.renders() > frames); assert.equal(r.loop.status().powerCycleCount, 1);
  assert.equal(r.loop.deviceErrors, 1, "the good probe reset device errors before trying a frame");
  await r.clock.advance(600000);
  assert.equal(r.mqtt.messages.filter((m) => m.payload === '{"state":"OFF"}').length, 1);
  assert.equal(r.loop.status().powerCycleCount, 1);
  r.loop.apply({ mode: "play" }); await flush();
  assert.equal(r.loop.status().powerCycleCount, 0, "play while playing is a manual retry");
  await r.clock.advance(65000 + 40000 + 65000);
  assert.equal(r.loop.status().phase, "exhausted"); assert.equal(r.loop.status().powerCycleCount, 1);
  r.loop.retryNow(); await flush();
  assert.equal(r.loop.status().powerCycleCount, 0, "manual retry resets cycles even if the frame still fails");
});

test("an accepted frame replenishes a spent cycle budget without a manual retry", async (t) => {
  const error = new DeviceError("offline");
  const r = loopRig(t, { deviceError: error, probeError: error, device: { maxPowerCycles: 1, powerCyclePlugin: { topic: "plug" } } });
  await flush(); await r.clock.advance(151000 + 40000 + 151000);
  assert.equal(r.loop.status().powerCycleCount, 1);
  r.options.probeError = null; r.options.deviceError = null;
  await r.clock.advance(60000);
  assert.equal(r.loop.status().powerCycleCount, 0); assert.equal(r.loop.status().phase, "running");
});

test("scheduler retires disabled devices, preserves previews, re-arms only the changed feed and uses the injected change classifier", async (t) => {
  const r = await rig(t); await until(() => r.previews.get("p") && r.health.get("u")?.state === "online");
  const p = r.scheduler.loop("p"); const u = r.scheduler.loop("u");
  /** @type {string[]} */
  const classified = [];
  r.factories.changeImpact = (key) => { classified.push(key); return key === "preview.pollMs" ? "preview" : "view"; };
  r.change(r.devices.map((/** @type {any} */ d) => d.name === "u" ? { ...d, preview: { ...d.preview, pollMs: 1000 } } : d), { devicesChanged: { u: ["preview.pollMs"] } });
  await flush(); assert.deepEqual(classified, ["preview.pollMs"]); assert.equal(r.scheduler.loop("p"), p); assert.equal(r.scheduler.loop("u"), u);
  assert.equal(r.previews.feeds.get("u")?.pollMs, 1000);
  r.factories.changeImpact = () => "restart";
  r.change(r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, enabled: false } : d), { devicesChanged: { p: ["enabled"] } });
  await until(() => !r.scheduler.loop("p"));
  assert.ok(r.previews.get("p")); assert.equal(r.health.get("p"), undefined); assert.equal(r.scheduler.status().devices, 1);
});

test("five-second unacknowledged ON publishes refresh watchdog liveness without rebuilding either device", async (t) => {
  const r = await owedOnRig(t, { slowOn: true });
  const other = r.scheduler.loop("u");
  await r.clock.advance(180000);
  const status = r.loop.status();
  assert.equal(r.scheduler.loop("p"), r.loop);
  assert.equal(r.scheduler.loop("u"), other);
  assert.equal(r.scheduler.status().restarts, 0);
  assert.equal(r.loop.plugOnOwed, true);
  assert.ok(Date.parse(status.lastTickAt ?? "") >= r.clock.now() - 6000);
  assert.ok(Date.parse(status.nextWakeAt ?? "") > r.clock.now());
  assert.equal(r.maxInFlight(), 1);
});

test("slow later OFF publishes never restart the runtime or replenish its cycle budget", async (t) => {
  for (const offDelay of [1500, 5000]) {
    let failing = true;
    const r = await rig(t, { start: false, render: async (/** @type {string} */ _, /** @type {string} */ name, /** @type {any} */ surface) => {
      if (name === "p" && failing) throw new DeviceError("frame rejected");
      await surface.paint(3); return 120000;
    } });
    const maxCycles = 3;
    r.devices[0].powerCyclePlugin = { topic: "plug" };
    r.devices[0].maxPowerCycles = maxCycles;
    const publish = r.mqtt.publish.bind(r.mqtt);
    let offCount = 0;
    r.mqtt.publish = async (topic, payload, options) => {
      const result = await publish(topic, payload, options);
      if (payload === '{"state":"OFF"}' && ++offCount > 1) {
        await r.clock.sleep(offDelay);
        if (offDelay === 5000) return { ...result, ok: false, outcome: "timeout" };
      }
      return result;
    };
    await r.scheduler.start();
    await until(() => r.scheduler.loop("p")?.deviceErrors === 1);
    const loop = r.scheduler.loop("p"); assert.ok(loop);
    const rejectTen = async () => {
      await until(() => loop.deviceErrors === 1);
      for (const [index, ms] of [1000, 2000, 4000, 8000, 10000, 10000, 10000, 10000, 10000].entries()) {
        await r.clock.advance(ms); await until(() => loop.deviceErrors === index + 2);
      }
    };
    await rejectTen();
    failing = false;
    await r.clock.advance(40000);
    await until(() => loop.status().frameCount === 1);
    assert.equal(loop.status().powerCycleCount, 0, "the accepted frame replenishes the budget");
    failing = true;
    await r.clock.advance(120000); // Age the previous recovery beyond the watchdog's 60 s grace.
    const baseline = offCount;
    for (let cycle = 1; cycle <= maxCycles; cycle++) {
      await rejectTen();
      await until(() => offCount === baseline + cycle);
      assert.equal(loop.status().lastTickAt, new Date(r.clock.now()).toISOString());
      assert.equal(loop.status().nextWakeAt, new Date(r.clock.now() + 5000).toISOString());
      await r.clock.advance(offDelay); await flush();
      assert.equal(r.scheduler.status().restarts, 0, `OFF delayed ${offDelay} ms`);
      assert.equal(r.scheduler.loop("p"), loop);
      assert.equal(loop.status().powerCycleCount, cycle);
      assert.equal(r.mqtt.messages.at(-1)?.options.timeoutMs, 5000);
      const count = r.mqtt.messages.length;
      await r.clock.advance(9999); assert.equal(r.mqtt.messages.length, count);
      await r.clock.advance(1); assert.equal(r.mqtt.messages.at(-1)?.payload, '{"state":"ON"}');
      assert.equal(loop.plugRecovery.lastTickAt, null);
      assert.equal(loop.plugRecovery.nextWakeAt, null);
      await r.clock.advance(30000);
    }
    await rejectTen();
    await until(() => loop.status().phase === "exhausted");
    assert.equal(offCount - baseline, maxCycles);
    assert.equal(loop.status().powerCycleCount, maxCycles);
    assert.equal(r.scheduler.status().restarts, 0);
  }
});

test("slow exhausted probes preserve the cycle budget for two hours without watchdog restarts", async (t) => {
  const r = await rig(t, { start: false, render: async (/** @type {string} */ _, /** @type {string} */ name, /** @type {any} */ surface) => {
    if (name === "p") throw new DeviceError("frame rejected");
    await surface.paint(3); return 10800000;
  } });
  const maxCycles = 10;
  r.devices[0].powerCyclePlugin = { topic: "plug" };
  r.devices[0].maxPowerCycles = maxCycles;
  const factory = r.factories.createDriver;
  let reclaiming = 0;
  let probes = 0;
  r.factories.createDriver = (device, deps) => {
    const driver = factory(device, deps);
    if (device.name === "p") {
      const reclaim = driver.reclaim;
      driver.reclaim = async () => {
        reclaiming++;
        try { await reclaim(); } finally { reclaiming--; }
      };
      driver.probe = async () => {
        probes++;
        await r.clock.sleep(5000);
        throw new DeviceError("probe timed out after 5000ms");
      };
    }
    return driver;
  };
  await r.scheduler.start();
  await until(() => r.scheduler.loop("p")?.deviceErrors === 1);
  const loop = r.scheduler.loop("p"); assert.ok(loop);
  for (let elapsed = 0; elapsed < 7200000; elapsed += 1000) {
    await r.clock.advance(1000);
    // Let real loopback reclaims settle without advancing their wall-clock HTTP pause.
    if (reclaiming) { await until(() => reclaiming === 0); await flush(); }
  }
  const offCount = r.mqtt.messages.filter((m) => m.payload === '{"state":"OFF"}').length;
  const restarts = r.scheduler.status().restarts;
  const phase = r.scheduler.loop("p")?.status().phase;
  t.diagnostic(`2 h simulated; 5 s probes=${probes}; restarts=${restarts}; OFF=${offCount}; maxPowerCycles=${maxCycles}; phase=${phase}`);
  assert.equal(restarts, 0);
  assert.equal(offCount, maxCycles);
  assert.equal(phase, "exhausted");
  assert.equal(r.scheduler.loop("p"), loop);
  assert.equal(loop.status().powerCycleCount, maxCycles);
});

test("confirmed ON reports the end of the on-wait as nextRetryAt", async (t) => {
  const r = await owedOnRig(t);
  r.mqtt.outcomes = ["confirmed"];
  await r.clock.advance(1000);
  await until(() => !r.loop.plugOnOwed);
  const end = new Date(r.clock.now() + 30000).toISOString();
  const latest = () => r.reports.filter((entry) => entry.name === "p").at(-1)?.patch;
  const renders = r.renderCalls.get("p");
  assert.equal(latest()?.phase, "retrying");
  assert.equal(latest()?.nextRetryAt, end);
  assert.equal(r.loop.status().nextRetryAt, end);
  assert.equal(r.loop.status().nextWakeAt, end);
  await r.clock.advance(29999);
  assert.equal(latest()?.nextRetryAt, end);
  assert.equal(r.loop.status().nextRetryAt, end);
  assert.equal(r.renderCalls.get("p"), renders);
  await r.clock.advance(1);
  await until(() => (r.renderCalls.get("p") ?? 0) > (renders ?? 0));
  assert.notEqual(latest()?.nextRetryAt, end);
});

test("owed ON reports each publish deadline and connected or offline retry wait through the current runtime", async (t) => {
  const r = await owedOnRig(t, { slowOn: true });
  const latest = () => r.reports.filter((entry) => entry.name === "p").at(-1)?.patch;
  const check = (/** @type {number} */ wait) => {
    assert.equal(latest()?.phase, "retrying");
    assert.equal(latest()?.nextRetryAt, new Date(r.clock.now() + wait).toISOString());
    assert.equal(r.scheduler.loop("p")?.status().nextRetryAt, latest()?.nextRetryAt);
  };
  check(5000);
  await r.clock.advance(5000); check(1000);
  await r.clock.advance(1000); check(5000);
  r.mqtt.connected = false;
  await r.clock.advance(5000); check(30000);
  await r.clock.advance(30000); check(5000);
  const old = r.loop;
  r.change(r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, minFrameMs: 900 } : d), { devicesChanged: { p: ["minFrameMs"] } });
  await flush(); await r.clock.advance(6001);
  await until(() => r.tokens.get("p") === 2);
  const oldReports = r.reports.filter((entry) => entry.name === "p" && entry.token === 1).length;
  r.mqtt.connected = true;
  r.mqtt.emit("connect", { connection: ++r.mqtt.connection }); await flush();
  // Reconnect wakes a retry sleep; it does not duplicate an ON still in flight.
  const remaining = Date.parse(old.plugRecovery.nextWakeAt ?? "") - r.clock.now();
  check(remaining);
  await r.clock.advance(remaining);
  check(5000);
  assert.notEqual(r.scheduler.loop("p"), old);
  assert.equal(r.reports.filter((entry) => entry.name === "p" && entry.token === 1).length, oldReports);
  assert.equal(r.reports.filter((entry) => entry.name === "p").at(-1)?.token, 2);
  await r.clock.advance(5000); check(1000);
});

test("owed original ON survives shadow, address/plug changes, disable and removal past the retirement deadline", async (t) => {
  for (const change of ["shadow", "address", "plug", "disable", "remove"]) {
    const r = await owedOnRig(t);
    const alternate = change === "address" ? await startFakePixoo() : null;
    if (alternate) t.after(() => alternate.stop());
    const original = r.loop.plugRecovery;
    const renders = r.renderCalls.get("p");
    r.mqtt.connected = false; r.mqtt.outcomes = [];
    const devices = r.devices.flatMap((/** @type {any} */ d) => {
      if (d.name !== "p") return [d];
      if (change === "remove") return [];
      const patch = change === "shadow" ? { output: { mode: "shadow", requested: "shadow", reason: "config" } }
        : change === "address" ? { address: alternate?.address }
        : change === "plug" ? { powerCyclePlugin: { topic: "replacement-plug", onPayload: "ON-NEW" } }
        : { enabled: false };
      return [{ ...d, ...patch }];
    });
    const key = change === "shadow" ? "output" : change === "plug" ? "powerCyclePlugin" : change === "disable" ? "enabled" : "address";
    r.change(devices, change === "remove" ? { devicesRemoved: ["p"] } : { devicesChanged: { p: [key] } });
    await flush(); await r.clock.advance(6001);
    const removed = change === "disable" || change === "remove";
    await until(() => removed ? !r.scheduler.loop("p") : r.tokens.get("p") === 2);
    await r.clock.advance(90000);
    assert.equal(original.owed, true, change);
    assert.equal(r.scheduler.plugRecoveries.get("p"), original);
    assert.equal(r.renderCalls.get("p"), renders, "replacement waits for original ON");
    assert.ok(r.mqtt.messages.filter((m) => m.payload === "ON-OLD").length >= 4, change);
    assert.ok(r.mqtt.messages.every((m) => m.topic === "original-plug"));
    if (!removed) assert.equal(r.scheduler.loop("p")?.plugRecovery, original);
    r.mqtt.connected = true; r.mqtt.outcomes = ["confirmed"];
    r.mqtt.emit("connect", { connection: ++r.mqtt.connection });
    await until(() => !original.owed);
    assert.equal(r.mqtt.messages.at(-1)?.payload, "ON-OLD");
    assert.equal(r.maxInFlight(), 1, "old and replacement runtimes share one publisher");
    if (!removed) await until(() => (r.renderCalls.get("p") ?? 0) > (renders ?? 0), `${change}: replacement resumes after ON`);
    else { assert.equal(r.scheduler.loop("p"), undefined); assert.equal(r.health.get("p"), undefined); }
  }
});

test("a dead runtime rebuilt by watchdog keeps its pending ON and shutdown bounds the orphan retry", async (t) => {
  const r = await owedOnRig(t);
  const recovery = r.loop.plugRecovery;
  r.loop.alive = false;
  await r.clock.advance(7001);
  await until(() => r.tokens.get("p") === 2);
  assert.equal(r.scheduler.loop("p")?.plugRecovery, recovery);
  assert.equal(recovery.owed, true); assert.equal(r.maxInFlight(), 1);
  r.change(r.devices.filter((/** @type {any} */ d) => d.name !== "p"), { devicesRemoved: ["p"] });
  await flush(); await r.clock.advance(6001);
  let stopped = false;
  const stopping = r.scheduler.stop({ deadlineMs: 2500 }).then(() => { stopped = true; });
  await r.clock.advance(2499); assert.equal(stopped, false);
  await r.clock.advance(1); await stopping;
  assert.equal(recovery.owed, true); assert.equal(r.mqtt.listenerCount("connect"), 0);
  const count = r.mqtt.messages.length;
  r.mqtt.emit("connect", { connection: ++r.mqtt.connection });
  await r.clock.advance(60000); assert.equal(r.mqtt.messages.length, count);
});

test("retirement never sends ON ahead of an unresolved OFF and restores its original payload after a plug change", async (t) => {
  const error = new DeviceError("frame rejected");
  const r = await rig(t, { start: false, render: async () => { throw error; } });
  r.devices[0].powerCyclePlugin = { topic: "old-plug", onPayload: "WAKE" };
  const off = deferred(); const publish = r.mqtt.publish.bind(r.mqtt);
  r.mqtt.publish = async (topic, payload, options) => {
    const result = await publish(topic, payload, options);
    if (payload === '{"state":"OFF"}') { await off.promise; return { ...result, outcome: "timeout", ok: false }; }
    return result;
  };
  await r.scheduler.start();
  await until(() => r.scheduler.loop("p")?.deviceErrors === 1);
  const old = r.scheduler.loop("p"); assert.ok(old);
  for (const [index, ms] of [1000, 2000, 4000, 8000, 10000, 10000, 10000, 10000, 10000].entries()) {
    await r.clock.advance(ms); await until(() => old.deviceErrors === index + 2);
  }
  await until(() => r.mqtt.messages.length === 1);
  r.change(r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, powerCyclePlugin: { topic: "new-plug" } } : d), { devicesChanged: { p: ["powerCyclePlugin"] } });
  await flush(); await r.clock.advance(6001);
  await until(() => r.tokens.get("p") === 2);
  assert.equal(r.mqtt.messages.length, 1, "retirement and replacement wait for OFF to settle");
  off.resolve(null); await until(() => r.mqtt.messages.length === 2);
  assert.equal(r.mqtt.messages[1]?.topic, "old-plug");
  assert.equal(r.mqtt.messages[1]?.payload, "WAKE");
  await until(() => !old.plugOnOwed);
});

test("watchdog restarts a dead runtime only and reports its measured liveness", async (t) => {
  const r = await rig(t); await until(() => r.pixoo.state().frames > 0);
  const p = r.scheduler.loop("p"); const u = r.scheduler.loop("u");
  assert.ok(p); const stopping = p.stop(); await flush(); await stopping;
  await r.clock.advance(1000); await until(() => r.tokens.get("p") === 2);
  assert.equal(r.scheduler.loop("u"), u); assert.equal(r.scheduler.status().restarts, 1);
  assert.equal(r.scheduler.status().loopsAlive, 2);
});

test("watchdog recovers a failed runtime factory while the other display renders", async (t) => {
  const r = await rig(t, { start: false }); const factory = r.factories.createDriver;
  let failed = true;
  r.factories.createDriver = (device, deps) => { if (device.name === "p" && failed) throw new DeviceError("factory failed"); return factory(device, deps); };
  await r.scheduler.start(); await until(() => r.health.get("u")?.state === "online");
  assert.equal(r.health.get("p")?.lastError?.message, "factory failed");
  assert.equal(r.scheduler.status().devices, 2); assert.equal(r.scheduler.status().loopsAlive, 1);
  failed = false; await r.clock.advance(10000); await until(() => r.previews.get("p"));
  assert.equal(r.scheduler.status().loopsAlive, 2); assert.equal(r.scheduler.status().restarts, 1);
});

test("retired scene pass-throughs cannot select a channel on the replacement display", async (t) => {
  const held = deferred(); let first = true;
  let lateError = /** @type {unknown} */ (null);
  const r = await rig(t, { render: async (/** @type {string} */ _, /** @type {string} */ device, /** @type {any} */ surface) => {
    if (device === "p" && first) { first = false; await held.promise; try { await surface.channel(7); } catch (error) { lateError = error; } }
    await surface.paint(3); return null;
  } }); await until(() => r.renderCalls.has("p"));
  r.change(r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, minFrameMs: 900 } : d), { devicesChanged: { p: ["minFrameMs"] } });
  await flush(); held.resolve(null); await until(() => r.tokens.get("p") === 2);
  assert.ok(lateError instanceof DeviceError); assert.notEqual(r.pixoo.state().channel, 7);
});

test("watchdog replaces an overdue render, honors a long planned wake-up and leaves the other runtime alive", async (t) => {
  const held = deferred(); let first = true;
  const r = await rig(t, { start: false, delay: 120000, render: async (/** @type {string} */ _, /** @type {string} */ name, /** @type {any} */ surface) => {
    if (name === "p" && first) { first = false; await held.promise; }
    await surface.paint(3); return 120000;
  } });
  for (const device of r.devices) device.output = { mode: "shadow", requested: "shadow", reason: "config" };
  await r.scheduler.start(); await flush();
  await r.clock.advance(67000); await until(() => r.tokens.get("p") === 2);
  assert.equal(r.tokens.get("u"), 1); assert.equal(r.scheduler.status().restarts, 1);
  assert.equal(r.scheduler.status().loopsAlive, 2);
  held.resolve(null); await flush();
});

test("scene brightness gets false on refusal and retries its last requested level at the next frame", async (t) => {
  /** @type {boolean[]} */
  const results = [];
  const r = loopRig(t, { brightnessError: new DeviceError("brightness"), render: async (/** @type {any} */ sink) => {
    results.push(await sink.requestBrightness(42));
    await sink.show({ kind: "frame", frame: { width: 64, height: 64, rgb: new Uint8Array(12288) } });
    return null;
  } }); await flush();
  assert.deepEqual(results, [false]); assert.equal(r.loop.status().appliedBrightness, null);
  r.options.brightnessError = null;
  await r.clock.advance(500); assert.equal(r.loop.status().appliedBrightness, 42); assert.deepEqual(results, [false, true]);
});

test("telemetry pacing preserves sub-second remainders and re-reads the interval without overlapping polls", async () => {
  const clock = manualClock(); const mqtt = new StubMqtt();
  const health = new HealthModel({ clock, logger, config: () => healthConfig });
  let interval = 1500;
  /** @type {number[]} */
  const starts = [];
  const driver = /** @type {any} */ ({ info: { drives: true }, async readTelemetry() { starts.push(clock.now()); return { uid: "test" }; } });
  const collector = new TelemetryCollector(/** @type {any} */ ({ mqtt, health, topics: createTopics(), clock, logger, haDiscovery: false, intervalMs: () => interval }));
  collector.start({ name: "u", type: "ulanzi", address: "127.0.0.1" }, driver);
  try {
    await flush(); const start = clock.now();
    await clock.advance(1499); assert.equal(starts.length, 1);
    await clock.advance(1); assert.deepEqual(starts.map((at) => at - start), [0, 1500]);
    interval = 2250;
    await clock.advance(2249); assert.equal(starts.length, 2);
    await clock.advance(1); assert.deepEqual(starts.map((at) => at - start), [0, 1500, 3750]);
  } finally { collector.stopAll(); }
  assert.equal(clock.pending(), 0);
});

test("switching drive to shadow revokes transport work that was queued behind a hung device request", async (t) => {
  const r = await rig(t); await until(() => r.previews.get("p"));
  r.pixoo.setHang(true);
  const p = r.scheduler.loop("p"); assert.ok(p);
  const cancelled = assert.rejects(p.driver.probe(), DeviceError);
  await flush(); await r.clock.advance(500);
  const before = r.pixoo.state().frames;
  r.change(r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, output: { mode: "shadow", requested: "drive", reason: "v1_owner" } } : d), { devicesChanged: { p: ["output"] } });
  await cancelled; r.pixoo.setHang(false);
  await until(() => r.tokens.get("p") === 2 && r.previews.get("p")?.source === "simulated");
  assert.equal(r.pixoo.state().frames, before); assert.equal(r.scheduler.loop("p")?.driver.info.drives, false);
});

test("queued drive then shadow changes and additions build only the current shadow device", async (t) => {
  for (const added of [false, true]) {
    const r = await rig(t, { start: false });
    /** @type {string[][]} */
    const builds = [];
    const factory = r.factories.createDriver;
    r.factories.createDriver = (device, deps) => { builds.push([device.name, device.output]); return factory(device, deps); };
    for (const device of r.devices) device.output = { mode: "shadow", requested: "shadow", reason: "config" };
    if (!added) { await r.scheduler.start(); await until(() => r.previews.get("p")); }
    else {
      r.change([], { devicesRemoved: ["p", "u"] });
      await r.scheduler.start();
    }
    builds.length = 0;
    const before = r.pixoo.state().requests.length + r.awtrix.state().requests.length;
    const drive = r.devices.map((/** @type {any} */ d) => ({ ...d, output: { mode: "drive", requested: "drive", reason: null } }));
    const shadow = drive.map((/** @type {any} */ d) => ({ ...d, output: { mode: "shadow", requested: "drive", reason: "v1_owner" } }));
    r.change(drive, added ? { devicesAdded: ["p", "u"] } : { devicesChanged: { p: ["output"], u: ["output"] } });
    r.change(shadow, { devicesChanged: { p: ["output"], u: ["output"] } });
    await until(() => builds.length === 2 && r.scheduler.loop("u")?.driver.info.drives === false);
    await r.clock.advance(1000); await flush();
    assert.deepEqual(builds, [["p", "shadow"], ["u", "shadow"]]);
    assert.equal(r.pixoo.state().requests.length + r.awtrix.state().requests.length, before);
  }
});

test("a drive rebuild superseded while retirement waits builds the latest shadow device", async (t) => {
  const held = deferred(); let first = true;
  const r = await rig(t, { start: false, render: async (/** @type {string} */ _, /** @type {string} */ name, /** @type {any} */ surface) => {
    if (name === "p" && first) { first = false; await held.promise; }
    await surface.paint(3); return null;
  } });
  for (const device of r.devices) device.output = { mode: "shadow", requested: "shadow", reason: "config" };
  await r.scheduler.start(); await until(() => r.renderCalls.has("p"));
  /** @type {string[]} */
  const builds = []; const factory = r.factories.createDriver;
  r.factories.createDriver = (device, deps) => { builds.push(device.output); return factory(device, deps); };
  const drive = r.devices.map((/** @type {any} */ d) => d.name === "p" ? { ...d, output: { mode: "drive", requested: "drive", reason: null } } : d);
  r.change(drive, { devicesChanged: { p: ["output"] } });
  await flush(); assert.equal(r.scheduler.loop("p"), undefined, "old runtime is retiring");
  r.change(drive.map((/** @type {any} */ d) => d.name === "p" ? { ...d, output: { mode: "shadow", requested: "drive", reason: "v1_owner" } } : d), { devicesChanged: { p: ["output"] } });
  held.resolve(null); await until(() => r.tokens.get("p") === 2);
  assert.deepEqual(builds, ["shadow"]); assert.equal(r.pixoo.state().requests.length, 0);
});

test("the scheduler proxy keeps shadow previewFrame synchronous and returns null after retirement", async (t) => {
  const r = await rig(t, { start: false });
  for (const device of r.devices) device.output = { mode: "shadow", requested: "shadow", reason: "config" };
  await r.scheduler.start(); await until(() => r.previews.get("u"));
  const old = r.scheduler.loop("u"); assert.ok(old?.driver.previewFrame);
  const frame = old.driver.previewFrame();
  assert.equal(frame?.width, 32); assert.equal(frame?.rgb[0], 3);
  r.change(r.devices.map((/** @type {any} */ d) => d.name === "u" ? { ...d, minFrameMs: 750 } : d), { devicesChanged: { u: ["minFrameMs"] } });
  await until(() => r.tokens.get("u") === 2);
  assert.equal(old.driver.previewFrame(), null);
  await r.clock.advance(1000); assert.equal(r.previews.get("u")?.source, "simulated");
});

test("AWTRIX startup creates its custom app before selecting it and a failed switch keeps the accepted first frame", async (t) => {
  const r = await rig(t, { start: false }); r.awtrix.failNext(1, "POST /api/switch");
  await r.scheduler.start(); await until(() => r.health.get("u")?.state === "online");
  const requests = r.awtrix.state().requests;
  assert.ok(requests.indexOf("POST /api/custom") < requests.indexOf("POST /api/switch"));
  assert.deepEqual(r.awtrix.state().apps["pixdcon_u"], { text: "3", color: "#00FF00" });
  assert.equal(r.scheduler.loop("u")?.driver.ready, false);
});

test("quiet probes and recovery waits read the effective health probe interval", async (t) => {
  const r = loopRig(t, { target: { scene: null } });
  let interval = 2500;
  r.loop.deps.probeIntervalMs = () => interval;
  await flush(); await r.clock.advance(2499); assert.equal(r.calls.filter((c) => c.op === "probe").length, 0);
  await r.clock.advance(1); assert.equal(r.calls.filter((c) => c.op === "probe").length, 1);
  interval = 1500;
  await r.clock.advance(2500); // the already-armed sleep completes; the next one reads the new value
  const before = r.calls.filter((c) => c.op === "probe").length;
  await r.clock.advance(1499); assert.equal(r.calls.filter((c) => c.op === "probe").length, before);
  await r.clock.advance(1); assert.equal(r.calls.filter((c) => c.op === "probe").length, before + 1);
  const error = new DeviceError("offline");
  const recovery = loopRig(t, { deviceError: error, probeError: error });
  recovery.loop.deps.probeIntervalMs = () => 2500;
  await flush(); const start = recovery.clock.now(); await recovery.clock.advance(5500);
  assert.equal((recovery.calls.find((c) => c.op === "probe")?.at ?? 0) - start, 5500);
});

test("held effective display: scheduler retires its runtime without requests to either address, then restarts on replay or clear", async (t) => {
  const r = await rig(t, { timeoutMs: 5000 });
  await until(() => r.previews.get("p")); await flush();
  const overlay = await startFakePixoo(); t.after(() => overlay.stop());
  const original = r.devices.find((/** @type {any} */ device) => device.name === "p");
  const held = { ...original, address: overlay.address, enabled: false, held: true };
  r.change([held, r.devices[1]], { devicesChanged: { p: ["address", "enabled", "held"] } });
  await r.scheduler.queues.get("p")?.drain();
  assert.equal(r.scheduler.loop("p"), undefined);
  const before = r.pixoo.state().requests.length;
  await r.clock.advance(10000);
  assert.equal(r.pixoo.state().requests.length, before);
  assert.equal(overlay.state().requests.length, 0);
  const replayed = nextFrameReport(r.state, "p", 1);
  r.change([{ ...held, enabled: true, held: false }, r.devices[1]], { devicesChanged: { p: ["enabled", "held"] } });
  await replayed; await flush();
  assert.equal(overlay.state().frames, 1);
  assert.equal(r.pixoo.state().requests.length, before);
  const replayCount = overlay.state().requests.length;
  const cleared = nextFrameReport(r.state, "p", 1);
  r.change(r.devices, { devicesChanged: { p: ["address"] } });
  await cleared; await flush();
  assert.equal(overlay.state().requests.length, replayCount);
  assert.ok(r.pixoo.state().requests.length > before);
});

test("PIXD-90 (W3 items 2 and 3): the loop asks for its own output, and a superseded acquire is its stop boundary: the loop ends, no error counts and no failure is reported", async (t) => {
  const { SupersededLoadError } = await import("../../src/scenes/scene-runtime.js");
  const r = loopRig(t);
  await flush();
  assert.equal(r.renders(), 1);
  const old = r.loop.instance;
  assert.ok(old);
  /** @type {any[]} */ const asked = [];
  r.loop.deps.scenes.acquire = async (/** @type {string} */ _scene, /** @type {string} */ _device, /** @type {any} */ options) => {
    asked.push(options);
    throw new SupersededLoadError(old.ref);
  };
  r.replace(); // the instance is not current: the next frame boundary acquires
  for (let i = 0; i < 30; i++) { await r.clock.advance(1000); await flush(); }
  assert.deepEqual(asked, [{ output: "drive" }], "once, with this loop's own output; no retry");
  assert.equal(r.loop.status().alive, false, "the loop ended: the scheduler builds it again, or its watchdog restarts it");
  assert.equal(r.loop.errors, 0, "no error counts");
  assert.equal(r.health.get("p")?.lastError, null, "no failure is reported");
  assert.equal(r.calls.filter((call) => call.op === "release").length, 1, "the held instance is released");
});

test("PIXD-90 (gate r1): a release at stop gets what is left of the stop budget, and none when the deadline cut a hung render loose", async (t) => {
  /** @type {any[]} */ const budgets = [];
  const clean = loopRig(t);
  await flush();
  const release = clean.loop.deps.scenes.release;
  clean.loop.deps.scenes.release = async (/** @type {any} */ instance, /** @type {any} */ options) => { budgets.push(options); return release(instance); };
  const stopping = clean.loop.stop({ deadlineMs: 4000 });
  await flush();
  assert.deepEqual(await stopping, { clean: true });
  assert.equal(budgets.length, 1);
  assert.ok(budgets[0] && budgets[0].deadlineMs > 0 && budgets[0].deadlineMs <= 4000, `the rest of the budget: ${JSON.stringify(budgets[0])}`);

  const hung = deferred();
  const stuck = loopRig(t, { render: () => hung.promise });
  await flush();
  /** @type {any[]} */ const cut = [];
  const stuckRelease = stuck.loop.deps.scenes.release;
  stuck.loop.deps.scenes.release = async (/** @type {any} */ instance, /** @type {any} */ options) => { cut.push(options); return stuckRelease(instance); };
  const stopped = stuck.loop.stop({ deadlineMs: 100 });
  await stuck.clock.advance(101);
  assert.deepEqual(await stopped, { clean: false });
  assert.deepEqual(cut, [{ deadlineMs: 0 }], "the deadline spent the budget");
  hung.resolve(null);
  await flush();
  assert.equal(cut.length, 1, "the hung render's return releases nothing more");
});

test("PIXD-90 (gate r2): a superseded acquire ends the loop also when the target changed while it was on its way", async (t) => {
  const { SupersededLoadError } = await import("../../src/scenes/scene-runtime.js");
  const r = loopRig(t);
  await flush();
  const old = r.loop.instance;
  assert.ok(old);
  const pending = deferred();
  let acquires = 0;
  r.loop.deps.scenes.acquire = async () => { acquires++; return pending.promise; };
  r.replace();
  for (let i = 0; i < 5 && acquires === 0; i++) { await r.clock.advance(1000); await flush(); }
  assert.equal(acquires, 1, "a reload acquire is on its way");
  r.loop.apply({ mode: "stop" }); // the target changes meanwhile
  pending.reject(new SupersededLoadError(old.ref));
  for (let i = 0; i < 30; i++) { await r.clock.advance(1000); await flush(); }
  assert.equal(r.loop.status().alive, false, "the loop ended");
  assert.equal(acquires, 1);
  assert.equal(r.calls.filter((call) => call.op === "release").length, 1, "its instance is released");
});
