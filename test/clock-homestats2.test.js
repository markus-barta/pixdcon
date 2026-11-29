import assert from "node:assert/strict";
import test from "node:test";
import clock2 from "../scenes/ulanzi/clock_with_homestats2.js";

// PIXD-132: the Badezimmer version of the clock. The pictures of the two
// mock-ups are golden frames in v2/test/golden; these are the rules around them.

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const T0 = Date.parse("2026-11-29T10:03:00Z"); // 11:03 in Vienna; a multiple of 4 s

async function start(t, values = {}) {
  const handlers = new Map();
  let now = T0;
  t.mock.method(Date, "now", () => now);
  const RealDate = Date;
  // The scene reads the time with `new Date()`.
  t.mock.method(globalThis, "Date", class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  });
  delete process.env.SONNEN_BATTERY_HOST; // no battery poll in these tests
  const ctx = {
    logger,
    settings: { all: () => values, subscribe: () => () => {} },
    mqtt: {
      subscribe: (topic, cb) => handlers.set(topic, cb),
      subscribeWildcard: (topic, cb) => handlers.set(topic, cb),
      unsubscribeAll: () => handlers.clear(),
    },
  };
  const scene = Object.create(clock2);
  await scene.init(ctx);
  t.after(() => scene.destroy(ctx));
  const sent = { draws: [], brightness: [] };
  const device = {
    drawCustom: async (app) => { sent.draws.push(app.draw); },
    setBrightness: async (value) => { sent.brightness.push(value); },
  };
  return {
    scene, handlers, sent,
    at: (ms) => { now = T0 + ms; },
    frame: async () => { const delay = await scene.render(device); return { delay, draw: sent.draws.at(-1) }; },
    iso: (ms = 0) => new RealDate(T0 + ms).toISOString(),
  };
}

const pixels = (draw, x, y) => draw.filter((cmd) => cmd.dp && cmd.dp[0] === x && cmd.dp[1] === y).map((cmd) => cmd.dp[2]);
const texts = (draw) => draw.filter((cmd) => cmd.dt).map((cmd) => cmd.dt);

test("clock2: HH:MM without seconds; the colon fades 100/60/25/60 % by the clock, one draw command and one frame per second", async (t) => {
  const f = await start(t);
  const levels = [];
  for (let second = 0; second < 8; second++) {
    f.at(second * 1000 + 300); // any moment inside the second
    const { delay, draw } = await f.frame();
    assert.equal(delay, 1000);
    assert.deepEqual(texts(draw).slice(0, 2).map(([x, y, text]) => [x, y, text]), [[0, 0, "11"], [10, 0, "03"]]);
    const [upper] = pixels(draw, 8, 1);
    assert.deepEqual(pixels(draw, 8, 3), [upper], "both colon pixels have one colour");
    levels.push(upper[0]);
  }
  assert.deepEqual(levels, [235, 141, 59, 141, 235, 141, 59, 141]);
  assert.equal(f.sent.draws.length, 8, "one drawCustom per frame");
  assert.deepEqual(f.sent.brightness, [20], "brightness once (8 % of 255), not every frame");

  // A frame that comes late (the display hung) shows the step of its own time.
  f.at(14 * 1000);
  assert.deepEqual(pixels((await f.frame()).draw, 8, 1), [[59, 59, 59]]);
});

test("clock2: frame_ms sets the pace and has a floor of 500 ms", async (t) => {
  assert.equal((await (await start(t, { frame_ms: 2000 })).frame()).delay, 2000);
  assert.equal((await (await start(t, { frame_ms: 100 })).frame()).delay, 500);
  assert.equal((await (await start(t, { frame_ms: "soon" })).frame()).delay, 1000);
});

test("clock2: boiler temperature is red with a triangle up while the relay draws power, blue and down otherwise, dashes when the value is old", async (t) => {
  const f = await start(t);
  const boiler = (draw) => ({
    text: texts(draw).at(-1),
    degree: pixels(draw, 27, 0)[0],
    tip: [pixels(draw, 22, 6)[0], pixels(draw, 22, 7)[0]],
    base: draw.filter((cmd) => cmd.dl && cmd.dl[0] === 21 && cmd.dl[2] === 23).map((cmd) => cmd.dl[1]),
  });
  const RED = [255, 98, 98], BLUE = [98, 98, 255], YELLOW = [255, 255, 0];

  // Nothing received yet.
  assert.deepEqual(boiler((await f.frame()).draw), { text: [19, 0, "--", YELLOW], degree: undefined, tip: [undefined, undefined], base: [] });

  f.handlers.get("jhw2211/health/boiler")(JSON.stringify({ state: "ok", temp_c: "52.37", checked_at: f.iso() }));
  assert.deepEqual(boiler((await f.frame()).draw), { text: [19, 0, "52", BLUE], degree: BLUE, tip: [undefined, BLUE], base: [6] });

  f.handlers.get("z2m/bz/powercontrol/boiler")(JSON.stringify({ state: "ON", power: 1950, last_seen: f.iso() }));
  assert.deepEqual(boiler((await f.frame()).draw), { text: [19, 0, "52", RED], degree: RED, tip: [RED, undefined], base: [7] });

  // Relay on but the thermostat cut the element: below the threshold is not heating.
  f.handlers.get("z2m/bz/powercontrol/boiler")(JSON.stringify({ state: "ON", power: 3, last_seen: f.iso() }));
  assert.deepEqual(boiler((await f.frame()).draw).text, [19, 0, "52", BLUE]);

  // A relay reading older than 5 minutes says nothing about heating.
  f.handlers.get("z2m/bz/powercontrol/boiler")(JSON.stringify({ state: "ON", power: 1950, last_seen: f.iso() }));
  f.at(5 * 60 * 1000 + 1000);
  assert.deepEqual(boiler((await f.frame()).draw).text, [19, 0, "52", BLUE]);

  // One digit keeps the units place; 100 and more shows 99.
  f.handlers.get("jhw2211/health/boiler")(JSON.stringify({ state: "ok", temp_c: 8.6, checked_at: f.iso(5 * 60 * 1000) }));
  assert.deepEqual(boiler((await f.frame()).draw).text, [23, 0, "9", BLUE]);
  f.handlers.get("jhw2211/health/boiler")(JSON.stringify({ state: "ok", temp_c: 104, checked_at: f.iso(5 * 60 * 1000) }));
  assert.deepEqual(boiler((await f.frame()).draw).text, [19, 0, "99", BLUE]);

  // Older than boiler_stale_ms (30 min), or reported stale by Node-RED: dashes, no triangle.
  f.at(36 * 60 * 1000);
  assert.deepEqual(boiler((await f.frame()).draw), { text: [19, 0, "--", YELLOW], degree: undefined, tip: [undefined, undefined], base: [] });
  f.handlers.get("jhw2211/health/boiler")(JSON.stringify({ state: "ok", temp_c: 50, checked_at: f.iso(36 * 60 * 1000) }));
  assert.equal(boiler((await f.frame()).draw).text[2], "50");
  f.handlers.get("jhw2211/health/boiler")(JSON.stringify({ state: "stale", temp_c: 50 }));
  assert.equal(boiler((await f.frame()).draw).text[2], "--");
  f.handlers.get("jhw2211/health/boiler")("not json");
  assert.equal(boiler((await f.frame()).draw).text[2], "--");
});

test("clock2: the battery fills from its nub: charging from the top down, discharging from the bottom up; standby has no nub", async (t) => {
  const f = await start(t);
  const GREEN = "8,159,28", DARK_GREEN = "0,99,12", RED = "236,0,0", DARK_RED = "47,0,1";
  // The 3×8 battery columns as text rows, top to bottom; "." = not drawn.
  const battery = (draw, lit) => {
    const cell = new Map();
    for (const cmd of draw) {
      if (cmd.dp && cmd.dp[0] >= 29) cell.set(`${cmd.dp[0]},${cmd.dp[1]}`, cmd.dp[2].join());
      if (cmd.dl && cmd.dl[0] >= 29) for (let x = cmd.dl[0]; x <= cmd.dl[2]; x++) cell.set(`${x},${cmd.dl[1]}`, cmd.dl[4].join());
    }
    return Array.from({ length: 8 }, (_, y) => [29, 30, 31].map((x) => {
      const color = cell.get(`${x},${y}`);
      return color === undefined ? "." : color === lit ? "#" : "o";
    }).join(""));
  };
  const show = async (pct, state, lit) => {
    f.handlers.get("pixdcon/debug/battery_pct")(String(pct));
    f.handlers.get("pixdcon/debug/battery_state")(state);
    return battery((await f.frame()).draw, lit);
  };

  assert.deepEqual(await show(47, "charging", GREEN), [".#.", "###", "###", "##o", "ooo", "ooo", "ooo", "..."]);
  assert.deepEqual(await show(47, "discharging", RED), ["...", "ooo", "ooo", "ooo", "o##", "###", "###", ".#."]);
  assert.deepEqual(await show(100, "charging", GREEN), [".#.", "###", "###", "###", "###", "###", "###", "..."]);
  assert.deepEqual(await show(0, "charging", GREEN), [".o.", "ooo", "ooo", "ooo", "ooo", "ooo", "ooo", "..."]);
  assert.deepEqual(await show(1, "discharging", RED), ["...", "ooo", "ooo", "ooo", "ooo", "ooo", "ooo", ".#."], "above 0 % at least the nub");
  assert.deepEqual(await show(50, "standby", RED), ["...", "ooo", "ooo", "#oo", "###", "###", "###", "..."]);

  // The unlit cells have the darker tone of the same colour.
  const draw = (await f.frame()).draw;
  assert.ok(draw.some((cmd) => cmd.dl && cmd.dl[0] >= 29 && cmd.dl[4].join() === DARK_RED));
  f.handlers.get("pixdcon/debug/battery_state")("charging");
  assert.ok((await f.frame()).draw.some((cmd) => cmd.dl && cmd.dl[0] >= 29 && cmd.dl[4].join() === DARK_GREEN));
});

test("clock2: night dims every element and sets the night brightness once", async (t) => {
  const f = await start(t, { bri_day: 30, bri_night: 2 });
  f.handlers.get("jhw2211/health/boiler")(JSON.stringify({ state: "ok", temp_c: 40, checked_at: f.iso() }));
  f.handlers.get("pixdcon/debug/battery_pct")("60");
  f.handlers.get("pixdcon/debug/battery_state")("charging");
  await f.frame();
  f.handlers.get("pixdcon/debug/mode_override")("night");
  const { draw } = await f.frame();
  assert.deepEqual(f.sent.brightness, [77, 5]);
  const colours = draw.flatMap((cmd) => Object.values(cmd)[0].filter(Array.isArray));
  assert.ok(colours.length > 10);
  for (const colour of colours) assert.ok(Math.max(...colour) <= 80, `night colour ${colour} is dim`);
  assert.deepEqual(texts(draw)[0][3], [80, 30, 20], "time in warm red");
});
