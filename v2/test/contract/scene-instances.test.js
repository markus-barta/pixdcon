/**
 * Scene instances under v1's runtime: one scene file, loaded by v1's real
 * loader with its settings service, MQTT service, HTTP driver and render loop,
 * against the loopback broker and fake Pixoo.
 *
 * The subject is the runtime (instances per device, retained replay, cleanup,
 * the loop), not a shipped scene: the scene is the fixture
 * test/fixtures/panel-demo.js. These cases came from the funkeykid scene's
 * contract test (PIXD-122) when that scene moved to its own repository
 * (PIXD-128).
 * Owner: shared-scene fixtures (W5).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startMemoryBroker } from "../../dev/memory-broker.js";
import { startFakePixoo } from "../../dev/fake-pixoo.js";
import {
  PANEL_DEMO,
  cleanupStack,
  requireNetGuard,
} from "../helpers/harness.js";
import { silentLogger } from "../helpers/scene-context.js";
import {
  installSharedResolution,
  sharedPaths,
} from "../../src/scenes/v1-shared.js";

const SCENE = "panel-demo";
const STATUS = "pixdcon-test/panel-demo/status";
const SHOW = "pixdcon-test/panel-demo/show";
const LIVE = {
  online: true,
  level: 80,
  heartbeat_s: 10,
  timestamp: 1, // Another machine's clock must not make a live message stale.
};
const ONLINE = [24, 160, 72];
const OFFLINE = [96, 24, 24];

/** @param {() => unknown} condition @param {string} [note] */
async function until(condition, note = "loopback delivery") {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    assert.ok(performance.now() < deadline, note);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** @param {Uint8Array} frame @param {number} x @param {number} y */
function pixel(frame, x, y) {
  return [...frame.slice((y * 64 + x) * 3, (y * 64 + x) * 3 + 3)];
}

/** How many pixels of the status strip's first row have this colour, from the left.
 * @param {Uint8Array} frame @param {number[]} color */
function lit(frame, color) {
  let x = 0;
  while (x < 64 && pixel(frame, x, 0).join() === color.join()) x++;
  return x;
}

/** Assert the whole status strip (rows 0 to 3), drawn here from the fixture's description.
 * @param {Uint8Array} frame @param {number|"offline"} level percent lit, or the offline strip
 * @param {string} [note]
 */
function strip(frame, level, note) {
  const expected = new Uint8Array(64 * 4 * 3);
  const width = level === "offline" ? 64 : Math.round((level / 100) * 64);
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < width; x++)
      expected.set(level === "offline" ? OFFLINE : ONLINE, (y * 64 + x) * 3);
  assert.deepEqual(
    frame.slice(0, expected.length),
    expected,
    note ?? (level === "offline" ? "offline strip" : `online strip, ${level}%`),
  );
}

/** @param {import('node:test').TestContext} t
 * @param {Record<string, unknown>|null} [retained]
 */
async function v1(t, retained = LIVE) {
  requireNetGuard();
  installSharedResolution();
  const { root, libDir } = sharedPaths();
  const load = (/** @type {string} */ file) =>
    import(pathToFileURL(join(libDir, file)).href);
  const [
    { SceneLoader, loadSceneMetadata },
    { MqttService },
    { PixooDriver },
    { SceneSettingsService },
  ] = await Promise.all([
    load("scene-loader.js"),
    load("mqtt-service.js"),
    load("pixoo-driver.js"),
    load("scene-settings-service.js"),
  ]);
  const cleanup = cleanupStack();
  t.after(() => cleanup.run());
  const broker = await startMemoryBroker();
  cleanup.add("broker", () => broker.stop());
  const pixoo = await startFakePixoo();
  cleanup.add("display", () => pixoo.stop());
  const mqtt = new MqttService({
    host: broker.host,
    port: broker.port,
    logger: silentLogger,
  });
  cleanup.add("v1 MQTT", () => mqtt.disconnect());
  await mqtt.connect();
  if (retained)
    await broker.inject(STATUS, JSON.stringify(retained), { retain: true });

  let now = Date.parse("2026-11-24T20:00:00Z");
  t.mock.method(Date, "now", () => now);
  const scenes = { [SCENE]: { path: PANEL_DEMO } };
  const config = {
    devices: [
      {
        name: "pixoo-189",
        sceneSettings: {
          [SCENE]: { hold_ms: 5000 },
        },
      },
    ],
  };
  const metadata = await loadSceneMetadata(root, scenes, {
    logger: silentLogger,
  });
  const settings = new SceneSettingsService({
    getConfig: () => config,
    getSceneMetadata: () => metadata,
    logger: silentLogger,
  });
  cleanup.add("settings", () => settings.stop());
  const loader = new SceneLoader(root, scenes, {
    mqttService: mqtt,
    sceneSettingsService: settings,
    logger: silentLogger,
  });
  cleanup.add("loader", () => loader.clearCache());
  const scene = await loader.load(SCENE, "pixoo-189");
  if (retained)
    await until(() => scene._status !== null, "initial retained snapshot");
  const driver = new PixooDriver(pixoo.address, { logger: silentLogger });
  assert.equal(await driver.initialize(), true);

  /** Observe the real MQTT client's delivery after the scene's shared handler.
   * @param {string} topic @param {string|Record<string, unknown>} payload */
  async function publish(topic, payload) {
    const text =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    let received = false;
    const observe = (
      /** @type {string} */ name,
      /** @type {Buffer} */ body,
    ) => {
      if (name === topic && body.toString() === text) received = true;
    };
    mqtt.client.on("message", observe);
    try {
      await broker.inject(topic, text, { retain: topic === STATUS });
      await until(() => received);
    } finally {
      mqtt.client.off("message", observe);
    }
  }
  return {
    scene,
    loader,
    mqtt,
    pixoo,
    driver,
    config,
    settings,
    cleanup,
    advance(/** @type {number} */ ms) {
      now += ms;
    },
    status(/** @type {Record<string, unknown>} */ patch) {
      return publish(STATUS, { ...LIVE, ...patch });
    },
    publish,
    async render() {
      const delay = await scene.render(driver);
      const frame = pixoo.state().lastFrame;
      assert.ok(frame, "real v1 push reached the loopback HTTP display");
      assert.deepEqual(frame, driver.buf, "wire RGB is the real v1 buffer");
      return { delay, frame: frame.slice() };
    },
  };
}

test("v1 scene instances: device instances own their status, cleanup fences late callbacks, config reload replays retained status", async (t) => {
  const f = await v1(t);
  const other = await f.loader.load(SCENE, "second-panel");
  await until(() => other._status !== null);
  // One module, two instances: state lives on the instance, not on what they share.
  assert.equal(Object.getPrototypeOf(other), Object.getPrototypeOf(f.scene));
  assert.equal(Object.getPrototypeOf(f.scene)._status, null);
  assert.notEqual(f.scene._status, other._status);
  assert.deepEqual(f.scene._status, other._status);
  const oldCallback = f.mqtt._topicEntries
    .get(STATUS)
    .callbacks.get(`${SCENE}__pixoo-189`);
  assert.equal(typeof oldCallback, "function");
  await f.loader.unloadScene(SCENE, "pixoo-189");
  oldCallback(JSON.stringify({ ...LIVE, level: 40 }));
  assert.equal(
    f.scene._status,
    null,
    "a queued callback cannot resurrect a destroyed scene",
  );
  assert.equal(other._status.level, 80, "nor reach the other instance");
  await f.status({ level: 40 });
  assert.equal(
    other._status.level,
    40,
    "the other subscriber survives teardown",
  );
  assert.equal(f.scene._status, null);
  await f.loader.clearCache();
  assert.equal(f.mqtt._subscriptions.size, 0);
  assert.equal(f.settings.watchers.size, 0);
  f.config.devices[0].sceneSettings[SCENE].hold_ms = 12000;
  // ConfigWatcher rebuilds the loader as part of PIXD-75's lifecycle queue.
  const Loader = f.loader.constructor;
  const next = new Loader(f.loader.baseDir, f.loader.scenesMap, {
    mqttService: f.mqtt,
    sceneSettingsService: f.settings,
    logger: silentLogger,
  });
  f.cleanup.add("reloaded loader", () => next.clearCache());
  const fresh = await next.load(SCENE, "pixoo-189");
  await until(
    () => fresh._status !== null,
    "retained replay after config reload",
  );
  assert.equal(fresh._settings.hold_ms, 12000);
  await fresh.render(f.driver);
  const frame = f.pixoo.state().lastFrame;
  assert.ok(frame);
  strip(frame, 40, "the replayed status, not the first one and not offline");
});

test("v1 scene instances: real RenderLoop sends status frames and releases MQTT ownership on stop", async (t) => {
  const f = await v1(t);
  const { root } = sharedPaths();
  const { RenderLoop } = await import(
    pathToFileURL(join(root, "src/render-loop.js")).href
  );
  const loop = new RenderLoop(f.driver, f.loader, SCENE, {
    deviceName: "pixoo-189",
    minFrameMs: 10,
    logger: silentLogger,
  });
  f.cleanup.add("render loop", () => loop.stop());
  const running = loop.start();
  await until(() => f.pixoo.state().frames > 0);
  const first = f.pixoo.state().lastFrame;
  assert.ok(first);
  strip(first, 80);
  await f.status({ level: 40 });
  // A frame that was on its way when the status arrived may still show 80%.
  const narrow = Math.round(0.4 * 64);
  await until(() => {
    const shown = f.pixoo.state().lastFrame;
    return shown && lit(shown, ONLINE) === narrow;
  }, "the loop sends a frame with the new status");
  const frame = f.pixoo.state().lastFrame;
  assert.ok(frame);
  strip(frame, 40);
  await loop.stop();
  await running;
  assert.equal(f.mqtt._subscriptions.size, 0);
  assert.equal(f.settings.watchers.size, 0);
});

test("v1 scene instances: a retained status drives the first frame; three missed advertised beats expire it by reception time, malformed messages do not refresh it", async (t) => {
  // LIVE.timestamp is 1970: a scene that trusted it would start offline.
  const f = await v1(t, { ...LIVE, heartbeat_s: 2 });
  const first = await f.render();
  strip(first.frame, 80, "retained status in the first frame");
  assert.equal(first.delay, 60);
  f.advance(5999);
  strip((await f.render()).frame, 80);
  for (const bad of [
    "{",
    "null",
    "[]",
    "{}",
    '{"level":50,"heartbeat_s":2}',
    '{"online":"true","level":50,"heartbeat_s":2}',
  ]) {
    await f.publish(STATUS, bad);
  }
  strip((await f.render()).frame, 80, "a malformed message changes nothing");
  f.advance(1);
  strip((await f.render()).frame, "offline", "three beats of 2 s missed");
  await f.status({ heartbeat_s: 2, level: 40 });
  strip((await f.render()).frame, 40, "a new status is live again");
  f.advance(5999);
  strip((await f.render()).frame, 40);
  f.advance(1);
  strip((await f.render()).frame, "offline");
  // Without an advertised beat the scene assumes 10 s.
  await f.status({ heartbeat_s: undefined });
  f.advance(29999);
  strip((await f.render()).frame, 80);
  f.advance(1);
  strip((await f.render()).frame, "offline");
  // The sender says it is gone: offline at once, whatever its beat.
  await f.status({});
  strip((await f.render()).frame, 80);
  await f.status({ online: false });
  strip((await f.render()).frame, "offline");
});

test("v1 scene instances: no retained status starts offline; a live message still works before a status snapshot", async (t) => {
  const f = await v1(t, null);
  const start = await f.render();
  strip(start.frame, "offline");
  assert.equal(start.delay, 60);
  assert.deepEqual(pixel(start.frame, 2, 8), [0, 0, 0]);
  await f.publish(SHOW, { value: 4, color: "#FFCC00" });
  await until(() => f.scene._shown !== null);
  const shown = await f.render();
  assert.equal(shown.delay, 200);
  // A block of value × scale = 4 × 3 pixels from (2, 8), in the message's colour.
  assert.deepEqual(pixel(shown.frame, 2, 8), [255, 204, 0]);
  assert.deepEqual(pixel(shown.frame, 13, 19), [255, 204, 0]);
  assert.deepEqual(pixel(shown.frame, 14, 8), [0, 0, 0]);
  assert.deepEqual(pixel(shown.frame, 2, 20), [0, 0, 0]);
  strip(shown.frame, "offline", "a live message does not invent a status");
  assert.equal(f.scene._status, null);
  // The device's own hold_ms (5000, not the default 15000) ends the block.
  f.advance(5000);
  assert.equal((await f.render()).delay, 200);
  f.advance(1);
  const after = await f.render();
  assert.equal(after.delay, 60);
  assert.deepEqual(after.frame, start.frame);
});
