// PIXD-228: the clock of Markus's father. The four pictures are what the real display (AWTRIX 0.98) showed under the
// Node-RED flow on 2026-12-26 at 20:27, read back from it; the scene has to give the same pixels.
import assert from "node:assert/strict";
import test from "node:test";
import scene from "../../scenes/ulanzi/solar_temperature.js";
import { rasterizeAwtrixApp } from "../../src/drivers/awtrix-raster.js";

const MINUTE = 60_000;
const PAGE = 7000;
const START = Math.ceil(Date.parse("2026-12-26T11:00:00Z") / (4 * PAGE)) * 4 * PAGE; // the first page begins
const TEMPERATURE = scene.settingsSchema.temperature_topic.default;
const SOLAR = scene.settingsSchema.solar_topic.default;

const REAL = {
  temperature: [
    ".AAA...AAA..............BB..B...",
    "...A...A.A..............BB.B.B..",
    ".AAA...AAA.................B....",
    ".A.......A.................B.B..",
    ".AAA.A.AAA..................B...",
  ],
  today: [
    "..A...A....AAA...B...B...B.B....",
    ".AA..AA......A...B.B.B...B.BB...",
    "..A...A....AAA...BB..B...B.B.B..",
    "..A...A....A.....BB..B.B.B.B.B..",
    ".AAA.AAA.A.AAA...B.B..B.B..B.B..",
  ],
  now: [
    "...AAA...............B...B......",
    "...A.A...............B...B......",
    "...A.A...............B...B......",
    "...A.A...............B.B.B......",
    "...AAA................B.B.......",
  ],
  total: [
    ".AAA.AAA...AAA...B...B.B...B.B..",
    ".A.A...A...A.....BB.BB.B...B.BB.",
    ".AAA.AAA...AAA...B.B.B.B...B.B.B",
    "...A.A.......A...B...B.B.B.B.B.B",
    ".AAA.AAA.A.AAA...B...B..B.B..B.B",
  ],
};

/** The app as the display draws it: value pixels A, unit pixels B, and the value's colour. */
function shown(app) {
  const { frame, unsupported } = rasterizeAwtrixApp(app);
  assert.deepEqual(unsupported, []);
  let color = null;
  const rows = Array.from({ length: 8 }, (_, y) =>
    Array.from({ length: 32 }, (_, x) => {
      const hex = `#${Buffer.from(frame.rgb.subarray((y * 32 + x) * 3, (y * 32 + x) * 3 + 3)).toString("hex").toUpperCase()}`;
      if (hex === "#000000") return ".";
      if (hex === "#FFFFD5") return "B";
      color = hex;
      return "A";
    }).join(""),
  );
  assert.equal(rows[0] + rows[6] + rows[7], ".".repeat(96));
  return { rows: rows.slice(1, 6), color };
}

async function start(t, values = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const listeners = [];
  let current = values;
  let changed = () => {};
  const context = {
    settings: { all: () => current, subscribe: (cb) => ((changed = cb), () => {}) },
    mqtt: { subscribe: (topic, cb) => listeners.push({ topic, cb }), unsubscribeAll: () => listeners.splice(0) },
  };
  const own = Object.create(scene);
  await own.init(context);
  const send = (topic, message, retain = false) => {
    for (const one of [...listeners]) if (one.topic === topic) one.cb(typeof message === "string" ? message : JSON.stringify(message), topic, { retain });
  };
  /** One round of all pages; the clock ends where the next round begins. */
  const round = async (pages = 4) => {
    const apps = [];
    for (let i = 0; i < pages; i++) {
      let wait = 0;
      wait = await own.render({ drawCustom: async (app) => { apps.push(app); } });
      t.mock.timers.setTime(Date.now() + wait);
    }
    return apps;
  };
  const texts = async (pages) => (await round(pages)).map((app) => app.draw[0].dt[2]);
  return { own, context, listeners, send, round, texts, at: (ms) => t.mock.timers.setTime(START + ms), set: (next) => { current = next; changed(next); } };
}

const sun = (power_w, today_kwh = 11.2, total_kwh = 92_515) => ({ power_w, today_kwh, total_kwh });

test("PIXD-228: the four pages have the pixels and colours of the real clock, in its order", async (t) => {
  const r = await start(t);
  r.send(TEMPERATURE, { 0: 35.875, 1: 2.875, 2: 17.5, rssi: -52 });
  r.send(SOLAR, sun(0));
  const pages = (await r.round()).map(shown);
  assert.deepEqual(pages.map((page) => page.rows), [REAL.temperature, REAL.today, REAL.now, REAL.total]);
  assert.deepEqual(pages.map((page) => page.color), ["#1E90FF", "#00FF00", "#FF0000", "#FFDB15"]);
});

test("PIXD-228: green begins above the limits, as in the flow, and the limits are settings", async (t) => {
  const r = await start(t, { temperature_topic: "" });
  const colors = (message) => { r.send(SOLAR, message); return r.own._pages(Date.now()).slice(0, 2).map((app) => shown(app).color); };
  assert.deepEqual(colors(sun(1500, 5)), ["#FF0000", "#FF0000"]);
  assert.deepEqual(colors(sun(1501, 5.1)), ["#00FF00", "#00FF00"]);
  r.set({ temperature_topic: "", green_today_kwh: 10, green_power_w: 3000 });
  assert.deepEqual(colors(sun(2900, 9)), ["#FF0000", "#FF0000"]);
});

test("PIXD-228: nothing yet, a missing value and five silent minutes are two dashes, never an old number", async (t) => {
  const r = await start(t);
  assert.deepEqual(await r.texts(), ["--", "--", "--", "--"]);
  r.send(TEMPERATURE, { 0: 35, rssi: -52 });
  r.send(SOLAR, { power_w: null, today_kwh: 3.14, total_kwh: "unavailable" });
  assert.deepEqual(await r.texts(), ["--", "3.1", "--", "--"]);
  r.send(TEMPERATURE, { 1: -12.34 });
  r.send(SOLAR, sun(850.4));
  assert.deepEqual(await r.texts(), ["-12.3", "11.2", "850", "92.5"]);
  r.at(4 * MINUTE);
  assert.ok(!(await r.texts()).includes("--"), "four minutes are not old");
  r.at(7 * MINUTE);
  assert.deepEqual(await r.texts(), ["--", "--", "--", "--"]);
});

test("PIXD-228: a sender that only repeats itself in daylight is old after 20 minutes, a night at 0 W is not", async (t) => {
  const r = await start(t, { temperature_topic: "" });
  const power = (watts, minutes) => {
    const from = Date.now();
    for (let m = 0; m <= minutes; m++) { t.mock.timers.setTime(from + m * MINUTE); r.send(SOLAR, sun(watts)); }
    return r.own._pages(Date.now())[1].draw[0].dt[2];
  };
  assert.equal(power(1840, 19), "1840");
  assert.equal(power(1840, 5), "--");
  assert.equal(power(1835, 1), "1835", "a new number brings the page back at once");
  assert.equal(power(0, 600), "0");
});

test("PIXD-228: a retained message, one that is no JSON object, and an old topic are not heard", async (t) => {
  const r = await start(t);
  r.send(SOLAR, sun(500), true);
  for (const message of ["", "null", "12", "unavailable", "{"]) r.send(TEMPERATURE, message);
  assert.deepEqual(await r.texts(), ["--", "--", "--", "--"]);
  r.set({ solar_topic: "other/solar" });
  r.send(SOLAR, sun(500));
  assert.equal((await r.texts())[2], "--");
  r.send("other/solar", sun(600));
  assert.equal((await r.texts())[2], "600");
});

test("PIXD-228: every value stays clear of its unit, also from 100 MWh on", async (t) => {
  const r = await start(t);
  r.send(TEMPERATURE, { 1: -20.5 });
  for (const total of [99_940, 99_960, 123_456]) {
    r.send(SOLAR, sun(5500, 88.8, total));
    for (const app of await r.round()) {
      const [value, unit] = app.draw.map((command) => command.dt);
      const { frame } = rasterizeAwtrixApp({ draw: [{ dt: value }] });
      const last = Math.max(...Array.from({ length: 32 }, (_, x) => x).filter((x) => [1, 2, 3, 4, 5].some((y) => frame.rgb[(y * 32 + x) * 3] || frame.rgb[(y * 32 + x) * 3 + 1] || frame.rgb[(y * 32 + x) * 3 + 2])));
      assert.ok(last < unit[0] - 1, `${value[2]} ends at ${last}, ${unit[2]} begins at ${unit[0]}`);
    }
  }
});

test("PIXD-228: pages without a source are left out, seconds per page count, and the end releases MQTT", async (t) => {
  const r = await start(t, { solar_topic: " ", page_seconds: 10 });
  r.send(TEMPERATURE, { 1: 21 });
  t.mock.timers.setTime(START + 3000);
  assert.equal(await r.own.render({ drawCustom: async () => {} }), 10_000 - ((START + 3000) % 10_000));
  assert.deepEqual(await r.texts(2), ["21", "21"]);
  r.set({ solar_topic: "", temperature_topic: "" });
  assert.deepEqual(await r.texts(1), ["--"]);
  await r.own.destroy(r.context);
  assert.equal(r.listeners.length, 0);
});
