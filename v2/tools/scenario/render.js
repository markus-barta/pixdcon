/**
 * Render one scenario of a scene to a frame, with fixed inputs.
 *
 * A scenario freezes the clock at `now` in `timeZone`, loads the scene through
 * v2's scene runtime, v1 adapter and surface (or, for pixdcon's own reference
 * pictures, through v1's drawing driver), applies `settings`, delivers the
 * `mqtt` messages, answers the scene's own requests from `http`, renders
 * `frames` frames and returns the last one. No socket is opened: fetch and
 * HTTPS are in-process answers and ping is a canned result.
 *
 * Two callers, one implementation:
 *  - pixdcon's golden tests (test/helpers/golden.js), with node:test's mock
 *  - tools/render-scene.js in the pixdcon2 image, for scenes that live in
 *    another repository and are tested there against a pinned image (PIXD-129)
 *
 * This file is not part of the controller: nothing under src/ imports it.
 */

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

/** @typedef {import("../../src/types.js").Frame} Frame */

/**
 * @param {Frame} frame
 * @returns {Promise<Buffer>} PNG bytes
 */
export function encodePng(frame) {
  if (frame.rgb.length !== frame.width * frame.height * 3)
    throw new Error("frame size does not match its dimensions");
  return sharp(Buffer.from(frame.rgb), {
    raw: { width: frame.width, height: frame.height, channels: 3 },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/**
 * A scenario file: the fixed inputs of one frame. pixdcon keeps its own under
 * test/golden/fixtures/; a scene in another repository keeps its own there.
 *
 * @typedef {object} Scenario
 * @property {string} name golden frame name
 * @property {string} scene scene key (the name the scene is registered under)
 * @property {import("../../src/types.js").DeviceType} deviceType
 * @property {string} now ISO time with offset, the frozen "now" of the render
 * @property {string} timeZone e.g. "Europe/Vienna"
 * @property {Record<string, unknown>} [settings] saved setting values
 * @property {Array<{topic: string, payload: string|Record<string, unknown>}>} [mqtt] messages delivered after init, in order
 * @property {Array<{url: string, status?: number, body?: unknown}>} [http] answers for the scene's own requests; anything else fails
 * @property {number} [elapsedMs] advance the frozen clock after MQTT
 * @property {boolean} [startFrameBeforeAdvance] render once before advancing (tab timers)
 * @property {Record<string, boolean>} [ping] canned ping answers, never a child process
 * @property {unknown} [boilerHistory] initial history file in the fixture's data directory
 * @property {number} [frames] render this many frames and compare the last one (animations), default 1
 * @property {string} [note] what the picture should show, for the person reviewing it
 */

/**
 * @param {import("node:test").MockTracker} mock timers and method mocks; the caller owns its lifetime
 * @param {Scenario & {elapsedMs?: number, ping?: Record<string, boolean>, boilerHistory?: unknown}} scenario
 * @param {{sceneFile: string, workDir: string, hookDirs?: string[], reference?: boolean, device?: string, priorDeviceFrames?: number}} options
 *   sceneFile: the scene module; workDir: where the run's private data directory is created;
 *   hookDirs: directories outside pixdcon's scenes and lib whose files get the same import treatment
 *   (bare imports from pixdcon's node_modules, ping answered by the scenario);
 *   reference: draw with v1's driver instead of v2's surface
 * @returns {Promise<{frame: Frame, payload: Record<string, unknown>|null, brightness: number[]}>}
 */
export async function renderScenario(mock, scenario, options) {
  const { EventEmitter } = await import("node:events");
  const https = (await import("node:https")).default;
  const { pathToFileURL } = await import("node:url");
  const { SceneRuntime } = await import("../../src/scenes/scene-runtime.js");
  const { createPixooSurface, createUlanziSurface } =
    await import("../../src/scenes/v1-device-facade.js");
  const { loadV1Font, loadV1ReferenceDrivers, installSharedResolution } =
    await import("../../src/scenes/v1-shared.js");
  const { rasterizeAwtrixApp } =
    await import("../../src/drivers/awtrix-raster.js");
  const { sceneContexts, silentLogger, sinkDriver } =
    await import("./scene-context.js");
  installSharedResolution({ extraDirs: options.hookDirs });
  const oldZone = process.env.TZ;
  const envKeys = [
    "SONNEN_BATTERY_HOST",
    "SONNEN_BATTERY_API_TOKEN",
    "SYNCBOX_BEARER_TOKEN",
  ];
  const previousEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  process.env.SONNEN_BATTERY_HOST = "127.0.0.1";
  process.env.SONNEN_BATTERY_API_TOKEN = "fixture-only";
  process.env.SYNCBOX_BEARER_TOKEN = "fixture-only";
  process.env.TZ = scenario.timeZone;
  mock.timers.enable({
    apis: ["Date", "setTimeout", "setInterval"],
    now: Date.parse(scenario.now),
  });
  await mkdir(options.workDir, { recursive: true });
  const dataDir = await mkdtemp(join(options.workDir, "golden-"));
  const sceneFile = options.sceneFile;
  const pingKey = Symbol.for("pixdcon2.golden.ping");
  const globals = /** @type {any} */ (globalThis);
  globals[pingKey] = (
    /** @type {string} */ program,
    /** @type {string[]} */ args,
    /** @type {unknown} */ _options,
    /** @type {Function} */ callback,
  ) => {
    const alive =
      program === "ping" && scenario.ping?.[args.at(-1) ?? ""] === true;
    queueMicrotask(() =>
      callback(
        alive
          ? null
          : Object.assign(new Error("fixture: no ping answer"), {
              code: "ENOENT",
            }),
        alive ? "64 bytes: time=1.0 ms" : "",
      ),
    );
    return { kill() {} };
  };
  // Scoped import peer, never a patch of net-guard or the process-wide spawn API.
  const hook = await installPingPeer(options.hookDirs);
  /** @param {string} url */
  const answer = (url) =>
    scenario.http?.find((row) =>
      row.url.endsWith("*")
        ? url.startsWith(row.url.slice(0, -1))
        : row.url === url,
    );
  const fetchMock = mock.method(
    globalThis,
    "fetch",
    async (/** @type {unknown} */ input) => {
      const row = answer(String(input));
      if (!row) throw new Error(`fixture: no HTTP answer for ${input}`);
      return new Response(JSON.stringify(row.body ?? {}), {
        status: row.status ?? 200,
      });
    },
  );
  const httpsMock = mock.method(
    https,
    "request",
    (/** @type {any} */ input, /** @type {Function} */ callback) => {
      const url =
        typeof input === "string" || input instanceof URL
          ? String(input)
          : `https://${input.hostname ?? input.host}${input.path ?? "/"}`;
      const request = new EventEmitter();
      let ended = false;
      Object.assign(request, {
        end() {
          queueMicrotask(() => {
            if (ended) return;
            const row = answer(url);
            if (!row) {
              request.emit(
                "error",
                new Error(`fixture: no HTTP answer for ${url}`),
              );
              request.emit("close");
              return;
            }
            const response = Object.assign(new EventEmitter(), {
              statusCode: row.status ?? 200,
            });
            callback(response);
            response.emit("data", JSON.stringify(row.body ?? {}));
            response.emit("end");
            request.emit("close");
          });
        },
        destroy() {
          ended = true;
          request.emit("close");
        },
      });
      return /** @type {any} */ (request);
    },
  );
  /** @type {import('../../src/scenes/scene-runtime.js').SceneInstance|undefined} */
  let instance;
  /** @type {import('../../src/scenes/scene-runtime.js').SceneRuntime|undefined} */
  let runtime;
  /** @type {any} */
  let referenceScene;
  /** @type {import('../../src/scenes/v1-scene-adapter.js').V1SceneContext|undefined} */
  let referenceContext;
  try {
    const url = pathToFileURL(sceneFile);
    url.searchParams.set(
      "fixture",
      `${scenario.name}-${options.reference ? "v1" : "v2"}-${options.device ?? "device"}-${dataDir}`,
    );
    const namespace = await import(url.href);
    const exported = namespace.default ?? namespace;
    const settings = Object.fromEntries(
      Object.entries(exported.settingsSchema ?? {}).map(([key, field]) => [
        key,
        /** @type {any} */ (field).default,
      ]),
    );
    Object.assign(settings, scenario.settings);
    const contexts = sceneContexts(settings, exported.settingsSchema ?? {});
    const ref = {
      scene: scenario.scene,
      device: options.device ?? "golden",
      token: dataDir,
    };
    const stateFields = (await readFile(sceneFile, "utf8")).includes(
      "_boilerStatePath",
    )
      ? ["_boilerStatePath"]
      : [];
    const shadowStateDir = join(dataDir, "state");
    if (scenario.boilerHistory) {
      await mkdir(shadowStateDir, { recursive: true });
      await writeFile(
        join(shadowStateDir, `${scenario.scene}-_boilerStatePath.json`),
        JSON.stringify(scenario.boilerHistory),
      );
    }
    /** @type {Frame|null} */
    let frame = null;
    /** @type {Record<string, unknown>|null} */
    let payload = null;
    /** @type {number[]} */
    const brightness = [];
    /** @type {import('../../src/scenes/v1-device-facade.js').SceneSurface} */
    let surface;
    if (options.reference) {
      const { PixooDriver, UlanziDriver } = await loadV1ReferenceDrivers();
      const driver =
        scenario.deviceType === "pixoo"
          ? new PixooDriver("127.0.0.1", {
              deviceName: ref.device,
              logger: silentLogger,
            })
          : new UlanziDriver("127.0.0.1", { logger: silentLogger });
      driver.initialized = true;
      driver.setBrightness = async (/** @type {number} */ value) => {
        brightness.push(value);
        return true;
      };
      if (scenario.deviceType === "pixoo") {
        // Use the real v1 push path and decode its wire payload, with transport replaced.
        driver._httpPost = async (/** @type {any} */ body) => {
          if (body.Command === "Draw/SendHttpGif")
            frame = {
              width: 64,
              height: 64,
              rgb: new Uint8Array(Buffer.from(body.PicData, "base64")),
            };
          return { error_code: 0 };
        };
      } else {
        driver.drawCustom = async (
          /** @type {Record<string, unknown>} */ app,
        ) => {
          payload = structuredClone(app);
          frame = rasterizeAwtrixApp(app).frame;
          return true;
        };
      }
      surface = driver;
      referenceScene = Object.create(exported);
      if (stateFields.length)
        referenceScene._boilerStatePath = join(
          shadowStateDir,
          `${scenario.scene}-_boilerStatePath.json`,
        );
      referenceContext = {
        logger: silentLogger,
        deviceName: ref.device,
        sceneName: ref.scene,
        settingsTopic: "golden/settings",
        settings: contexts.settingsContext(ref),
        mqtt: contexts.mqttContext(ref),
      };
      await referenceScene.init?.(referenceContext);
    } else {
      const sink = {
        driver: sinkDriver(),
        /** @param {import('../../src/drivers/driver.js').DeviceOutput} output */
        async show(output) {
          if (output.kind === "frame")
            frame = { ...output.frame, rgb: output.frame.rgb.slice() };
          else {
            payload = structuredClone(output.app);
            frame = rasterizeAwtrixApp(output.app).frame;
          }
        },
        async requestBrightness(/** @type {number} */ value) {
          brightness.push(value);
          return true;
        },
      };
      surface =
        scenario.deviceType === "pixoo"
          ? createPixooSurface(
              { name: ref.device, address: "127.0.0.1" },
              sink,
              await loadV1Font(),
            )
          : createUlanziSurface(
              { name: ref.device, address: "127.0.0.1" },
              sink,
            );
      runtime = new SceneRuntime({
        registry: /** @type {any} */ ({
          fileOf: () => sceneFile,
          get: () => ({ resources: { assetDirs: [], stateFields } }),
        }),
        settings: /** @type {any} */ ({
          runtimeContext: contexts.settingsContext,
          releaseContext: contexts.releaseContext,
        }),
        mqttContext: contexts.mqttContext,
        settingsTopic: () => "golden/settings",
        outputOf: () => "shadow",
        dataDir,
        logger: silentLogger,
      });
      if (scenario.boilerHistory) {
        const stateDir = join(dataDir, ".pixdcon2/shadow-state", ref.device);
        await mkdir(stateDir, { recursive: true });
        await writeFile(
          join(stateDir, `${scenario.scene}-_boilerStatePath.json`),
          JSON.stringify(scenario.boilerHistory),
        );
      }
      if (options.priorDeviceFrames) {
        const prior = await runtime.acquire(scenario.scene, "prior-device");
        for (let i = 0; i < options.priorDeviceFrames; i++)
          await prior.renderFrame(surface);
      }
      instance = await runtime.acquire(scenario.scene, ref.device);
    }
    /** Flush scene-owned asynchronous fixture polls without advancing the frame clock. */
    const flush = async () => {
      for (let i = 0; i < 5; i++)
        await new Promise((resolve) => setImmediate(resolve));
    };
    await flush();
    for (const message of scenario.mqtt ?? [])
      await contexts.deliver(message.topic, message.payload);
    const render = async () => {
      if (options.reference) await referenceScene.render(surface);
      else await instance?.renderFrame(surface);
    };
    if (scenario.startFrameBeforeAdvance) await render();
    if (scenario.elapsedMs) {
      mock.timers.tick(scenario.elapsedMs);
      await flush();
    }
    for (let i = 0; i < (scenario.frames ?? 1); i++) await render();
    if (!frame) throw new Error(`${scenario.name}: the scene pushed no frame`);
    return { frame: /** @type {Frame} */ (frame), payload, brightness };
  } finally {
    await runtime?.releaseAll();
    if (referenceScene) await referenceScene.destroy?.(referenceContext);
    httpsMock.mock.restore();
    fetchMock.mock.restore();
    hook.deregister();
    delete globals[pingKey];
    mock.timers.reset();
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
    if (oldZone === undefined) delete process.env.TZ;
    else process.env.TZ = oldZone;
  }
}

/** Import-scoped ping peer. Leaves the child_process API itself intact.
 * @param {string[]} [extraDirs] more directories whose files get the canned ping
 */
export async function installPingPeer(extraDirs = []) {
  const { registerHooks } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const { sharedPaths } = await import("../../src/scenes/v1-shared.js");
  const { scenesDir, libDir } = sharedPaths();
  const pingModule =
    "data:text/javascript," +
    encodeURIComponent(
      `export function execFile(...args) { return globalThis[Symbol.for('pixdcon2.golden.ping')](...args); }`,
    );
  return registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL ?? "";
      if (
        (specifier === "child_process" || specifier === "node:child_process") &&
        [scenesDir, libDir, ...extraDirs].some((dir) =>
          parent.startsWith(pathToFileURL(`${dir}/`).href),
        )
      ) {
        return { url: pingModule, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
}
