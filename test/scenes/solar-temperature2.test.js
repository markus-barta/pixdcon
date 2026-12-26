// PIXD-231: the second scene for the parents' clock. The pictures are stored in test/golden; here is what they do not show.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import scene, { between, daylight } from "../../scenes/ulanzi/solar_temperature2.js";
import { rasterizeAwtrixApp } from "../../src/drivers/awtrix-raster.js";

const MINUTE = 60_000;
const NOON = Date.parse("2026-12-27T12:00:00+01:00");
const HEAT = scene.settingsSchema.temperature_topic.default;
const SOLAR = scene.settingsSchema.solar_topic.default;
const QUIET = { transition: "none", motion: false };
const PLAN = scene.settingsSchema.plan_topic.default;
const only = (key, more = {}) => ({ ...Object.fromEntries(Object.keys(scene.settingsSchema).filter((one) => one.endsWith("_s")).map((one) => [one, 0])), [`${key}_s`]: 5, ...QUIET, ...more });

async function start(t, values = {}, { now = NOON, folder } = {}) {
  const dir = folder ?? (await mkdtemp(join(tmpdir(), "solar2-")));
  t.mock.timers.enable({ apis: ["Date"], now });
  const listeners = new Map();
  let current = values;
  let changed = () => {};
  const own = Object.create(scene);
  own._boilerStatePath = join(dir, "scene.json");
  const context = {
    settings: { all: () => current, subscribe: (cb) => ((changed = cb), () => {}) },
    mqtt: { subscribe: (topic, cb) => listeners.set(cb, topic), unsubscribeAll: () => listeners.clear() },
    logger: { warn: (text) => assert.fail(text) },
  };
  await own.init(context);
  t.after(async () => {
    await own._files; // nothing is written into a folder that is gone
    if (!folder) await rm(dir, { recursive: true, force: true });
  });
  const send = (topic, message, retain = false) => {
    for (const [cb, one] of [...listeners]) if (one === topic) cb(typeof message === "string" ? message : JSON.stringify(message), topic, { retain });
  };
  const frame = async () => {
    const apps = [];
    const wait = await own.render({ drawCustom: async (app) => { apps.push(app); } });
    assert.equal(apps.length, 1);
    const { frame: picture, unsupported } = rasterizeAwtrixApp(apps[0]);
    assert.deepEqual(unsupported, []);
    const px = apps[0].draw[0].db[4];
    assert.ok(px.length === 256 && px.every((one) => Number.isInteger(one) && one >= 0 && one <= 0xffffff));
    assert.ok(wait > 0);
    return { px, wait, picture };
  };
  const at = (ms) => t.mock.timers.setTime(ms);
  /** Which pages come in `ms`, each once per turn. */
  const pages = async (ms) => {
    const seen = [];
    for (const end = Date.now() + ms; Date.now() < end;) {
      const { wait } = await frame();
      if (seen.at(-1) !== own._page.key) seen.push(own._page.key);
      at(Date.now() + wait);
    }
    return seen;
  };
  return { own, context, dir, send, frame, at, pages, set: (next) => { current = next; changed(next); } };
}
const good = { power_w: 1840, today_kwh: 11.22, total_kwh: 92492 };
const degrees = { 1: 2.5, 4: 19.2, 6: 39.9 };
const row = (px, y) => px.slice(y * 32, y * 32 + 32);

test("pages: order, seconds, and 0 leaves one out", async (t) => {
  const s = await start(t, { ...QUIET, water_s: 3, total_s: 0 });
  s.send(HEAT, degrees);
  s.send(SOLAR, good);
  assert.deepEqual(await s.pages(32_000), ["outside", "water", "power", "today", "curve"]);
  s.set(only("clock"));
  assert.deepEqual((await s.pages(20_000)).slice(-1), ["clock"]);
  s.set({ ...only("clock"), clock_s: 0 });
  assert.equal((await s.frame()).px.filter(Boolean).length, 6, "no page at all: two dashes");
});

test("power: left out while the sun gives nothing, but not when the data is missing", async (t) => {
  const s = await start(t, { ...QUIET, curve_s: 0 });
  s.send(HEAT, degrees);
  s.send(SOLAR, { ...good, power_w: 0 });
  assert.deepEqual(await s.pages(20_000), ["outside", "today", "total"]);
  s.send(SOLAR, { ...good, power_w: null });
  assert.ok((await s.pages(28_000)).includes("power"));
  s.set({ ...QUIET, curve_s: 0, rest_at_zero: false });
  s.send(SOLAR, { ...good, power_w: 0 });
  assert.ok((await s.pages(28_000)).includes("power"));
});

test("old values are never shown: silence, a frozen inverter, a retained message", async (t) => {
  const s = await start(t, only("power"));
  const dashes = (px) => px.filter((one) => one === 0x808080).length === 6;
  s.send(SOLAR, good, true);
  assert.ok(dashes((await s.frame()).px), "retained");
  s.send(SOLAR, good);
  assert.ok(!dashes((await s.frame()).px));
  s.at(NOON + 5 * MINUTE + 1);
  assert.ok(dashes((await s.frame()).px), "silent for more than 5 minutes");
  for (let i = 6; i <= 27; i++) {
    s.at(NOON + i * MINUTE);
    s.send(SOLAR, good);
  }
  assert.ok(dashes((await s.frame()).px), "the same numbers for more than 20 minutes in the sun");
  s.send(SOLAR, { ...good, power_w: 1841 });
  assert.ok(!dashes((await s.frame()).px));
  s.set(only("outside"));
  assert.ok(dashes((await s.frame()).px), "no temperature yet");
  for (const broken of ["", "7", "null", "[1]", { 1: "" }, { 1: true }, {}]) {
    s.send(HEAT, broken);
    assert.ok(dashes((await s.frame()).px), JSON.stringify(broken));
  }
  s.send(HEAT, degrees);
  assert.ok(!dashes((await s.frame()).px));
});

test("every page fits, whatever is chosen: nothing is cut off at an edge", async (t) => {
  const s = await start(t);
  // The lit columns without the empty edges: a line cut off on the right looks different when it stands on the right.
  const shape = async (values) => {
    s.set(values);
    const { px } = await s.frame();
    const columns = Array.from({ length: 32 }, (_, x) => Array.from({ length: 8 }, (_row, y) => px[y * 32 + x]).join());
    const lit = columns.map((one) => /[1-9]/.test(one));
    return columns.slice(lit.indexOf(true), lit.lastIndexOf(true) + 1);
  };
  for (const page of ["outside", "inside", "water", "power", "today", "total", "money", "clock"])
    for (const icons of ["auto", "always", "never"])
      for (const units of [true, false])
        for (const [heat, power, today, total] of [[-20.5, 5500, 48.8, 99_949], [38.8, 8, 0, 123_456], [5, 12_345, 100.4, 5], [null, null, null, null]]) {
          s.send(HEAT, { 1: heat, 4: heat, 6: heat });
          s.send(SOLAR, { power_w: power, today_kwh: today, total_kwh: total });
          const more = { icons, units, bars: false, trend: false, rest_at_zero: false, price_source: "fixed" };
          const left = await shape(only(page, { ...more, align: "left" }));
          assert.deepEqual(await shape(only(page, { ...more, align: "right" })), left, `${page} ${icons} ${units} ${power}`);
          assert.deepEqual(await shape(only(page, { ...more, align: "center" })), left, `${page} ${icons} ${units} ${power}`);
        }
});

test("the line: what does not fit goes, and the icon does not come and go with the number", async (t) => {
  const s = await start(t, only("power", { bars: false }));
  const colored = async (color) => (await s.frame()).px.filter((one) => one === color).length;
  const sun = async () => { const { px } = await s.frame(); return px.slice(3 * 32, 4 * 32).filter(Boolean).length; };
  for (const power of [5, 50, 500, 5000]) {
    s.send(SOLAR, { ...good, power_w: power });
    assert.ok(await colored(0xffffd5) > 0, "the unit is there");
    assert.ok(await sun() > 4);
  }
  s.set(only("today", { bars: false }));
  s.send(SOLAR, { ...good, today_kwh: 1.1 });
  assert.ok(await colored(0xffffd5) > 0, "auto keeps kWh");
  s.set(only("today", { bars: false, icons: "always" }));
  assert.equal(await colored(0xffffd5), 0, "always rather has the sun");
});

test("the bar is the share of the peak and of the goal", async (t) => {
  const s = await start(t, only("power", { peak_w: 4000, solar_colors: "one" }));
  const full = async () => row((await s.frame()).px, 7).filter((one) => one === 0x00ff00).length;
  for (const [power, length] of [[0, 0], [1000, 8], [4000, 32], [9000, 32]]) {
    s.send(SOLAR, { ...good, power_w: power });
    s.set(only("power", { peak_w: 4000, solar_colors: "one", rest_at_zero: false }));
    assert.equal(await full(), length, `${power} W`);
  }
  s.set(only("today", { goal_kwh: 20, solar_colors: "one" }));
  s.send(SOLAR, { ...good, today_kwh: 10 });
  assert.equal(await full(), 16);
  s.set(only("today", { goal_kwh: 20, solar_colors: "one", bars: false }));
  assert.equal(await full(), 0);
});

test("goal and forecast are Home Assistant's, also retained; without a goal the setting's", async (t) => {
  const s = await start(t, only("today", { goal_kwh: 20, solar_colors: "one" }));
  const BLUE = 0x40a0ff;
  const bar = async () => row((await s.frame()).px, 7);
  const full = async () => (await bar()).filter((one) => one === 0x00ff00).length;
  s.send(SOLAR, { ...good, today_kwh: 5 });
  assert.equal(await full(), 8);
  s.send(PLAN, { goal_kwh: 10, forecast_today_kwh: 7.5, forecast_tomorrow_kwh: 3.4 }, true);
  assert.equal(await full(), 16);
  assert.equal((await bar()).indexOf(BLUE), 23, "three quarters of the bar");
  s.set({ ...QUIET, curve_s: 0 });
  assert.ok((await s.pages(40_000)).includes("forecast"));
  s.set(only("forecast"));
  assert.equal(s.own._expected(Date.now()), 7.5);
  assert.equal(row((await s.frame()).px, 7).filter(Boolean).length, 12, "every second pixel up to three quarters");
  s.at(NOON + 5 * 60 * MINUTE);
  assert.equal(s.own._expected(Date.now()), 3.4, "after sunset it is tomorrow's");
  s.at(NOON + 24 * 60 * MINUTE);
  assert.equal(s.own._expected(Date.now()), null, "yesterday's forecast is not today's");
  assert.equal(s.own._planned("goal_kwh", Date.now()), 10, "the goal stays");
  s.set(only("today", { goal_kwh: 20, solar_colors: "one" }));
  for (const none of [{ goal_kwh: null }, { goal_kwh: 0 }, { goal_kwh: -3, forecast_today_kwh: "x" }, {}]) {
    s.send(SOLAR, { ...good, power_w: 1500, today_kwh: 5 }); // not yesterday's numbers again: those would be old
    s.send(PLAN, none);
    assert.equal(await full(), 8, JSON.stringify(none));
    assert.ok(!(await bar()).includes(BLUE));
  }
});

test("euros: every hour's yield at aWATTar's price of that hour, asked for once a day", async (t) => {
  const midnight = new Date(NOON).setHours(0, 0, 0, 0);
  const asked = [];
  let answer = () => ({ ok: false, status: 503 });
  t.mock.method(globalThis, "fetch", async (url) => { asked.push(String(url)); return answer(); });
  const s = await start(t, only("money"), { now: midnight + 10 * 60 * MINUTE });
  const warned = [];
  s.own._context = { ...s.own._context, logger: { warn: (text) => warned.push(text) } };
  const worth = (kwh = 10) => { const euros = s.own._worth(kwh, Date.now()); return euros === null ? null : Math.round(euros * 1000) / 1000; };
  const sun = (hour, watts) => { s.at(midnight + hour * 60 * MINUTE); s.send(SOLAR, { ...good, power_w: watts, today_kwh: hour }); };

  sun(10, 1000);
  await s.frame();
  await s.own._asked;
  assert.equal(worth(), null, "no prices yet: dashes");
  assert.equal(warned.length, 1);
  await s.frame();
  assert.equal(asked.length, 1, "not asked again at once");

  const rows = Array.from({ length: 24 }, (_, hour) => ({ start_timestamp: midnight + hour * 60 * MINUTE, end_timestamp: 0, marketprice: hour === 10 ? 100 : hour === 11 ? -20 : 50, unit: "Eur/MWh" }));
  answer = () => ({ ok: true, json: async () => ({ data: rows }) });
  sun(10.6, 1000);
  await s.frame();
  await s.own._asked;
  assert.equal(asked.length, 2);
  assert.match(asked[1], new RegExp(`^https://api\\.awattar\\.at/v1/marketdata\\?start=${midnight}&end=${midnight + 24 * 60 * MINUTE}$`));
  assert.equal(worth(), 1, "10 kWh at 10 ct");
  sun(11, 2000);
  assert.equal(worth(), 0.4, "half of it at 10 ct, half at -2 ct");
  s.set(only("money", { price_source: "fixed", cent_per_kwh: 12 }));
  assert.equal(worth(), 1.2);
  s.set(only("money"));
  await s.frame();
  assert.equal(asked.length, 2);

  s.own._history.steps = [];
  assert.equal(worth(), 0.478, "the course of the day is not known: the mean of the 9 bright hours, 43/9 ct");
  assert.equal(worth(0), 0);
  s.at(midnight + 34 * 60 * MINUTE);
  assert.equal(worth(), null, "yesterday's prices are not today's");

  for (const broken of [{}, { data: [] }, { data: [{ start_timestamp: 1 }] }, null]) {
    answer = () => ({ ok: true, json: async () => broken });
    s.at(Date.now() + 31 * MINUTE);
    await s.frame();
    await s.own._asked;
    assert.equal(worth(), null);
  }
  const before = asked.length;
  s.at(Date.now() + 31 * MINUTE);
  s.set(only("today"));
  await s.frame();
  s.set(only("money", { price_source: "fixed" }));
  await s.frame();
  assert.equal(asked.length, before, "nobody asks for prices that are not shown");
});

test("the arrow: half a degree within the hour, up, down and neither", async (t) => {
  const s = await start(t, only("outside"));
  const arrow = async (now, before) => {
    s.own._past = new Map([["1", [{ at: Date.now() - 50 * MINUTE, value: before }]]]);
    s.own._temperature = { message: { 1: now }, at: Date.now() };
    const { px } = await s.frame();
    return px.includes(0xff6030) ? 1 : px.includes(0x40a0ff) ? -1 : 0;
  };
  assert.equal(await arrow(3, 2), 1);
  assert.equal(await arrow(2, 3), -1);
  assert.equal(await arrow(3, 2.6), 0);
  s.own._past = new Map();
  s.send(HEAT, degrees);
  assert.ok(!(await s.frame()).px.includes(0xff6030), "nothing known of an hour ago");
});

test("the curve is kept over a restart, a new day begins empty, the best day stays", async (t) => {
  const s = await start(t, only("curve"));
  for (let i = 0; i < 12; i++) {
    s.at(NOON + i * 5 * MINUTE);
    s.send(SOLAR, { ...good, power_w: 1000 + i * 100, today_kwh: 5 + i / 10 });
  }
  const before = (await s.frame()).px;
  await s.own.destroy(s.context);
  t.mock.timers.reset();

  const again = await start(t, only("curve"), { now: NOON + 56 * MINUTE, folder: s.dir });
  assert.deepEqual((await again.frame()).px, before);
  const tomorrow = NOON + 24 * 60 * MINUTE;
  again.at(tomorrow);
  again.send(SOLAR, { ...good, power_w: 700, today_kwh: 0.3 });
  assert.equal(again.own._history.best, 6.1);
  assert.equal(again.own._history.days, 1);
  assert.equal(again.own._history.steps.filter(Boolean).length, 1);
  await again.own.destroy(again.context);
  t.mock.timers.reset();

  // Away for days: the last day counts for the record, its curve is not today's.
  const later = await start(t, only("curve"), { now: tomorrow + 3 * 24 * 60 * MINUTE, folder: s.dir });
  later.send(SOLAR, { ...good, today_kwh: 2 });
  assert.equal(later.own._history.days, 2);
  assert.equal(later.own._history.steps.filter(Boolean).length, 1);
});

test("a damaged history file does not stop the scene", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "solar2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await start(t, only("curve"), { folder: dir });
  const file = first.own._file(SOLAR);
  t.mock.timers.reset();
  for (const text of ["", "{", "[]", "null", '{"day":5,"steps":"x","best":"y"}', '{"day":"2026-12-27","steps":[null,"a",-5,{}],"best":-1}']) {
    await writeFile(file, text);
    const s = await start(t, only("curve"), { folder: dir });
    s.send(SOLAR, good);
    assert.ok((await s.frame()).px.some(Boolean), text);
    await s.own.destroy(s.context);
    assert.equal(JSON.parse(await readFile(file, "utf8")).day, "2026-12-27");
    t.mock.timers.reset();
  }
});

test("gold only after a week and only above the best day", async (t) => {
  const s = await start(t, only("today"));
  s.send(SOLAR, good);
  const golden = async (best, days) => {
    Object.assign(s.own._history, { best, days });
    return (await s.frame()).px.includes(0xffd21a);
  };
  assert.equal(await golden(10, 6), false);
  assert.equal(await golden(10, 7), true);
  assert.equal(await golden(12, 30), false);
});

test("transitions: smooth on a fast display, at once on a slow one, from the first picture to the second", async (t) => {
  const s = await start(t, { ...only("outside"), total_s: 5, transition: "up", transition_ms: 600 });
  s.send(HEAT, degrees);
  s.send(SOLAR, good);
  const first = (await s.frame()).px;
  s.at(NOON + 5000);
  assert.deepEqual((await s.frame()).px, first, "it starts where the last page ended");
  let frames = 0;
  while (s.own._from) {
    s.at(Date.now() + 90);
    const { wait } = await s.frame();
    if (s.own._from) assert.equal(wait, 40);
    frames++;
  }
  assert.ok(frames >= 6 && frames <= 8, `${frames} frames`);
  const second = (await s.frame()).px;
  assert.notDeepEqual(second, first);

  s.at(NOON + 10_000);
  await s.frame();
  s.at(NOON + 10_500); // minFrameMs 500
  assert.deepEqual((await s.frame()).px, first);
  assert.equal(s.own._from, null);

  for (const kind of ["up", "left", "fade"]) {
    assert.deepEqual(between(first, second, kind, 0), first, kind);
    assert.deepEqual(between(first, second, kind, 1), second, kind);
    assert.ok(between(first, second, kind, 0.4).every((one) => Number.isInteger(one) && one >= 0 && one <= 0xffffff));
  }
});

test("a clock set back does not hold a page", async (t) => {
  const s = await start(t, { ...QUIET, curve_s: 0 });
  s.send(HEAT, degrees);
  s.send(SOLAR, good);
  await s.frame();
  s.at(NOON - 60 * MINUTE);
  const { wait } = await s.frame();
  assert.ok(wait <= 7000);
  s.at(NOON - 60 * MINUTE + 7000);
  await s.frame();
  assert.equal(s.own._page.key, "power");
});

test("sunrise and sunset are right to a few minutes over the year", () => {
  // Graz, from the almanac.
  for (const [day, rise, set] of [["2026-03-20", "06:02", "18:09"], ["2026-06-21", "05:03", "20:57"], ["2026-09-23", "06:45", "18:53"], ["2026-12-21", "07:40", "16:11"]]) {
    const sun = daylight(new Date(`${day}T12:00:00`).getTime());
    const minutes = (ms) => { const [h, m] = new Date(ms).toLocaleTimeString("de-AT", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" }).split(":"); return h * 60 + Number(m); };
    const wanted = (text) => { const [h, m] = text.split(":"); return h * 60 + Number(m); };
    assert.ok(Math.abs(minutes(sun.rise) - wanted(rise)) <= 6, `${day} rise ${minutes(sun.rise) - wanted(rise)}`);
    assert.ok(Math.abs(minutes(sun.set) - wanted(set)) <= 6, `${day} set ${minutes(sun.set) - wanted(set)}`);
  }
});

test("every setting is used, has a plain name and a default within its limits", async () => {
  const source = await readFile(new URL("../../scenes/ulanzi/solar_temperature2.js", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("async init(context)"));
  for (const [key, field] of Object.entries(scene.settingsSchema)) {
    assert.ok(key.endsWith("_s") ? code.includes("cfg[`${key}_s`]") : code.includes(key), `${key} is used`);
    assert.ok(field.label && (field.group === "Sources" || !field.label.includes("_")), key);
    if (field.type === "enum") assert.ok(field.options.some((one) => one.value === field.default), key);
    if (field.min !== undefined) assert.ok(field.default >= field.min && field.default <= field.max, key);
  }
});
