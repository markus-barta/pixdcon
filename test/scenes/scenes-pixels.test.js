import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import home from "../../scenes/pixoo/home.js";
import { memoryPixooSurface } from "../helpers/pixoo-surface.js";

const logger = { info() {}, warn() {}, error() {}, debug() {} };

function context() {
  const handlers = new Map();
  return {
    logger, handlers,
    settings: { all: () => ({}), subscribe: () => () => {} },
    mqtt: {
      subscribe: (topic, cb) => handlers.set(topic, cb),
      subscribeWildcard: (topic, cb) => handlers.set(topic, cb),
      unsubscribeAll: () => handlers.clear(),
    },
  };
}

async function driver() {
  const device = await memoryPixooSurface();
  device.brightness = [];
  device.setBrightness = async (value) => { device.brightness.push(value); };
  device.push = async () => {};
  return device;
}

function hash(device) {
  return createHash("sha256").update(device.buf).digest("hex");
}

function clock(t) {
  const existed = Object.hasOwn(process.env, "TZ");
  const previous = process.env.TZ;
  process.env.TZ = "Europe/Vienna";
  t.after(() => {
    if (existed) process.env.TZ = previous;
    else delete process.env.TZ;
  });
  const RealDate = Date;
  let ms = new RealDate("2026-10-08T12:30:00").getTime();
  t.mock.method(globalThis, "Date", class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [ms])); }
    static now() { return ms; }
  });
  return (time) => { ms = new RealDate("2026-10-08T" + time).getTime(); };
}

// Golden hashes captured from the pre-PIXD-47 scenes using the real pixel driver.
test("home normal-input pixels, brightness and cadence match the original scene", async (t) => {
  const setTime = clock(t);
  t.mock.method(globalThis, "setInterval", () => ({}));
  t.mock.method(globalThis, "clearInterval", () => {});
  t.mock.method(globalThis, "setTimeout", () => ({}));
  t.mock.method(globalThis, "clearTimeout", () => {});
  const curve = [0,0,0,0,0,0,0.4,1.2,2.4,3.1,4.8,5.6,6.2,5.8,4.9,3.7,2.1,1.4,0.7,0.1,0,0,0,0];
  const cases = [
    ["06:15:00", "915ba9acc974c53a4379b01efd46e056eabf3c9c6ba53ec219ef0640c480b7c6"],
    ["08:45:00", "ba246df374d0abe5ed8a9152f0c1294a68fc4125bca92c0a73f05986c9fbd01b"],
    ["12:30:00", "7ad8beec94d603506435f3678a70bc727ea0ce562c902999bbc097db152c4b52"],
    ["19:00:00", "a276fc4a0243508fac30b6daa40d7eebc611b039be744caab19cd424fee6dfdd"],
    ["23:15:00", "cd4a227d96c3fb1d57f953172ceab91ecfb31b788e69e64af52f900e72d01796"],
  ];
  for (const [time, expected] of cases) {
    setTime(time);
    const scene = Object.create(home);
    for (const method of ["_restartNukiPolls", "_startSyncboxPoll", "_startUvPoll"]) scene[method] = () => {};
    const ctx = context();
    await scene.init(ctx);
    Object.assign(scene._s, {
      kbConnected: true, sunElevation: 8,
      nukiVrState: "locked", nukiKeState: "unlocked",
      terraceOpen: true, terraceOnline: true,
      w13Open: false, w13Online: true, w14Open: true, w14Online: true,
      roofTempC: 21.5, poolTempC: 25.1,
      roofTempSeen: Date.now(), poolTempSeen: Date.now(),
      battPct: 55, battState: "discharging", battSeen: Date.now(),
      productionW: 3890, consumptionW: 975, energySeen: Date.now(),
      ps5Power: 80, ps5Seen: Date.now(), tvPower: 90, tvSeen: Date.now(),
      pcPower: 40, pcSeen: Date.now(), syncEnabled: true,
      syncInput: "input2", syncActive: true, syncSeen: Date.now(),
      uvCurrentApi: 6, uvHourly24: curve, uvApiSeen: Date.now(),
      uvHourlyTimes: Array.from({ length: 24 }, (_, h) => new Date(2026, 9, 8, h).getTime()),
    });
    const device = await driver();
    for (let frame = 0; frame < 3; frame++) assert.equal(await scene.render(device), 500);
    assert.equal(hash(device), expected, time);
    assert.deepEqual(device.brightness, [88]);
    await scene.destroy(ctx);
  }
});
