/**
 * PIXD-221: the hours a display is on. The clock's part alone
 * (state/screen-times.js), then config.json, the routes, the state store and
 * the render loop together against the fake display.
 *
 * Owner: core/state worker.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { validateConfig } from "../../src/config/schema.js";
import { manualClock, systemClock } from "../../src/core/clock.js";
import { KeptModes } from "../../src/state/kept-modes.js";
import { overlayDevicePatch } from "../../src/state/runtime-config.js";
import { ScreenTimes, isOn } from "../../src/state/screen-times.js";
import { startStack, waitFor } from "../helpers/harness.js";

process.env.TZ = "Europe/Vienna";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = { from: "06:30", to: "18:00" };
const at = (/** @type {string} */ text) => Date.parse(text);

/** @param {number} now @param {{from: string, to: string}|null} [times] */
function world(now, times = DAY) {
  const clock = manualClock(now);
  /** @type {string[]} every change it told, with the time */
  const told = [];
  let wanted = times;
  /** @type {import("../../src/types.js").ScreenTimesView|null} */
  let view = null;
  const compute = () => (view = screen.resolve("d", wanted));
  const screen = new ScreenTimes({
    clock,
    changed: () => {
      compute();
      told.push(`${new Date(clock.now()).toTimeString().slice(0, 5)} ${view?.now}`);
    },
  });
  compute();
  return {
    clock,
    screen,
    told,
    now: () => view?.now ?? null,
    /** @param {boolean} on */
    byHand(on) {
      const hand = screen.press("d", on)?.hand;
      if (hand) hand.sure = true;
      compute();
    },
    /** @param {{from: string, to: string}|null} next */
    set(next) {
      wanted = next;
      compute();
    },
  };
}

test("screen times: on from the first minute, off at the last, also over midnight", () => {
  const on = (/** @type {any} */ times, /** @type {string} */ time) => isOn(times, at(`2026-12-23T${time}+01:00`));
  assert.deepEqual(["06:29:59", "06:30:00", "17:59:59", "18:00:00", "00:00:00"].map((time) => on(DAY, time)), [false, true, true, false, false]);
  const night = { from: "18:00", to: "06:30" };
  assert.deepEqual(["06:29:59", "06:30:00", "17:59:59", "18:00:00", "00:00:00"].map((time) => on(night, time)), [true, false, false, true, true]);
  assert.deepEqual([on({ from: "00:00", to: "12:00" }, "00:00:00"), on({ from: "12:00", to: "00:00" }, "23:59:59"), on({ from: "12:00", to: "00:00" }, "00:00:00")], [true, true, false]);
});

test("screen times: a change is told once, at its minute; stop() leaves no timer", async () => {
  const w = world(at("2026-12-23T17:58:30+01:00"));
  assert.equal(w.now(), "on");
  await w.clock.advance(24 * HOUR);
  assert.deepEqual(w.told, ["18:00 off", "06:30 on"]);
  await w.clock.advance(2 * MINUTE);
  assert.deepEqual(w.told.slice(2), ["18:00 off"]);
  w.screen.stop();
  assert.equal(w.clock.pending(), 0);
});

test("screen times: both clock changes: the hours on the clock count", async () => {
  // 25 October 2026 has 25 hours, 28 March 2027 has 23 and no 02:30.
  for (const [start, hours] of /** @type {const} */ ([["2026-10-24T18:00:00+02:00", 13.5], ["2027-03-27T18:00:00+01:00", 11.5]])) {
    const w = world(at(start));
    assert.equal(w.now(), "off");
    await w.clock.advance(hours * HOUR - 1);
    assert.deepEqual(w.told, [], start);
    await w.clock.advance(1);
    assert.deepEqual(w.told, ["06:30 on"], start);
  }
  const gap = world(at("2027-03-28T01:59:00+01:00"), { from: "02:30", to: "05:00" });
  await gap.clock.advance(MINUTE);
  assert.deepEqual(gap.told, ["03:00 on"], "a time the night leaves out: with the next one there is");
});

test("screen times: turned on by hand it stays on until the times say on, and is dark again at the next end", async () => {
  const w = world(at("2026-12-23T20:00:00+01:00"));
  w.byHand(true);
  assert.equal(w.now(), "by_hand");
  await w.clock.advance(24 * HOUR);
  assert.deepEqual(w.told, ["06:30 on", "18:00 off"]);
  w.byHand(true);
  w.byHand(false);
  assert.equal(w.now(), "off");
  w.byHand(true);
  w.set({ from: "07:00", to: "18:00" });
  assert.equal(w.now(), "off", "other times begin anew");
  w.set(null);
  assert.deepEqual([w.now(), w.clock.pending()], [null, 0]);
  w.set({ from: "19:00", to: "21:00" });
  assert.equal(w.screen.press("d", true), null);
  w.byHand(false);
  assert.equal(w.now(), "on", "inside its hours the hand has no say here");
});

test("screen times: on by hand ends at the next start also when the process slept through the hours, or its clock was late", () => {
  for (const start of ["2026-12-23T20:00:00+01:00", "2026-12-24T02:00:00+01:00"]) {
    let now = at(start);
    const screen = new ScreenTimes({ clock: /** @type {any} */ ({ now: () => now, sleep: () => new Promise(() => {}) }), changed: () => {} });
    const read = () => screen.resolve("d", DAY)?.now;
    read();
    /** @type {any} */ (screen.press("d", true)).hand.sure = true;
    now = at("2026-12-24T06:29:59+01:00");
    assert.equal(read(), "by_hand", start);
    now = at("2026-12-24T19:00:00+01:00");
    assert.equal(read(), "off", "nobody looked between 06:30 and 18:00");
  }
});

test("screen times: on by hand ends at the next start also when the clock was set back over one and the process slept through it (PIXD-223)", () => {
  let now = at("2026-12-23T06:46:00+01:00");
  const screen = new ScreenTimes({ clock: /** @type {any} */ ({ now: () => now, sleep: () => new Promise(() => {}) }), changed: () => {} });
  const read = () => screen.resolve("d", { from: "06:30", to: "06:45" })?.now;
  read();
  /** @type {any} */ (screen.press("d", true)).hand.sure = true;
  now = at("2026-12-23T06:15:00+01:00");
  assert.equal(read(), "by_hand");
  now = at("2026-12-23T07:00:00+01:00");
  assert.equal(read(), "off", "not until the start of the day after");
});

test("screen times: on by hand ends with the start there really is, when the clocks change", () => {
  // In March 02:30 is left out: on from 03:00. In October it comes twice: the second one is a start as well.
  for (const [times, start, seen] of /** @type {const} */ ([
    [{ from: "02:30", to: "03:10" }, "2027-03-28T01:55:00+01:00", "2027-03-28T03:15:00+02:00"],
    [{ from: "02:30", to: "02:40" }, "2026-10-25T02:45:00+02:00", "2026-10-25T02:45:00+01:00"],
  ])) {
    let now = at(start);
    const screen = new ScreenTimes({ clock: /** @type {any} */ ({ now: () => now, sleep: () => new Promise(() => {}) }), changed: () => {} });
    const read = () => screen.resolve("d", times)?.now;
    read();
    /** @type {any} */ (screen.press("d", true)).hand.sure = true;
    assert.equal(read(), "by_hand", start);
    now = at(seen);
    assert.equal(read(), "off", seen);
  }
});

test("screen times: the last command given counts, whenever each of them goes through; without going through a play has no effect", () => {
  /** @param {(w: ReturnType<typeof world>, play: () => any) => any} story @param {any} [times] @param {string} [start] */
  const after = (story, times = DAY, start = "2026-12-23T20:00:00+01:00") => {
    const w = world(at(start), times);
    const wanted = story(w, () => /** @type {any} */ (w.screen.press("d", true)).hand) ?? times;
    w.set(wanted);
    return w.now();
  };
  assert.equal(after((_, play) => { play(); }), "off", "not through yet, or refused");
  assert.equal(after((_, play) => { const hand = play(); play(); hand.sure = true; }), "by_hand", "twice: one of them is enough");
  assert.equal(after((w, play) => { const hand = play(); w.screen.press("d", false); hand.sure = true; }), "off", "a stop given later");
  assert.equal(after((w, play) => { w.screen.press("d", false); play().sure = true; }), "by_hand", "a stop given earlier");
  assert.equal(after((w, play) => { const hand = play(); w.screen.release("d"); hand.sure = true; }), "off", "stopped from outside since");
  assert.equal(after((w, play) => { const hand = play(); const next = { from: "07:00", to: "19:00" }; w.set(next); hand.sure = true; return next; }), "off", "other hours since");
});

test("screen times: a play that goes through after a whole time on is over", () => {
  let now = at("2026-12-23T23:00:59+01:00");
  const screen = new ScreenTimes({ clock: /** @type {any} */ ({ now: () => now, sleep: () => new Promise(() => {}) }), changed: () => {} });
  const read = () => screen.resolve("d", { from: "23:01", to: "23:02" })?.now;
  read();
  const { hand } = /** @type {any} */ (screen.press("d", true));
  now = at("2026-12-23T23:02:01+01:00");
  hand.sure = true;
  assert.equal(read(), "off");
});

test("screen times in config.json: none by default; what is no pair of two times is refused with its place", () => {
  const device = (/** @type {any} */ screenTimes) => validateConfig({ devices: [{ name: "d", type: "pixoo", ip: "10.0.0.1", ...(screenTimes === undefined ? {} : { screenTimes }) }], scenes: {} });
  assert.equal(device(undefined).config.devices[0].screenTimes, null);
  assert.equal(device(null).config.devices[0].screenTimes, null);
  const good = device({ from: "06:30", to: "18:00" });
  assert.deepEqual([good.config.devices[0].screenTimes, good.warnings], [DAY, []]);
  for (const [bad, path] of /** @type {Array<[any, string]>} */ ([["06:30", "screenTimes"], [[], "screenTimes"], [{ from: "06:30" }, "screenTimes.to"], [{ from: "6:30", to: "18:00" }, "screenTimes.from"], [{ from: "06:30", to: "24:00" }, "screenTimes.to"], [{ from: "06:30", to: "06:30" }, "screenTimes.to"]]))
    assert.throws(() => device(bad), (/** @type {any} */ error) => error.path === `devices[0].${path}`, JSON.stringify(bad));
});

// --- the whole way ------------------------------------------------------------

const SOURCE = `export default {
  name: "Lit", deviceType: "pixoo",
  async render(device) { await device.setBrightness(40); await device.drawLineRgba([0, 0], [9, 0], [255, 0, 0, 255]); await device.push(); return 1000; },
};`;

/** Real waits for the loops; the minutes of the screen times come with leapTo(). @param {string} start */
function dayClock(start) {
  const real = systemClock();
  const minutes = manualClock(at(start));
  let offset = at(start) - Date.now();
  const clock = { ...real, now: () => Date.now() + offset };
  return {
    clock,
    /** @param {any} app */
    attach: (app) => (app.modules.state.screenTimes.deps.clock = { ...clock, sleep: minutes.sleep }),
    /** The clock alone: no timer has fired yet. @param {string} time */
    set: (time) => (offset = at(time) - Date.now()),
    /** @param {string} time */
    async leapTo(time) {
      offset = at(time) - Date.now();
      await minutes.advance(MINUTE);
    },
  };
}

/** @param {any} stack */
const modesOf = (stack) => join(dirname(stack.configPath), ".pixdcon2", "modes.json");

/** @param {import("node:test").TestContext} t @param {string} start @param {{screenTimes?: any, mqtt?: boolean, output?: string, modes?: any, configText?: string, env?: Record<string, string>}} [options] */
async function lit(t, start, { screenTimes, mqtt = false, output, modes, configText, env } = {}) {
  const time = dayClock(start);
  const stack = await startStack(t, {
    clock: /** @type {any} */ (time.clock),
    mqtt,
    env,
    configText,
    beforeStart: time.attach,
    async prepare({ config, dataDir, pixoo }) {
      const path = join(dataDir, "lit.js");
      await writeFile(path, SOURCE);
      config.scenes.lit = { path };
      config.devices[0].scene = "lit";
      if (screenTimes) config.devices[0].screenTimes = screenTimes;
      if (output) config.devices[0].output = output;
      if (modes === undefined) return;
      const file = join(dataDir, ".pixdcon2", "modes.json");
      await mkdir(modes === null ? file : dirname(file), { recursive: true });
      // Kept for this stack's display, unless the test says for which one.
      if (modes && typeof modes === "object") modes = Object.fromEntries(Object.entries(modes).map(([name, kept]) => [name, { type: "pixoo", address: pixoo.address, .../** @type {any} */ (kept) }]));
      if (modes !== null) await writeFile(file, typeof modes === "string" ? modes : JSON.stringify(modes));
    },
  });
  const url = "/api/v2/devices/pixoo-t";
  const view = () => stack.app.modules.state.view("pixoo-t");
  const screen = () => stack.pixoo.state();
  return {
    stack,
    leapTo: time.leapTo,
    setClock: time.set,
    view,
    screen,
    mode: (/** @type {string} */ mode) => stack.api(`${url}/mode`, { method: "PUT", body: { mode } }),
    patch: (/** @type {any} */ body) => stack.api(url, { method: "PATCH", body }),
    dark: (/** @type {string} */ why) => waitFor(() => !screen().screenOn && view().effective.phase === "stopped", why),
    shows: (/** @type {string} */ why) => waitFor(() => screen().screenOn && screen().lastFrame?.[0] === 255 && view().effective.phase === "running", why),
    switched: () => screen().requests.filter((/** @type {string} */ request) => request.includes("OnOffScreen")).length,
  };
}

test("screen times: a display is dark outside its hours and comes back with its brightness; by hand it can be on", async (t) => {
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { screenTimes: DAY });
  await d.shows("on by day");
  assert.deepEqual([d.view().desired.mode.source, d.view().screenTimes], ["default", { ...DAY, now: "on" }]);

  await d.leapTo("2026-12-23T18:00:10+01:00");
  await d.dark("dark in the evening");
  assert.deepEqual([d.view().desired.mode.value, d.view().desired.mode.source, d.view().screenTimes?.now], ["stop", "times", "off"]);
  assert.ok(d.screen().lastFrame?.every((/** @type {number} */ value) => value === 0), "and black");
  const { since } = d.view().desired.mode;
  const switched = d.switched();
  assert.equal((await d.mode("stop")).status, 200);
  await d.leapTo("2026-12-23T22:00:00+01:00");
  assert.deepEqual([d.view().desired.mode.source, d.view().desired.mode.since, d.switched()], ["times", since, switched], "nothing is sent again, and a stop is not kept");

  const lit1 = await d.mode("play");
  assert.deepEqual([lit1.body.desired.mode.value, lit1.body.screenTimes.now], ["play", "by_hand"]);
  await d.shows("on by hand");
  await d.mode("stop");
  await d.dark("dark again by hand");
  assert.equal(d.view().desired.mode.source, "times");
  await d.mode("play");
  await d.shows("on by hand once more");

  await d.leapTo("2026-12-24T06:30:00+01:00");
  assert.equal(d.view().screenTimes?.now, "on");
  await d.leapTo("2026-12-24T18:00:00+01:00");
  await d.dark("the times apply again");
  // The display forgets its level while it is dark: it has to be told again.
  await fetch(`http://${d.stack.pixoo.address}/post`, { method: "POST", body: JSON.stringify({ Command: "Channel/SetBrightness", Brightness: 7 }) });
  assert.equal(d.screen().brightness, 7);
  await d.leapTo("2026-12-25T06:30:00+01:00");
  await d.shows("on in the morning, by itself");
  await waitFor(() => d.stack.pixoo.state().brightness === 40, "its brightness");

  // A stop by day is the user's: the morning does not end it.
  await d.mode("stop");
  await d.dark("stopped by day");
  assert.equal(d.view().desired.mode.source, "ui");
  await d.leapTo("2026-12-25T19:00:00+01:00");
  await d.leapTo("2026-12-26T07:00:00+01:00");
  assert.deepEqual([d.view().desired.mode.value, d.view().desired.mode.source, d.view().screenTimes?.now], ["stop", "ui", "on"]);
});

test("screen times: pixdcon that starts in the dark hours never turns the screen on", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY });
  await d.dark("dark from the start");
  assert.equal(d.switched(), 1, "one switch, off");
  await d.leapTo("2026-12-24T06:30:00+01:00");
  await d.shows("on in the morning");
});

test("screen times: set, changed and removed over the API; with a broker the times publish no mode of their own", async (t) => {
  const d = await lit(t, "2026-12-23T20:00:00+01:00", { mqtt: true });
  await d.shows("no screen times: on");
  assert.equal(d.view().screenTimes, null);
  const saved = async () => JSON.parse(await readFile(d.stack.configPath, "utf8")).devices[0].screenTimes;

  for (const [body, field] of /** @type {Array<[any, string]>} */ ([[{ from: "7:00", to: "22:00" }, "screenTimes.from"], [{ from: "07:00", to: 22 }, "screenTimes.to"], ["07:00", "screenTimes"], [{ on: "07:00" }, "on"]])) {
    const bad = await d.patch({ screenTimes: body });
    assert.deepEqual([bad.status, bad.body.field], [400, field], JSON.stringify(body));
  }
  for (const [body, field] of /** @type {Array<[any, string]>} */ ([[{ from: "07:00" }, "screenTimes.to"], [{ to: "07:00" }, "screenTimes.from"], [{ from: "07:00", to: "07:00" }, "screenTimes.to"]])) {
    const bad = await d.patch({ screenTimes: body });
    assert.deepEqual([bad.status, bad.body.field], [400, field], "always two different times");
  }
  assert.equal(await saved(), undefined);

  const set = await d.patch({ screenTimes: { from: "07:00", to: "22:00" } });
  assert.deepEqual([set.status, set.body.screenTimes], [200, { from: "07:00", to: "22:00", now: "on" }]);
  const { frames } = d.screen();
  await waitFor(() => d.screen().frames > frames, "it goes on drawing");
  assert.deepEqual((await d.patch({ screenTimes: { from: "07:00", to: "19:00" } })).body.screenTimes, { from: "07:00", to: "19:00", now: "off" });
  await d.dark("outside its new hours");
  assert.deepEqual(await saved(), { from: "07:00", to: "19:00" });
  const modeTopic = () => d.stack.app.modules.overlays.controls("pixoo-t").mode;
  assert.equal(modeTopic(), null);
  await d.mode("play");
  await d.shows("by hand");
  await waitFor(() => modeTopic()?.value === "play", "a play by hand is published as ever");
  await d.mode("stop");
  await d.dark("dark again");
  assert.equal(modeTopic()?.value, "play", "the stop that ends it is not");

  assert.equal((await d.patch({ screenTimes: null })).body.screenTimes, null);
  await d.shows("no screen times any more: on");
  assert.equal(await saved(), null);
});

test("screen times: another MQTT client that stops a display on by hand and plays again leaves it dark for the night", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY, mqtt: true });
  await d.dark("dark");
  await d.mode("play");
  await d.shows("on by hand");
  const outside = (/** @type {string} */ mode) => d.stack.broker.inject("home/hsb1/pixdcon/pixoo-t/mode", mode, { retain: true });
  outside("stop");
  await d.dark("stopped from outside");
  assert.deepEqual([d.view().desired.mode.source, d.view().screenTimes?.now], ["mqtt", "off"]);
  outside("play");
  await waitFor(() => d.view().desired.mode.source === "times", "the play arrived");
  assert.equal(d.view().desired.mode.value, "stop");
  // A play by hand is still one, also over a stop that is stored on the broker.
  outside("stop");
  await waitFor(() => d.view().desired.mode.source === "mqtt", "the stop arrived");
  await d.mode("play");
  await d.shows("on by hand again");
});

test("screen times: play in preview only is not a play for the display once it is driven", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY, output: "shadow" });
  await d.mode("play");
  assert.equal(d.view().screenTimes?.now, "by_hand");
  await d.stack.app.modules.config.updateDevice("pixoo-t", (/** @type {any} */ device) => { device.output = "drive"; });
  await waitFor(() => d.view().desired.output === "drive", "driven");
  assert.deepEqual([d.view().desired.mode.source, d.view().screenTimes?.now], ["times", "off"]);
  await d.dark("dark, as its hours say");
});

test("screen times: a stop counts for the minute it is pressed in, also before the timer looked", async (t) => {
  const d = await lit(t, "2026-12-23T17:59:00+01:00", { screenTimes: DAY });
  await d.shows("on");
  d.setClock("2026-12-23T18:01:00+01:00");
  assert.equal((await d.mode("stop")).body.desired.mode.source, "times", "after the end: nothing to keep");
  d.setClock("2026-12-24T06:31:00+01:00");
  assert.equal((await d.mode("stop")).body.desired.mode.source, "ui", "after the start: a stop by day");
  await d.leapTo("2026-12-24T07:00:00+01:00");
  assert.equal(d.view().desired.mode.value, "stop");
});

/** The broker takes the next control at once; its acknowledgement comes with answer(). @param {any} app */
function holdControls(app) {
  const { overlays } = app.modules;
  const publish = overlays.publishControl;
  let answer = () => {};
  const gate = new Promise((open) => (answer = () => open(undefined)));
  const asked = new Promise((resolve) => {
    overlays.publishControl = async (/** @type {string} */ device, /** @type {any} */ control) => {
      overlays.publishControl = publish;
      const result = await publish.call(overlays, device, control);
      resolve(undefined);
      await gate;
      return result;
    };
  });
  return { asked, answer };
}

test("screen times: the late answer to a play does not light a display that was stopped from outside since", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY, mqtt: true });
  await d.dark("dark");
  await d.mode("play");
  await d.shows("on by hand");
  const held = holdControls(d.stack.app);
  const again = d.mode("play");
  await held.asked;
  const outside = (/** @type {string} */ mode) => d.stack.broker.inject("home/hsb1/pixdcon/pixoo-t/mode", mode, { retain: true });
  await outside("stop");
  await d.dark("stopped from outside");
  await outside("play");
  await waitFor(() => d.view().desired.mode.source === "times", "the play from outside");
  held.answer();
  assert.deepEqual((await again).body.screenTimes.now, "off");
  assert.equal(d.view().desired.mode.value, "stop");
});

test("screen times: a stop pressed at night that gets its turn by day is still the one of the night", async (t) => {
  const d = await lit(t, "2026-12-24T05:00:00+01:00", { screenTimes: DAY, mqtt: true });
  await d.dark("dark");
  await d.mode("play");
  await d.shows("on by hand");
  const held = holdControls(d.stack.app);
  const level = d.stack.api("/api/v2/devices/pixoo-t/brightness", { method: "PUT", body: { override: 50 } });
  await held.asked;
  d.setClock("2026-12-24T06:29:59+01:00");
  const stops = [d.mode("stop"), d.stack.api("/api/mode", { method: "POST", body: { deviceName: "pixoo-t", mode: "stop" } })];
  await new Promise((resolve) => setTimeout(resolve, 100));
  d.setClock("2026-12-24T06:30:01+01:00");
  held.answer();
  await level;
  for (const stop of stops) assert.equal((await stop).status, 200);
  assert.deepEqual([d.view().desired.mode.value, d.view().screenTimes?.now], ["play", "on"]);
  assert.equal(d.stack.app.modules.overlays.controls("pixoo-t").mode?.value, "play", "nothing keeps it dark by day");
});

test("screen times: a display that is stopped on the broker stays dark when a play by hand is overtaken by a stop and a play from outside", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY, mqtt: true });
  const outside = (/** @type {string} */ mode) => d.stack.broker.inject("home/hsb1/pixdcon/pixoo-t/mode", mode, { retain: true });
  await outside("stop");
  await waitFor(() => d.view().desired.mode.source === "mqtt", "stopped on the broker");
  const held = holdControls(d.stack.app);
  const playing = d.mode("play");
  await held.asked;
  // Within the 300 ms in which "changed" has not told of the play yet.
  await outside("stop");
  await new Promise((resolve) => setTimeout(resolve, 400));
  await outside("play");
  await waitFor(() => d.view().desired.mode.source === "times", "the play from outside");
  held.answer();
  assert.equal((await playing).body.screenTimes.now, "off");
  assert.equal(d.view().desired.mode.value, "stop");
});

test("screen times: stop and then play, both waiting for their turn: the display is on; a stop whose hours were replaced while it waited is not kept as one", async (t) => {
  for (const last of ["play", "stop"]) {
    const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY, mqtt: true });
    await d.dark("dark");
    await d.mode("play");
    await d.shows("on by hand");
    const held = holdControls(d.stack.app);
    const level = d.stack.api("/api/v2/devices/pixoo-t/brightness", { method: "PUT", body: { override: 50 } });
    await held.asked;
    const stop = d.mode("stop");
    await waitFor(() => d.view().screenTimes?.now === "off", "a stop is done when it is given");
    let play = null;
    if (last === "play") {
      play = d.mode("play");
      await new Promise((resolve) => setTimeout(resolve, 100));
    } else {
      await d.stack.app.modules.config.updateDevice("pixoo-t", (/** @type {any} */ device) => { device.screenTimes = { from: "06:30", to: "17:59" }; });
      await waitFor(() => d.view().screenTimes?.to === "17:59", "the new hours");
    }
    held.answer();
    await Promise.all([level, stop, play]);
    if (last === "play") assert.deepEqual([d.view().desired.mode.value, d.view().screenTimes?.now], ["play", "by_hand"]);
    else assert.equal(d.stack.app.modules.overlays.controls("pixoo-t").mode?.value, "play", "nothing keeps it dark in the morning");
  }
});

test("screen times: what is given to a display counts in the order it came in: a play whose body is slow does not overtake the stop after it", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY });
  await d.dark("dark");
  const base = new URL(d.stack.base);
  const slow = request({ host: base.hostname, port: base.port, path: "/api/v2/devices/pixoo-t/mode", method: "PUT", headers: { "content-type": "application/json", "content-length": 15 } });
  const played = new Promise((resolve, reject) => slow.on("response", (answer) => resolve(answer.resume().statusCode)).on("error", reject));
  slow.write('{"mode":');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stop = d.mode("stop");
  await new Promise((resolve) => setTimeout(resolve, 100));
  slow.end('"play"}');
  assert.equal(await played, 200);
  assert.equal((await stop).body.screenTimes.now, "off");
});

test("screen times: a play at night ends the stop of the day, and a stop after it is for the night: on in the morning, whether they come one after the other or at once", async (t) => {
  for (const atOnce of [false, true]) {
    const d = await lit(t, "2026-12-23T12:00:00+01:00", { screenTimes: DAY, mqtt: true });
    await d.shows("on by day");
    await d.mode("stop");
    await d.dark("stopped by day");
    await d.leapTo("2026-12-23T23:00:00+01:00");
    if (atOnce) {
      const held = holdControls(d.stack.app);
      const level = d.stack.api("/api/v2/devices/pixoo-t/brightness", { method: "PUT", body: { override: 40 } });
      await held.asked;
      const play = d.mode("play");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const stop = d.mode("stop");
      await new Promise((resolve) => setTimeout(resolve, 100));
      held.answer();
      await Promise.all([level, play, stop]);
    } else {
      await d.mode("play");
      await d.shows("on by hand");
      await d.mode("stop");
    }
    await d.dark("dark for the night");
    assert.equal(d.stack.app.modules.overlays.controls("pixoo-t").mode?.value, "play", String(atOnce));
    await d.leapTo("2026-12-24T07:00:00+01:00");
    await d.shows("on in the morning");
  }
});

test("screen times: a display with nothing selected stays off in the morning, until something is chosen (PIXD-223)", async (t) => {
  const d = await lit(t, "2026-12-23T17:59:00+01:00", { screenTimes: DAY });
  await d.shows("on by day");
  const choose = (/** @type {string|null} */ scene) => d.stack.api("/api/v2/devices/pixoo-t/scene", { method: "PUT", body: { scene } });
  const { scene } = d.view().desired.scene;
  await choose(null);
  await waitFor(() => d.view().effective.phase === "idle", "nothing to show");
  assert.equal(d.screen().screenOn, true, "its last picture may stay");
  await d.leapTo("2026-12-23T18:00:00+01:00");
  await d.dark("dark in the evening");
  await d.leapTo("2026-12-24T06:30:00+01:00");
  await waitFor(() => d.view().desired.mode.value === "play", "the hours have begun");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual([d.screen().screenOn, d.view().effective.phase], [false, "stopped"]);
  await choose(scene);
  await d.shows("on once something is chosen");
});

test("screen times: a stop or a play right after a change of the hours is one in the new hours", async (t) => {
  for (const [start, hours, mode, source, now] of /** @type {const} */ ([
    ["2026-12-23T17:00:00+01:00", { from: "06:30", to: "16:00" }, "stop", "times", "off"],
    ["2026-12-23T23:00:00+01:00", { from: "07:00", to: "18:00" }, "play", "default", "by_hand"],
  ])) {
    const d = await lit(t, start, { screenTimes: DAY });
    const { config } = d.stack.app.modules;
    const update = config.updateDevice.bind(config);
    let write = () => {};
    const gate = new Promise((open) => (write = () => open(undefined)));
    config.updateDevice = async (/** @type {any[]} */ ...args) => { await gate; return update(.../** @type {[any, any]} */ (args)); };
    const saving = d.patch({ screenTimes: hours, replaces: DAY });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const given = d.mode(mode);
    await new Promise((resolve) => setTimeout(resolve, 100));
    write();
    assert.equal((await saving).status, 200);
    await given;
    assert.deepEqual([d.view().screenTimes, d.view().desired.mode.source === "times" ? "times" : "other"], [{ ...hours, now }, source === "times" ? "times" : "other"], mode);
    if (mode === "stop") {
      await d.leapTo("2026-12-24T07:00:00+01:00");
      await d.shows("on in the morning");
    }
  }
});

test("screen times: a change made to hours that are no longer the saved ones is refused", async (t) => {
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { screenTimes: DAY });
  const later = { from: "08:00", to: "18:00" };
  assert.equal((await d.patch({ screenTimes: later, replaces: { from: "06:30", to: "17:00" } })).status, 409);
  assert.deepEqual(d.view().screenTimes, { ...DAY, now: "on" });
  assert.equal((await d.patch({ screenTimes: later, replaces: DAY })).status, 200);
  assert.equal((await d.patch({ screenTimes: null })).status, 200);
  const late = await d.patch({ screenTimes: DAY, replaces: later });
  assert.deepEqual([late.status, late.body.code], [409, "changed_meanwhile"]);
  assert.equal(d.view().screenTimes, null, "turned off stays off");
  assert.equal((await d.patch({ screenTimes: DAY, replaces: "x" })).status, 400);
  // The switch: on only where there are none; what is saved already is no conflict.
  assert.equal((await d.patch({ screenTimes: DAY, replaces: null })).status, 200);
  const on = await d.patch({ screenTimes: later, replaces: null });
  assert.deepEqual([on.status, on.body.screenTimes, d.view().screenTimes?.from], [409, DAY, "06:30"]);
  assert.deepEqual([on.body.device.rev, on.body.device.screenTimes], [d.view().rev, { ...DAY, now: "on" }], "with the display as it is by then");
  assert.equal((await d.patch({ screenTimes: DAY, replaces: null })).status, 200);
  // Also when they were changed in config.json itself, and pixdcon reads that only now.
  const file = JSON.parse(await readFile(d.stack.configPath, "utf8"));
  file.devices[0].screenTimes = { from: "05:00", to: "18:00" };
  await writeFile(d.stack.configPath, JSON.stringify(file));
  const edited = await d.patch({ screenTimes: later, replaces: DAY });
  assert.deepEqual([edited.status, edited.body.screenTimes.from, edited.body.device.screenTimes.from], [409, "05:00", "05:00"]);
});

test("screen times: play waits for the broker while other hours are saved: the new ones begin dark", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY, mqtt: true });
  await d.dark("dark");
  const held = holdControls(d.stack.app);
  const playing = d.mode("play");
  await held.asked;
  await d.stack.app.modules.config.updateDevice("pixoo-t", (/** @type {any} */ device) => { device.screenTimes = { from: "07:00", to: "19:00" }; });
  await waitFor(() => d.view().screenTimes?.from === "07:00", "the new hours");
  held.answer();
  assert.deepEqual((await playing).body.screenTimes, { from: "07:00", to: "19:00", now: "off" });
});

test("screen times: the config overlay on the broker has no say in them", () => {
  const { patch, ignored } = overlayDevicePatch({ name: "d", comment: "x", screenTimes: null });
  assert.deepEqual([patch, ignored], [{ comment: "x" }, ["screenTimes"]]);
});

// --- PIXD-223: what the follow-up review found -------------------------------

/** A PATCH, or another request, whose body does not end before `end()`: everything given to the display after it waits. @param {any} d */
async function slowPatch(d, method = "PATCH", tail = "", body = '{"comment":"x"}') {
  const base = new URL(d.stack.base);
  const slow = request({ host: base.hostname, port: base.port, path: `/api/v2/devices/pixoo-t${tail}`, method, headers: { "content-type": "application/json", "content-length": body.length } });
  const status = new Promise((resolve, reject) => slow.on("response", (answer) => resolve(answer.resume().statusCode)).on("error", reject));
  slow.write(body.slice(0, 5));
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { status, end: () => slow.end(body.slice(5)) };
}

test("PIXD-223: a stop at night of a display that was turned on by hand is done when it is given: no change to preview only refuses it after that", async (t) => {
  for (const v1 of [false, true]) {
    const d = await lit(t, "2026-12-23T20:00:00+01:00", { screenTimes: DAY });
    await d.dark("dark");
    await d.mode("play");
    await d.shows("on by hand");
    const level = await slowPatch(d, "PUT", "/brightness", '{"override":50}');
    const stop = v1 ? d.stack.api("/api/mode", { method: "POST", body: { deviceName: "pixoo-t", mode: "stop", output: "drive" } }) : d.stack.api("/api/v2/devices/pixoo-t/mode", { method: "PUT", body: { mode: "stop", output: "drive" } });
    await d.dark("dark at once");
    await d.stack.app.modules.config.updateDevice("pixoo-t", (/** @type {any} */ device) => { device.output = "shadow"; });
    await waitFor(() => d.view().desired.output === "shadow", "preview only");
    level.end();
    await level.status;
    assert.equal((await stop).status, 200);
    assert.deepEqual([d.view().desired.mode.value, d.view().screenTimes?.now], ["stop", "off"]);
  }
});

test("PIXD-223: that stop is answered as done also when the display is taken out meanwhile, or another one gets its name", async (t) => {
  for (const v1 of [false, true]) for (const next of [null, "192.0.2.7"]) {
    const d = await lit(t, "2026-12-23T20:00:00+01:00", { screenTimes: DAY });
    await d.mode("play");
    await d.shows("on by hand");
    const level = await slowPatch(d, "PUT", "/brightness", '{"override":50}');
    const stop = v1 ? d.stack.api("/api/mode", { method: "POST", body: { deviceName: "pixoo-t", mode: "stop" } }) : d.stack.api("/api/v2/devices/pixoo-t/mode", { method: "PUT", body: { mode: "stop" } });
    await d.dark("dark at once");
    const file = JSON.parse(await readFile(d.stack.configPath, "utf8"));
    const old = file.devices.shift();
    await writeFile(d.stack.configPath, JSON.stringify(file));
    await d.stack.app.modules.config.reload();
    if (next) {
      file.devices.unshift({ ...old, ip: next, screenTimes: undefined });
      await writeFile(d.stack.configPath, JSON.stringify(file));
      await d.stack.app.modules.config.reload();
    }
    level.end();
    await level.status;
    const { status, body } = await stop;
    assert.equal(status, 200, `${v1 ? "older" : "newer"} route, ${next ? "another one" : "gone"}`);
    if (!v1) assert.deepEqual([body.desired.mode.value, body.screenTimes.now], ["stop", "off"], "the answer is of the one that was stopped");
    if (next) assert.equal(d.view().desired.mode.value, "play", "the new one is not stopped");
  }
});

test("screen times: a stop counts for the minute it was given in, also when a change of the display kept it waiting over the start or the end of the hours", async (t) => {
  for (const [given, turn, kept] of /** @type {const} */ ([
    ["2026-12-24T06:29:58+01:00", "2026-12-24T06:30:01+01:00", false],
    ["2026-12-24T17:59:58+01:00", "2026-12-24T18:00:01+01:00", true],
  ])) {
    const d = await lit(t, given, { screenTimes: DAY });
    const before = await slowPatch(d);
    const stop = d.mode("stop");
    await new Promise((resolve) => setTimeout(resolve, 100));
    d.setClock(turn);
    before.end();
    assert.deepEqual([await before.status, (await stop).status], [200, 200]);
    await d.leapTo("2026-12-25T12:00:00+01:00");
    assert.deepEqual([d.view().desired.mode.value, d.view().desired.mode.source], kept ? ["stop", "ui"] : ["play", "default"], given);
  }
});

test("screen times: what waits is not given to another display that has the name by then", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY });
  await d.dark("dark");
  const before = await slowPatch(d);
  const play = d.mode("play");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const { config, state } = d.stack.app.modules;
  /** @type {any} */
  let entry;
  await config.update((/** @type {any} */ raw) => { entry = raw.devices.find((/** @type {any} */ each) => each.name === "pixoo-t"); raw.devices = raw.devices.filter((/** @type {any} */ each) => each !== entry); });
  await config.update((/** @type {any} */ raw) => { raw.devices.push(entry); });
  await waitFor(() => state.view("pixoo-t").incarnation > 1, "the display set up anew");
  before.end();
  assert.deepEqual([await before.status, (await play).status], [409, 409]);
  assert.deepEqual([d.view().screenTimes?.now, d.view().comment], ["off", ""], "neither the play nor the note");
});

test("a mode or a change given to a display that is not there is refused, also when it is set up before the request has ended", async (t) => {
  const d = await lit(t, "2026-12-23T14:00:00+01:00");
  const base = new URL(d.stack.base);
  const ask = (/** @type {string} */ method, /** @type {string} */ path, /** @type {string} */ body) => {
    const it = request({ host: base.hostname, port: base.port, path, method, headers: { "content-type": "application/json", "content-length": body.length } });
    const status = new Promise((resolve, reject) => it.on("response", (answer) => resolve(answer.resume().statusCode)).on("error", reject));
    it.write(body.slice(0, 5));
    return { status, end: () => it.end(body.slice(5)) };
  };
  const asked = [ask("PUT", "/api/v2/devices/late/mode", '{"mode":"stop"}'), ask("PATCH", "/api/v2/devices/late", '{"comment":"x"}'), ask("POST", "/api/mode", '{"deviceName":"late","mode":"stop"}')];
  await new Promise((resolve) => setTimeout(resolve, 100));
  const { config, state } = d.stack.app.modules;
  await config.addDevice({ name: "late", type: "ulanzi", ip: d.stack.awtrix.address });
  await waitFor(() => state.get("late"), "set up");
  for (const each of asked) each.end();
  assert.deepEqual(await Promise.all(asked.map(({ status }) => status)), [404, 404, 404]);
  assert.deepEqual([state.view("late").desired.mode.value, state.view("late").comment, state.deps.kept?.get("late")], ["play", "", null]);

  // The older request names no output: it is meant for the one the display had when it came in.
  await config.updateDevice("late", (device) => { device.output = "shadow"; });
  await waitFor(() => state.get("late")?.runtime.output.mode === "shadow", "preview only");
  const preview = ask("POST", "/api/mode", '{"deviceName":"late","mode":"stop"}');
  await new Promise((resolve) => setTimeout(resolve, 100));
  await config.updateDevice("late", (device) => { device.output = "drive"; });
  await waitFor(() => state.get("late")?.runtime.output.mode === "drive", "driven again");
  preview.end();
  assert.equal(await preview.status, 409);
  assert.equal(state.view("late").desired.mode.value, "play");

  // One that names it is meant for that, whatever the display has when it comes in.
  const older = (/** @type {any} */ body) => d.stack.api("/api/mode", { method: "POST", body: { deviceName: "late", mode: "stop", ...body } });
  assert.deepEqual([(await older({ output: "shadow" })).status, (await older({ output: "both" })).status], [409, 400]);
  assert.deepEqual([state.view("late").desired.mode.value, state.deps.kept?.get("late")], ["play", null]);
  assert.equal((await older({ output: "drive" })).status, 200);
  assert.equal(state.view("late").desired.mode.value, "stop");
});

/** @param {any} d what modes.json says of the display */
const keptAs = async (d) => JSON.parse(await readFile(modesOf(d.stack), "utf8"))["pixoo-t"];
/** The same without the display it is for: the next stack's has another address. @param {any} d */
const kept = async (d) => {
  const it = await keptAs(d);
  return it && { mode: it.mode, since: it.since };
};
const SINCE = "2026-12-22T12:00:00.000Z";

test("a stop or a pause without a broker is kept over a restart, in a file of its own; play takes it out; a stop at night is not kept", async (t) => {
  for (const screenTimes of [DAY, undefined])
    for (const mode of ["stop", "pause"]) {
      const d = await lit(t, "2026-12-23T12:00:00+01:00", { screenTimes });
      await d.shows("on by day");
      const config = await readFile(d.stack.configPath, "utf8");
      const answer = await d.mode(mode);
      assert.deepEqual([answer.status, answer.body.desired.mode.value], [200, mode]);
      const was = await kept(d);
      assert.deepEqual([was.mode, was.since], [mode, answer.body.desired.mode.since]);
      assert.equal(await readFile(d.stack.configPath, "utf8"), config, "config.json is not touched");
      const next = await lit(t, "2026-12-24T12:00:00+01:00", { screenTimes, modes: { "pixoo-t": was } });
      assert.deepEqual([next.view().desired.mode.value, next.view().desired.mode.source, next.view().desired.mode.since], [mode, "ui", was.since]);
      await waitFor(() => next.view().effective.phase === (mode === "stop" ? "stopped" : "paused"), "as it was left");
      await next.mode("play");
      await next.shows("on again");
      assert.equal(await kept(next), undefined);
    }
  const night = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY, modes: { other: { mode: "stop", since: SINCE } } });
  await night.mode("play");
  await night.shows("on by hand");
  await night.mode("stop");
  await night.dark("dark again");
  assert.equal(await kept(night), undefined);
});

test("with a broker that takes commands its retained message is the one place for a stop: modes.json is not asked and not written", async (t) => {
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { mqtt: true, modes: { "pixoo-t": { mode: "stop", since: SINCE } } });
  await d.shows("the broker holds no stop");
  await d.mode("pause");
  assert.deepEqual(await kept(d), { mode: "stop", since: SINCE });
});

test("a broker that only brings the scenes their topics holds no stop: it is kept as without one, with and without a login (as at the parents' home)", async (t) => {
  for (const env of /** @type {Array<Record<string, string>>} */ ([{ PIXDCON2_MQTT_CONTROL: "0" }, { PIXDCON2_MQTT_CONTROL: "0", MOSQUITTO_PASS: "x" }, { PIXDCON2_MQTT_CONTROL: "" }])) {
    const d = await lit(t, "2026-12-23T12:00:00+01:00", { mqtt: true, env, screenTimes: DAY });
    await d.shows("on by day");
    assert.equal((await d.mode("stop")).status, 200);
    await d.dark("stopped");
    const was = await kept(d);
    assert.equal(was?.mode, "stop");
    const next = await lit(t, "2026-12-24T12:00:00+01:00", { mqtt: true, env, screenTimes: DAY, modes: { "pixoo-t": was } });
    await next.dark("still, after the restart");
    assert.equal(next.view().desired.mode.source, "ui");
    await next.mode("play");
    await next.shows("on again");
    assert.equal(await kept(next), undefined);
  }
});

test("a stop is one, and is kept, also while config.json is not valid; a play then ends the one that was kept", async (t) => {
  for (const mode of ["stop", "play"]) {
    const d = await lit(t, "2026-12-23T12:00:00+01:00", { screenTimes: DAY, modes: mode === "play" ? { "pixoo-t": { mode: "stop", since: SINCE } } : undefined });
    await writeFile(d.stack.configPath, "{");
    assert.equal((await d.mode(mode)).status, 200);
    await d[mode === "stop" ? "dark" : "shows"]("at once");
    assert.equal((await kept(d))?.mode, mode === "stop" ? "stop" : undefined);
  }
});

test("a modes.json that is damaged or cannot be written stops nothing", async (t) => {
  for (const text of ["{", "[]", "null", '{"pixoo-t": null}', '{"pixoo-t": {"mode": "play", "since": "x"}}', '{"pixoo-t": {"mode": "stop"}}', `{"pixoo-t": {"mode": "stop", "since": "${SINCE}"}}`]) {
    const d = await lit(t, "2026-12-23T12:00:00+01:00", { modes: text });
    await d.shows(`plays with ${text}`);
  }
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { modes: null });
  await d.shows("on by day");
  assert.equal((await d.mode("stop")).status, 200);
  await d.dark("stopped all the same");
});

test("a stop holds after a while as preview only, as after a restart; a display set up anew or renamed plays", async (t) => {
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { screenTimes: DAY });
  const { config, state } = d.stack.app.modules;
  await d.shows("on by day");
  await d.mode("stop");
  await d.dark("stopped");
  const first = (/** @type {(device: any) => void} */ change) => config.update((/** @type {any} */ raw) => change(raw.devices[0]));
  await first((device) => { device.output = "shadow"; });
  await waitFor(() => state.get("pixoo-t")?.runtime.output.mode === "shadow", "preview only");
  await d.mode("play");
  assert.equal((await kept(d)).mode, "stop", "what is pressed in a preview is not kept");
  await first((device) => { device.output = "drive"; });
  await waitFor(() => state.get("pixoo-t")?.runtime.output.mode === "drive", "driven again");
  assert.equal(d.view().desired.mode.value, "stop");
  await first((device) => { device.name = "pixoo-u"; });
  await waitFor(() => state.get("pixoo-u")?.desired.mode.value === "play", "another display");
  for (let i = 0; i < 100 && (await kept(d)); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await kept(d), undefined, "and its restart says the same");
});

test("a stop is kept for the display it was given to: another one that has its name at the next start plays, one that was given another address while pixdcon ran does not", async (t) => {
  for (const other of [{ type: "ulanzi" }, { address: "192.0.2.7" }]) {
    const d = await lit(t, "2026-12-23T12:00:00+01:00", { screenTimes: DAY, modes: { "pixoo-t": { mode: "stop", since: SINCE, ...other } } });
    await d.shows(`plays: ${JSON.stringify(other)}`);
    for (let i = 0; i < 100 && (await kept(d)); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await kept(d), undefined, "and it is forgotten");
  }
  const d = await lit(t, "2026-12-23T12:00:00+01:00");
  await d.shows("on by day");
  await d.mode("stop");
  await d.dark("stopped");
  assert.deepEqual(await keptAs(d), { mode: "stop", since: d.view().desired.mode.since, type: "pixoo", address: d.stack.pixoo.address });
  const moved = d.stack.pixoo.address.replace("127.0.0.1", "localhost");
  await d.stack.app.modules.config.update((/** @type {any} */ raw) => { raw.devices[0].ip = moved; });
  await waitFor(() => d.stack.app.modules.state.get("pixoo-t")?.runtime.address === moved, "at its new address");
  assert.equal(d.view().desired.mode.value, "stop");
  for (let i = 0; i < 100 && (await keptAs(d)).address !== moved; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await keptAs(d), { mode: "stop", since: d.view().desired.mode.since, type: "pixoo", address: moved });
});

test("a mode given to the preview is not carried out on the display, nor the other way round, when the output is changed while it waits", async (t) => {
  for (const [from, to, mode] of /** @type {const} */ ([["shadow", "drive", "play"], ["drive", "shadow", "stop"]])) {
    const d = await lit(t, "2026-12-23T12:00:00+01:00", { output: from, modes: from === "shadow" ? { "pixoo-t": { mode: "stop", since: SINCE } } : undefined });
    const { config, state } = d.stack.app.modules;
    const before = await slowPatch(d);
    const given = d.mode(mode);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await config.update((/** @type {any} */ raw) => { raw.devices[0].output = to; });
    await waitFor(() => state.get("pixoo-t")?.runtime.output.mode === to, to);
    before.end();
    const answer = await given;
    assert.deepEqual([await before.status, answer.status, answer.body.code], [200, 409, "output_changed"]);
    if (to === "drive") {
      assert.equal(d.view().desired.mode.value, "stop");
      assert.equal((await kept(d)).mode, "stop");
    } else assert.equal(d.view().desired.mode.value, "play");
  }
});

test("a play at night whose write failed is written with the stop that ends it, though that stop itself is not kept", async (t) => {
  const d = await lit(t, "2026-12-23T19:00:00+01:00", { screenTimes: DAY, modes: { "pixoo-t": { mode: "stop", since: SINCE } } });
  await d.dark("stopped by day, and night");
  const blocker = `${modesOf(d.stack)}.tmp`;
  await mkdir(blocker);
  await d.mode("play");
  await d.shows("on by hand");
  assert.equal((await kept(d))?.mode, "stop", "it could not be written");
  await rm(blocker, { recursive: true });
  await d.mode("stop");
  await d.dark("dark again");
  assert.equal(await kept(d), undefined, "in the morning it is on, also after a restart");
});

test("what is kept is on the disk when pixdcon has stopped, also when that write was still on its way", async (t) => {
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { modes: { "pixoo-t": { mode: "stop", since: SINCE } } });
  const store = /** @type {any} */ (d.stack.app.modules.state.deps.kept);
  assert.equal((await kept(d))?.mode, "stop");
  const { flush, lane: { run } } = store;
  // A disk that is not through before pixdcon asks for it at its stop.
  const asked = Promise.withResolvers();
  store.flush = () => { asked.resolve(undefined); return flush.call(store); };
  store.lane.run = (/** @type {string} */ name, /** @type {any} */ task) => run.call(store.lane, name, async (/** @type {any[]} */ ...given) => { await asked.promise; return task(...given); });
  void store.only([]);
  await d.stack.app.stop();
  assert.equal(await kept(d), undefined);
});

test("a mode says whether it was given to the display or to its preview: it is refused when that was changed while the request was on its way", async (t) => {
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { screenTimes: DAY });
  await d.shows("on by day");
  await d.mode("stop");
  await d.dark("stopped");
  const put = (/** @type {any} */ body) => d.stack.api("/api/v2/devices/pixoo-t/mode", { method: "PUT", body });
  const late = await put({ mode: "play", output: "shadow" });
  assert.deepEqual([late.status, late.body.code], [409, "output_changed"]);
  assert.deepEqual([d.view().desired.mode.value, (await kept(d))?.mode], ["stop", "stop"]);
  assert.equal((await put({ mode: "play", output: "both" })).status, 400);
  assert.equal((await put({ mode: "play", output: "drive" })).status, 200);
  await d.shows("on again");
});

test("what was kept is forgotten too when config.json is valid for the first time and lists no display", async (t) => {
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { configText: "{", modes: { "pixoo-t": { mode: "stop", since: SINCE } } });
  const { config, state } = d.stack.app.modules;
  assert.equal((await kept(d))?.mode, "stop", "not while nobody knows the displays");
  await writeFile(d.stack.configPath, JSON.stringify({ devices: [], scenes: {} }));
  await config.reload();
  for (let i = 0; i < 100 && (await kept(d)); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await kept(d), undefined);
  await config.addDevice({ name: "pixoo-t", type: "pixoo", ip: d.stack.pixoo.address });
  await waitFor(() => state.get("pixoo-t"), "set up anew");
  assert.equal(d.view().desired.mode.value, "play");
});

test("a play that could not be written is written with the next one", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pixdcon2-modes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "modes.json");
  /** @type {string[]} */
  const warned = [];
  const modes = new KeptModes({ path, logger: /** @type {any} */ ({ warn: (/** @type {string} */ line) => warned.push(line) }) });
  const file = async () => JSON.parse(await readFile(path, "utf8"));
  await modes.set("d", { mode: "stop", since: SINCE, type: "pixoo", address: "a" });
  await mkdir(`${path}.tmp`);
  await modes.set("d", null);
  assert.deepEqual([modes.get("d"), warned.length, Object.keys(await file())], [null, 1, ["d"]]);
  await rm(`${path}.tmp`, { recursive: true });
  await modes.set("d", null);
  assert.deepEqual(await file(), {});
  const { mtimeMs } = await stat(path);
  await modes.set("d", null);
  assert.equal((await stat(path)).mtimeMs, mtimeMs, "and then left alone");
});

test("what was kept for a display that is gone at the start is not for one that is set up later; after a start with an invalid config.json it waits for a valid one", async (t) => {
  const stop = { mode: "stop", since: SINCE };
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { modes: { gone: stop, "pixoo-t": stop } });
  const { config, state } = d.stack.app.modules;
  await config.addDevice({ name: "gone", type: "pixoo", ip: d.stack.awtrix.address });
  await waitFor(() => state.get("gone"), "set up anew");
  assert.deepEqual([state.get("gone")?.desired.mode.value, d.view().desired.mode.value], ["play", "stop"]);

  const broken = await lit(t, "2026-12-23T12:00:00+01:00", { configText: "{", modes: { gone: stop, "pixoo-t": stop } });
  assert.equal((await kept(broken)).mode, "stop");
  const text = (await readFile(d.stack.configPath, "utf8")).replace(d.stack.pixoo.address, broken.stack.pixoo.address);
  const repaired = JSON.parse(text);
  repaired.devices = repaired.devices.filter((/** @type {any} */ each) => each.name !== "gone");
  await writeFile(broken.stack.configPath, JSON.stringify(repaired));
  await waitFor(() => broken.stack.app.modules.state.get("pixoo-t"), "repaired");
  assert.equal(broken.view().desired.mode.value, "stop");
  await waitFor(() => !broken.stack.app.modules.state.deps.kept?.get("gone"), "and the other one is forgotten");
  assert.equal((await kept(broken)).mode, "stop");
});

test("screen times: an old stop that the broker tells after a reconnect does not cancel a play that is on its way; one that comes when the display is on by hand is another client's", async (t) => {
  const d = await lit(t, "2026-12-23T23:00:00+01:00", { screenTimes: DAY, mqtt: true });
  await d.dark("dark");
  const { overlays, state } = d.stack.app.modules;
  const mqtt = /** @type {any} */ (overlays.deps.mqtt);
  const told = (/** @type {number} */ connection) => overlays.accept({ topic: "home/hsb1/pixdcon/pixoo-t/mode", payload: "stop", retain: true, connection, receivedAt: new Date().toISOString() });
  let connection = mqtt.status().connection;
  mqtt.emit("connect", { connection: ++connection });
  const press = state.pressMode("pixoo-t", "play");
  told(connection);
  assert.ok(press?.hand);
  press.hand.sure = true;
  assert.equal(state.screenTimes.resolve("pixoo-t", DAY)?.now, "by_hand", "the play stands");
  mqtt.emit("connect", { connection: ++connection });
  told(connection);
  assert.equal(state.screenTimes.resolve("pixoo-t", DAY)?.now, "off");
});

test("a loop that is built anew for a display without screen times takes the state as it was told, not what the broker is still telling", async (t) => {
  const d = await lit(t, "2026-12-23T12:00:00+01:00", { mqtt: true });
  await d.shows("on");
  await d.mode("stop");
  await d.dark("stopped");
  const { overlays } = d.stack.app.modules;
  const mqtt = /** @type {any} */ (overlays.deps.mqtt);
  const connection = mqtt.status().connection + 1;
  mqtt.emit("connect", { connection });
  assert.equal(d.stack.app.modules.state.getNow("pixoo-t")?.desired.mode.value, "stop");
  overlays.accept({ topic: "home/hsb1/pixdcon/pixoo-t/mode", payload: "stop", retain: true, connection, receivedAt: new Date().toISOString() });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(d.view().desired.mode.value, "stop");
});

test("screen times: a loop that is built after the clock jumped into the dark hours does not turn the screen on", async (t) => {
  const d = await lit(t, "2026-12-23T17:58:00+01:00", { screenTimes: DAY });
  await d.shows("on by day");
  await d.stack.pixoo.setOffline(true);
  await waitFor(() => d.view().effective.phase === "retrying", "away");
  const switched = d.switched();
  d.setClock("2026-12-23T18:05:00+01:00");
  await d.stack.pixoo.setOffline(false);
  d.stack.app.modules.scheduler.watchdog();
  await waitFor(() => d.switched() > switched, "the new loop's first command");
  await d.dark("dark");
  assert.equal(d.switched(), switched + 1, "turned off, never on");
});
