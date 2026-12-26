/**
 * Album mirror (src/frames/album.js) against a fake iCloud on 127.0.0.1.
 *
 * The fake answers the two sharedstreams calls (webstream, webasseturls) per
 * host and serves the images; AlbumSync's originFor points every host name
 * (partition hosts, the moved-to host, the image host) at it, so nothing
 * leaves loopback. Every test checks at the end that no log line carried
 * the album token.
 *
 * Owner: frames worker.
 */

process.env.TZ = "Europe/Vienna";

import assert from "node:assert/strict";
import fs, {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { manualClock } from "../../src/core/clock.js";
import { FramesService } from "../../src/frames/service.js";
import { fingerprint } from "../../src/frames/smart-crop.js";
import {
  AlbumSync,
  parseAlbumToken,
  partitionHost,
} from "../../src/frames/album.js";

// Made-up tokens: "B" + "1a" -> partition 1 * 62 + 36 = 98.
const TOKEN = "B1aTestAlbumXyz";
const LINK = `https://www.icloud.com/sharedalbum/#${TOKEN}`;
const OTHER_TOKEN = "B1aOtherAlbum42";
const FIRST_HOST = "p98-sharedstreams.icloud.com";
const MOVED_HOST = "p42-sharedstreams.icloud.com";
const IMAGE_HOST = "cvws.icloud-content.com";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const HEIC = Buffer.from("\0\0\0\x18ftypheic", "binary");

/**
 * @param {string} guid
 * @param {{date?: string|null, batchDate?: string, sizes?: Array<[number, number]>, video?: boolean}} [options]
 */
function item(guid, options = {}) {
  const sizes = options.sizes ?? [
    [342, 256],
    [2048, 1536],
  ];
  /** @type {Record<string, {checksum: string, fileSize: string, width: string, height: string}>} */
  const derivatives = {};
  for (const [width, height] of sizes) {
    derivatives[String(Math.max(width, height))] = {
      checksum: `${guid}-${width}x${height}`,
      fileSize: "1000",
      width: String(width),
      height: String(height),
    };
  }
  /** @type {Record<string, unknown>} */
  const out = { photoGuid: guid, derivatives, caption: "" };
  if (options.date !== null)
    out.dateCreated = options.date ?? "2024-05-01T10:00:00Z";
  if (options.batchDate) out.batchDateCreated = options.batchDate;
  if (options.video) out.mediaAssetType = "video";
  return out;
}

/** A fake iCloud: the album, the partition move and the images. */
async function fakeICloud() {
  const state = {
    /** the album of TOKEN */
    items: /** @type {unknown[]} */ ([]),
    /** other albums, by token */
    albums: /** @type {Record<string, unknown[]>} */ ({}),
    /** replaces the webstream answer on the moved-to host; returns true when it handled the request */
    webstream:
      /** @type {((res: import("node:http").ServerResponse, host: string) => boolean)|null} */ (
        null
      ),
    /** checksums served as HEIC */
    heic: /** @type {Set<string>} */ (new Set()),
    /** checksum -> HTTP status answered instead of the image */
    broken: /** @type {Map<string, number>} */ (new Map()),
    webstreamDelayMs: 0,
    /** checksum -> the image served for it, instead of a few bytes that only look like a JPEG */
    images: /** @type {Map<string, Buffer>} */ (new Map()),
    /** awaited before each image is served, to hold downloads in a test */
    imageGate: /** @type {(() => Promise<void>)|null} */ (null),
    /** checksum -> bytes to stream for it, chunked and without Content-Length (PIXD-161) */
    huge: /** @type {Map<string, number>} */ (new Map()),
    /** checksum -> bytes the server got to write before the client went away */
    streamed: /** @type {Map<string, number>} */ (new Map()),
    requests:
      /** @type {Array<{method: string, host: string, path: string, headers: import("node:http").IncomingHttpHeaders, body: string}>} */ ([]),
  };

  /** @param {string} token */
  const itemsOf = (token) =>
    token === TOKEN ? state.items : (state.albums[token] ?? null);

  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const [, host = "", ...rest] = (req.url ?? "").split("/");
      const path = `/${rest.join("/")}`;
      state.requests.push({
        method: req.method ?? "",
        host,
        path,
        headers: req.headers,
        body,
      });
      const json = (
        /** @type {number} */ status,
        /** @type {unknown} */ value,
      ) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };
      const api = /^\/([^/]+)\/sharedstreams\/(webstream|webasseturls)$/.exec(
        path,
      );
      if (req.method === "POST" && api) {
        const [, token, endpoint] = api;
        if (host === FIRST_HOST)
          return json(330, { "X-Apple-MMe-Host": MOVED_HOST });
        if (host !== MOVED_HOST) return json(404, {});
        const items = itemsOf(token);
        if (items === null) return json(404, {});
        if (endpoint === "webstream") {
          if (state.webstream && state.webstream(res, host)) return;
          const answer = () => json(200, { streamName: "Test", photos: items });
          if (state.webstreamDelayMs > 0)
            setTimeout(answer, state.webstreamDelayMs);
          else answer();
          return;
        }
        const guids = /** @type {{photoGuids: string[]}} */ (JSON.parse(body))
          .photoGuids;
        /** @type {Record<string, unknown>} */
        const links = {};
        for (const entry of items) {
          if (typeof entry !== "object" || entry === null) continue;
          const it =
            /** @type {{photoGuid: string, derivatives: Record<string, {checksum: string}>}} */ (
              entry
            );
          if (!guids.includes(it.photoGuid)) continue;
          for (const d of Object.values(it.derivatives ?? {})) {
            links[d.checksum] = {
              url_location: IMAGE_HOST,
              url_path: `/S/${encodeURIComponent(d.checksum)}/IMG.JPG?o=1`,
            };
          }
        }
        return json(200, { items: links, locations: {} });
      }
      const image = /^\/S\/([^/]+)\/IMG\.JPG/.exec(path);
      if (req.method === "GET" && host === IMAGE_HOST && image) {
        const checksum = decodeURIComponent(image[1]);
        const serve = () => {
          const huge = state.huge.get(checksum);
          if (huge !== undefined) {
            res.writeHead(200, { "Content-Type": "image/jpeg" });
            const chunk = Buffer.alloc(1024 * 1024, 0x55);
            let sent = 0;
            const pump = () => {
              while (sent < huge && !res.destroyed) {
                sent += chunk.length;
                state.streamed.set(checksum, sent);
                if (!res.write(chunk)) return void res.once("drain", pump);
              }
              if (!res.destroyed) res.end();
            };
            res.on("close", () => state.streamed.set(checksum, sent));
            pump();
            return;
          }
          const broken = state.broken.get(checksum);
          if (broken) {
            res.writeHead(broken);
            return res.end();
          }
          res.writeHead(200, { "Content-Type": "image/jpeg" });
          return res.end(
            state.images.get(checksum) ?? Buffer.concat([
              state.heic.has(checksum) ? HEIC : JPEG,
              Buffer.from(checksum),
            ]),
          );
        };
        if (state.imageGate) void state.imageGate().then(serve);
        else serve();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(undefined)),
  );
  const port = /** @type {import("node:net").AddressInfo} */ (server.address())
    .port;
  return {
    state,
    originFor: (/** @type {string} */ host) =>
      `http://127.0.0.1:${port}/${host}`,
    /** @param {string} what "webstream", "webasseturls" or "image" */
    count(what) {
      return state.requests.filter((r) =>
        what === "image"
          ? r.host === IMAGE_HOST
          : r.host === MOVED_HOST && r.path.endsWith(`/${what}`),
      ).length;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

function captureLogger() {
  /** @type {Array<[string, string]>} */
  const lines = [];
  /** @param {string} level @returns {(message: string, err?: unknown) => void} */
  const add = (level) => (message, err) => {
    lines.push([
      level,
      err === undefined
        ? message
        : `${message} ${err instanceof Error ? err.stack : String(err)}`,
    ]);
  };
  return {
    lines,
    logger: {
      error: add("error"),
      warn: add("warn"),
      info: add("info"),
      debug: add("debug"),
    },
  };
}

/**
 * @param {import("node:test").TestContext} t
 * @param {Partial<import("../../src/frames/album.js").AlbumSyncDeps>} [extra]
 */
async function setup(t, extra = {}) {
  const fake = await fakeICloud();
  const dir = await mkdtemp(join(tmpdir(), "pixdcon-album-"));
  const { lines, logger } = captureLogger();
  /** @param {Partial<import("../../src/frames/album.js").AlbumSyncDeps>} [more] */
  const make = (more = {}) =>
    new AlbumSync({
      dir,
      logger,
      originFor: fake.originFor,
      retryDelayMs: 5,
      ...extra,
      ...more,
    });
  const album = make();
  t.after(async () => {
    album.stop();
    await fake.close();
    await rm(dir, { recursive: true, force: true });
    const text = JSON.stringify(lines);
    assert.ok(
      !text.includes(TOKEN) && !text.includes(OTHER_TOKEN),
      `a log line carries the album token: ${text}`,
    );
  });
  return { fake, dir, album, lines, make, photosDir: join(dir, "photos") };
}

/** A picture that decodes. */
const jpeg = () => sharp({ create: { width: 64, height: 48, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 40 } } }).jpeg().toBuffer();

/** @param {string} dir */
async function files(dir) {
  try {
    return (await readdir(dir)).sort();
  } catch {
    return [];
  }
}

/** @param {AlbumSync} album */
async function idle(album) {
  for (let i = 0; i < 400 && album.status().syncing; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(album.status().syncing, false);
}

// ---------------------------------------------------------------------------

test("parseAlbumToken: the share link, a locale link and a bare token", () => {
  assert.equal(parseAlbumToken(LINK), TOKEN);
  assert.equal(parseAlbumToken(`  ${LINK}  `), TOKEN);
  assert.equal(
    parseAlbumToken(`https://icloud.com/sharedalbum/de-de/#${TOKEN}`),
    TOKEN,
  );
  assert.equal(parseAlbumToken(TOKEN), TOKEN);
  assert.equal(parseAlbumToken(`#${TOKEN}/`), TOKEN);
  assert.equal(
    parseAlbumToken("B0aGWZuqDGKD9Ba;Extra_-"),
    "B0aGWZuqDGKD9Ba;Extra_-",
  );
  for (const bad of [
    "",
    "   ",
    "short",
    "https://www.icloud.com/sharedalbum/",
    `https://evil.example/sharedalbum/#${TOKEN}`,
    `https://www.icloud.com/photos/#${TOKEN}`,
    `https://user:pw@www.icloud.com/sharedalbum/#${TOKEN}`,
    `javascript:alert(1)#${TOKEN}`,
    `${TOKEN}/../../etc`,
    "B_aGWZuqDGKD9Ba", // partition digits must be base 62
    "A;GWZuqDGKD9Ba1",
    "x".repeat(200),
    null,
    42,
  ]) {
    assert.throws(
      () => parseAlbumToken(bad),
      { message: "invalid album link" },
      String(bad),
    );
  }
});

test("partitionHost: one base-62 digit after A, two otherwise", () => {
  assert.equal(partitionHost(TOKEN), FIRST_HOST);
  assert.equal(partitionHost("A9xxxxxxxxxxxx"), "p09-sharedstreams.icloud.com");
  assert.equal(partitionHost("Azxxxxxxxxxxxx"), "p61-sharedstreams.icloud.com");
  assert.equal(
    partitionHost("B0aGWZuqDGKD9Ba"),
    "p36-sharedstreams.icloud.com",
  );
});

test("first sync: follows the 330 move, asks with the script's headers, stores the largest JPEG derivative", async (t) => {
  const { fake, album, dir, photosDir } = await setup(t);
  fake.state.items = [
    item("GUID-AAAA0001", {
      sizes: [
        [342, 256],
        [4032, 3024],
        [2048, 1536],
      ],
    }),
    item("GUID-AAAA0002"),
  ];
  album.setSource(LINK);
  const result = await album.syncNow();
  assert.deepEqual(result, { ok: true, photos: 2, added: 2, removed: 0 });

  const first = fake.state.requests[0];
  assert.equal(first.host, FIRST_HOST);
  assert.equal(first.path, `/${TOKEN}/sharedstreams/webstream`);
  assert.equal(first.headers["content-type"], "text/plain");
  assert.equal(first.headers.origin, "https://www.icloud.com");
  assert.deepEqual(JSON.parse(first.body), { streamCtag: null });
  assert.equal(
    fake.count("webstream"),
    1,
    "the listing is asked again on the moved-to host",
  );
  assert.equal(
    fake.count("webasseturls"),
    1,
    "links come from the moved-to host",
  );
  assert.ok(
    !fake.state.requests.some(
      (r) => r.host === FIRST_HOST && r.path.endsWith("webasseturls"),
    ),
  );

  const downloaded = fake.state.requests
    .filter((r) => r.host === IMAGE_HOST)
    .map((r) => r.path)
    .sort();
  assert.deepEqual(downloaded, [
    "/S/GUID-AAAA0001-4032x3024/IMG.JPG?o=1",
    "/S/GUID-AAAA0002-2048x1536/IMG.JPG?o=1",
  ]);

  assert.deepEqual(await files(photosDir), [
    "GUID-AAAA0001.jpg",
    "GUID-AAAA0002.jpg",
  ]);
  const photo = album.photo("GUID-AAAA0001");
  assert.ok(photo);
  assert.equal(photo.width, 4032);
  assert.equal(photo.height, 3024);
  assert.equal(photo.file, join(photosDir, "GUID-AAAA0001.jpg"));
  assert.equal(photo.bytes, JPEG.length + "GUID-AAAA0001-4032x3024".length);
  assert.deepEqual(
    await readFile(photo.file),
    Buffer.concat([JPEG, Buffer.from("GUID-AAAA0001-4032x3024")]),
  );
  assert.equal(
    (await stat(photo.file)).mtimeMs,
    Date.parse("2024-05-01T10:00:00Z"),
    "mtime is dateCreated",
  );

  const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
  assert.equal(index.photos.length, 2);
  for (const entry of index.photos)
    assert.ok(!entry.file.startsWith("/"), "index paths are relative");
  assert.ok(
    !JSON.stringify(index).includes(TOKEN),
    "the index does not carry the token",
  );
  assert.equal(album.status().lastError, null);
  assert.equal(typeof album.status().lastOkAt, "number");
});

test("videos are skipped, items without a usable derivative too", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  const noChecksum = item("GUID-NOCHECK");
  for (const d of Object.values(
    /** @type {Record<string, Record<string, unknown>>} */ (
      noChecksum.derivatives
    ),
  ))
    delete d.checksum;
  fake.state.items = [
    item("GUID-PHOTO"),
    item("GUID-VIDEO", { video: true }),
    noChecksum,
    "junk",
    null,
  ];
  album.setSource(LINK);
  const result = await album.syncNow();
  assert.deepEqual(result, { ok: true, photos: 1, added: 1, removed: 0 });
  assert.deepEqual(await files(photosDir), ["GUID-PHOTO.jpg"]);
  assert.ok(!fake.state.requests.some((r) => r.path.includes("GUID-VIDEO")));
  assert.deepEqual(
    JSON.parse(
      fake.state.requests.find((r) => r.path.endsWith("webasseturls"))?.body ??
        "{}",
    ),
    { photoGuids: ["GUID-PHOTO"] },
  );
});

test("taken: the local date of dateCreated (process TZ), batchDateCreated when it is missing; sorted by taken, then guid", async (t) => {
  const { fake, album } = await setup(t);
  fake.state.items = [
    item("GUID-LATE", { date: "2024-06-30T23:30:00Z" }), // 01:30 CEST on 1 July
    item("GUID-WINTER", { date: "2024-01-15T22:59:00Z" }), // 23:59 CET, still the 15th
    item("GUID-BATCH", { date: null, batchDate: "2023-03-03T12:00:00Z" }),
    item("GUID-B-SAME", { date: "2024-01-15T08:00:00Z" }),
  ];
  album.setSource(LINK);
  assert.equal((await album.syncNow()).ok, true);
  assert.deepEqual(
    album.photos().map((p) => [p.guid, p.taken]),
    [
      ["GUID-BATCH", "2023-03-03"],
      ["GUID-B-SAME", "2024-01-15"],
      ["GUID-WINTER", "2024-01-15"],
      ["GUID-LATE", "2024-07-01"],
    ],
  );
});

test("album sync prunes replaced and removed smart sources, preserving hidden photos and both shapes", async (t) => {
  const clock = manualClock(Date.parse("2026-12-10T09:00:00Z"));
  const { fake, album, dir, photosDir } = await setup(t, { clock });
  const frames = new FramesService({
    dir, clock, album, logger: captureLogger().logger,
    render: {
      focus: async () => ({ box: null, faces: 1, detections: [
        { x: 0.4, y: 0.4, w: 0.2, h: 0.2, score: 0.95, turns: 1 },
      ] }),
      renderEink: async () => Buffer.alloc(0),
      renderWedge: async () => Buffer.alloc(0),
      thumbnail: async () => Buffer.alloc(0),
    },
  });
  await frames.start();
  try {
    album.setSource(LINK);
    const guids = ["KEEP", "REMOVE", "REPLACE"];
    fake.state.items = guids.map((guid) => item(guid));
    assert.ok((await album.syncNow()).ok);
    const jpeg = await sharp({
      create: { width: 320, height: 240, channels: 3, background: "blue" },
    }).jpeg().toBuffer();
    for (const guid of guids) await writeFile(join(photosDir, guid + ".jpg"), jpeg);
    assert.ok((await album.syncNow()).ok);
    for (const name of ["paper", "other"]) {
      frames.clients.createOpenPaper(name);
      for (const guid of guids) {
        for (const shape of /** @type {const} */ (["portrait", "landscape"])) {
          const d = await frames.crop(name, guid, undefined, shape);
          assert.equal(d.mode, "crop");
          await frames.crop(name, guid, d, shape);
        }
      }
    }
    frames.clients.hide("paper", "KEEP", "all");
    const kept = structuredClone(frames.faces.KEEP);
    const before = structuredClone(frames.clients.get("paper").crops);
    fake.state.items = [];
    assert.ok((await album.syncNow()).ok);
    assert.deepEqual(frames.clients.get("paper").crops, before, "empty-list deletion guard");
    fake.state.items = [item("KEEP"), item("REPLACE")];
    await writeFile(join(photosDir, "REPLACE.jpg"), Buffer.concat([jpeg, Buffer.alloc(1)]));
    assert.ok((await album.syncNow()).ok);
    await frames.facesSaving;
    await frames.clients.save();
    const saved = JSON.parse(await readFile(join(dir, "faces.json"), "utf8"));
    assert.deepEqual(saved, { KEEP: kept });
    const { clients } = JSON.parse(await readFile(join(dir, "clients.json"), "utf8"));
    for (const name of ["paper", "other"]) {
      assert.deepEqual(clients[name].crops, {
        "KEEP/3x4": before?.["KEEP/3x4"],
        "KEEP/4x3": before?.["KEEP/4x3"],
      });
    }
    album.setSource(null);
    assert.deepEqual(frames.faces, {});
    assert.deepEqual(frames.clients.get("paper").crops, {});
  } finally {
    await frames.stop();
  }
});

test("incremental: only new photos are downloaded, removed ones are deleted", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  fake.state.items = [item("GUID-ONE"), item("GUID-TWO"), item("GUID-THREE")];
  album.setSource(LINK);
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 3,
    added: 3,
    removed: 0,
  });
  assert.equal(fake.count("image"), 3);

  fake.state.items = [item("GUID-ONE"), item("GUID-THREE"), item("GUID-FOUR")];
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 3,
    added: 1,
    removed: 1,
  });
  assert.equal(fake.count("image"), 4, "one more download");
  assert.deepEqual(
    JSON.parse(
      fake.state.requests.filter((r) => r.path.endsWith("webasseturls")).at(-1)
        ?.body ?? "{}",
    ),
    { photoGuids: ["GUID-FOUR"] },
  );
  assert.deepEqual(await files(photosDir), [
    "GUID-FOUR.jpg",
    "GUID-ONE.jpg",
    "GUID-THREE.jpg",
  ]);
  assert.equal(album.photo("GUID-TWO"), undefined);

  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 3,
    added: 0,
    removed: 0,
  });
  assert.equal(fake.count("image"), 4, "nothing downloaded twice");
  assert.equal(
    fake.count("webasseturls"),
    2,
    "no link call when nothing is missing",
  );
});

test("a photo whose file exists but cannot be read is downloaded again once rendering found out, and only then (PIXD-178)", { skip: process.getuid?.() === 0 && "root reads every file" }, async (t) => {
  const { fake, album, photosDir } = await setup(t);
  fake.state.items = [item("GUID-ONE"), item("GUID-TWO")];
  fake.state.images.set("GUID-ONE-2048x1536", await jpeg());
  album.setSource(LINK);
  assert.ok((await album.syncNow()).ok);
  const file = join(photosDir, "GUID-ONE.jpg");
  const bytes = await readFile(file);
  const links = () => fake.count("webasseturls");
  assert.deepEqual([fake.count("image"), links()], [2, 1]);

  // A file that can be read after all is left alone, and so is a photo the album does not have.
  album.recheck("GUID-ONE");
  album.recheck("GUID-GONE");
  assert.equal((await album.syncNow()).added, 0);
  assert.equal(album.doubted.size, 0);
  await chmod(file, 0o000);
  const { ino } = await stat(file);
  assert.equal((await album.syncNow()).added, 0, "a sync alone reads no file");

  // The download fails: the photo stays listed and the next sync tries again.
  album.recheck("GUID-ONE");
  fake.state.broken.set("GUID-ONE-2048x1536", 500);
  assert.equal((await album.syncNow()).ok, false);
  assert.deepEqual([album.photos().length, (await stat(file)).ino], [2, ino]);
  fake.state.broken.clear();
  assert.deepEqual(await album.syncNow(), { ok: true, photos: 2, added: 1, removed: 0 });
  assert.ok((await readFile(file)).equals(bytes));
  assert.deepEqual(await files(photosDir), ["GUID-ONE.jpg", "GUID-TWO.jpg"]);
  const asked = [fake.count("image"), links()];
  assert.equal((await album.syncNow()).added, 0);
  assert.deepEqual([fake.count("image"), links()], asked, "done");
});

/** @param {import("node:test").TestContext} t @param {string[]} paths */
function failStat(t, paths) {
  const real = fs.stat;
  const check = t.mock.method(fs, "stat", async (/** @type {string} */ path) => {
    if (paths.includes(path)) throw Object.assign(new Error("inspection failed"), { code: "EIO" });
    return real(path);
  });
  syncBuiltinESMExports();
  return () => {
    check.mock.restore();
    syncBuiltinESMExports();
  };
}

/** @param {import("node:test").TestContext} t @param {string} photosDir @param {string[]} names */
function listPhotos(t, photosDir, names) {
  const list = fs.readdir;
  const listing = t.mock.method(fs, "readdir", (/** @type {string} */ dir, /** @type {any} */ options) =>
    dir === photosDir && options === undefined ? Promise.resolve([...names]) : list(dir, options));
  syncBuiltinESMExports();
  return () => {
    listing.mock.restore();
    syncBuiltinESMExports();
  };
}

test("album warns once per set of files it cannot inspect (PIXD-198)", async (t) => {
  const { fake, album, lines, photosDir } = await setup(t);
  const names = ["GUID-ONE.jpg", "GUID-ONE.png", "GUID-TWO.jpg"];
  fake.state.items = [item("GUID-ONE"), item("GUID-TWO")];
  album.setSource(LINK);
  assert.ok((await album.syncNow()).ok);
  const [jpg, png, other] = names.map((name) => join(photosDir, name));
  await writeFile(png, await sharp(await jpeg()).png().toBuffer());
  const paths = [jpg, png];
  const warnings = () => lines.filter(([level]) => level === "warn").map(([, message]) => message);
  const recover = failStat(t, paths);
  const restoreListing = listPhotos(t, photosDir, names);
  const warning = "[frames] could not inspect album files (2), first GUID-ONE.jpg";
  try {
    assert.ok((await album.syncNow()).ok);
    names.reverse();
    assert.ok((await album.syncNow()).ok);
    assert.deepEqual(warnings(), [warning]);
    names.reverse();
    paths[1] = other;
    assert.ok((await album.syncNow()).ok);
    assert.deepEqual(warnings(), [warning, warning], "the set changed with the same count and first filename");
    paths.length = 0;
    assert.ok((await album.syncNow()).ok);
    assert.equal(warnings().length, 2);
    paths.push(jpg, other);
    assert.ok((await album.syncNow()).ok);
    assert.deepEqual(warnings(), [warning, warning, warning]);
  } finally {
    restoreListing();
    recover();
  }
});

test("an uncertain indexed JPEG wins over a readable PNG in either directory order (PIXD-198)", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  const whole = await jpeg();
  fake.state.items = [item("GUID-ONE")];
  fake.state.images.set("GUID-ONE-2048x1536", whole);
  album.setSource(LINK);
  assert.ok((await album.syncNow()).ok);
  const original = album.photo("GUID-ONE");
  assert.ok(original);
  assert.equal(original.file, join(photosDir, "GUID-ONE.jpg"));
  const names = ["GUID-ONE.jpg", "GUID-ONE.png"];
  await writeFile(join(photosDir, names[1]), await sharp(whole).png().toBuffer());
  fake.state.items = [item("GUID-ONE", { date: "2024-06-02T10:00:00Z" })];
  const recover = failStat(t, [original.file]);
  const restoreListing = listPhotos(t, photosDir, names);
  try {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await album.syncNow(), { ok: true, photos: 1, added: 0, removed: 0 });
      assert.deepEqual(album.photo("GUID-ONE"), original, names.join(" before "));
      names.reverse();
    }
    assert.equal(fake.count("image"), 1);
  } finally {
    restoreListing();
    recover();
  }
});

test("an indexed file with failed stat and read uses checked repair and backoff (PIXD-198)", async (t) => {
  let now = Date.parse("2026-12-10T09:00:00Z");
  const { fake, album, photosDir } = await setup(t, { now: () => now });
  const whole = await jpeg();
  const big = "GUID-ONE-2048x1536";
  fake.state.items = [item("GUID-ONE", { sizes: [[2048, 1536]] })];
  fake.state.images.set(big, whole);
  album.setSource(LINK);
  assert.ok((await album.syncNow()).ok);
  const file = join(photosDir, "GUID-ONE.jpg");
  const original = album.photo("GUID-ONE");
  const recover = failStat(t, [file]);
  const read = fs.readFile;
  const unreadable = t.mock.method(fs, "readFile", (/** @type {string} */ path, /** @type {any} */ options) => {
    if (path === file) return Promise.reject(Object.assign(new Error("read failed"), { code: "EIO" }));
    return read(path, options);
  });
  syncBuiltinESMExports();
  try {
    fake.state.images.set(big, whole.subarray(0, whole.length / 2));
    album.recheck("GUID-ONE");
    assert.deepEqual([(await album.syncNow()).ok, fake.count("image")], [false, 2]);
    assert.deepEqual(album.photo("GUID-ONE"), original);
    assert.ok((await read(file)).equals(whole), "a truncated repair must leave the original intact");
    const replacement = await sharp(whole).resize(32, 24).jpeg().toBuffer();
    fake.state.images.set(big, replacement);
    now += 15 * 60_000;
    assert.deepEqual([(await album.syncNow()).ok, fake.count("image")], [true, 2], "repair backs off");
    now += 15 * 60_000;
    assert.deepEqual(await album.syncNow(), { ok: true, photos: 1, added: 1, removed: 0 });
    assert.ok((await read(file)).equals(replacement));
    assert.deepEqual([album.photo("GUID-ONE")?.width, album.doubted.size, fake.count("image")], [32, 0, 3]);
  } finally {
    unreadable.mock.restore();
    recover();
  }
});

test("a lasting stat error protects just that file while the rest of the album syncs (PIXD-198)", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  const whole = await jpeg();
  const big = "GUID-ONE-2048x1536";
  fake.state.items = [item("GUID-ONE"), item("GUID-TWO"), item("GUID-OLD")];
  fake.state.images.set(big, whole);
  album.setSource(LINK);
  assert.ok((await album.syncNow()).ok);
  const file = join(photosDir, "GUID-ONE.jpg");
  const original = fingerprint(album.photo("GUID-ONE"));
  const published = t.mock.fn();
  album.start(published);
  fake.state.items = [item("GUID-ONE", { date: "2024-06-02T10:00:00Z" }), item("GUID-TWO"), item("GUID-NEW")];
  fake.state.images.set(big, whole.subarray(0, whole.length / 2));
  album.recheck("GUID-ONE");
  const recover = failStat(t, [file]);
  try {
    assert.deepEqual(await album.syncNow(), { ok: true, photos: 3, added: 1, removed: 1 });
    assert.deepEqual(await album.syncNow(), { ok: true, photos: 3, added: 0, removed: 0 });
    assert.deepEqual([published.mock.callCount(), fake.count("image")], [2, 4]);
    assert.deepEqual(await files(photosDir), ["GUID-NEW.jpg", "GUID-ONE.jpg", "GUID-TWO.jpg"]);
    assert.equal(album.photo("GUID-ONE")?.bytes, whole.length);
    assert.equal(fingerprint(album.photo("GUID-ONE")), original);
    assert.ok((await readFile(file)).equals(whole));
  } finally {
    recover();
  }
  assert.deepEqual([(await album.syncNow()).ok, album.doubted.size, fake.count("image")], [true, 0, 4]);
});

test("an uncertain file without a matching index path is neither downloaded over nor removed (PIXD-198)", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  const whole = await jpeg();
  fake.state.items = [item("GUID-ONE")];
  fake.state.images.set("GUID-ONE-2048x1536", await sharp(whole).png().toBuffer());
  album.setSource(LINK);
  assert.ok((await album.syncNow()).ok);
  const changed = join(photosDir, "GUID-ONE.jpg");
  const staged = join(photosDir, "GUID-TWO.jpg");
  await fs.rename(join(photosDir, "GUID-ONE.png"), changed);
  await writeFile(changed, whole);
  await writeFile(staged, whole);
  fake.state.images.clear();
  const recover = failStat(t, [changed, staged]);
  try {
    fake.state.items = [item("GUID-ONE"), item("GUID-TWO"), item("GUID-NEW")];
    assert.deepEqual(await album.syncNow(), { ok: true, photos: 1, added: 1, removed: 0 });
    fake.state.items = [item("GUID-NEW")];
    assert.deepEqual(await album.syncNow(), { ok: true, photos: 1, added: 0, removed: 0 });
    assert.equal(fake.count("image"), 2);
    for (const file of [changed, staged]) assert.ok((await readFile(file)).equals(whole));
  } finally {
    recover();
  }
  assert.deepEqual(await album.syncNow(), { ok: true, photos: 1, added: 0, removed: 2 });
});

test("a file that cannot be read gives way only to a download that decodes, and the next try waits (PIXD-198)", { skip: process.getuid?.() === 0 && "root reads every file" }, async (t) => {
  let now = Date.parse("2026-12-10T09:00:00Z");
  const { fake, album, photosDir } = await setup(t, { now: () => now });
  const whole = await jpeg();
  const big = "GUID-ONE-2048x1536";
  fake.state.items = [item("GUID-ONE", { sizes: [[2048, 1536]] })];
  fake.state.images.set(big, whole);
  album.setSource(LINK);
  assert.ok((await album.syncNow()).ok);
  const file = join(photosDir, "GUID-ONE.jpg");
  await chmod(file, 0o000);
  // Cut off on the way or in the album itself: it still begins as a JPEG does.
  fake.state.images.set(big, whole.subarray(0, whole.length / 2));
  album.recheck("GUID-ONE");
  assert.deepEqual([(await album.syncNow()).ok, fake.count("image")], [false, 2]);
  await chmod(file, 0o600);
  assert.ok((await readFile(file)).equals(whole), "the file it had is still whole");
  assert.deepEqual(await files(photosDir), ["GUID-ONE.jpg"]);
  // The album has it whole again. The disk could not be told from the album: one sync is left out.
  await chmod(file, 0o000);
  fake.state.images.set(big, whole);
  now += 15 * 60_000;
  assert.deepEqual([(await album.syncNow()).ok, fake.count("image")], [true, 2]);
  now += 15 * 60_000;
  assert.deepEqual(await album.syncNow(), { ok: true, photos: 1, added: 1, removed: 0 });
  assert.ok((await readFile(file)).equals(whole));
  assert.deepEqual([album.photo("GUID-ONE")?.width, album.doubted.size], [64, 0]);
});

test("a photo that cannot be read after its repair either is downloaded again after growing waits, a day at most (PIXD-198)", { skip: process.getuid?.() === 0 && "root reads every file" }, async (t) => {
  const HOUR = 3600_000;
  let now = Date.parse("2026-12-10T09:00:00Z");
  const { fake, album, photosDir } = await setup(t, { now: () => now, intervalMs: 6 * HOUR });
  fake.state.items = [item("GUID-ONE", { sizes: [[2048, 1536]] })];
  fake.state.images.set("GUID-ONE-2048x1536", await jpeg());
  album.setSource(LINK);
  await album.syncNow();
  const file = join(photosDir, "GUID-ONE.jpg");
  // Every 6 h a sync, and after it the service finds the file unreadable (openpaper.js synced).
  /** @param {number} syncs @param {boolean} [faulty] the disk */
  const repairs = async (syncs, faulty = true) => {
    const at = [];
    for (let i = 0; i < syncs; i++, now += 6 * HOUR) {
      if (faulty) {
        await chmod(file, 0o000);
        album.recheck("GUID-ONE");
      }
      const before = fake.count("image");
      assert.ok((await album.syncNow()).ok);
      if (fake.count("image") > before) at.push(i);
    }
    return at;
  };
  assert.deepEqual(await repairs(20), [0, 2, 6, 10, 14, 18]);
  await chmod(file, 0o600);
  assert.deepEqual(await repairs(10, false), [], "it can be read: left alone");
  assert.deepEqual(await repairs(3), [0, 2], "a new fault, long after, is repaired at once");
});

test("progress while a sync runs: phase, counts, bytes; photos join the index as they arrive; none when idle", async (t) => {
  const { fake, album } = await setup(t);
  fake.state.items = ["GUID-A", "GUID-B", "GUID-C"].map((guid) => item(guid, { sizes: [[100, 100]] }));
  /** @type {Array<() => void>} */
  const waiting = [];
  fake.state.imageGate = () => new Promise((resolve) => waiting.push(() => resolve(undefined)));
  /** @param {() => boolean} check */
  const until = async (check) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(check());
  };
  assert.equal(album.status().progress, null);
  album.setSource(LINK);
  const running = album.syncNow();
  await until(() => waiting.length === 1);
  let progress = /** @type {any} */ (album.status().progress);
  assert.equal(progress.phase, "downloading");
  assert.deepEqual(
    { total: progress.total, done: progress.done, failed: progress.failed, bytes: progress.bytes, albumPhotos: progress.albumPhotos, videos: progress.videos },
    { total: 3, done: 0, failed: 0, bytes: 0, albumPhotos: 3, videos: 0 },
  );
  assert.equal(typeof progress.startedAt, "number");
  assert.equal(album.status().photos, 0);
  /** @type {() => void} */ (waiting.shift())();
  await until(() => waiting.length === 1 && /** @type {any} */ (album.status().progress).done === 1);
  progress = /** @type {any} */ (album.status().progress);
  assert.ok(progress.bytes > 0, "downloaded bytes count");
  assert.equal(album.status().photos, 1, "a downloaded photo is in the index at once");
  assert.equal(album.photos()[0].guid, "GUID-A");
  /** @type {() => void} */ (waiting.shift())();
  await until(() => waiting.length === 1);
  /** @type {() => void} */ (waiting.shift())();
  assert.equal((await running).ok, true);
  assert.equal(album.status().progress, null);
  assert.equal(album.status().photos, 3);
});

test("a photo whose download ends after the album was cleared is not put back", async (t) => {
  const { fake, album } = await setup(t);
  fake.state.items = ["GUID-A", "GUID-B"].map((guid) => item(guid, { sizes: [[100, 100]] }));
  // The album is cleared after the first file was written (download's own
  // check before the write passed): the photo must not be published.
  const download = album.download.bind(album);
  let cleared = false;
  album.download = /** @type {typeof album.download} */ (async (...args) => {
    const saved = await download(...args);
    if (!cleared) {
      cleared = true;
      album.setSource(null);
    }
    return saved;
  });
  album.setSource(LINK);
  const running = album.syncNow();
  await running;
  assert.equal(cleared, true);
  assert.deepEqual(album.photos(), []);
  assert.equal(album.status().photos, 0);
  assert.equal(album.status().progress, null);
});

test("status() hands the album link to the page in its canonical form; null without one", async (t) => {
  const { album } = await setup(t);
  assert.equal(album.status().url, null);
  album.setSource(LINK);
  assert.equal(album.status().url, `https://www.icloud.com/sharedalbum/#${TOKEN}`);
  album.setSource(null);
  assert.equal(album.status().url, null);
});

test("links are asked for 25 photos at a time", async (t) => {
  const { fake, album } = await setup(t);
  fake.state.items = Array.from({ length: 30 }, (_, i) =>
    item(`GUID-${String(i).padStart(4, "0")}`, { sizes: [[100, 100]] }),
  );
  album.setSource(LINK);
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 30,
    added: 30,
    removed: 0,
  });
  const batches = fake.state.requests
    .filter((r) => r.path.endsWith("webasseturls"))
    .map((r) => JSON.parse(r.body).photoGuids.length);
  assert.deepEqual(batches, [25, 5]);
});

test("deletion guard: an album that lists no photos, or only videos, keeps the mirror", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  fake.state.items = [item("GUID-KEEP1"), item("GUID-KEEP2")];
  album.setSource(LINK);
  await album.syncNow();

  fake.state.items = [];
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 2,
    added: 0,
    removed: 0,
  });
  assert.deepEqual(await files(photosDir), [
    "GUID-KEEP1.jpg",
    "GUID-KEEP2.jpg",
  ]);
  assert.equal(album.photos().length, 2);

  fake.state.items = [item("GUID-VIDEO", { video: true })];
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 2,
    added: 0,
    removed: 0,
  });
  assert.deepEqual(await files(photosDir), [
    "GUID-KEEP1.jpg",
    "GUID-KEEP2.jpg",
  ]);

  fake.state.webstream = (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ streamName: "no photo list" }));
    return true;
  };
  const broken = await album.syncNow();
  assert.equal(broken.ok, false);
  assert.match(broken.error ?? "", /no photo list/);
  assert.deepEqual(await files(photosDir), [
    "GUID-KEEP1.jpg",
    "GUID-KEEP2.jpg",
  ]);
  assert.equal(album.photos().length, 2);
});

test("a failing album leaves the mirror as it is and reports the error", async (t) => {
  const { fake, album, dir, photosDir, lines } = await setup(t);
  fake.state.items = [item("GUID-STAY1"), item("GUID-STAY2")];
  album.setSource(LINK);
  await album.syncNow();
  const okAt = album.status().lastOkAt;
  const index = await readFile(join(dir, "index.json"), "utf8");

  fake.state.webstream = (res) => {
    res.writeHead(503);
    res.end("busy");
    return true;
  };
  const before = fake.state.requests.length;
  const result = await album.syncNow();
  assert.equal(result.ok, false);
  assert.equal(result.photos, 2);
  assert.match(result.error ?? "", /HTTP 503/);
  assert.equal(
    fake.state.requests.length - before,
    1 + 3,
    "330 once, then 3 tries on the moved-to host",
  );
  assert.deepEqual(await files(photosDir), [
    "GUID-STAY1.jpg",
    "GUID-STAY2.jpg",
  ]);
  assert.equal(await readFile(join(dir, "index.json"), "utf8"), index);
  const status = album.status();
  assert.equal(status.lastOkAt, okAt);
  assert.match(status.lastError ?? "", /HTTP 503/);
  assert.equal(status.photos, 2);
  assert.ok(
    lines.some(([level, line]) => level === "warn" && /HTTP 503/.test(line)),
  );

  // 4xx is not retried.
  fake.state.webstream = (res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end("{}");
    return true;
  };
  const before404 = fake.count("webstream");
  const missing = await album.syncNow();
  assert.match(missing.error ?? "", /HTTP 404/);
  assert.equal(fake.count("webstream") - before404, 1);

  // Back to normal: ok again, the error is gone.
  fake.state.webstream = null;
  assert.equal((await album.syncNow()).ok, true);
  assert.equal(album.status().lastError, null);
});

test("a listing that never answers times out, three times", async (t) => {
  const { fake, album, photosDir } = await setup(t, { timeoutMs: 100 });
  fake.state.items = [item("GUID-SLOW")];
  album.setSource(LINK);
  await album.syncNow();
  fake.state.webstream = () => true; // never answers
  const result = await album.syncNow();
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /timeout after 100 ms/);
  assert.equal(fake.count("webstream"), 1 + 3);
  assert.deepEqual(await files(photosDir), ["GUID-SLOW.jpg"]);
});

test("PIXD-161: a photo answer without Content-Length is cut off at the limit while it streams, not read whole; the other photos arrive", async (t) => {
  const { fake, album } = await setup(t);
  fake.state.items = [item("GUID-OK"), item("GUID-HUGE")];
  fake.state.huge.set("GUID-HUGE-2048x1536", 512 * 1024 * 1024);
  album.setSource(LINK);
  const result = await album.syncNow();
  assert.equal(result.ok, false);
  assert.equal(result.photos, 1, "the other photo arrived");
  assert.equal(album.photo("GUID-HUGE"), undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const streamed = fake.state.streamed.get("GUID-HUGE-2048x1536") ?? 0;
  assert.ok(streamed < 128 * 1024 * 1024, `the client stopped reading at the limit: the server wrote ${streamed >> 20} MiB of 512`);
  assert.equal(
    fake.state.requests.filter((r) => r.path.includes("GUID-HUGE-2048x1536")).length,
    1,
    "too large is not tried again",
  );
});

test("a failed download fails that photo only; the next sync fetches it", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  fake.state.items = [item("GUID-GOOD"), item("GUID-BAD")];
  fake.state.broken.set("GUID-BAD-2048x1536", 500);
  album.setSource(LINK);
  const result = await album.syncNow();
  assert.equal(result.ok, false);
  assert.equal(result.photos, 1);
  assert.equal(result.added, 1);
  assert.match(result.error ?? "", /1 of 2 downloads failed/);
  assert.equal(
    fake.state.requests.filter((r) => r.path.includes("GUID-BAD-2048x1536"))
      .length,
    3,
    "3 tries",
  );
  assert.equal(
    fake.state.requests.filter((r) => r.path.includes("GUID-BAD-342x256"))
      .length,
    0,
    "no smaller derivative after a failed download",
  );
  assert.deepEqual(
    await files(photosDir),
    ["GUID-GOOD.jpg"],
    "no .part file left",
  );

  fake.state.broken.clear();
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 2,
    added: 1,
    removed: 0,
  });
});

test("a HEIC derivative: the next smaller JPEG one is stored; only HEIC fails the photo", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  fake.state.items = [
    item("GUID-HEIC"),
    item("GUID-ALLHEIC", { sizes: [[640, 480]] }),
  ];
  fake.state.heic.add("GUID-HEIC-2048x1536");
  fake.state.heic.add("GUID-ALLHEIC-640x480");
  album.setSource(LINK);
  const result = await album.syncNow();
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /1 of 2 downloads failed/);
  const photo = album.photo("GUID-HEIC");
  assert.ok(photo);
  assert.deepEqual([photo.width, photo.height], [342, 256]);
  assert.deepEqual(await files(photosDir), ["GUID-HEIC.jpg"]);

  // The smaller size sticks in the index on the next syncs.
  await album.syncNow();
  assert.deepEqual(
    [album.photo("GUID-HEIC")?.width, album.photo("GUID-HEIC")?.height],
    [342, 256],
  );
});

test("concurrent syncNow: one sync, the same promise", async (t) => {
  const { fake, album } = await setup(t);
  fake.state.items = [item("GUID-ONCE")];
  fake.state.webstreamDelayMs = 100;
  album.setSource(LINK);
  const first = album.syncNow();
  const second = album.syncNow();
  assert.equal(first, second);
  assert.equal(album.status().syncing, true);
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(fake.count("webstream"), 1);
  assert.equal(fake.count("image"), 1);
  assert.equal(album.status().syncing, false);
});

test("source: persisted with mode 0600, survives a restart, the token is never logged", async (t) => {
  const { fake, album, dir, make, lines } = await setup(t);
  fake.state.items = [item("GUID-PERSIST")];
  assert.equal(album.hasSource(), false);
  assert.equal(album.status().set, false);
  assert.match((await album.syncNow()).error ?? "", /no album link/);

  album.setSource(`https://www.icloud.com/sharedalbum/de-de/#${TOKEN}`);
  const info = await stat(join(dir, "source.json"));
  assert.equal(info.mode & 0o777, 0o600);
  assert.deepEqual(
    JSON.parse(await readFile(join(dir, "source.json"), "utf8")),
    { url: LINK },
  );
  assert.equal((await album.syncNow()).ok, true);

  const again = make();
  assert.equal(again.hasSource(), true);
  assert.equal(again.status().set, true);
  assert.equal(again.photos().length, 1, "the index is read back");
  assert.deepEqual(await again.syncNow(), {
    ok: true,
    photos: 1,
    added: 0,
    removed: 0,
  });

  assert.throws(() => album.setSource("nonsense"), {
    message: "invalid album link",
  });
  assert.equal(album.hasSource(), true, "an invalid link changes nothing");

  // Errors that carry the URL are scrubbed: a broken origin makes fetch fail with it.
  const leaky = make({ originFor: () => "http://[bad" });
  const failed = await leaky.syncNow();
  assert.equal(failed.ok, false);
  assert.ok(!(failed.error ?? "").includes(TOKEN));
  assert.ok(!(leaky.status().lastError ?? "").includes(TOKEN));
  assert.ok(lines.length > 0);
});

test("setSource: stage another legacy album, keep the same album and clear only on null", async (t) => {
  const { fake, album, dir, photosDir } = await setup(t);
  fake.state.items = [item("GUID-OLD1"), item("GUID-OLD2")];
  fake.state.albums[OTHER_TOKEN] = [item("GUID-NEW1")];
  album.setSource(LINK);
  await album.syncNow();

  album.setSource(TOKEN); // the same album as a bare token
  assert.equal(album.photos().length, 2);
  assert.deepEqual(await files(photosDir), ["GUID-OLD1.jpg", "GUID-OLD2.jpg"]);

  album.setSource(`https://www.icloud.com/sharedalbum/#${OTHER_TOKEN}`);
  assert.equal(album.status().transitioning, true);
  assert.equal(album.photos().length, 2);
  assert.deepEqual(await files(photosDir), ["GUID-OLD1.jpg", "GUID-OLD2.jpg"]);
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 1,
    added: 1,
    removed: 2,
  });
  assert.equal(album.status().transitioning, false);
  assert.deepEqual(await files(photosDir), ["GUID-NEW1.jpg"]);

  album.setSource(null);
  assert.equal(album.hasSource(), false);
  assert.deepEqual(album.photos(), []);
  assert.deepEqual(await files(dir), []);
});

test("a source change during a sync abandons it; the new album syncs next", async (t) => {
  const { fake, album, photosDir } = await setup(t);
  fake.state.items = [item("GUID-OLD")];
  fake.state.albums[OTHER_TOKEN] = [item("GUID-NEW")];
  fake.state.webstreamDelayMs = 100;
  album.setSource(LINK);
  const old = album.syncNow();
  await new Promise((resolve) => setTimeout(resolve, 20));
  album.setSource(OTHER_TOKEN);
  const next = album.syncNow();
  assert.notEqual(old, next);
  assert.match((await old).error ?? "", /changed during the sync/);
  assert.deepEqual(await next, { ok: true, photos: 1, added: 1, removed: 0 });
  assert.deepEqual(await files(photosDir), ["GUID-NEW.jpg"]);
  assert.deepEqual(
    album.photos().map((p) => p.guid),
    ["GUID-NEW"],
  );
});

test("path traversal: guids outside [A-Za-z0-9-]{1,64} are skipped, a tampered index is ignored", async (t) => {
  const { fake, album, dir, photosDir, make } = await setup(t);
  fake.state.items = [
    item("GUID-SAFE"),
    item("../../escape"),
    item("a/b"),
    item("x".repeat(65)),
    item(""),
    item("dots.jpg"),
  ];
  album.setSource(LINK);
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 1,
    added: 1,
    removed: 0,
  });
  assert.deepEqual(await files(photosDir), ["GUID-SAFE.jpg"]);
  assert.deepEqual(
    (await files(dir)).filter((name) => name !== "photos"),
    ["index.json", "source.json"],
  );
  assert.equal(album.photo("../../escape"), undefined);
  assert.equal(album.photo("../source"), undefined);

  const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
  index.photos.push(
    {
      guid: "../evil",
      taken: "2024-01-01",
      width: 1,
      height: 1,
      file: "photos/../evil.jpg",
      bytes: 1,
    },
    {
      guid: "GUID-LIES",
      taken: "2024-01-01",
      width: 1,
      height: 1,
      file: "../../etc/passwd",
      bytes: 1,
    },
    {
      guid: "GUID-OTHER",
      taken: "2024-01-01",
      width: 1,
      height: 1,
      file: "photos/GUID-SAFE.jpg",
      bytes: 1,
    },
  );
  await writeFile(join(dir, "index.json"), JSON.stringify(index));
  const reloaded = make();
  assert.deepEqual(
    reloaded.photos().map((p) => p.guid),
    ["GUID-SAFE"],
  );
});

test("files of another album (index.json names a different album) are replaced", async (t) => {
  const { fake, dir, photosDir, make } = await setup(t);
  await mkdir(photosDir, { recursive: true });
  await writeFile(join(photosDir, "GUID-FOREIGN.jpg"), JPEG);
  await writeFile(
    join(dir, "index.json"),
    JSON.stringify({
      version: 1,
      album: "0000000000000000",
      photos: [
        {
          guid: "GUID-FOREIGN",
          taken: "2020-01-01",
          width: 1,
          height: 1,
          file: "photos/GUID-FOREIGN.jpg",
          bytes: 4,
        },
      ],
    }),
  );
  await writeFile(join(dir, "source.json"), JSON.stringify({ url: LINK }));
  const album = make();
  assert.deepEqual(album.photos(), [], "another album's index is not shown");
  fake.state.items = [];
  assert.deepEqual(await album.syncNow(), {
    ok: true,
    photos: 0,
    added: 0,
    removed: 1,
  });
  assert.deepEqual(await files(photosDir), []);
});

test("start/stop: first sync after the start delay, then every interval; stop schedules nothing more", async (t) => {
  const clock = manualClock();
  const { fake, album } = await setup(t, {
    clock,
    intervalMs: 60_000,
    startDelayMs: 1_000,
  });
  fake.state.items = [item("GUID-TIMER")];
  album.setSource(LINK);
  album.start();
  await clock.advance(999);
  assert.equal(fake.count("webstream"), 0);
  await clock.advance(1);
  await idle(album);
  assert.equal(fake.count("webstream"), 1);
  assert.equal(album.photos().length, 1);

  await clock.advance(60_000);
  await idle(album);
  assert.equal(fake.count("webstream"), 2);

  // A sync that runs while stop() is called finishes; nothing follows it.
  await clock.advance(60_000);
  album.stop();
  await idle(album);
  assert.equal(fake.count("webstream"), 3);
  await clock.advance(10 * 60_000);
  assert.equal(fake.count("webstream"), 3);
  assert.equal(clock.pending(), 0, "no timer left");

  // Not started: a new link does not schedule anything.
  album.setSource(OTHER_TOKEN);
  await clock.advance(10 * 60_000);
  assert.equal(clock.pending(), 0);
});
