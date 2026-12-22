/** The OpenPaper test stack (moved out of test/frames/openpaper.test.js, PIXD-174, so that another test file can use
 * it): the real FramesService and HTTP routes on a manual clock, with a double of the album, of the renderer and of
 * the frame. */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HttpServer } from "../../src/api/http-server.js";
import { manualClock } from "../../src/core/clock.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";
import { FramesService } from "../../src/frames/service.js";
import { decodeSent } from "../../src/frames/sent-photos.js";
import { encodeBmp, spectraPreview } from "../../src/frames/spectra.js";
import { FakeOpenPaper } from "./openpaper-frame.js";
import { requireNetGuard } from "./harness.js";

export const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const photoTemplate = encodeBmp(new Uint8Array(1200 * 1600).fill(6));
export const cardTemplate = encodeBmp(new Uint8Array(1200 * 1600).fill(5));
/** What the tests assume unless they say otherwise, whatever pixdcon ships with (SENT_POLICY).
 * @type {import("../../src/frames/sent-photos.js").SentPolicy} */
const POLICY = { stay: "interval", caption: "none", keepLast: true };

/** @param {import('node:test').TestContext} t @param {string} [start] @param {import("../../src/types.js").Clock} [wallClock] @param {boolean} [lookAhead]
 * @param {Partial<import("../../src/frames/sent-photos.js").SentPolicy>} [policy] what the owner decided about sent photos otherwise than it is by default */
export async function stack(t, start = "2026-12-10T09:00:00Z", wallClock, lookAhead = true, policy = {}) {
  requireNetGuard();
  const dir = await mkdtemp(join(tmpdir(), "pixd173-"));
  const clock = manualClock(Date.parse(start));
  /** @type {string[]} */
  const logs = [];
  const logger = Object.fromEntries(
    Object.keys(quiet).map((level) => [
      level,
      /** @param {...unknown} args */
      (...args) =>
        logs.push(
          JSON.stringify(args, (_, v) =>
            v instanceof Error
              ? {
                  ...v,
                  name: v.name,
                  message: v.message,
                  stack: v.stack,
                  cause: v.cause,
                }
              : v,
          ),
        ),
    ]),
  );
  const photos = ["a", "b", "c", "d"].map((guid, i) => ({
    guid,
    taken: `2026-01-0${i + 1}`,
    width: 20,
    height: 30,
    file: guid,
    bytes: 1,
  }));
  let set = true;
  // What the machine that runs the tests has free is no part of them (a sent photo asks, sent-photos.js).
  const memory = async () => Infinity;
  const album = {
    // The real album constructs fresh records on every call.
    photos: () => photos.map((photo) => ({ ...photo })),
    photo: (/** @type {string} */ guid) => photos.find((p) => p.guid === guid),
    hasSource: () => set,
    setSource: (/** @type {string|null} */ url) => {
      set = url !== null;
    },
    /** What the service does after a sync; syncNow here publishes nothing. */
    mirrored: () => {},
    start: (/** @type {(() => void)|undefined} */ afterMirror) => {
      album.mirrored = () => afterMirror?.();
    },
    stop() {},
    /** Photos the next sync is to look after. */
    rechecks: /** @type {string[]} */ ([]),
    recheck: (/** @type {string} */ guid) => {
      album.rechecks.push(guid);
    },
    syncNow: async () => ({
      ok: true,
      photos: photos.length,
      added: 0,
      removed: 0,
    }),
    status: () => ({ set, photos: photos.length }),
  };
  const render = {
    fail: false,
    calls: 0,
    bad: new Set(),
    unread: new Set(),
    renderEink: async () => Buffer.from("inkplate"),
    renderWedge: async () => Buffer.from("wedge"),
    /** The real decoder without the worker around it, asked as the pool asks (render-pool.js).
     * @param {string} file @param {import("../../src/frames/render-pool.js").RenderControl} [control] */
    sentPhoto: async (file, control) => {
      await control?.research?.start();
      return decodeSent(file);
    },
    focus: async () => ({ box: null, faces: 0 }),
    thumbnail: async () => Buffer.from("thumb"),
    /** @returns {Promise<Buffer>} */
    renderSpectra: async (
      /** @type {string} */ file,
      /** @type {Record<string, unknown>} */ options,
    ) => {
      render.calls++;
      if (render.fail) throw new Error("synthetic render failure");
      if (render.unread.has(file))
        throw Object.assign(new Error("synthetic read failure (EMFILE)"), {
          code: "PHOTO_READ_FAILED",
        });
      if (render.bad.has(file))
        throw Object.assign(new Error("synthetic decode failure"), {
          code: "PHOTO_DECODE_FAILED",
        });
      const bmp = Buffer.from(photoTemplate);
      const hash = createHash("sha256")
        .update(JSON.stringify([file, options]))
        .digest();
      const ink = (/** @type {number} */ i) => [0, 1, 2, 3, 5, 6][hash[i % 32] % 6];
      for (let i = 0; i < 256; i += 2)
        bmp[118 + (2400 + i) / 2] = (ink(i) << 4) | ink(i + 1);
      return bmp;
    },
    /** @param {Record<string, unknown>} [_options] @returns {Promise<Buffer>} */
    renderSpectraCard: async (_options = {}) =>
      Buffer.from(cardTemplate),
    renderSpectraComparison: async (
      /** @type {string} */ file,
      /** @type {Record<string,unknown>} */ options,
    ) => render.renderSpectra(file, { ...options, comparison: true }),
    spectraPreview,
  };
  let frames = new FramesService({
    dir,
    clock: wallClock ?? clock,
    logger: /** @type {any} */ (logger),
    album,
    render,
    zone: "Europe/Vienna",
    memory,
    sentPolicy: { ...POLICY, ...policy },
  });
  await frames.start();
  let server = new HttpServer({
    port: 0,
    host: "127.0.0.1",
    webRoot: resolve("web"),
    logger: /** @type {any} */ (logger),
  });
  registerFrameRoutes(server, frames);
  let base = `http://127.0.0.1:${(await server.start()).port}`;
  t.after(async () => {
    await frames.stop();
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const call = async (
    /** @type {string} */ method,
    /** @type {string} */ path,
    /** @type {unknown} */ body = undefined,
    /** @type {Record<string,string>} */ headers = {},
  ) => {
    const r = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(method === "GET" || method === "HEAD"
        ? {}
        : { body: JSON.stringify(body ?? {}) }),
    });
    const bytes = Buffer.from(await r.arrayBuffer());
    return {
      status: r.status,
      headers: r.headers,
      body: r.headers.get("content-type")?.includes("json")
        ? JSON.parse(bytes.toString())
        : bytes,
    };
  };
  /** Upload a photo for the frame, as the page does (PIXD-174).
   * @param {Buffer|Uint8Array|ReadableStream} bytes @param {Record<string,string>} [headers] @param {string} [name] */
  const upload = async (bytes, headers = {}, name = "paper") => {
    const r = await fetch(`${base}/api/v2/frames/clients/${name}/photos`, /** @type {any} */ ({
      method: "POST", body: bytes, duplex: "half", headers: { "Content-Type": "application/octet-stream", ...headers },
    }));
    return { status: r.status, body: /** @type {any} */ (await r.json()) };
  };
  // The frame's first warm-up waits for the fixture's settings (the PATCH
  // below starts it). Started at creation it renders the first photos with
  // the new frame's method, Feedback, and whichever of them the pool had
  // begun before the PATCH stayed in the cache: then a test that holds
  // Feedback's renders back found the one it waits for already there, about
  // every second run (PIXD-191 r3; test/contract/frames-api.test.js
  // `addPaper` does the same).
  const warming = /** @type {any} */ (frames.openpaper);
  warming.prewarm = () => {};
  const credentials = (
    await call("POST", "/api/v2/frames/openpaper", {
      name: "paper",
      room: "Room",
    })
  ).body;
  if (lookAhead) delete warming.prewarm;
  // These schedule/auth/retry fixtures hold a fixed physical orientation.
  // Auto, changing headers and their geometry are exercised separately below.
  // They hold the classic method too. A new frame is Natural, which mixes with
  // Feedback (PIXD-193), and a research method's cold first fetch starts with
  // the calibrated picture and upgrades at a later wake: that path has its own
  // tests ("OpenPaper v3", the research cache and fallback tests, and
  // "OpenPaper preset" below), and the delivery contract here is the same for
  // every method once its render is there.
  await call("PATCH", "/api/v2/frames/clients/paper", { settings: { orientation: 0, dither: "jarvis-judice-ninke" } });
  const device = new FakeOpenPaper(
    base + credentials.path,
    credentials.user,
    credentials.password,
    wallClock ? undefined : (ms) => clock.advance(ms),
  );
  // Test-mode scenarios stay USB-powered unless a wake explicitly tests battery use.
  const deviceHeaders = device.headers.bind(device);
  device.headers = (options = {}) => ({
    ...deviceHeaders(options),
    "X-OpenPaper-USB-Connected": options.headers?.["X-OpenPaper-USB-Connected"] ?? "1",
  });
  const disk = async () =>
    JSON.parse(await readFile(join(dir, "clients.json"), "utf8"));
  const current = () => frames.clients.get("paper").current;
  const patch = (/** @type {Record<string, unknown>} */ settings) =>
    call("PATCH", "/api/v2/frames/clients/paper", { settings });
  /** @param {Partial<import("../../src/frames/sent-photos.js").SentPolicy>} [changed] a new version came with another answer of the owner's */
  const restart = async (changed = {}) => {
    Object.assign(policy, changed);
    await frames.stop();
    await server.stop();
    frames = new FramesService({
      dir,
      clock: wallClock ?? clock,
      logger: /** @type {any} */ (logger),
      album,
      render,
      zone: "Europe/Vienna",
      memory,
      sentPolicy: { ...POLICY, ...policy },
    });
    if (!lookAhead) frames.openpaper.prewarm = () => {};
    await frames.start();
    server = new HttpServer({
      port: 0,
      host: "127.0.0.1",
      webRoot: resolve("web"),
      logger: /** @type {any} */ (logger),
    });
    registerFrameRoutes(server, frames);
    base = `http://127.0.0.1:${(await server.start()).port}`;
    device.url = base + credentials.path;
  };
  return {
    frames: () => frames,
    clock,
    dir,
    logs,
    photos,
    render,
    album,
    device,
    credentials,
    call,
    upload,
    base: () => base,
    patch,
    disk,
    current,
    restart,
  };
}
