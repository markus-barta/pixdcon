// PIXD-203: power_price, what the stored pictures (test/golden) do not show: the hours it counts, and where its data comes from.
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import powerPrice, { countSolar, moonPhase, pricesFromAwattar, pricesFromTopic, shownHours } from "../../scenes/pixoo/power_price.js";
import { memoryPixooSurface } from "../helpers/pixoo-surface.js";

const HOUR = 3_600_000;
const PRICE = powerPrice.settingsSchema.price_topic.default;
const SOLAR = powerPrice.settingsSchema.solar_topic.default;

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

async function setup(t, { instant, settings = {}, web = () => null }) {
  vienna(t);
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse(instant) });
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(new URL(url).host);
    const body = web(String(url));
    if (!body) throw new Error("no answer");
    return new Response(JSON.stringify(body));
  });
  const subscriptions = [];
  const warnings = [];
  let current = { ...settings };
  let changed = () => {};
  const context = {
    logger: { info() {}, debug() {}, error() {}, warn: (text) => warnings.push(text) },
    settings: { all: () => current, subscribe: (cb) => ((changed = cb), queueMicrotask(() => cb(current)), () => {}) }, // as pixdcon does: a moment later
    // As the gateway does: after unsubscribeAll nothing subscribes again.
    mqtt: { released: false, subscribe(topic, cb) { if (!this.released) subscriptions.push({ topic, cb }); }, unsubscribeAll() { this.released = true; subscriptions.length = 0; } },
  };
  const scene = Object.create(powerPrice);
  const dir = await fs.mkdtemp(join(tmpdir(), "pixdcon-power-"));
  const file = join(dir, ".state", "power_price-solar.json");
  scene._boilerStatePath = file;
  let alive = true;
  const destroy = async () => {
    if (alive) await scene.destroy(context);
    alive = false;
  };
  t.after(async () => {
    await destroy();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await scene.init(context);
  const device = await memoryPixooSurface();
  device.setBrightness = async () => {};
  device.push = async () => {};
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return {
    scene, device, asked, warnings, file, destroy, settle,
    send: (topic, payload) => { for (const s of [...subscriptions]) if (s.topic === topic) s.cb(payload, topic); },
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
  s.set({ show_battery: false, uv_index: false });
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
  s.set({ show_battery: true, uv_index: true });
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
  const saved = JSON.parse(await fs.readFile(s.file, "utf8"));
  assert.deepEqual([saved.day, saved.hours[10], saved.last], ["2026-12-22", 0.5, 1.5]);
  assert.deepEqual(await fs.readdir(join(s.file, "..")), ["power_price-solar.json"], "no temporary file stays");
  const again = Object.create(powerPrice);
  again._boilerStatePath = s.file;
  const context = { logger: { info() {}, warn() {} }, settings: { all: () => ({ uv_index: false }), subscribe: () => () => {} }, mqtt: { subscribe() {}, unsubscribeAll() {} } };
  await again.init(context);
  assert.equal(again._solar.hours[10], 0.5);
  await again.destroy(context);
  await fs.writeFile(s.file, '{"day":"2026-12-22","hours":[1]}');
  await again.init(context);
  assert.equal(again._solar, null);
  await again.destroy(context);
});
