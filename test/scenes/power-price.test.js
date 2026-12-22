// PIXD-203: power_price, what the stored pictures (test/golden) do not show: the hours it counts, and where its data comes from.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import powerPrice, { countSolar, keptDays, moonPhase, pricesFromAwattar, pricesFromTopic, sameTimeOn, shownHours, sunset } from "../../scenes/pixoo/power_price.js";
import { memoryPixooSurface } from "../helpers/pixoo-surface.js";

const HOUR = 3_600_000;
const PRICE = powerPrice.settingsSchema.price_topic.default;
const SOLAR = powerPrice.settingsSchema.solar_topic.default;
const BATTERY = powerPrice.settingsSchema.battery_topic.default;

function vienna(t) {
  const previous = process.env.TZ;
  process.env.TZ = "Europe/Vienna";
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
}

/** Hourly rows as Home Assistant sends them. */
const topicList = (from, prices) => JSON.stringify(prices.map((ct, i) => ({ start_time: new Date(Date.parse(from) + i * HOUR).toISOString(), price_per_kwh: ct / 100 })));

async function setup(t, { instant, settings = {}, web = () => null, saved = null, state = null }) {
  vienna(t);
  if (instant) t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse(instant) });
  const asked = [];
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(new URL(url).host);
    urls.push(String(url));
    const body = web(String(url));
    if (!body) throw new Error("no answer");
    return new Response(JSON.stringify(body));
  });
  const subscriptions = [];
  const warnings = [];
  // The chosen past day, as state/scene-history.js hands it to the scene.
  const reports = [];
  let chosen = null;
  let tell = () => {};
  const history = { get day() { return chosen; }, subscribe: (cb) => ((tell = cb), () => {}), report: (report) => reports.push(report) };
  let current = { ...settings };
  let changed = () => {};
  const context = {
    history,
    logger: { info() {}, debug() {}, error() {}, warn: (text) => warnings.push(text) },
    settings: { all: () => current, subscribe: (cb) => ((changed = cb), queueMicrotask(() => cb(current)), () => {}) }, // as pixdcon does: a moment later
    // As the gateway does: after unsubscribeAll nothing subscribes again.
    mqtt: { released: false, subscribe(topic, cb) { if (!this.released) subscriptions.push({ topic, cb }); }, unsubscribeAll() { this.released = true; subscriptions.length = 0; } },
  };
  const scene = Object.create(powerPrice);
  const own = !state;
  const dir = state ?? (await fs.mkdtemp(join(tmpdir(), "pixdcon-power-")));
  const old = join(dir, "power_price-solar.json");
  const fileOf = (topic) => join(dir, `power_price-solar-${createHash("sha256").update(topic).digest("hex").slice(0, 12)}.json`);
  scene._boilerStatePath = old;
  if (saved !== null) await fs.writeFile(old, typeof saved === "string" ? saved : JSON.stringify(saved));
  let alive = true;
  const destroy = async () => {
    if (alive) await scene.destroy(context);
    alive = false;
  };
  t.after(async () => {
    await destroy();
    if (own) await fs.rm(dir, { recursive: true, force: true });
  });
  await scene.init(context);
  const device = await memoryPixooSurface();
  device.setBrightness = async () => {};
  device.push = async () => {};
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); };
  /** The picture, or a part of it, as text. */
  const area = async (x0 = 0, y0 = 0, x1 = 64, y1 = 64) => {
    await scene.render(device);
    const pixels = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) pixels.push(Array.from(device.buf.slice((y * 64 + x) * 3, (y * 64 + x) * 3 + 3)).join());
    return pixels.join(" ");
  };
  return {
    scene, device, asked, urls, warnings, reports, dir, old, destroy, settle, area,
    read: async (topic = SOLAR) => JSON.parse(await fs.readFile(fileOf(topic), "utf8")),
    /** Until the solar files are read and written. */
    idle: () => scene._files,
    choose: async (day) => { chosen = day; tell(day); await settle(); },
    send: (topic, payload, retain = false) => { for (const s of [...subscriptions]) if (s.topic === topic) s.cb(payload, topic, { retain }); },
    set: (values) => { current = { ...current, ...values }; changed(current); },
    pixel: (x, y) => Array.from(device.buf.slice((y * 64 + x) * 3, (y * 64 + x) * 3 + 3)),
  };
}

test("power_price reads both price lists in ct per hour, averages quarter hours and leaves out what is no price", (t) => {
  vienna(t);
  const hour = Date.parse("2026-12-22T10:00:00+01:00") / HOUR;
  const topic = pricesFromTopic(JSON.stringify([
    { start_time: "2026-12-22T10:00:00+01:00", price_per_kwh: 0.1 },
    { start_time: "2026-12-22T10:30:00+01:00", price_per_kwh: 0.2 },
    { start_time: "2026-12-22T11:00:00+01:00", price_per_kwh: null },
    { start_time: "later", price_per_kwh: 0.3 },
    null,
  ]));
  assert.deepEqual([...topic].map(([h, ct]) => [h, Math.round(ct * 100)]), [[hour, 1500]]);
  assert.deepEqual([...pricesFromAwattar({ data: [{ start_timestamp: hour * HOUR, marketprice: -45 }, { start_timestamp: (hour + 1) * HOUR }] })], [[hour, -4.5]]);
  for (const broken of ["", "unknown", "{}", "null", "[1]"]) assert.equal(pricesFromTopic(broken).size, 0, broken);
  for (const broken of [null, {}, { data: "x" }, { data: [null] }]) assert.equal(pricesFromAwattar(broken).size, 0);
});

test("power_price shows from midnight, from noon after 12:00, and counts real hours on the days the clocks change", (t) => {
  vienna(t);
  const prices = (from, count) => pricesFromTopic(topicList(from, Array.from({ length: count }, (_, i) => 10 + i)));
  const at = (shown) => shown.find((hour) => hour.now)?.slot;
  const winter = prices("2026-12-22T00:00:00+01:00", 48);
  assert.equal(at(shownHours(winter, new Date("2026-12-22T11:59:00+01:00"))), 11);
  assert.equal(at(shownHours(winter, new Date("2026-12-22T12:00:00+01:00"))), 0);
  assert.equal(shownHours(winter, new Date("2026-12-22T12:00:00+01:00")).length, 26, "tomorrow follows without a gap, to the edge");
  // 29 March 2026 has no hour from 2 to 3; 25 October 2026 has it twice.
  assert.equal(at(shownHours(prices("2026-03-29T00:00:00+01:00", 23), new Date("2026-03-29T10:30:00+02:00"))), 9);
  assert.equal(at(shownHours(prices("2026-10-25T00:00:00+02:00", 25), new Date("2026-10-25T10:30:00+01:00"))), 11);
  const cheap = shownHours(winter, new Date("2026-12-22T09:00:00+01:00")).filter((hour) => hour.cheap);
  assert.deepEqual(cheap.map((hour) => [hour.slot, hour.past]), [[0, true], [1, true], [2, true]]);
  assert.deepEqual(shownHours(new Map(), new Date()), []);
});

test("power_price counts the solar yield per hour from the day's counter", (t) => {
  vienna(t);
  let state = countSolar(null, 1.5, new Date("2026-12-22T10:10:00+01:00"));
  assert.deepEqual([state.last, Math.max(...state.hours)], [1.5, 0], "what came before the first value belongs to no known hour");
  state = countSolar(state, 1.75, new Date("2026-12-22T10:50:00+01:00"));
  state = countSolar(state, 2.25, new Date("2026-12-22T11:05:00+01:00"));
  assert.deepEqual([state.hours[10], state.hours[11]], [0.25, 0.5]);
  state = countSolar(state, 0, new Date("2026-12-23T00:00:20+01:00"));
  state = countSolar(state, 0.5, new Date("2026-12-23T08:30:00+01:00"));
  assert.deepEqual([state.day, state.hours[8], state.hours[10], state.last], ["2026-12-23", 0.5, 0, 0.5], "a new day starts empty");
});

test("power_price knows the moon: full on 24 December 2026, new on 9 December 2026", () => {
  assert.ok(Math.abs(moonPhase(Date.parse("2026-12-24T01:28:00Z")) - 0.5) < 0.03);
  const fresh = moonPhase(Date.parse("2026-12-09T00:52:00Z"));
  assert.ok(Math.min(fresh, 1 - fresh) < 0.03);
});

test("power_price asks awattar.at only while the topic has no price for this hour", async (t) => {
  const start = Date.parse("2026-12-22T00:00:00+01:00");
  const web = (url) => (url.includes("awattar") ? { data: Array.from({ length: 24 }, (_, i) => ({ start_timestamp: start + i * HOUR, marketprice: 200 })) } : null);
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false }, web });
  s.send(PRICE, topicList("2026-12-22T00:00:00+01:00", Array(24).fill(10)));
  t.mock.timers.tick(20_000);
  await s.settle();
  assert.deepEqual(s.asked, [], "the topic has the price");
  // The next day comes and the topic still has only yesterday: the web is asked, then left alone for half an hour.
  t.mock.timers.tick(14 * HOUR);
  await s.settle();
  assert.ok(s.asked.length > 0 && s.asked.every((host) => host === "api.awattar.at"));
  assert.equal(s.warnings.length, 0, "an answer without this hour is no fault");
});

test("power_price asks awattar.at once for today and once at 14:01 for the next day, and never twice within 30 minutes (PIXD-214)", async (t) => {
  const today = Date.parse("2026-12-22T00:00:00+01:00");
  let known = 24;
  let down = true;
  const times = [];
  const web = (url) => {
    if (!url.includes("awattar")) return null;
    times.push(new Date().toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" }));
    return down ? null : { data: Array.from({ length: known }, (_, i) => ({ start_timestamp: today + i * HOUR, marketprice: 200 })) };
  };
  const s = await setup(t, { instant: "2026-12-22T09:00:00+01:00", settings: { uv_index: false, price_topic: "" }, web });
  const until = async (minutes) => { for (let i = 0; i < minutes * 6; i++) { t.mock.timers.tick(10_000); await s.settle(); } };
  await until(65);
  assert.equal(times.length, 3, `no answer: every 30 min (${times})`);
  down = false;
  await until(30);
  assert.equal(times.length, 4);
  await until(14 * 60 - (9 * 60 + 95)); // 14:00
  assert.equal(times.length, 4, "today is known: nothing to ask for");
  await until(2);
  assert.deepEqual([times.length, times.at(-1)], [5, "14:01"]);
  await until(28);
  assert.equal(times.length, 5, "the next day is late: not before half an hour");
  known = 48;
  await until(3);
  assert.deepEqual([times.length, times.at(-1)], [6, "14:31"]);
  await until(23 * 60); // over midnight, to 13:34 of the next day
  assert.equal(times.length, 6, "both days are known");
});

test("power_price: a changed topic is listened to at once, the old one no more", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false } });
  const all = (ct) => topicList("2026-12-22T00:00:00+01:00", Array(24).fill(ct));
  const height = async () => {
    await s.scene.render(s.device);
    let rows = 0;
    while (rows < 25 && s.pixel(32, 52 - rows)[0] > 70) rows++;
    return rows;
  };
  s.send(PRICE, all(5));
  assert.equal(await height(), 5);
  s.set({ price_topic: "home/other/prices" });
  assert.equal(await height(), 0, "prices of the old topic are gone");
  s.send(PRICE, all(5));
  assert.equal(await height(), 0);
  s.send("home/other/prices", all(8));
  assert.equal(await height(), 8);
  s.set({ bri_day: 50 });
  assert.equal(await height(), 8, "another setting keeps the prices");
});

test("power_price: the switches take away the battery with its charging sign, and the UV index with its request (PIXD-204)", async (t) => {
  const from = Date.parse("2026-12-22T00:00:00+01:00") / 1000;
  const web = (url) => (url.includes("open-meteo") ? { hourly: { time: Array.from({ length: 24 }, (_, i) => from + i * 3600), uv_index: Array(24).fill(3) } } : null);
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", web });
  s.send(PRICE, topicList("2026-12-22T00:00:00+01:00", Array(24).fill(10)));
  await s.settle();
  const uvAsked = () => s.asked.filter((host) => host.includes("open-meteo")).length;
  assert.equal(uvAsked(), 1);
  const area = async (x0, y0, x1, y1) => {
    await s.scene.render(s.device);
    const pixels = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) pixels.push(s.pixel(x, y).join());
    return pixels.join(" ");
  };
  const battery = () => area(21, 2, 45, 8);
  const uv = () => area(43, 21, 55, 26);
  const status = (/** @type {object} */ more) => s.send(powerPrice.settingsSchema.battery_topic.default, JSON.stringify({ USOC: 50, ...more }));
  status({ BatteryCharging: true });
  const on = [await battery(), await uv()];
  s.set({ beside_clock: "nothing", uv_index: false });
  const off = [await battery(), await uv()];
  assert.notEqual(off[0], on[0]);
  assert.notEqual(off[1], on[1]);
  for (const more of [{ BatteryCharging: true }, { BatteryDischarging: true }]) {
    status(more);
    assert.equal(await battery(), off[0], "neither battery nor sign");
  }
  t.mock.timers.tick(2 * HOUR);
  await s.settle();
  assert.equal(uvAsked(), 1, "no request while it is off");
  s.set({ beside_clock: "battery", uv_index: true });
  t.mock.timers.tick(10_000);
  await s.settle();
  assert.equal(uvAsked(), 2);
});

test("power_price keeps the solar hours over a restart of the same day, and starts anew from a broken file", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false } });
  s.send(SOLAR, "unavailable");
  s.send(SOLAR, "1");
  s.send(SOLAR, "1.5");
  await s.destroy();
  const saved = await s.read();
  assert.deepEqual([saved.topic, saved.day, saved.hours[10], saved.last], [SOLAR, "2026-12-22", 0.5, 1.5]);
  const [file, ...more] = await fs.readdir(s.dir);
  assert.deepEqual([/^power_price-solar-[0-9a-f]{12}\.json$/.test(file), more], [true, []], "no temporary file stays");
  const again = await setup(t, { state: s.dir, settings: { uv_index: false } });
  assert.equal(again.scene._plant.solar.hours[10], 0.5);
  await again.destroy();
  await fs.writeFile(join(s.dir, file), '{"day":"2026-12-22","hours":[1]}');
  const anew = await setup(t, { state: s.dir, settings: { uv_index: false } });
  assert.equal(anew.scene._plant.solar, null);
});

// --- a past day (PIXD-206) -----------------------------------------------------

const DAY = "2026-12-03";
const dayStart = Date.parse("2026-12-03T00:00:00+01:00");
const startOfDay = (day) => Date.parse(`${day}T00:00:00+01:00`);
const awattar = (from, prices) => ({ data: prices.map((ct, i) => ({ start_timestamp: from + i * HOUR, marketprice: ct * 10 })) });
/** 30 ct all day, 85.4 at 10:00, and one hour of the next day that must not be drawn. */
const extreme = awattar(dayStart, Array.from({ length: 25 }, (_, i) => (i === 10 ? 85.4 : 30)));
const keptRow = (day, more = {}) => ({ day, hours: Array.from({ length: 24 }, (_, i) => (i === 11 ? 5 : 0)), last: 5, ...more });

test("power_price draws a past day's prices once fetched, and today's again afterwards to the pixel", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false }, web: (url) => (url.includes(`start=${dayStart}&`) ? extreme : null) });
  s.send(PRICE, topicList("2026-12-22T00:00:00+01:00", Array(24).fill(12)));
  s.send(SOLAR, "2");
  const today = await s.area();
  await s.choose(DAY);
  assert.deepEqual(s.urls, [`https://api.awattar.at/v1/marketdata?start=${dayStart}&end=${dayStart + 48 * HOUR}`]);
  assert.deepEqual(s.reports, [{ day: DAY, state: "ready" }]);
  assert.notEqual(await s.area(), today);
  // 85.4 ct at 10:00: a full white bar and the twelve red steps to 80 ct above it, not one more (PIXD-217).
  assert.deepEqual(s.pixel(32, 52), [100, 100, 100].map((v) => Math.round(v * 220 / 255)));
  assert.deepEqual([21, 20].map((y) => s.pixel(32, y)[0] > 100 && s.pixel(32, y)[1] === 0), [true, false]);
  const [red, green] = s.pixel(12 + 2 * 24, 50);
  assert.equal(red, green, "in the morning the next day's prices were not known: only the grey grid is there");
  await s.choose(null);
  assert.equal(await s.area(), today);
  await s.choose(DAY);
  assert.equal(s.urls.length, 1, "kept in memory");
  assert.equal(s.reports.length, 2);
});

test("power_price: a past day's afternoon goes on into the next day like today's, to the pixel but for its date", async (t) => {
  const prices = Array.from({ length: 48 }, (_, i) => 5.5 + ((i * 7) % 23)); // no whole ct: 7.000000000000001 would draw one row more
  const parts = [[24, 0, 64, 10], [0, 29, 64, 64]]; // the price, and the chart below the moon
  const cut = (s) => Promise.all(parts.map((part) => s.area(...part)));
  const s = await setup(t, { instant: "2026-12-22T14:15:00+01:00", settings: { uv_index: false, beside_clock: "nothing" }, web: () => awattar(dayStart, [...prices, 99]) });
  s.send(PRICE, topicList("2026-12-22T00:00:00+01:00", prices));
  const today = await cut(s);
  await s.choose(DAY);
  assert.deepEqual(await cut(s), today);
});

test("power_price: without the next day its hours stay empty; without the chosen day there is no data, whatever follows", async (t) => {
  let answer = awattar(dayStart, Array(24).fill(15));
  const s = await setup(t, { instant: "2026-12-22T14:15:00+01:00", settings: { uv_index: false }, web: () => answer });
  const bars = async () => {
    await s.area();
    return Array.from({ length: 26 }, (_, slot) => s.pixel(12 + 2 * slot, 45)).filter(([red, green]) => red !== green).length;
  };
  await s.choose(DAY);
  assert.deepEqual([s.reports.at(-1).state, await bars()], ["ready", 11], "noon to midnight, one of them white");
  answer = awattar(dayStart, Array(24).fill(15));
  await s.choose("2026-12-02");
  assert.deepEqual([s.reports.at(-1).state, await bars()], ["no_data", 0]);
});

test("power_price: a past day's date stands where the clock was, with the year when it is not this one", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false }, web: () => ({ data: [] }) });
  const orange = async () => {
    await s.area();
    const at = [];
    for (let y = 2; y < 7; y++) for (let x = 0; x < 45; x++) if (s.pixel(x, y).join() === "255,176,0") at.push(x);
    return at.length ? [Math.min(...at), Math.max(...at)] : null;
  };
  assert.equal(await orange(), null);
  await s.choose(DAY);
  assert.deepEqual(await orange(), [5, 19]);
  await s.choose("2025-12-24");
  assert.deepEqual(await orange(), [5, 31], "clear of the price, which starts at 39 at the earliest");
  await s.choose(null);
  assert.equal(await orange(), null);
});

test("power_price: live values do not reach a past day's picture, and are there when today is back", async (t) => {
  const uvFrom = Date.parse("2026-12-22T00:00:00+01:00") / 1000;
  const web = (url) => (url.includes("open-meteo") ? { hourly: { time: Array.from({ length: 48 }, (_, i) => uvFrom + i * 3600), uv_index: Array(48).fill(3) } } : extreme);
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { solar_forecast_topic: "f" }, web });
  s.send(PRICE, topicList("2026-12-22T00:00:00+01:00", Array(24).fill(12)));
  await s.settle();
  const before = await s.area();
  await s.choose(DAY);
  const past = await s.area();
  s.send(PRICE, topicList("2026-12-22T00:00:00+01:00", Array(24).fill(5)));
  s.send(SOLAR, "1");
  s.send(SOLAR, "4");
  s.send("f", JSON.stringify(Array(24).fill(2000)));
  s.send(BATTERY, JSON.stringify({ USOC: 90, BatteryCharging: true, Production_W: 3312 }));
  s.send("homeassistant/sun/sun/elevation", "-20");
  for (const solar_view of ["total_history", "now_history", "total_now"]) {
    s.set({ solar_view });
    assert.equal(await s.area(), past, solar_view);
  }
  s.set({ solar_view: "total_history" });
  await s.choose(null);
  assert.notEqual(await s.area(), before);
  assert.deepEqual([s.scene._plant.solar.last, s.scene._plant.solar.hours[10], s.scene._battery.percent], [4, 3, 90]);
});

test("power_price: a day without data and a failed one are said once, never fetched in a loop, and asked for again on request", async (t) => {
  let answer = { data: [] };
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false }, web: () => answer });
  s.send(PRICE, topicList("2026-12-22T00:00:00+01:00", Array(48).fill(12)));
  await s.choose(DAY);
  assert.deepEqual([s.reports.at(-1).day, s.reports.at(-1).state], [DAY, "no_data"]);
  answer = null;
  await s.choose(DAY);
  assert.equal(s.reports.at(-1).state, "failed");
  assert.equal(s.reports.at(-1).message, "awattar.at did not answer.");
  await s.area();
  t.mock.timers.tick(20 * 60_000);
  await s.settle();
  assert.equal(s.urls.length, 2);
  answer = extreme;
  await s.choose(DAY);
  assert.equal(s.reports.at(-1).state, "ready");
});

test("power_price: the answer for a day no longer chosen does not change the picture", async (t) => {
  /** @type {Array<(body: unknown) => void>} */
  const answers = [];
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false } });
  s.send(PRICE, topicList("2026-12-22T00:00:00+01:00", Array(24).fill(12)));
  const today = await s.area();
  t.mock.method(globalThis, "fetch", () => new Promise((resolve) => answers.push((body) => resolve(new Response(JSON.stringify(body))))));
  await s.choose(DAY);
  await s.choose(null);
  answers[0](extreme);
  await s.settle();
  assert.equal(await s.area(), today);
});

test("power_price: a day chosen again before its first answer came is drawn from the second one, whatever the first one was", async (t) => {
  const answers = [];
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false } });
  const chart = () => s.area(10, 21, 64, 53);
  t.mock.method(globalThis, "fetch", () => new Promise((resolve, reject) => answers.push({ reject, send: (body) => resolve(new Response(JSON.stringify(body))) })));
  for (const [first, days] of /** @type {const} */ ([["ready", [DAY, "2026-12-02", DAY]], ["failed", ["2026-11-30", "2026-12-02", "2026-11-30"]]])) {
    answers.length = 0;
    s.reports.length = 0;
    const from = startOfDay(days[0]);
    for (const day of days) await s.choose(day);
    const empty = await chart();
    if (first === "ready") answers[0].send(awattar(from, Array(24).fill(30)));
    else answers[0].reject(new Error("too late"));
    await s.settle();
    assert.deepEqual([s.reports, await chart()], [[], empty], first);
    answers[2].send(awattar(from, Array(24).fill(30)));
    await s.settle();
    assert.deepEqual(s.reports, [{ day: days[0], state: "ready" }], first);
    assert.notEqual(await chart(), empty, first);
  }
});

test("power_price: an answer that is no price list has failed; only a list without the day's prices is no data", async (t) => {
  let answer;
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false }, web: () => answer });
  const row = { start_timestamp: dayStart, marketprice: 90 };
  for (const [body, state] of [[{}, "failed"], [[], "failed"], [{ data: null }, "failed"], [{ data: "x" }, "failed"], [{ data: [null] }, "failed"], [{ data: [{ ...row, marketprice: "90" }] }, "failed"], [{ data: [row, { marketprice: 90 }] }, "failed"],
    [{ data: [] }, "no_data"], [{ data: [{ ...row, start_timestamp: dayStart + 30 * HOUR }] }, "no_data"], [{ data: [row] }, "ready"]]) {
    answer = body;
    await s.choose(DAY);
    assert.equal(s.reports.at(-1).state, state, JSON.stringify(body));
  }
});

test("power_price: a past day has 23 or 25 hours when the clocks change, and the time of day of now", (t) => {
  vienna(t);
  const now = new Date("2026-12-22T02:30:00+01:00");
  assert.equal(sameTimeOn("2026-03-29", now).toISOString(), "2026-03-29T01:30:00.000Z", "2:30 did not exist: 3:30");
  assert.equal(sameTimeOn("2026-10-25", now).toISOString(), "2026-10-25T00:30:00.000Z", "2:30 came twice: the first");
  assert.equal(sameTimeOn("2026-12-03", now).toISOString(), "2026-12-03T01:30:00.000Z");
});

test("power_price asks for exactly the 25 hours of 25 October, and draws them all", async (t) => {
  const from = Date.parse("2026-10-25T00:00:00+02:00");
  const s = await setup(t, { instant: "2026-12-22T09:15:00+01:00", settings: { uv_index: false }, web: () => awattar(from, Array(26).fill(15)) });
  await s.choose("2026-10-25");
  assert.ok(s.urls.at(-1).endsWith(`start=${from}&end=${from + 49 * HOUR}`));
  await s.area();
  assert.deepEqual([24, 25].map((slot) => s.pixel(12 + 2 * slot, 45)[0] > 60), [true, false]);
  assert.ok(s.pixel(12 + 2 * 10, 56)[0] > 150, "9:15 is the eleventh hour of that day");
});

test("power_price: the solar bars start and end inside the panel's border, before and after noon, with a history (PIXD-213)", async (t) => {
  const full = (value) => ({ day: "2026-12-22", hours: Array(24).fill(value), last: 24 * value });
  const forecast = JSON.stringify(Array(24).fill(12000));
  for (const [instant, shift] of [["2026-12-22T10:15:00+01:00", 0], ["2026-12-22T13:15:00+01:00", 24]]) {
    for (const solar_view of ["total_history", "now_history"]) {
      const s = await setup(t, { instant, settings: { uv_index: false, beside_clock: "nothing", solar_view, solar_forecast_topic: "plant/forecast" }, saved: full(0) });
      await s.idle();
      const border = async () => [await s.area(0, 10, 64, 11), await s.area(0, 19, 64, 20)];
      const column = 12 - shift + 2 * 13; // 13:00: clear of the figures in both halves of the day
      const free = await border();
      const empty = [11, 18].map((y) => s.pixel(column, y).join());
      s.send("plant/forecast", forecast);
      s.scene._plant.solar.hours.fill(12);
      assert.deepEqual(await border(), free, `${instant} ${solar_view}: the border stays`);
      assert.deepEqual([11, 18].map((y) => s.pixel(column, y).join()), ["255,255,0", "255,255,0"], "a full bar fills the inside");
      assert.notDeepEqual(empty, ["255,255,0", "255,255,0"]);
      s.scene._plant.solar.hours.fill(1);
      await s.area();
      assert.deepEqual([10, 11, 12].map((y) => s.pixel(column, y).join() === "255,255,0"), [false, true, false], "1 kWh is the first row inside");
      await s.destroy();
      t.mock.timers.reset();
      t.mock.restoreAll();
    }
  }
});

test("power_price keeps finished days with their solar hours and draws a past day's row only from them", async (t) => {
  const s = await setup(t, { instant: "2026-12-21T10:15:00+01:00", settings: { uv_index: false }, web: () => extreme });
  const row = () => s.area(0, 10, 64, 19);
  s.send(SOLAR, "1");
  s.send(SOLAR, "4");
  t.mock.timers.tick(5 * HOUR);
  s.send(SOLAR, "4.5");
  t.mock.timers.tick(9 * HOUR);
  s.send(SOLAR, "0");
  await s.choose("2026-12-20");
  assert.match(await row(), /^(0,0,0 ?)+$/, "not counted: no row");
  await s.choose("2026-12-21");
  assert.doesNotMatch(await row(), /^(0,0,0 ?)+$/);
  assert.equal(s.scene._plant.days.get("2026-12-21").last, 4.5);
  s.set({ solar_topic: "another/plant" });
  await s.idle();
  assert.match(await row(), /^(0,0,0 ?)+$/, "another plant's topic");
  s.set({ solar_topic: SOLAR });
  s.send(SOLAR, "0.5");
  await s.idle();
  assert.doesNotMatch(await row(), /^(0,0,0 ?)+$/, "and back");
  assert.deepEqual([s.scene._plant.solar.last, s.scene._plant.solar.hours[0]], [0.5, 0.5], "counted on from its file, although the value came before that was read");
  await s.destroy();
  assert.deepEqual((await s.read()).days.map((d) => [d.day, d.last, d.hours[10]]), [["2026-12-21", 4.5, 3]]);
});

test("power_price: kept days are bounded, and an old or broken file costs only what is broken", async (t) => {
  vienna(t);
  const today = "2026-12-22";
  const many = Array.from({ length: 80 }, (_, i) => keptRow(new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10)));
  const kept = [...keptDays({ days: many.reverse() }, today).keys()];
  assert.deepEqual([kept.length, kept.at(-1)], [60, "2026-11-19"]);
  const broken = [null, 5, {}, keptRow("soon"), keptRow(today), keptRow("2026-12-01", { hours: [1] }), keptRow("2026-12-01", { last: "x" }), keptRow("2026-12-02")];
  assert.deepEqual([...keptDays({ days: broken }, today).keys()], ["2026-12-02"]);
  for (const nothing of [null, {}, { days: "x" }, { days: {} }]) assert.equal(keptDays(nothing, today).size, 0);
});

for (const [what, saved, days, solar] of /** @type {const} */ ([
  ["from before the kept days", { day: "2026-12-22", hours: Array(24).fill(0), last: 2 }, [], 2],
  ["of yesterday, counted until the evening", { ...keptRow("2026-12-21"), seen: Date.parse("2026-12-21T15:40:00+01:00"), days: [keptRow("2026-12-20")] }, ["2026-12-20", "2026-12-21"], null],
  ["of yesterday, cut short at 13:00", { ...keptRow("2026-12-21"), seen: Date.parse("2026-12-21T13:00:00+01:00"), days: [] }, [], null],
  ["of yesterday, nobody knows until when", keptRow("2026-12-21"), [], null],
  ["of today, of another topic", { ...keptRow("2026-12-22"), topic: "another/plant" }, [], null],
  ["with today broken", { day: 7, days: [keptRow("2026-12-20")] }, ["2026-12-20"], null],
  ["that is no JSON", "{", [], null],
]))
  test(`power_price starts from a solar file ${what}`, async (t) => {
    const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false }, saved });
    assert.deepEqual([...s.scene._plant.days.keys()], days);
    assert.equal(s.scene._plant.solar?.last ?? null, solar);
    await s.area();
  });

// --- whose hours, and whether all of them ----------------------------------------

test("power_price: two displays with different solar topics keep their own days and their own counter", async (t) => {
  const s = await setup(t, { instant: "2026-12-21T10:15:00+01:00", settings: { uv_index: false } });
  const other = await setup(t, { state: s.dir, settings: { uv_index: false, solar_topic: "plant/b" } });
  const count = (one, two) => { s.send(SOLAR, String(one)); other.send("plant/b", String(two)); };
  count(1, 10);
  count(4, 12);
  t.mock.timers.tick(5 * HOUR + 30 * 60_000);
  count(5, 15);
  t.mock.timers.tick(10 * HOUR);
  count(0, 0);
  count(0.5, 1);
  await Promise.all([s.destroy(), other.destroy()]);
  for (const [topic, last, today] of [[SOLAR, 5, 0.5], ["plant/b", 15, 1]]) {
    const saved = await s.read(topic);
    assert.deepEqual([saved.topic, saved.last, saved.days.map((d) => d.last)], [topic, today, [last]]);
    const again = await setup(t, { state: s.dir, settings: { uv_index: false, solar_topic: topic } });
    assert.deepEqual([again.scene._plant.solar.last, again.scene._plant.days.get("2026-12-21").last], [today, last]);
    await again.destroy();
  }
});

test("power_price: another topic starts without today's counter of the one before, also over a restart", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false } });
  s.send(SOLAR, "1");
  s.send(SOLAR, "4");
  await s.destroy();
  const other = await setup(t, { state: s.dir, settings: { uv_index: false, solar_topic: "plant/b" } });
  assert.equal(other.scene._plant.solar, null);
  await other.destroy();
  const back = await setup(t, { state: s.dir, settings: { uv_index: false } });
  assert.equal(back.scene._plant.solar.hours[10], 3);
});

test("power_price: the file from before the topics goes to one topic, once", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T10:15:00+01:00", settings: { uv_index: false }, saved: { day: "2026-12-22", hours: Array(24).fill(0.1), last: 2.4 } });
  assert.equal(s.scene._plant.solar.last, 2.4);
  s.set({ solar_topic: "plant/b" });
  await s.idle();
  assert.equal(s.scene._plant.solar, null);
  await assert.rejects(fs.access(s.old), { code: "ENOENT" });
  s.set({ solar_topic: SOLAR });
  await s.idle();
  assert.equal(s.scene._plant.solar.last, 2.4);
});

test("power_price: a day whose counter stopped early is not kept: not at midnight, not over a restart, and not drawn", async (t) => {
  const s = await setup(t, { instant: "2026-12-21T10:15:00+01:00", settings: { uv_index: false }, web: () => extreme });
  s.send(SOLAR, "1");
  s.send(SOLAR, "4");
  t.mock.timers.tick(3 * HOUR); // 13:15, the last value of the day
  s.send(SOLAR, "4.5");
  t.mock.timers.tick(9 * HOUR); // saved many times since
  await s.idle();
  s.send(SOLAR, "4.5", true); // the broker's stored value after a reconnect says nothing about the afternoon
  t.mock.timers.tick(2 * HOUR); // 00:15
  await s.choose("2026-12-21");
  assert.match(await s.area(0, 10, 64, 19), /^(0,0,0 ?)+$/, "still the day being counted, but not a whole one");
  await s.scene._save();
  const again = await setup(t, { state: s.dir, settings: { uv_index: false } });
  assert.deepEqual([...again.scene._plant.days], []);
  s.send(SOLAR, "0");
  assert.deepEqual([...s.scene._plant.days], []);
});

test("power_price knows when the sun sets, to a few minutes", () => {
  for (const [day, latitude, longitude, at] of /** @type {const} */ ([
    ["2026-12-21", 47.07, 15.44, "2026-12-21T15:12:00Z"],
    ["2026-06-21", 47.07, 15.44, "2026-06-21T18:57:00Z"],
    ["2026-03-20", 0, 0, "2026-03-20T18:08:00Z"],
  ]))
    assert.ok(Math.abs(sunset(day, latitude, longitude) - Date.parse(at)) < 8 * 60_000, `${day}: ${new Date(sunset(day, latitude, longitude)).toISOString()}`);
  assert.equal(new Date(sunset("2026-12-21", 80, 0)).getUTCHours(), 11, "polar night: noon");
});

// --- the solar row (PIXD-207) --------------------------------------------------

const ORANGE = "255,150,60";
const YELLOW = "255,255,0";
/** What stands in the solar row: the columns of the kW and kWh figures, and whether there are hourly bars on the first line inside the panel (bars up to 3 kWh end above the lines read for the figures). */
async function solarRow(s) {
  await s.area();
  const columns = (color) => {
    const at = [];
    for (let y = 14; y < 18; y++) for (let x = 0; x < 64; x++) if (s.pixel(x, y).join() === color) at.push(x);
    return at.length ? [Math.min(...at), Math.max(...at)] : null;
  };
  return { kw: columns(ORANGE), kwh: columns(YELLOW), bars: Array.from({ length: 64 }, (_, x) => s.pixel(x, 11)).some(([r, g, b]) => r > 150 && g > 150 && b < 60) };
}
const production = (s, watts, more = {}) => s.send(BATTERY, JSON.stringify({ USOC: 50, Production_W: watts, ...more }));

test("power_price: the three layouts of the solar row", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T13:15:00+01:00", settings: { uv_index: false } });
  s.send(SOLAR, "1.2");
  s.send(SOLAR, "4.3");
  production(s, 3312);
  assert.deepEqual(await solarRow(s), { kw: null, kwh: [41, 49], bars: true });
  s.set({ solar_view: "now_history" });
  assert.deepEqual(await solarRow(s), { kw: [41, 49], kwh: null, bars: true });
  s.set({ solar_view: "total_now" });
  assert.deepEqual(await solarRow(s), { kw: [8, 16], kwh: [39, 47], bars: false });
  // A new day before noon: the figures of the third layout keep their places.
  t.mock.timers.tick(20 * HOUR);
  s.send(SOLAR, "0.5");
  production(s, 12_800);
  assert.deepEqual(await solarRow(s), { kw: [10, 16], kwh: [39, 47], bars: false });
});

test("power_price: at 0 kW both layouts with kW show the total and the bars, unless switched off, and dusk does not flip them (PIXD-215)", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T13:15:00+01:00", settings: { uv_index: false, solar_view: "now_history" } });
  s.send(SOLAR, "1.2");
  s.send(SOLAR, "4.3");
  const total = { kw: null, kwh: [41, 49], bars: true };
  const layouts = { now_history: { kw: true, bars: true }, total_now: { kw: true, bars: false } };
  const shows = async () => { const row = await solarRow(s); return { kw: row.kw !== null, bars: row.bars }; };
  for (const solar_view of /** @type {const} */ (["now_history", "total_now"])) {
    s.set({ solar_view });
    production(s, 3300);
    assert.deepEqual(await shows(), layouts[solar_view]);
    production(s, 0);
    assert.deepEqual(await solarRow(s), total, solar_view);
    production(s, 90);
    assert.deepEqual(await solarRow(s), total, "not back yet at 0.09 kW");
    production(s, 110);
    assert.deepEqual(await shows(), layouts[solar_view], "back from 0.1 kW on");
    production(s, 60);
    assert.deepEqual(await shows(), layouts[solar_view], "still there at 0.06 kW");
    production(s, 0);
    s.set({ solar_at_zero: false });
    assert.deepEqual(await shows(), layouts[solar_view], "switched off");
    s.set({ solar_at_zero: true });
    // No report for five minutes is not zero.
    t.mock.timers.tick(6 * 60_000);
    assert.notDeepEqual(await solarRow(s), total, "unknown: -- kW");
  }
});

test("power_price: battery, calendar page, date or nothing next to the clock, clear of the price (PIXD-215)", async (t) => {
  for (const [instant, page, date] of /** @type {const} */ ([["2026-12-22T10:15:00+01:00", [30, 36], [25, 43]], ["2026-01-03T10:15:00+01:00", [32, 34], [29, 39]]])) {
    const s = await setup(t, { instant, settings: { uv_index: false, solar_topic: "", beside_clock: "nothing" }, web: () => null });
    production(s, 1000);
    const day = instant.slice(0, 10);
    s.send(PRICE, topicList(`${day}T00:00:00+01:00`, Array(24).fill(-9.5)));
    const changed = async (beside_clock) => {
      s.set({ beside_clock: "nothing" });
      await s.area();
      const before = Array.from({ length: 640 }, (_, i) => s.pixel(i % 64, Math.floor(i / 64)).join());
      s.set({ beside_clock });
      await s.area();
      return before.flatMap((color, i) => (s.pixel(i % 64, Math.floor(i / 64)).join() === color ? [] : [[i % 64, Math.floor(i / 64)]]));
    };
    const span = (at) => [Math.min(...at), Math.max(...at)];
    assert.deepEqual([await changed("nothing"), (await changed("battery")).length > 0], [[], true]);
    const paper = await changed("page");
    assert.deepEqual([span(paper.map(([x]) => x)), span(paper.map(([, y]) => y))], [[29, 37], [1, 8]]);
    assert.deepEqual([s.pixel(29, 1), s.pixel(29, 8)], [[215, 25, 25], [190, 190, 190]]);
    assert.deepEqual(span(paper.filter(([x, y]) => y > 2 && s.pixel(x, y)[0] < 60).map(([x]) => x)), page, "the number stands in the middle");
    const figures = await changed("date");
    assert.deepEqual(span(figures.map(([x]) => x)), date);
    assert.ok(figures.every(([x, y]) => s.pixel(x, y).join() === "200,200,200"), "the price is not touched");
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("power_price: the current kW are there with the battery switched off, and never an old number", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T13:15:00+01:00", settings: { uv_index: false, beside_clock: "nothing", solar_view: "now_history" } });
  s.send(SOLAR, "4.3");
  const without = await s.area(24, 10, 64, 19);
  assert.equal((await solarRow(s)).kw, null, "nothing heard yet");
  production(s, 3312);
  assert.deepEqual((await solarRow(s)).kw, [41, 49]);
  // Without USOC, and with what is no number.
  s.send(BATTERY, JSON.stringify({ Production_W: 400 }));
  assert.equal(s.scene._production.kw, 0.4);
  for (const bad of ["3312", null, undefined]) production(s, bad);
  assert.equal(s.scene._production.kw, 0.4);
  production(s, -20);
  assert.equal(s.scene._production.kw, 0);
  t.mock.timers.tick(5 * 60_000 + 1000);
  assert.equal(await s.area(24, 10, 64, 19), without, "-- again");
});

test("power_price: the kW now come neither from the broker's store nor from an old status; an odd Timestamp takes nothing away", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T13:15:00+01:00", settings: { uv_index: false, solar_view: "now_history" } });
  const kw = () => (s.scene._production ? s.scene._production.kw : null);
  const status = (watts, Timestamp, retain = false) => s.send(BATTERY, JSON.stringify({ USOC: 50, Production_W: watts, Timestamp }), retain);
  status(9000, undefined, true);
  status(9000, "2026-12-22 13:14:59", true);
  status(9000, "2026-12-22 13:09:00");
  status(9000, "2026-12-21 13:15:00");
  assert.deepEqual([kw(), s.scene._battery, (await solarRow(s)).kw], [null, null, null]);
  for (const [i, stamp] of ["2026-12-22 13:14:50", "2026-12-22 14:15:00", "soon", "", 5, null, undefined].entries()) {
    status(1000 * (i + 1), stamp);
    assert.equal(kw(), i + 1, String(stamp));
    assert.notEqual((await solarRow(s)).kw, null, String(stamp));
  }
  status(9000, "2026-12-22 12:00:00");
  assert.equal(kw(), 7, "an old one does not replace a live one");
  // 13:12 is current now, and no longer after 13:17.
  status(2000, "2026-12-22 13:12:00");
  t.mock.timers.tick(2 * 60_000 + 1000);
  assert.equal((await solarRow(s)).kw, null);
});

test("power_price: the second 2:30 of 25 October is not an hour old", async (t) => {
  const s = await setup(t, { instant: "2026-10-25T02:30:00+01:00", settings: { uv_index: false } });
  s.send(BATTERY, JSON.stringify({ Production_W: 500, Timestamp: "2026-10-25 02:29:50" }));
  assert.equal(s.scene._production.kw, 0.5);
});

test("power_price: the solar layout is a choice with the picture of before as its default, and an unknown value is that one", async (t) => {
  const field = powerPrice.settingsSchema.solar_view;
  assert.deepEqual([field.type, field.group, field.label, field.default], ["enum", "Show", "Solar", "total_history"]);
  assert.deepEqual(field.options.map((o) => [o.value, o.label]), [["total_history", "Total kWh and history"], ["now_history", "Current kW and history"], ["total_now", "Total kWh and current kW"]]);
  const s = await setup(t, { instant: "2026-12-22T13:15:00+01:00", settings: { uv_index: false } });
  s.send(SOLAR, "4.3");
  const before = await s.area();
  production(s, 3312); // turns the battery on, but not the row
  const row = await s.area(0, 10, 64, 19);
  s.set({ solar_view: "total_history" });
  assert.equal(await s.area(0, 10, 64, 19), row);
  assert.ok(before.includes(YELLOW));
});

test("power_price: a past day has its total in every layout, bars but in the third", async (t) => {
  const s = await setup(t, { instant: "2026-12-22T13:15:00+01:00", settings: { uv_index: false }, web: () => extreme, saved: { days: [keptRow(DAY, { hours: Array.from({ length: 24 }, (_, i) => (i === 13 ? 2.5 : 0)), last: 4.3 })] } });
  production(s, 3312);
  await s.choose(DAY);
  for (const [solar_view, kwh, bars] of /** @type {const} */ ([["total_history", [41, 49], true], ["now_history", [41, 49], true], ["total_now", [39, 47], false]])) {
    s.set({ solar_view });
    assert.deepEqual(await solarRow(s), { kw: null, kwh, bars }, solar_view);
  }
});

test("power_price: from below 0 to 80 ct every step has its own picture; only 40 ct and more to come blink (PIXD-217)", async (t) => {
  const HERE = 12 + 2 * 14; // the hour drawn at 14:00, in the morning's chart
  const s = await setup(t, { instant: "2026-06-24T10:15:00+02:00", settings: { uv_index: false, beside_clock: "nothing" } });
  const column = async (ct, hour = 14, blink = false) => {
    s.send(PRICE, topicList("2026-06-24T00:00:00+02:00", Array.from({ length: 24 }, (_, h) => (h === hour ? ct : 10))));
    t.mock.timers.setTime(Date.parse("2026-06-24T10:15:00+02:00") + (blink ? 700 : 200));
    return s.area(12 + 2 * hour, 33 - 12, 12 + 2 * hour + 1, 64);
  };
  const lit = async (ct) => {
    await column(ct);
    const red = [];
    for (let y = 21; y < 33; y++) if (s.pixel(HERE, y)[0] > 140 && s.pixel(HERE, y)[1] < 100) red.push(y);
    const below = [];
    for (let y = 54; y < 64; y++) if (s.pixel(HERE, y)[1] > 60) below.push(y);
    return [red.length, below.length];
  };
  assert.deepEqual([await lit(20), await lit(25), await lit(30), await lit(80), await lit(92)], [[0, 0], [1, 0], [2, 0], [12, 0], [12, 0]]);
  assert.deepEqual([await lit(0), await lit(-1), await lit(-5), await lit(-15), await lit(-55), await lit(-90)], [[0, 0], [0, 1], [0, 5], [0, 6], [0, 10], [0, 10]]);
  for (const [a, b] of [[21, 24], [21, 29], [40, 79], [-1, -5], [-6, -14]]) assert.notEqual(await column(a), await column(b), `${a} and ${b} ct look different`);
  for (const [ct, hour, blinks] of [[39.9, 14, false], [40, 14, true], [40, 10, true], [80, 9, false], [-50, 14, false]])
    assert.equal((await column(ct, hour)) !== (await column(ct, hour, true)), blinks, `${ct} ct at ${hour}:00`);
});

test("power_price: the peak to come stands as a figure in place of sun, moon and UV index, which are back when it is over (PIXD-217)", async (t) => {
  const day = (peak, low = 10) => topicList("2026-06-24T00:00:00+02:00", Array.from({ length: 24 }, (_, h) => (h === 8 ? peak : h === 9 ? low : 10)));
  const s = await setup(t, { instant: "2026-06-24T08:15:00+02:00", settings: { beside_clock: "nothing" } });
  const at = async (time, prices) => {
    t.mock.timers.setTime(Date.parse(`2026-06-24T${time}+02:00`));
    s.send(PRICE, prices);
    return { sky: await s.area(38, 19, 64, 28), low: await s.area(0, 58, 64, 63) };
  };
  const plain = await at("08:15:00", day(39));
  const peak = await at("08:15:00", day(85));
  assert.notEqual(peak.sky, plain.sky);
  assert.equal(peak.low, plain.low, "nothing under the line without a price below 0");
  assert.equal((await at("08:15:00", day(85))).sky, (await at("08:15:00", day(60))).sky, "neither sun nor moon there, whatever the peak");
  assert.equal((await at("09:15:00", day(85))).sky, (await at("09:15:00", day(39))).sky, "the peak is over");
  const low = await at("08:15:00", day(39, -4));
  assert.equal(low.sky, plain.sky, "a low price leaves the sky alone");
  assert.notEqual(low.low, plain.low);
  assert.equal((await at("10:15:00", day(39, -4))).low, (await at("10:15:00", day(39, -2))).low, "no figure for a price gone by");
});
