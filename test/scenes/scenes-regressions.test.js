import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import childProcess from "node:child_process";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import home from "../../scenes/pixoo/home.js";
import health from "../../scenes/pixoo/health.js";
import clock from "../../scenes/ulanzi/clock_with_homestats.js";
import clock2 from "../../scenes/ulanzi/clock_with_homestats2.js";
import { memoryPixooSurface } from "../helpers/pixoo-surface.js";

const logger = { info() {}, warn() {}, error() {}, debug() {} };

function context(values = {}) {
  const handlers = new Map();
  let settingsListener;
  let settingsUnsubscribed = false;
  return {
    logger,
    handlers,
    settings: {
      all: () => values,
      subscribe: (cb) => {
        settingsListener = cb;
        return () => { settingsUnsubscribed = true; };
      },
    },
    mqtt: {
      subscribe: (topic, cb) => handlers.set(topic, cb),
      subscribeWildcard: (topic, cb) => handlers.set(topic, cb),
      unsubscribeAll: () => handlers.clear(),
    },
    update: (next) => settingsListener(next),
    settingsUnsubscribed: () => settingsUnsubscribed,
  };
}

function timers(t) {
  const intervals = new Set();
  const timeouts = new Set();
  t.mock.method(globalThis, "setInterval", (cb, delay) => {
    const id = { cb, delay };
    intervals.add(id);
    return id;
  });
  t.mock.method(globalThis, "clearInterval", (id) => intervals.delete(id));
  t.mock.method(globalThis, "setTimeout", (cb, delay) => {
    const id = { cb, delay };
    timeouts.add(id);
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => timeouts.delete(id));
  return { intervals, timeouts };
}

function environment(t, name, value) {
  const existed = Object.hasOwn(process.env, name);
  const prior = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (existed) process.env[name] = prior;
    else delete process.env[name];
  });
}

function freezeTime(t, instant) {
  const RealDate = Date;
  const ms = new RealDate(instant).getTime();
  t.mock.method(globalThis, "Date", class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [ms])); }
    static now() { return ms; }
  });
}

async function driver(t) {
  const device = await memoryPixooSurface();
  t.mock.method(device, "setBrightness", async () => true);
  t.mock.method(device, "push", async () => true);
  return device;
}

async function homeScene(t) {
  const scene = Object.create(home);
  t.mock.method(scene, "_restartNukiPolls", () => {});
  t.mock.method(scene, "_startSyncboxPoll", () => {});
  t.mock.method(scene, "_startUvPoll", () => {});
  const ctx = context();
  await scene.init(ctx);
  t.after(() => scene.destroy(ctx));
  return { scene, ctx };
}

async function clockScene(t, values = {}) {
  const scene = Object.create(clock);
  t.mock.method(scene, "_startSonnenPoll", () => {});
  const ctx = context(values);
  await scene.init(ctx);
  t.after(() => scene.destroy(ctx));
  return { scene, ctx };
}

function requests(t) {
  const pending = [];
  t.mock.method(https, "request", (options, cb) => {
    const req = new EventEmitter();
    req.options = options;
    req.end = () => {};
    req.destroy = () => { req.destroyed = true; req.emit("close"); };
    req.respond = (data, statusCode = 200) => {
      const res = new EventEmitter();
      res.statusCode = statusCode;
      cb(res);
      res.emit("data", JSON.stringify(data));
      res.emit("end");
      req.emit("close");
    };
    pending.push(req);
    return req;
  });
  return pending;
}

test("missing and non-boolean contact fields remain unknown on both displays", async (t) => {
  timers(t);
  const h = await homeScene(t);
  const c = await clockScene(t);
  for (const value of ["{}", "null", "[]", '{"contact":0}', '{"contact":"false"}']) {
    h.ctx.handlers.get("z2m/wz/contact/te-door/#")(value, "z2m/wz/contact/te-door");
    c.ctx.handlers.get("z2m/wz/contact/te-door")(value);
    assert.equal(h.scene._s.terraceOpen, null);
    assert.equal(c.scene._state.terraceOpen, null);
  }
  for (const contact of [false, true]) {
    const payload = JSON.stringify({ contact });
    h.ctx.handlers.get("z2m/wz/contact/te-door/#")(payload, "z2m/wz/contact/te-door");
    c.ctx.handlers.get("z2m/wz/contact/te-door")(payload);
    assert.equal(h.scene._s.terraceOpen, !contact);
    assert.equal(c.scene._state.terraceOpen, !contact);
  }
  h.ctx.handlers.get("z2m/wz/contact/te-door/#")("{}", "z2m/wz/contact/te-door/availability");
  assert.equal(h.scene._s.terraceOnline, null);
});

test("non-finite energy and power payloads cannot break the next home frame", async (t) => {
  timers(t);
  const { scene, ctx } = await homeScene(t);
  ctx.handlers.get("home/ke/sonnenbattery/status")(
    '{"USOC":1e999,"Production_W":1e999,"Consumption_W":1e999}',
  );
  ctx.handlers.get("z2m/wz/plug/zisp08")('{"power":1e999}');
  assert.equal(scene._s.battPct, null);
  assert.equal(scene._s.productionW, null);
  assert.equal(scene._s.consumptionW, null);
  assert.equal(scene._s.tvPower, null);
  assert.equal(await scene.render(await driver(t)), 500);
});

test("UV and syncbox teardown abort requests and ignore late responses", async (t) => {
  timers(t);
  environment(t, "SYNCBOX_BEARER_TOKEN", "scene-test-placeholder");
  const pending = requests(t);
  const scene = Object.create(home);
  scene._cfg = scene._mapSettings({});
  scene._s = { syncSeen: null, uvApiSeen: null };
  scene._startSyncboxPoll(logger);
  scene._startUvPoll(logger);
  assert.equal(pending.length, 2);
  assert.match(pending[1].options.path, /timeformat=unixtime/);
  scene._stopSyncboxPoll();
  scene._stopUvPoll();
  assert.ok(pending.every((req) => req.destroyed));
  pending[0].respond({ hdmiSource: "input4", syncActive: true });
  pending[1].respond({ current: { uv_index: 9 } });
  assert.equal(scene._s.syncSeen, null);
  assert.equal(scene._s.uvApiSeen, null);
});

test("synchronous HTTP setup failures are caught by background polls", async (t) => {
  timers(t);
  environment(t, "SYNCBOX_BEARER_TOKEN", "scene-test-placeholder");
  t.mock.method(https, "request", () => { throw new Error("bad request options"); });
  const warnings = [];
  const scene = Object.create(home);
  scene._cfg = scene._mapSettings({});
  scene._s = {};
  const log = { ...logger, warn: (msg) => warnings.push(msg) };
  scene._startSyncboxPoll(log);
  scene._startUvPoll(log);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warnings.length, 2);
  scene._stopSyncboxPoll();
  scene._stopUvPoll();
});

test("UV errors and MQTT fallback do not refresh or reuse stale API samples", async (t) => {
  timers(t);
  const pending = requests(t);
  const { scene, ctx } = await homeScene(t);
  home._startUvPoll.call(scene, logger);
  pending[0].respond({});
  assert.equal(scene._s.uvApiSeen, null);
  scene._stopUvPoll();
  // A usable hourly value is retained as missing rather than fabricated as zero.
  home._startUvPoll.call(scene, logger);
  const now = new Date();
  const hour = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours()).getTime();
  pending[1].respond({
    current: { uv_index: 4 },
    hourly: { time: [hour / 1000, hour / 1000 + 3600], uv_index: [null, 8] },
  });
  assert.equal(scene._s.uvHourly24[0], null);
  const seen = scene._s.uvApiSeen;
  ctx.handlers.get("homeassistant/weather/forecast_home/uv_index")("6");
  assert.equal(scene._s.uvApiSeen, seen);
  scene._s.uvApiSeen = Date.now() - scene._cfg.uvStaleMs - 1;
  const device = await driver(t);
  const drawText = t.mock.method(device, "drawTextRgbaAligned", async () => {});
  await scene.render(device);
  assert.ok(drawText.mock.calls.some(({ arguments: args }) =>
    args[0] === "6" && args[1][1] === 28));
  scene._stopUvPoll();
});

test("UV interpolation follows timestamped 23/25-hour days and keeps the 06..19 bars aligned", async (t) => {
  timers(t);
  environment(t, "TZ", "Europe/Vienna");
  const pending = requests(t);
  const { scene } = await homeScene(t);
  for (const [date, count] of [["2026-03-29", 23], ["2026-10-25", 25]]) {
    freezeTime(t, date + "T12:30:00");
    const midnight = new Date(date + "T00:00:00").getTime();
    const times = Array.from({ length: count }, (_, i) => midnight + i * 3600000);
    const values = times.map((ms) => new Date(ms).getHours() < 13 ? 4 : 6);
    home._startUvPoll.call(scene, logger);
    pending.at(-1).respond({
      current: { uv_index: 99 },
      hourly: { time: times.map((ms) => ms / 1000), uv_index: values },
    });
    const device = await driver(t);
    const text = t.mock.method(device, "drawTextRgbaAligned", async () => {});
    await scene.render(device);
    assert.ok(text.mock.calls.some(({ arguments: args }) =>
      args[0] === "5" && args[1][1] === 28), date);
    const index = times.indexOf(new Date(date + "T06:00:00").getTime());
    assert.equal(scene._s.uvHourly24[index], 4);
    scene._stopUvPoll();
  }
});

test("UV interpolation rejects missing hours and yesterday's data and distinguishes repeated DST hours", async (t) => {
  timers(t);
  environment(t, "TZ", "Europe/Vienna");
  const { scene } = await homeScene(t);
  const cases = [
    ["2026-10-08T12:30:00+02:00", ["2026-10-08T12:00:00+02:00", "2026-10-08T13:00:00+02:00"], [4, 6], "5"],
    ["2026-10-08T12:00:00+02:00", ["2026-10-08T12:00:00+02:00", "2026-10-08T13:00:00+02:00"], [4, null], "4"],
    ["2026-10-08T12:30:00+02:00", ["2026-10-08T12:00:00+02:00", "2026-10-08T13:00:00+02:00"], [4, null], "7"],
    ["2026-10-08T12:30:00+02:00", ["2026-10-08T12:00:00+02:00", "2026-10-08T14:00:00+02:00"], [4, 6], "7"],
    ["2026-10-08T13:30:00+02:00", ["2026-10-08T12:00:00+02:00", "2026-10-08T14:00:00+02:00"], [4, 6], "7"],
    ["2026-10-08T23:30:00+02:00", ["2026-10-08T23:00:00+02:00"], [4], "4"],
    ["2026-10-09T00:30:00+02:00", ["2026-10-08T23:00:00+02:00"], [4], "7"],
    ["2026-10-25T02:30:00+02:00", ["2026-10-25T02:00:00+02:00", "2026-10-25T02:00:00+01:00", "2026-10-25T03:00:00+01:00"], [2, 4, 6], "3"],
    ["2026-10-25T02:30:00+01:00", ["2026-10-25T02:00:00+02:00", "2026-10-25T02:00:00+01:00", "2026-10-25T03:00:00+01:00"], [2, 4, 6], "5"],
  ];
  for (const [instant, times, values, expected] of cases) {
    freezeTime(t, instant);
    scene._s.uvHourlyTimes = times.map((time) => new Date(time).getTime());
    scene._s.uvHourly24 = values;
    scene._s.uvCurrentApi = 7;
    scene._s.uvApiSeen = Date.now();
    const device = await driver(t);
    const text = t.mock.method(device, "drawTextRgbaAligned", async () => {});
    await scene.render(device);
    const value = text.mock.calls.filter(({ arguments: args }) => args[1][1] === 28);
    assert.equal(value[0].arguments[0], expected, instant);
  }
});

test("home fallback brightness supports a day window crossing midnight", async (t) => {
  timers(t);
  environment(t, "TZ", "Europe/Vienna");
  freezeTime(t, "2026-10-08T23:30:00+02:00");
  const { scene, ctx } = await homeScene(t);
  ctx.update({ fallback_day_start: "22:00", fallback_night_start: "07:30" });
  const device = await driver(t);
  await scene.render(device);
  assert.equal(device.setBrightness.mock.calls[0].arguments[0], 100);
});

test("Sonnen destroy aborts fetch and a late JSON body cannot overwrite battery state", async (t) => {
  timers(t);
  environment(t, "SONNEN_BATTERY_HOST", "offline.invalid");
  environment(t, "SONNEN_BATTERY_API_TOKEN", "scene-test-placeholder");
  let signal;
  let finish;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    signal = options.signal;
    return { ok: true, json: () => new Promise((resolve) => { finish = resolve; }) };
  });
  const scene = Object.create(clock);
  scene._state = { batteryPct: 40, batteryState: "standby" };
  scene._settings = scene._mapSettings({});
  scene._startSonnenPoll(logger);
  await new Promise((resolve) => setImmediate(resolve));
  await scene.destroy(context());
  assert.equal(signal.aborted, true);
  finish({ USOC: 90, BatteryCharging: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scene._state.batteryPct, 40);
  assert.equal(scene._state.batteryState, "standby");
});

for (const [name, scene0] of [["clock_with_homestats", clock], ["clock_with_homestats2", clock2]]) {
  test(`${name}: a Sonnen outage logs one warning, a 10-min reminder and one recovery line (PIXD-172)`, async (t) => {
    const { intervals } = timers(t);
    environment(t, "SONNEN_BATTERY_HOST", "offline.invalid");
    environment(t, "SONNEN_BATTERY_API_TOKEN", "scene-test-placeholder");
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    const answers = [];
    t.mock.method(globalThis, "fetch", async () => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    });
    const lines = [];
    const log = {
      info: (m) => lines.push(["info", m]),
      warn: (m) => lines.push(["warn", m]),
      error() {},
      debug() {},
    };
    const scene = Object.create(scene0);
    scene._state = { batteryPct: 40, batteryState: "standby" };
    scene._settings = scene._mapSettings({});
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const poll = async (answer) => {
      answers.push(answer);
      [...intervals][0].cb();
      await settle();
    };
    answers.push({ ok: false, status: 500 });
    scene._startSonnenPoll(log);
    await settle();
    // 3 s polls for 12 minutes: HTTP errors and network errors alike.
    for (let i = 1; i < 240; i++) {
      now += 3000;
      await poll(i % 2 ? new Error("fetch failed") : { ok: false, status: 502 });
    }
    now += 3000;
    await poll({ ok: true, json: async () => ({ USOC: 77, BatteryCharging: true }) });
    await scene._stopSonnenPoll();
    const warns = lines.filter(([level]) => level === "warn").map(([, m]) => m);
    assert.deepEqual(warns, [
      `[${name}] Sonnen API HTTP 500`,
      `[${name}] Sonnen API HTTP 502 (201 polls failed so far)`,
    ]);
    assert.ok(lines.some(([level, m]) => level === "info" && m === `[${name}] Sonnen API answers again after 240 failed polls`));
    assert.equal(scene._state.batteryPct, 77);
    assert.equal(scene._state.batteryState, "charging");
  });
}

test("clock day mode uses its displayed timezone and accepts overnight schedules", async (t) => {
  environment(t, "TZ", "UTC");
  freezeTime(t, "2026-10-08T05:30:00Z");
  const { scene } = await clockScene(t, { timezone: "Europe/Vienna" });
  const device = { setBrightness: async () => {}, drawCustom: async () => {} };
  await scene.render(device);
  assert.equal(scene._lastMode, "day"); // 07:30 Vienna, 05:30 on the server.
  scene._settings.dayStartHour = 22;
  scene._settings.nightStartHour = 8;
  await scene.render(device);
  assert.equal(scene._lastMode, "day");
  scene._settings.nightStartHour = 7;
  await scene.render(device);
  assert.equal(scene._lastMode, "night");
});

test("clock debug brightness remains in native 0..255 units", async (t) => {
  const { scene, ctx } = await clockScene(t);
  ctx.handlers.get("pixdcon/debug/bri_override")("200");
  let brightness;
  await scene.render({
    setBrightness: async (value) => { brightness = value; },
    drawCustom: async () => {},
  });
  assert.equal(brightness, 200);
});

test("late Nuki results from a replaced poll cannot overwrite the new result", async (t) => {
  timers(t);
  const callbacks = [];
  t.mock.method(childProcess, "execFile", (_file, _args, _options, cb) => { callbacks.push(cb); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const scene = Object.create(home);
  scene._logger = logger;
  scene._cfg = scene._mapSettings({});
  scene._s = { nukiVrAlive: null, nukiKeAlive: null };
  scene._restartNukiPolls();
  scene._restartNukiPolls();
  callbacks[2](null);
  callbacks[3](null);
  callbacks[0](new Error("old ping failed"));
  callbacks[1](new Error("old ping failed"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scene._s.nukiVrAlive, true);
  assert.equal(scene._s.nukiKeAlive, true);
  await scene.destroy(context());
});

test("health rejects non-finite sensor readings and propagates device errors to the render loop", async (t) => {
  timers(t);
  t.mock.method(childProcess, "exec", (_cmd, _options, cb) => { cb(new Error("offline"), ""); });
  t.mock.method(childProcess, "execFile", (_file, _args, _options, cb) => { cb(new Error("offline"), ""); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  const scene = Object.create(health);
  const ctx = context();
  await scene.init(ctx);
  ctx.handlers.get("shellies/bz/boiler/info")('{"wifi_sta":{"rssi":1e999}}');
  ctx.handlers.get("z2m/bz/powercontrol/boiler")('{"linkquality":"bad"}');
  ctx.handlers.get("jhw2211/health/boiler")('{"temp_c":"bad","nr_running":"bad"}');
  ctx.handlers.get("jhw2211/health/heat-chain")('{"checked_at":"bad"}');
  assert.equal(scene._state.wifi["bz-sh"].rssi, null);
  assert.equal(scene._state.zigbee["bz-boi"].lqi, null);
  assert.equal(scene._state.boiler.tempC, null);
  assert.equal(scene._state.boiler.nrRunning, null);
  assert.equal(scene._state.heatChain.checkedAt, null);
  const device = await driver(t);
  t.mock.method(device, "push", async () => { throw new Error("display offline"); });
  await assert.rejects(scene.render(device), /display offline/);
  await scene.destroy(ctx);
});

test("health reads the boiler temperature Node-RED publishes as a numeric string", async (t) => {
  const handled = [];
  const scene = Object.create(health);
  const ctx = context();
  t.mock.method(childProcess, "execFile", (_file, _args, _options, cb) => { cb(new Error("offline"), ""); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  await scene.init(ctx);
  t.after(() => scene.destroy(ctx));
  const handler = [...ctx.handlers.entries()].find(([topic]) => topic === "jhw2211/health/boiler" || topic.includes("health"))?.[1];
  assert.ok(handler, "health subscribes to the boiler health topic");
  handler(JSON.stringify({ state: "ok", temp_c: "52.37" }), "jhw2211/health/boiler");
  handled.push(scene._state?.boiler?.tempC ?? scene.state?.boiler?.tempC);
  assert.equal(handled[0], 52.37);
});


// --- PIXD-153: the call in Kinderzimmer groß (home/kg/ruf/markus) -------------------------------------
const { rasterizeAwtrixApp } = await import("../../src/drivers/awtrix-raster.js");
const CALL = "home/kg/ruf/markus";
const DAY = "2026-12-04T10:00:00.000Z"; // 11:00 in Vienna
const NIGHT = "2026-12-04T22:00:00.000Z"; // 23:00 in Vienna

/** The right edge (x27–31) of what the scene drew, as "R" (red), "G" (green), "." (dark) or "o" (other) per pixel. */
async function rightEdge(scene) {
  let app;
  const delay = await scene.render({ setBrightness: async () => {}, drawCustom: async (payload) => { app = payload; } });
  const { frame, unsupported } = rasterizeAwtrixApp(app);
  assert.deepEqual(unsupported, []);
  const rows = [];
  for (let y = 0; y < 8; y++) {
    let row = "";
    for (let x = 27; x < 32; x++) {
      const [r, g, b] = frame.rgb.subarray((y * 32 + x) * 3, (y * 32 + x) * 3 + 3);
      row += r === 0 && g === 0 && b === 0 ? "." : r > 0 && g === 0 && b === 0 ? "R" : g > 0 && r === 0 && b === 0 ? "G" : "o";
    }
    rows.push(row);
  }
  return { rows, delay, app };
}
const callMsg = (state, since) => JSON.stringify({ state, since, by: "taster" });

test("PIXD-153: without a call topic the scene subscribes to none and draws the battery, as before", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t);
  assert.equal(ctx.handlers.has(CALL), false);
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  const { rows, delay } = await rightEdge(scene);
  assert.equal(delay, 1000);
  assert.ok(rows.some((row) => /R/.test(row.slice(2))), "the battery's red is drawn at x29–31");
  assert.ok(rows.every((row) => row.slice(0, 2) === ".."), "x27–28 stay dark");
});

test("PIXD-153: 'gerufen' by day: a red '!' at x30–31 instead of the battery, blinking 500 ms on, 500 ms off", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  ctx.handlers.get(CALL)(callMsg("gerufen", DAY));
  const on = await rightEdge(scene);
  assert.equal(on.delay, 500, "the blink needs both halves of each second");
  assert.deepEqual(on.rows, ["...RR", "...RR", "...RR", "...RR", "...RR", ".....", "...RR", "...RR"]);
  t.mock.restoreAll();
  freezeTime(t, "2026-12-04T10:00:00.500Z");
  const off = await rightEdge(scene);
  assert.deepEqual(off.rows, Array(8).fill("....."), "the other half: dark, and no battery");
  assert.equal(off.delay, 500);
});

test("PIXD-153: 'gerufen' at night: the '!' dimmed and steady, no blink (a child sleeps there)", async (t) => {
  freezeTime(t, NIGHT);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  ctx.handlers.get(CALL)(callMsg("gerufen", NIGHT));
  const first = await rightEdge(scene);
  assert.equal(first.delay, 1000, "no blink: one frame a second");
  assert.deepEqual(first.rows, ["...RR", "...RR", "...RR", "...RR", "...RR", ".....", "...RR", "...RR"]);
  assert.ok(JSON.stringify(first.app).includes("[60,0,0]"), "dimmed");
  t.mock.restoreAll();
  freezeTime(t, "2026-12-04T22:00:00.500Z");
  assert.deepEqual((await rightEdge(scene)).rows, first.rows, "steady");
});

test("PIXD-153: 'unterwegs' shows a green check over x27–31 until its 'since' is 90 s old, then the battery again", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  ctx.handlers.get(CALL)(callMsg("unterwegs", "2026-12-04T09:59:00.000Z")); // 60 s ago
  const check = await rightEdge(scene);
  assert.equal(check.delay, 1000);
  assert.deepEqual(check.rows, [".....", ".....", ".....", "....G", ".G.G.", "..G..", ".....", "....."], "pick B: x28–31, clean 45°");
  ctx.handlers.get(CALL)(callMsg("unterwegs", "2026-12-04T09:58:30.000Z")); // 90 s ago: Node-RED missed its idle
  const after = await rightEdge(scene);
  assert.ok(!after.rows.join("").includes("G"), "no check after 90 s");
  assert.ok(after.rows.some((row) => /R/.test(row.slice(2))), "the battery again");
});

test("PIXD-153: 'idle', an empty, malformed or unknown payload and a payload without a time show the battery", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  const battery = (await rightEdge(scene)).rows;
  for (const payload of [callMsg("idle", DAY), "", "not json", JSON.stringify({ state: "kaputt", since: DAY }), JSON.stringify({ state: "gerufen" }), "null"]) {
    ctx.handlers.get(CALL)(callMsg("gerufen", DAY));
    ctx.handlers.get(CALL)(payload);
    assert.deepEqual((await rightEdge(scene)).rows, battery, `payload ${JSON.stringify(payload)}`);
  }
});

test("PIXD-153: a changed call topic forgets the old call and ignores the old topic; cleared, the battery returns", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  const battery = (await rightEdge(scene)).rows;
  ctx.handlers.get(CALL)(callMsg("gerufen", DAY));
  ctx.update({ call_topic: "home/other/ruf" });
  assert.deepEqual((await rightEdge(scene)).rows, battery, "the old call is forgotten");
  ctx.handlers.get(CALL)(callMsg("gerufen", DAY));
  assert.deepEqual((await rightEdge(scene)).rows, battery, "the old topic is ignored");
  ctx.handlers.get("home/other/ruf")(callMsg("gerufen", DAY));
  assert.notDeepEqual((await rightEdge(scene)).rows, battery, "the new topic counts");
  ctx.update({ call_topic: "" });
  assert.deepEqual((await rightEdge(scene)).rows, battery, "cleared: off");
});

test("PIXD-153 gate: a topic set again shows its retained call at once (A → '' → A and A → B → A); the other topic's messages only wait", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  const battery = (await rightEdge(scene)).rows;
  const bang = ["...RR", "...RR", "...RR", "...RR", "...RR", ".....", "...RR", "...RR"];
  ctx.handlers.get(CALL)(callMsg("gerufen", DAY)); // retained: the broker sends it once, on subscribe
  assert.deepEqual((await rightEdge(scene)).rows, bang);
  ctx.update({ call_topic: "" });
  assert.deepEqual((await rightEdge(scene)).rows, battery, "off");
  ctx.update({ call_topic: CALL });
  assert.deepEqual((await rightEdge(scene)).rows, bang, "A again: its retained call shows without a new message");
  const B = "home/other/ruf";
  ctx.update({ call_topic: B });
  assert.deepEqual((await rightEdge(scene)).rows, battery, "B: nothing heard yet");
  ctx.handlers.get(CALL)(callMsg("idle", DAY)); // A changes while B is set: kept, not shown
  assert.deepEqual((await rightEdge(scene)).rows, battery);
  ctx.update({ call_topic: CALL });
  assert.deepEqual((await rightEdge(scene)).rows, battery, "back on A: A's latest message (idle) counts");
});

test("PIXD-153 gate: 'since' must be an ISO-8601 time with an offset and a real date; numbers, arrays, offsetless times, 24:00 and 30 February show the battery", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  const battery = (await rightEdge(scene)).rows;
  for (const since of [0, 1796420400000, [DAY], "2026-12-04T11:00:00", "2026-12-04T24:00:00Z", "2026-02-30T10:00:00+01:00", "2026-12-04T11:00:00+0100", "04.12.2026 11:00", null, ""]) {
    ctx.handlers.get(CALL)(JSON.stringify({ state: "gerufen", since, by: "taster", id: "17" }));
    assert.deepEqual((await rightEdge(scene)).rows, battery, `since ${JSON.stringify(since)}`);
  }
});

test("PIXD-153 gate: an extra id field is fine; a nonzero offset is read as such; primitive and array payloads show the battery", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  const battery = (await rightEdge(scene)).rows;
  // 10:59:30 at +01:00 is 09:59:30Z: 30 s before DAY, so the check shows.
  ctx.handlers.get(CALL)(JSON.stringify({ state: "unterwegs", since: "2026-12-04T10:59:30+01:00", by: "omw2kg", id: "1796420370" }));
  assert.ok((await rightEdge(scene)).rows.join("").includes("G"), "the check, with an id and a +01:00 time");
  // 10:58:00 at +01:00 is 09:58:00Z: 120 s before DAY, past the 90 s guard.
  ctx.handlers.get(CALL)(JSON.stringify({ state: "unterwegs", since: "2026-12-04T10:58:00+01:00", id: "1" }));
  assert.deepEqual((await rightEdge(scene)).rows, battery, "the offset counts: 120 s old");
  for (const payload of ["5", "true", '"gerufen"', JSON.stringify([{ state: "gerufen", since: DAY }])]) {
    ctx.handlers.get(CALL)(callMsg("gerufen", DAY));
    ctx.handlers.get(CALL)(payload);
    assert.deepEqual((await rightEdge(scene)).rows, battery, `payload ${payload}`);
  }
});

test("PIXD-153 gate: 'unterwegs' ends by time alone (no new message): the check at 89 s, the battery at 90 s", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  ctx.handlers.get(CALL)(callMsg("unterwegs", DAY));
  assert.ok((await rightEdge(scene)).rows.join("").includes("G"));
  t.mock.restoreAll(); freezeTime(t, "2026-12-04T10:01:29.000Z");
  assert.ok((await rightEdge(scene)).rows.join("").includes("G"), "89 s: still the check");
  t.mock.restoreAll(); freezeTime(t, "2026-12-04T10:01:30.000Z");
  assert.ok(!(await rightEdge(scene)).rows.join("").includes("G"), "90 s: the battery, without a new message");
});

test("PIXD-153 gate: teardown drops the subscriptions and what the call topic said", async (t) => {
  freezeTime(t, DAY);
  const scene = Object.create(clock);
  t.mock.method(scene, "_startSonnenPoll", () => {});
  const ctx = context({ call_topic: CALL });
  await scene.init(ctx);
  ctx.handlers.get(CALL)(callMsg("gerufen", DAY));
  assert.equal(scene._callShown(Date.parse(DAY)), "gerufen");
  await scene.destroy(ctx);
  assert.equal(ctx.handlers.size, 0, "no subscription left");
  assert.equal(scene._callShown(Date.parse(DAY)), null, "no call left");
  assert.equal(scene._callLast.size, 0);
  assert.equal(ctx.settingsUnsubscribed(), true);
});

test("PIXD-153 gate round 3: a 'since' more than 5 s ahead shows the battery for 'gerufen' and 'unterwegs' alike; up to 5 s ahead counts; an old 'gerufen' stays; before 2000 is no time", async (t) => {
  freezeTime(t, DAY);
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  scene._state.batteryPct = 50; scene._state.batteryState = "standby";
  const battery = (await rightEdge(scene)).rows;
  const shows = async (state, since) => { ctx.handlers.get(CALL)(callMsg(state, since)); return (await rightEdge(scene)).rows; };
  for (const state of ["gerufen", "unterwegs"]) {
    assert.deepEqual(await shows(state, "2026-12-04T10:00:05.001Z"), battery, `${state}: 5.001 s ahead`);
    assert.notDeepEqual(await shows(state, "2026-12-04T10:00:05.000Z"), battery, `${state}: 5 s ahead still counts`);
  }
  assert.notDeepEqual(await shows("gerufen", "2026-12-04T09:00:00Z"), battery, "an hour-old gerufen stays");
  assert.deepEqual(await shows("gerufen", "1999-12-31T23:59:59Z"), battery, "before 2000");
  assert.notDeepEqual(await shows("gerufen", "2000-01-01T00:00:00Z"), battery, "2000 counts");
});

test("PIXD-153 pick B: the check is exactly (28,4) (29,5) (30,4) (31,3), and by day x27 stays dark between it and the clock with seconds", async (t) => {
  freezeTime(t, "2026-12-04T13:37:52.000Z"); // 14:37:52 in Vienna: the widest day clock ends at x26
  const { scene, ctx } = await clockScene(t, { call_topic: CALL });
  ctx.handlers.get(CALL)(callMsg("unterwegs", "2026-12-04T13:37:40.000Z"));
  let app;
  await scene.render({ setBrightness: async () => {}, drawCustom: async (payload) => { app = payload; } });
  const { frame } = rasterizeAwtrixApp(app);
  const lit = (x, y) => frame.rgb.subarray((y * 32 + x) * 3, (y * 32 + x) * 3 + 3).some((v) => v > 0);
  const green = [];
  for (let y = 0; y < 8; y++) for (let x = 27; x < 32; x++) if (lit(x, y)) green.push([x, y]);
  assert.deepEqual(green, [[31, 3], [28, 4], [30, 4], [29, 5]], "exactly the check's four pixels at x27–31");
  for (let y = 0; y < 8; y++) assert.equal(lit(27, y), false, `x27 row ${y} is the gap`);
  let clockEnd = -1;
  for (let y = 0; y < 6; y++) for (let x = 0; x < 27; x++) if (lit(x, y)) clockEnd = Math.max(clockEnd, x);
  assert.equal(clockEnd, 26, "the clock with seconds ends at x26");
});
