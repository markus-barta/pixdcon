import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { HttpServer } from "../../src/api/http-server.js";
import { manualClock, systemClock } from "../../src/core/clock.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";
import { FramesService } from "../../src/frames/service.js";
import { RenderPool } from "../../src/frames/render-pool.js";
import { encodeBmp, spectraPreview } from "../../src/frames/spectra.js";
import { CLIENT_TYPES } from "../../src/frames/schema.js";
import { FakeOpenPaper, readOpenPaperBmp } from "../helpers/openpaper-frame.js";
import { requireNetGuard } from "../helpers/harness.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
/** @param {import('node:test').TestContext} t @param {string} [start] */
async function stack(t, start = "2026-12-10T09:00:00Z") {
  requireNetGuard();
  const dir = await mkdtemp(join(tmpdir(), "pixd173-"));
  const clock = manualClock(Date.parse(start));
  /** @type {string[]} */
  const logs = [];
  const logger = Object.fromEntries(
    Object.keys(quiet).map((level) => [
      level,
      (/** @type {string} */ line) => logs.push(line),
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
  const album = {
    photos: () => photos,
    photo: (/** @type {string} */ guid) => photos.find((p) => p.guid === guid),
    hasSource: () => set,
    setSource: (/** @type {string|null} */ url) => {
      set = url !== null;
    },
    start() {},
    stop() {},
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
    renderEink: async () => Buffer.from("inkplate"),
    renderWedge: async () => Buffer.from("wedge"),
    focus: async () => ({ box: null, faces: 0 }),
    thumbnail: async () => Buffer.from("thumb"),
    /** @returns {Promise<Buffer>} */
    renderSpectra: async (
      /** @type {string} */ file,
      /** @type {Record<string, unknown>} */ options,
    ) => {
      render.calls++;
      if (render.fail) throw new Error("synthetic render failure");
      const pixels = new Uint8Array(1200 * 1600).fill(6);
      const hash = createHash("sha256")
        .update(JSON.stringify([file, options]))
        .digest();
      for (let i = 0; i < 256; i++)
        pixels[2400 + i] = [0, 1, 2, 3, 5, 6][hash[i % 32] % 6];
      return encodeBmp(pixels);
    },
    /** @param {Record<string, unknown>} [_options] @returns {Promise<Buffer>} */
    renderSpectraCard: async (_options = {}) =>
      encodeBmp(new Uint8Array(1200 * 1600).fill(5)),
    spectraPreview,
  };
  let frames = new FramesService({
    dir,
    clock,
    logger: /** @type {any} */ (logger),
    album,
    render,
    zone: "Europe/Vienna",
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
  const credentials = (
    await call("POST", "/api/v2/frames/openpaper", {
      name: "paper",
      room: "Room",
    })
  ).body;
  const device = new FakeOpenPaper(
    base + credentials.path,
    credentials.user,
    credentials.password,
  );
  const disk = async () =>
    JSON.parse(await readFile(join(dir, "clients.json"), "utf8"));
  const current = () => frames.clients.get("paper").current;
  const patch = (/** @type {Record<string, unknown>} */ settings) =>
    call("PATCH", "/api/v2/frames/clients/paper", { settings });
  const restart = async () => {
    await frames.stop();
    await server.stop();
    frames = new FramesService({
      dir,
      clock,
      logger: quiet,
      album,
      render,
      zone: "Europe/Vienna",
    });
    await frames.start();
    server = new HttpServer({
      port: 0,
      host: "127.0.0.1",
      webRoot: resolve("web"),
      logger: quiet,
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
    patch,
    disk,
    current,
    restart,
  };
}

test("OpenPaper: schema and one-time Basic credentials, constant auth envelope, rotation, cross-type isolation and no credential disclosure", async (t) => {
  const s = await stack(t);
  assert.equal(
    CLIENT_TYPES.openpaper.label,
    'OpenPaper L (13.3" colour e-paper)',
  );
  assert.equal(CLIENT_TYPES.openpaper.settings.interval_min.default, 180);
  assert.ok(Buffer.from(s.credentials.password, "base64url").length >= 16);
  assert.match(s.credentials.password, /^[A-Za-z0-9_-]+$/);
  assert.equal(
    (await s.call("POST", "/api/v2/frames/openpaper", { name: "paper" }))
      .status,
    409,
  );
  const missing = await s.call("GET", s.credentials.path);
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get("www-authenticate") ?? "", /^Basic/);
  for (const [path, auth] of [
    [s.credentials.path, "Basic Zm9vOmJhcg=="],
    ["/api/v2/clients/unknown/current.bmp", "Basic Zm9vOmJhcg=="],
    [s.credentials.path, "Bearer invalid-token-0123456789"],
  ]) {
    const bad = await s.call("GET", path, undefined, { Authorization: auth });
    assert.equal(bad.status, 401);
    assert.deepEqual(bad.body, missing.body);
  }
  assert.equal(s.current(), null);
  for (const [method, suffix] of [
    ["GET", "sync"],
    ["POST", "state"],
    ["GET", "commands"],
    ["GET", "images/wedge.png"],
    ["POST", "pair"],
  ]) {
    const bad = await s.call(
      method,
      `/api/v2/clients/paper/${suffix}`,
      { type: "inkplate", code: "123456" },
      { Authorization: `Bearer ${s.credentials.password}` },
    );
    assert.ok(bad.status >= 400);
  }
  const token = "synthetic-pair-token-0123456789";
  for (const type of ["inkplate", "ipad"]) {
    await s.call(
      "POST",
      `/api/v2/clients/${type}/pair`,
      { type, code: "123456" },
      { Authorization: `Bearer ${token}` },
    );
    await s.call("POST", `/api/v2/frames/pairing/${type}/accept`, {
      code: "123456",
    });
    assert.equal(
      (
        await s.call("GET", `/api/v2/clients/${type}/current.bmp`, undefined, {
          Authorization: `Basic ${Buffer.from(`${type}:${token}`).toString("base64")}`,
        })
      ).status,
      401,
    );
    assert.equal(
      (await s.call("POST", `/api/v2/frames/clients/${type}/password`)).status,
      409,
    );
  }
  const changed = await s.call("POST", "/api/v2/frames/clients/paper/password");
  assert.equal(changed.headers.get("cache-control"), "no-store");
  assert.equal((await s.device.wake()).status, 401);
  s.device.password = changed.body.password;
  assert.equal((await s.device.wake()).status, 200);
  const overview = JSON.stringify((await s.call("GET", "/api/v2/frames")).body);
  const stored = JSON.stringify(await s.disk());
  for (const secret of [
    s.credentials.password,
    changed.body.password,
    Buffer.from(`paper:${changed.body.password}`).toString("base64"),
  ]) {
    assert.ok(
      !stored.includes(secret) &&
        !overview.includes(secret) &&
        !s.logs.join("\n").includes(secret),
    );
  }
  assert.ok(!overview.includes("tokenSha256"));
  assert.equal((await s.disk()).clients.paper.room, "Room");
});

test("OpenPaper: accepted BMP, ETag 304, early/on-time/days-late timer once, failed download retry, button/motion/reset/HEAD and restart", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 30, night: null });
  assert.equal((await s.device.wake({ method: "HEAD" })).status, 200);
  assert.equal(s.current(), null);
  const first = await s.device.wake();
  assert.equal(first.status, 200);
  readOpenPaperBmp(first.body);
  assert.equal(s.current()?.guid, "a");
  assert.equal((await s.disk()).clients.paper.current.guid, "a");
  const before = structuredClone(s.current());
  assert.equal((await s.device.wake()).status, 304);
  assert.equal(s.device.sleep, 1800);
  await s.clock.advance(60_000);
  await s.device.wake({ wake: "motion" });
  assert.equal(s.device.sleep, 1740);
  await s.clock.advance(27 * 60_000);
  assert.equal(
    (await s.device.wake()).status,
    304,
    "two minutes early is not due",
  );
  await s.clock.advance(70_000);
  assert.equal(
    (await s.device.wake({ failDownload: true })).status,
    200,
    "50s early is within 3%",
  );
  assert.equal(s.current()?.guid, "b");
  const offered = structuredClone(s.current());
  await s.clock.advance(2 * 86400_000);
  const retry = await s.device.wake();
  assert.equal(retry.status, 200);
  assert.deepEqual(
    s.current(),
    offered,
    "failed transfer retries same photo even days late",
  );
  await s.restart();
  assert.deepEqual(s.current(), offered);
  await s.device.wake({ method: "HEAD" });
  assert.deepEqual(s.current(), offered);
  await s.device.wake({ wake: "motion" });
  assert.deepEqual(s.current(), offered);
  await s.device.wake({ wake: "reset", forced: true });
  assert.deepEqual(s.current(), offered);
  await s.device.wake();
  assert.equal(s.current()?.guid, "c", "days late steps only once");
  assert.equal((await s.device.wake()).status, 304, "repeat does not step");
  await s.clock.advance(30 * 60_000);
  await s.device.wake();
  assert.equal(s.current()?.guid, "d", "exactly due");
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "a");
  assert.ok(s.current()?.since !== before?.since);
});

test("OpenPaper: failed first download and failed render never skip; settings re-render without stepping; persisted page choice, next and test card", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake({ failDownload: true });
  const first = structuredClone(s.current());
  await s.clock.advance(20 * 60_000);
  await s.device.wake();
  assert.deepEqual(s.current(), first);
  const oldEtag = s.device.etag;
  await s.patch({ saturation: 0.6 });
  await s.device.wake();
  assert.equal(s.current()?.guid, "a");
  assert.equal(s.current()?.since, first?.since);
  assert.notEqual(s.device.etag, oldEtag);
  s.render.fail = true;
  await s.patch({ contrast: 1.4 });
  const before = structuredClone(s.current());
  assert.equal((await s.device.wake({ wake: "button" })).status, 500);
  assert.deepEqual(s.current(), before);
  s.render.fail = false;
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "b");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "d" });
  await s.restart();
  await s.device.wake({ wake: "motion" });
  assert.equal(s.current()?.guid, "d");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { step: 1 });
  await s.device.wake();
  assert.equal(s.current()?.guid, "a");
  await s.call("POST", "/api/v2/frames/clients/paper/test-card");
  const photo = structuredClone(s.current());
  const card = await s.device.wake();
  assert.equal(readOpenPaperBmp(card.body)[0], 5);
  assert.deepEqual(s.current(), photo);
  assert.equal((await s.device.wake()).status, 304);
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "b");
  assert.equal(s.frames().clients.get("paper").testCard, false);
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" });
  await s.device.wake();
  assert.equal(s.current()?.guid, "c");
});

test("OpenPaper: left-out and removed current photos, all left out, empty/unset album, valid telemetry only and wrong-display notice", async (t) => {
  const s = await stack(t);
  await s.device.wake({
    headers: {
      "X-OpenPaper-Battery-Millivolts": "4200",
      "X-OpenPaper-USB-Connected": "0",
      "X-OpenPaper-Charging": "1",
      "X-OpenPaper-WiFi-RSSI": "-67",
      "X-OpenPaper-Orientation": "3",
      "X-OpenPaper-Firmware-Version": "1.2.3",
    },
  });
  const telemetry = s.frames().clients.get("paper").state;
  assert.deepEqual(telemetry, {
    volts: 4.2,
    usb: false,
    charging: true,
    rssi: -67,
    orientation: 3,
    release: "1.2.3",
    display: "epd13",
    wakeup: "timer",
  });
  await s.device.wake({
    headers: {
      "X-OpenPaper-Battery-Millivolts": "nan",
      "X-OpenPaper-USB-Connected": "2",
      "X-OpenPaper-WiFi-RSSI": "-999",
      "X-OpenPaper-Orientation": "4",
    },
  });
  assert.deepEqual(s.frames().clients.get("paper").state, telemetry);
  const before = structuredClone(s.current());
  assert.equal(
    (await s.device.wake({ headers: { "X-OpenPaper-Display": "epd7" } }))
      .status,
    409,
  );
  assert.deepEqual(s.current(), before);
  assert.equal(
    (await s.call("GET", "/api/v2/frames")).body.clients[0].state.display,
    "epd7",
  );
  s.frames().clients.hide("paper", "A", "device");
  const choices = await s.call("GET", "/api/v2/frames/clients/paper/photos");
  assert.equal(choices.status, 200);
  assert.deepEqual(
    choices.body.photos.map((/** @type {any} */ p) => p.guid),
    ["b", "c", "d"],
  );
  await s.device.wake();
  assert.equal(s.current()?.guid, "b");
  s.photos.splice(
    s.photos.findIndex((p) => p.guid === "b"),
    1,
  );
  await s.device.wake();
  assert.equal(s.current()?.guid, "c");
  for (const p of s.photos)
    s.frames().clients.hide("paper", p.guid.toUpperCase(), "all");
  assert.equal((await s.device.wake()).status, 404);
  s.photos.length = 0;
  assert.equal((await s.device.wake()).status, 404);
  await s.album.setSource(null);
  assert.equal((await s.device.wake()).status, 404);
});

for (const [label, start, end] of [
  ["midnight", "2026-12-10T21:50:00Z", "2026-12-11T06:00:00Z"],
  ["spring DST", "2026-03-28T21:50:00Z", "2026-03-29T05:00:00Z"],
  ["autumn DST", "2026-10-24T20:50:00Z", "2026-10-25T06:00:00Z"],
])
  test(`OpenPaper: night across ${label}, sleep through to local 07:00, no drift advance before night ends`, async (t) => {
    const s = await stack(t, start);
    await s.patch({ interval_min: 30 });
    await s.device.wake();
    const initial = structuredClone(s.current());
    await s.clock.advance(30 * 60_000);
    assert.equal((await s.device.wake()).status, 304);
    assert.deepEqual(s.current(), initial);
    assert.equal(s.device.sleep, (Date.parse(end) - s.clock.now()) / 1000);
    await s.clock.advance(Date.parse(end) - s.clock.now() - 30_000);
    await s.device.wake();
    assert.deepEqual(s.current(), initial);
    await s.clock.advance(30_000);
    await s.device.wake();
    assert.equal(s.current()?.guid, "b");
  });

test("OpenPaper: real render pool and in-process server deliver untouched BMP and measured-colour PNG without blocking the event loop", async (t) => {
  const s = await stack(t);
  const file = join(s.dir, "synthetic.png");
  await sharp({
    create: { width: 80, height: 120, channels: 3, background: "#d2a381" },
  })
    .png()
    .toFile(file);
  for (const p of s.photos) p.file = file;
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  s.render.renderSpectra = (file, options) => pool.renderSpectra(file, options);
  s.render.renderSpectraCard = (options = {}) =>
    pool.renderSpectraCard(options);
  s.render.spectraPreview = async (bmp) =>
    Buffer.from(await pool.spectraPreview(bmp));
  await s.patch({
    saturation: 1.2,
    date: "day",
    number: "x/y",
    orientation: 90,
  });
  let ticks = 0;
  const interval = setInterval(() => ticks++, 10);
  const start = performance.now();
  const response = await s.device.wake();
  clearInterval(interval);
  assert.equal(response.status, 200);
  readOpenPaperBmp(response.body);
  assert.ok(
    performance.now() - start < 3000,
    "full render and request under 3 seconds on this Mac",
  );
  assert.ok(ticks > 2, "worker keeps HTTP loop responsive");
  const png = await s.call("GET", "/api/v2/frames/clients/paper/preview.png");
  assert.equal((await sharp(png.body).metadata()).width, 1200);
});

test("OpenPaper: concurrent due wakes advance once; disk failure rolls back; a removed photo keeps its place; choosing the current photo holds it", async (t) => {
  const s = await stack(t);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  await s.clock.advance(5 * 60_000);
  const auth = {
    Authorization: `Basic ${Buffer.from(`paper:${s.credentials.password}`).toString("base64")}`,
    "X-OpenPaper-Display": "epd13",
    "X-OpenPaper-Wakeup": "timer",
    "If-None-Match": s.device.etag ?? "",
  };
  const answers = await Promise.all([
    s.call("GET", s.credentials.path, undefined, auth),
    s.call("GET", s.credentials.path, undefined, auth),
  ]);
  assert.deepEqual(
    answers.map((a) => a.status),
    [200, 200],
  );
  assert.equal(answers[0].headers.get("etag"), answers[1].headers.get("etag"));
  assert.equal(s.current()?.guid, "b");
  const clients = s.frames().clients;
  const save = clients.save.bind(clients);
  clients.save = () => Promise.reject(new Error("synthetic disk failure"));
  const before = structuredClone(s.current());
  const failed = await s.device.wake({ wake: "button" });
  assert.equal(failed.status, 500);
  assert.deepEqual(s.current(), before);
  clients.save = save;
  await s.device.wake({ wake: "button" });
  assert.equal(s.current()?.guid, "c");
  await s.call("POST", "/api/v2/frames/clients/paper/next", { photo: "c" });
  await s.device.wake();
  assert.equal(s.current()?.guid, "c");
  s.photos.splice(
    s.photos.findIndex((p) => p.guid === "c"),
    1,
  );
  await s.device.wake();
  assert.equal(
    s.current()?.guid,
    "d",
    "removed C keeps its position after A/B",
  );
});

test("OpenPaper: render deadline includes queued requests; timeout or a changed choice cannot commit a late render", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const initial = structuredClone(s.current());
  const render = s.render.renderSpectra;
  /** @type {(() => void)|undefined} */ let release;
  const gate = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  s.render.renderSpectra = async (file, options) => {
    await gate;
    return render(file, options);
  };
  await s.patch({ contrast: 0.6 });
  // Start two requests while the new setting's render is held, then exhaust
  // both budgets without letting the render finish.
  const first = s.device.wake({ wake: "button" });
  const second = s.device.wake();
  await new Promise((resolve) => setTimeout(resolve, 30));
  await s.clock.advance(8001);
  assert.deepEqual(
    (await Promise.all([first, second])).map((a) => a.status),
    [503, 503],
  );
  assert.deepEqual(s.current(), initial);
  release?.();
  await s.device.wake({ wake: "reset", forced: true });
  assert.equal(
    s.current()?.guid,
    initial?.guid,
    "late timed-out button did not step",
  );
  s.render.renderSpectra = render;
});

test("OpenPaper: random order completes each round, survives restart and skips left-out photos", async (t) => {
  const s = await stack(t);
  await s.patch({ order: "random", interval_min: 5, night: null });
  /** @type {string[]} */ const seen = [];
  for (let i = 0; i < 12; i++) {
    await s.device.wake();
    seen.push(s.current()?.guid ?? "");
    await s.clock.advance(5 * 60_000);
    if (i === 5) await s.restart();
  }
  for (let i = 0; i < 12; i += 4)
    assert.equal(new Set(seen.slice(i, i + 4)).size, 4);
  const hidden = s.current()?.guid ?? "a";
  s.frames().clients.hide("paper", hidden.toUpperCase(), "device");
  for (let i = 0; i < 4; i++) {
    await s.device.wake();
    assert.notEqual(s.current()?.guid, hidden);
    await s.clock.advance(5 * 60_000);
  }
});

test("OpenPaper: unsuccessful credential writes leave no orphan frame and keep the previous password valid", async (t) => {
  const s = await stack(t);
  const clients = s.frames().clients;
  const save = clients.save.bind(clients);
  clients.save = () => Promise.reject(new Error("synthetic disk failure"));
  assert.equal(
    (await s.call("POST", "/api/v2/frames/openpaper", { name: "other" }))
      .status,
    500,
  );
  assert.equal(clients.clients.has("other"), false);
  assert.equal(
    (await s.call("POST", "/api/v2/frames/clients/paper/password")).status,
    500,
  );
  clients.save = save;
  assert.equal((await s.device.wake()).status, 200);
});

test("OpenPaper: a schedule or order change gives a new ETag and keeps the photo on the first fetch", async (t) => {
  const s = await stack(t);
  await s.device.wake();
  const initial = s.current()?.guid;
  const etag = s.device.etag;
  await s.clock.advance(6 * 60_000);
  await s.patch({ interval_min: 5, night: null });
  await s.device.wake();
  assert.equal(s.current()?.guid, initial);
  assert.notEqual(s.device.etag, etag);
  assert.equal(s.device.sleep, 60);
  const before = s.device.etag;
  await s.patch({ order: "random" });
  await s.device.wake();
  assert.equal(s.current()?.guid, initial);
  assert.notEqual(s.device.etag, before);
});
