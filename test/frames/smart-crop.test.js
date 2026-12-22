import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { HttpServer } from "../../src/api/http-server.js";
import { manualClock } from "../../src/core/clock.js";
import { renderEink } from "../../src/frames/eink.js";
import { renderSpectra } from "../../src/frames/spectra.js";
import { FramesService } from "../../src/frames/service.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";
import {
  automatic,
  manualRect,
  SmartCropCache,
  fingerprint,
  SMART_VERSION,
} from "../../src/frames/smart-crop.js";
import {
  decisionLine,
  moveCrop,
  previewHtml,
  visibleDecision,
  tabletStyle,
} from "../../web/frames/crop-preview.js";
import { FakeOpenPaper } from "../helpers/openpaper-frame.js";
import { requireNetGuard } from "../helpers/harness.js";

/** @typedef {import("../../src/frames/faces.js").Face} Face */
const wide = { width: 800, height: 600 };
const tall = { width: 600, height: 800 };
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
/** @param {number} centre @returns {Face} */
function face(centre, y = 0.3, yaw = 0, w = 0.12, score = 0.96) {
  return {
    x: centre - w / 2,
    y: y - 0.08,
    w,
    h: 0.2,
    score,
    turns: 0,
    landmarks: [
      [centre - 0.025, y],
      [centre + 0.025, y],
      [centre + yaw * 0.05, y + 0.04],
      [centre - 0.02, y + 0.09],
      [centre + 0.02, y + 0.09],
    ],
  };
}
/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pixd187-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "stripes.png");
  const rgb = Buffer.alloc(1200 * 600 * 3, 255);
  for (let i = 0; i < 600; i++) rgb.fill(0, i * 3600, i * 3600 + 900);
  await sharp(rgb, { raw: { width: 1200, height: 600, channels: 3 } })
    .png()
    .toFile(file);
  return {
    dir,
    photo: {
      guid: "sample",
      file,
      width: 1200,
      height: 600,
      taken: "2026-01-02",
      bytes: 1,
    },
  };
}

test("smart geometry: thirds, look room, edge constraints, group and passer-by", async (t) => {
  const { photo } = await fixture(t);
  for (const [yaw, left] of [
    [0, 375],
    [0.1, 375],
    [0.3, 450],
    [-0.3, 300],
  ]) {
    const d = await automatic(photo, tall, [face(0.5, 1 / 3, yaw)]);
    assert.equal(d.crop.left, left);
    assert.ok(d.eyesOnThird);
    assert.equal(d.faces[0].eyes.length, 2);
  }
  const edge = face(0.06, 0.12);
  const clipped = await automatic(photo, tall, [edge]);
  assert.equal(clipped.crop.left, 0);
  assert.equal(clipped.faces[0].zone.top, 0);
  assert.equal(clipped.faces[0].zone.left, 0);
  assert.equal(clipped.faces[0].zone.height, 162);
  const tiny = face(0.9, 0.2, 0, 0.01, 0.78);
  for (const group of [
    [face(0.38), face(0.62)],
    [face(0.38), face(0.55), face(0.62)],
  ]) {
    const d = await automatic(photo, wide, [...group, tiny]);
    assert.equal(d.rule, "group centred");
    assert.equal(d.crop.left, 200);
    assert.equal(d.faces.at(-1)?.used, false);
    assert.equal(d.confidence, 0.96);
    assert.deepEqual(d.exceptions, []);
    for (const { zone } of d.faces.filter((f) => f.used)) {
      assert.ok(
        zone.left >= d.crop.left &&
          zone.left + zone.width <= d.crop.left + d.crop.width,
      );
    }
  }
  const noRoom = await automatic(photo, tall, [face(0.15), face(0.85)]);
  assert.equal(noRoom.mode, "fit");
  assert.equal(noRoom.share, 1);
  assert.equal(noRoom.fallback, "group does not fit");
  assert.equal(
    (await automatic(photo, tall, [face(0.5, 0.4, 0, 0.4)])).mode,
    "fit",
  );
  const outside = face(0.5);
  outside.landmarks = [
    [0.15, 0.5],
    [0.5, 0.5],
  ];
  assert.equal(
    (await automatic(photo, tall, [outside])).mode,
    "fit",
    "eyes beyond a face box extend its zone",
  );
  const upright = photo.file + "-upright.png";
  await sharp(photo.file)
    .withMetadata({ orientation: 6 })
    .png()
    .toFile(upright);
  const portrait = await automatic({ ...photo, file: upright }, wide, [
    face(0.5, 0.45),
  ]);
  assert.deepEqual(portrait.image, { width: 600, height: 1200 });
  assert.equal(
    portrait.crop.top,
    348,
    "protected forehead limits vertical placement",
  );
  assert.ok(!portrait.eyesOnThird);
  const placed = await automatic({ ...photo, file: upright }, wide, [
    { ...face(0.5, 0.45), y: 0.41, h: 0.12 },
  ]);
  assert.equal(placed.crop.top, 390);
  assert.ok(placed.eyesOnThird);
});

test("smart geometry: a sideways face gets forehead room, local yaw and two-axis centring", async (t) => {
  const { photo } = await fixture(t);
  for (const turns of [1, 3]) {
    const sign = turns === 1 ? 1 : -1;
    const side = {
      ...face(0.5, 0.48, 0, 0.1),
      turns,
      y: 0.4,
      landmarks: /** @type {Array<[number,number]>} */ ([
        [0.51, 0.45],
        [0.51, 0.55],
        [0.49, 0.5 + sign * 0.03],
      ]),
    };
    const d = await automatic(photo, tall, [side]);
    assert.equal(d.rule, "centred");
    assert.equal(d.crop.left, 375);
    assert.equal(d.faces[0].turns, turns);
    assert.ok(Math.abs(d.faces[0].yaw - 0.3) < 1e-8);
    assert.deepEqual(d.faces[0].zone, {
      left: turns === 1 ? 522 : 492,
      top: 216,
      width: 186,
      height: 168,
    });
    const short = await automatic(photo, { width: 4, height: 1 }, [side]);
    assert.equal(short.crop.top, 150);
    assert.ok(!short.eyesOnThird);
  }
});

test("smart geometry: seeded EXIF, edges, turns, groups and extreme aspects", async (t) => {
  const { photo } = await fixture(t);
  let seed = 187;
  const random = () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const size = () => 40 + Math.floor(random() * 760);
  const position = (/** @type {number} */ span) => {
    const edge = random();
    return edge < 0.2 ? 0 : edge > 0.8 ? 1 - span : random() * (1 - span);
  };
  let croppedFaces = 0,
    fitted = 0;
  for (let i = 0; i < 48; i++) {
    const width = size(),
      height = size();
    const orientation = [1, 6, 3, 8][i % 4];
    await sharp({ create: { width, height, channels: 3, background: "grey" } })
      .withMetadata({ orientation })
      .png()
      .toFile(photo.file);
    const W = orientation >= 5 ? height : width;
    const H = orientation >= 5 ? width : height;
    for (let n = 0; n <= 6; n++) {
      const shape = [
        { width: 1, height: 16384 },
        { width: 16384, height: 1 },
        { width: 1, height: 8 },
        { width: 8, height: 1 },
        wide,
        tall,
        { width: W, height: H },
        { width: size(), height: size() },
      ][(i + n) % 8];
      const faces = Array.from({ length: n }, () => {
        const w = 0.01 + random() * 0.35,
          h = 0.01 + random() * 0.35;
        const x = position(w),
          y = position(h);
        const landmarks = Array.from(
          { length: 5 },
          () =>
            /** @type {[number,number]} */ ([
              x + w * (1.6 * random() - 0.3),
              y + h * (1.6 * random() - 0.3),
            ]),
        );
        return {
          x,
          y,
          w,
          h,
          score: 0.75 + random() / 4,
          turns: Math.floor(random() * 4),
          landmarks,
        };
      });
      const d = await automatic({ ...photo, width, height }, shape, faces);
      assert.deepEqual(d.image, { width: W, height: H });
      const c = d.crop;
      assert.ok(Object.values(c).every(Number.isInteger));
      assert.ok(c.left >= 0 && c.top >= 0 && c.width > 0 && c.height > 0);
      assert.ok(c.left + c.width <= W && c.top + c.height <= H);
      if (d.mode === "fit") {
        fitted++;
        assert.deepEqual(c, { left: 0, top: 0, width: W, height: H });
        assert.ok(d.fallback);
        continue;
      }
      assert.ok(
        Math.abs(c.width * shape.height - c.height * shape.width) <=
          Math.max(shape.width, shape.height) / 2,
      );
      const inside = (/** @type {number} */ x, /** @type {number} */ y) =>
        assert.ok(
          x >= c.left &&
            x <= c.left + c.width &&
            y >= c.top &&
            y <= c.top + c.height,
        );
      for (const { used, zone, eyes } of d.faces) {
        if (!used) continue;
        croppedFaces++;
        inside(zone.left, zone.top);
        inside(zone.left + zone.width, zone.top + zone.height);
        assert.equal(eyes.length, 2);
        for (const [x, y] of eyes) inside(x, y);
      }
    }
  }
  assert.ok(croppedFaces > 100 && fitted > 100);
});

test("smart content: broken pixels after readable metadata cache one whole-photo exception", async (t) => {
  const { photo } = await fixture(t);
  const png = await sharp(photo.file).png().toBuffer();
  await writeFile(photo.file, png.subarray(0, 100));
  assert.equal((await sharp(photo.file).metadata()).width, photo.width);
  let saves = 0;
  const cache = new SmartCropCache(() => saves++);
  const input = {
    shape: tall,
    version: SMART_VERSION,
    aspect: "3x4",
    source: fingerprint(photo),
    slot: "sample/3x4",
    manual: null,
  };
  const entry = { faces: 0, box: null };
  const d = await cache.get(photo, input, entry);
  assert.equal(d.mode, "fit");
  assert.equal(d.share, 1);
  assert.deepEqual(d.exceptions, ["analysis unavailable"]);
  assert.equal(await cache.get(photo, input, entry), d);
  assert.equal(saves, 1);
});

test("smart content: a file that cannot be read gets no decision, and the real one once it can (PIXD-198)", async (t) => {
  const { photo } = await fixture(t);
  const whole = await readFile(photo.file);
  let saves = 0;
  const cache = new SmartCropCache(() => saves++);
  // Too many open files or a disk error leave the file's fingerprint as it is.
  const input = {
    shape: tall,
    version: SMART_VERSION,
    aspect: "3x4",
    source: fingerprint(photo),
    slot: "sample/3x4",
    manual: null,
  };
  for (const entry of [{ faces: 0, box: null }, { faces: 1, box: null, detections: [face(0.5)] }, { faces: 0, box: null, failed: true }]) {
    const stored = /** @type {import("../../src/frames/service.js").FaceEntry} */ (entry);
    saves = 0;
    await rm(photo.file);
    await mkdir(photo.file);
    await assert.rejects(cache.get(photo, input, stored), { code: "PHOTO_READ_FAILED" });
    assert.deepEqual([stored.decisions, saves, cache.pending.size], [{}, 0, 0]);
    await rmdir(photo.file);
    await writeFile(photo.file, whole);
    const d = await cache.get(photo, input, stored);
    assert.equal(d.fallback, stored.failed ? "analysis unavailable" : null);
    assert.deepEqual([d.image, saves], [{ width: 1200, height: 600 }, 1]);
  }
});

test("smart page: exception filter, guides and clamped move and resize", async (t) => {
  const { photo } = await fixture(t);
  const good = await automatic(photo, wide, [face(0.5, 1 / 3)]);
  const d = { ...good, shape: wide, guid: photo.guid, source: "synthetic" };
  assert.ok(!visibleDecision(good, true));
  assert.match(tabletStyle(good, 90) ?? "", /width:150%;height:100%;left:-25%/);
  assert.equal(tabletStyle({ ...good, mode: "fit" }, 90), null);
  assert.ok(visibleDecision(good, false));
  assert.match(
    decisionLine(good),
    /1 face · centred · eyes on 1\/3 · crop 67%/,
  );
  for (const cls of ["sc-eye", "sc-face", "sc-zone", "sc-window", "sc-grip"])
    assert.ok(previewHtml(d, d.crop).includes(cls));
  for (const faces of [
    [face(0.5, 0.3, 0, 0.05)],
    [face(0.5, 0.3, 0, 0.2, 0.84)],
    [face(0.1), face(0.9)],
  ])
    assert.ok(visibleDecision(await automatic(photo, wide, faces), true));
  const smaller = moveCrop(d, d.crop, -400, 0, true);
  assert.deepEqual(smaller, { left: 200, top: 0, width: 400, height: 300 });
  assert.deepEqual(moveCrop(d, smaller, 999, 999, false), {
    left: 800,
    top: 300,
    width: 400,
    height: 300,
  });
  assert.deepEqual(manualRect(smaller, d.image, wide), smaller);
  assert.equal(manualRect({ ...smaller, height: 301 }, d.image, wide), null);
});

test("smart content: reproducible detail away from centre, no exception for landscapes", async (t) => {
  const { photo } = await fixture(t);
  const pixels = Buffer.alloc(1200 * 600 * 3, 128);
  for (let y = 0; y < 600; y++)
    for (let x = 970; x < 1200; x++) {
      const i = 3 * (y * 1200 + x);
      pixels[i] = 255;
      pixels[i + 1] = Math.floor(x / 20) % 2 ? 255 : 0;
      pixels[i + 2] = 0;
    }
  await sharp(pixels, { raw: { width: 1200, height: 600, channels: 3 } })
    .png()
    .toFile(photo.file);
  const d = await automatic(photo, tall, []);
  assert.deepEqual(await automatic(photo, tall, []), d);
  assert.equal(d.rule, "content");
  assert.ok(d.crop.left > 680);
  assert.deepEqual(d.exceptions, []);
  assert.equal(d.confidence, null);
});

/** @param {Buffer} bytes */
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
test("smart compatibility: fill and fit bytes from 33db610, both renderers", async (t) => {
  const { photo } = await fixture(t);
  assert.equal(
    digest(await renderEink(photo.file, { fit: "fill", date: "off" })),
    "f8ef7efe1d802d13e45173c63b2d13a7414365f76e426f2d5df569fb76a100c2",
  );
  const inkFit = await renderEink(photo.file, { fit: "fit", date: "off" });
  assert.equal(
    digest(inkFit),
    "9d6b749aa0a3152432999a270ca597c3d69afbdcbb301425df51afcb6e498a2d",
  );
  assert.equal(
    digest(
      await renderEink(photo.file, { fit: "smart", crop: null, date: "off" }),
    ),
    digest(inkFit),
  );
  assert.equal(
    digest(await renderSpectra(photo.file, { fit: "fill", date: "off" })),
    "8d62bae86c2cea8e2b1432c392728d63300de73de30c99e8d87d3c70c20d6f7a",
  );
  const paperFit = await renderSpectra(photo.file, { fit: "fit", date: "off" });
  assert.equal(
    digest(paperFit),
    "0f2778fb9d3ce268a1cc9342bebc9779aa19b03177c10468e4bff74abc3a5550",
  );
  assert.equal(
    digest(
      await renderSpectra(photo.file, {
        fit: "smart",
        crop: null,
        date: "off",
      }),
    ),
    digest(paperFit),
  );
});

// It renders for real for three frame types: 18 s on an idle Mac, 21 to 23 s on a CI runner, over the 20 s every test gets (PIXD-210).
test("smart API: three frame types, authenticated tablet, manual override, restart, ETags and replacement", { timeout: 40000 }, async (t) => {
  requireNetGuard();
  /** @type {HttpServer|undefined} */
  let server;
  /** @type {FramesService} */
  let frames;
  t.after(async () => {
    await server?.stop();
    await frames?.stop();
  });
  const { dir, photo } = await fixture(t);
  const clock = manualClock(Date.parse("2026-12-10T09:00:00Z"));
  let calls = 0;
  let detections = [face(0.2, 1 / 3)];
  let base = "";
  const start = async () => {
    frames = new FramesService({
      dir,
      clock,
      logger: quiet,
      zone: "Europe/Vienna",
      album: {
        start() {},
        stop() {},
        setSource() {},
        hasSource: () => true,
        status: () => ({ set: true, photos: 1 }),
        // Like the real album, return fresh records on every lookup.
        photos: () => [{ ...photo }],
        photo: (id) => (id === photo.guid ? { ...photo } : undefined),
        syncNow: async () => ({ ok: true, photos: 1, added: 0, removed: 0 }),
      },
      render: {
        renderEink,
        renderSpectra,
        renderWedge: async () => Buffer.alloc(0),
        renderSpectraCard: async () => Buffer.alloc(0),
        thumbnail: async () => Buffer.alloc(0),
        focus: async () => {
          calls++;
          return { box: null, faces: detections.length, detections };
        },
      },
    });
    await frames.start();
    server = new HttpServer({
      port: 0,
      host: "127.0.0.1",
      webRoot: resolve("web"),
      logger: quiet,
      position: () => "e-0",
    });
    registerFrameRoutes(server, frames);
    base = "http://127.0.0.1:" + (await server.start()).port;
    return frames;
  };
  const initial = await start();
  const token = randomUUID();
  for (const name of ["ipad", "inkplate"]) {
    initial.clients.requestPairing(name, token, { type: name, code: "123456" });
    initial.clients.acceptPairing(name, "123456");
  }
  /** @param {string} path @param {string} [method] @param {unknown} [data] @param {number} [status] */
  async function json(path, method = "GET", data = undefined, status = 200) {
    const res = await fetch(base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(data),
    });
    const answer = /** @type {any} */ (await res.json());
    assert.equal(
      res.status,
      status,
      method + " " + path + " " + (answer.error ?? ""),
    );
    return answer;
  }
  const admin = "/api/v2/frames/clients/";
  const ink = admin + "inkplate";
  const pad = admin + "ipad";
  const tablet = "/api/v2/clients/ipad/crops/sample";
  const crop = "/crops/sample";
  const state = "/api/v2/clients/ipad/state";
  const sync = "/api/v2/clients/inkplate/sync?caps=captions";
  const override = { left: 600, top: 0, width: 600, height: 450 };
  const getInk = async () => {
    const s = await json(sync);
    const res = await fetch(base + s.images[0].url, {
      headers: { Authorization: "Bearer " + token },
    });
    assert.equal(res.status, 200);
    return {
      id: s.images[0].id,
      tag: res.headers.get("etag"),
      hash: digest(Buffer.from(await res.arrayBuffer())),
    };
  };
  assert.equal(initial.clients.get("inkplate").settings.fit, "fill");
  assert.equal((await fetch(base + tablet)).status, 401);
  await json(state, "POST", {
    capabilities: {
      commands: ["set"],
      settings: { fit: ["fit", "fill"], orientation: [90] },
    },
    settings: { orientation: 90 },
  });
  await json(pad, "PATCH", { settings: { fit: "smart" } }, 400);
  const [a, b] = await Promise.all([json(tablet), json(ink + crop)]);
  assert.equal(calls, 1);
  assert.deepEqual(a.crop, b.crop);
  assert.deepEqual(b.shape, wide);
  assert.equal(b.crop.left, 0);
  assert.deepEqual((await json(pad + "/photos")).photos, [
    { guid: photo.guid, taken: photo.taken },
  ]);
  await json(state, "POST", {
    capabilities: {
      commands: ["set"],
      settings: { fit: ["fit", "fill", "smart"] },
      viewport: { width: 1600, height: 1000 },
    },
    settings: { fit: "fill" },
  });
  await json(pad, "PATCH", { settings: { fit: "smart" } });
  const padView = await json(tablet);
  assert.equal(padView.aspect, "8x5");
  assert.equal(padView.crop.width, 960);
  assert.equal((await json(pad + crop + "?shape=portrait")).aspect, "5x8");
  assert.equal((await json(tablet)).aspect, "8x5");
  await json(pad + crop, "PUT", { ...a, crop: override }, 409);
  await json(pad + crop, "PUT", {
    ...padView,
    crop: { left: 400, top: 0, width: 800, height: 500 },
  });
  assert.equal((await json(tablet)).rule, "manual");
  await json(state, "POST", {
    settings: { fit: "smart" },
    photo: { id: "sample" },
  });
  const overview = await json("/api/v2/frames");
  const ipad = overview.clients.find(
    (/** @type {{name:string}} */ c) => c.name === "ipad",
  );
  assert.deepEqual(ipad.smartPreview.crop, (await json(tablet)).crop);
  const legacy = await getInk();
  await json(ink, "PATCH", { settings: { fit: "smart" } });
  const auto = await getInk();
  assert.notEqual(auto.hash, legacy.hash);
  for (const bad of [
    { ...override, top: 200 },
    { ...override, width: 300 },
    { ...override, left: 0.1 },
    {},
  ])
    await json(ink + crop, "PUT", { ...b, crop: bad }, 400);
  assert.equal(
    (await json(ink + crop, "PUT", { ...b, crop: override })).rule,
    "manual",
  );
  const manual = await getInk();
  assert.notEqual(manual.id, auto.id);
  assert.notEqual(manual.tag, auto.tag);
  assert.notEqual(manual.hash, auto.hash);
  await json(ink, "PATCH", { settings: { orientation: 90 } });
  assert.equal((await json(ink + crop)).aspect, "3x4");
  assert.notEqual((await json(ink + crop)).rule, "manual");
  await json(ink, "PATCH", { settings: { orientation: 0 } });
  await server?.stop();
  await initial.stop();
  const restored = await start();
  assert.deepEqual((await json(ink + crop)).crop, override);
  assert.deepEqual(await getInk(), manual);
  assert.equal((await json(tablet)).rule, "manual");
  assert.deepEqual(
    (await json(ink + crop, "PUT", { ...b, crop: null })).crop,
    b.crop,
  );
  assert.deepEqual(await getInk(), auto);
  await json(ink, "PATCH", { settings: { fit: "fill" } });
  assert.deepEqual(await getInk(), legacy);
  const created = await json(
    "/api/v2/frames/openpaper",
    "POST",
    { name: "paper" },
    201,
  );
  const device = new FakeOpenPaper(
    base + created.path,
    created.user,
    created.password,
    (ms) => clock.advance(ms),
  );
  assert.equal(restored.clients.get("paper").settings.fit, "smart");
  const motion = {
    wake: "motion",
    headers: { "X-OpenPaper-Orientation": "1" },
  };
  assert.equal((await device.wake(motion)).status, 200);
  const tag = device.etag;
  const before = digest(/** @type {Buffer} */ (device.bmp));
  const paper = admin + "paper" + crop;
  const decision = await json(paper);
  assert.equal(decision.aspect, "3x4");
  assert.equal(decision.crop.left, 15);
  const landscape = paper + "?shape=landscape";
  const alternate = await json(landscape);
  assert.deepEqual(alternate.shape, { width: 1600, height: 1200 });
  await json(paper + "?shape=square", "GET", undefined, 400);
  await json(landscape, "PUT", { ...decision, crop: null }, 409);
  await json(landscape, "PUT", { ...alternate, crop: override });
  assert.deepEqual((await json(landscape)).crop, override);
  assert.deepEqual(await json(paper), decision);
  await json(landscape, "PUT", { ...alternate, crop: null });
  assert.deepEqual(await json(landscape), alternate);
  await json(paper, "PUT", {
    ...decision,
    crop: { left: 750, top: 0, width: 450, height: 600 },
  });
  assert.equal((await device.wake(motion)).status, 200);
  assert.notEqual(device.etag, tag);
  assert.notEqual(digest(/** @type {Buffer} */ (device.bmp)), before);
  assert.equal(calls, 1, "all frames, wakes and restart share the detection");
  detections = [face(0.15), face(0.85)];
  await writeFile(
    photo.file,
    await sharp({
      create: { width: 1200, height: 600, channels: 3, background: "red" },
    })
      .png()
      .toBuffer(),
  );
  await json(paper, "PUT", { ...decision, crop: null }, 409);
  const group = await json(paper);
  assert.equal(group.mode, "fit");
  assert.equal(group.fallback, "group does not fit");
  // Portrait Auto has no matching sources. The landscape photo stays
  // selectable and its smart exception belongs to the portrait aspect.
  await json(admin + "paper", "PATCH", {
    settings: { match_orientation: true },
  });
  const { photos } = await json(admin + "paper/photos");
  assert.deepEqual(photos, [{ guid: photo.guid, taken: photo.taken }]);
  const choice = photos[0].guid.toUpperCase();
  const reviewed = await json(admin + "paper/crops/" + choice);
  assert.equal(reviewed.aspect, "3x4");
  assert.ok(visibleDecision(reviewed, true));
  const { next } = await json(admin + "paper/next", "POST", { photo: choice });
  assert.equal(next.guid, reviewed.guid);
  assert.equal(
    (
      await json(paper, "PUT", {
        source: group.source,
        aspect: group.aspect,
        crop: { left: 0, top: 0, width: 450, height: 600 },
      })
    ).rule,
    "manual",
  );
  assert.equal(
    (
      await json(paper, "PUT", {
        source: group.source,
        aspect: group.aspect,
        crop: null,
      })
    ).mode,
    "fit",
  );
  assert.equal(calls, 2, "new fingerprint gets fresh detection");
});
