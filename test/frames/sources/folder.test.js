/**
 * Ordner: a local directory and WebDAV on a loopback server.
 * Symlinks that leave the root are not listed or opened.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { takenFromExif } from "../../../src/frames/sources/exif-date.js";
import folder from "../../../src/frames/sources/folder.js";
import { fileGuid } from "../../../src/frames/sources/guid.js";
import { readBody } from "../../../src/frames/sources/http.js";
import { parseMultistatus } from "../../../src/frames/sources/webdav.js";
import {
  assertClean,
  captureLog,
  clockAt,
  jpegWithExif,
  listen,
  nodeFs,
  nodePath,
  readStream,
} from "./harness.js";

const PASSWORD = "pw-pixd189-folder-secret";
const USER = "pixd";
const MODIFIED = "Wed, 01 May 2024 10:00:00 GMT";
const MODIFIED_MS = Date.parse(MODIFIED);

test("matches a local path or WebDAV URL and not an Immich or iCloud link", () => {
  assert.equal(folder.matches("/mnt/nas/photos"), true);
  assert.equal(folder.matches("file:///mnt/nas/photos"), true);
  assert.equal(folder.matches("webdavs://nas.example/photos/"), true);
  assert.equal(folder.matches("https://nas.example/dav/photos"), true);
  assert.equal(folder.matches("webdav://127.0.0.1/photos"), true);
  assert.equal(folder.matches("webdav://nas.example/photos"), false);
  assert.equal(folder.matches("ftp://nas.example/photos"), false);
  assert.equal(folder.matches("https://photos.example/share/abcdefghij"), false);
  assert.equal(folder.matches("https://photos.google.com/share/abcdefgh"), false);
  assert.equal(folder.matches("https://www.icloud.com/sharedalbum/#B1aToken"), false);
  assert.equal(folder.id, "folder");
  assert.equal(folder.label, "Ordner");
});

test("lists a local folder from EXIF or mtime, with stable guids, and cannot leave the root", async () => {
  const root = await mkdtemp(join(tmpdir(), "pixd189-folder-"));
  const outside = await mkdtemp(join(tmpdir(), "pixd189-outside-"));
  const log = captureLog();
  try {
    const taken = await jpegWithExif("2024:05:01 10:00:00", 16, 10);
    const meta = await sharp(taken).metadata();
    assert.equal(
      meta.exif == null ? null : takenFromExif(meta.exif),
      "2024-05-01T10:00:00.000",
    );
    await writeFile(join(root, "taken.jpg"), taken);
    await mkdir(join(root, "nested"));
    const png = await sharp({
      create: { width: 12, height: 9, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer();
    const webp = await sharp({
      create: { width: 6, height: 4, channels: 3, background: "blue" },
    })
      .webp()
      .toBuffer();
    const heif = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "red" },
    })
      .heif({ compression: "av1" })
      .toBuffer();
    await writeFile(join(root, "nested", "shot.png"), png);
    await writeFile(join(root, "still.webp"), webp);
    await writeFile(join(root, "frame.HEIC"), heif);
    await writeFile(join(root, "notes.txt"), "not a photo");
    const secret = await sharp({
      create: { width: 3, height: 3, channels: 3, background: "black" },
    })
      .jpeg()
      .toBuffer();
    await writeFile(join(outside, "secret.jpg"), secret);
    await symlink(join(outside, "secret.jpg"), join(root, "escape.jpg"));
    await symlink(outside, join(root, "escape-dir"));
    await symlink(join("..", "..", "secret.jpg"), join(root, "relative.jpg"));
    const mtime = new Date("2020-01-02T03:04:05.000Z");
    await utimes(join(root, "nested", "shot.png"), mtime, mtime);

    const source = folder.create({ root }, deps(log));
    const listed = await source.list({ signal: new AbortController().signal });
    assert.equal(listed.complete, true);
    assert.equal(listed.items.length, 4);
    const byMime = Object.fromEntries(listed.items.map((item) => [item.mime, item]));
    assert.equal(byMime["image/jpeg"]?.taken, "2024-05-01T10:00:00.000");
    assert.equal(byMime["image/jpeg"]?.width, 16);
    const pngStat = await stat(join(root, "nested", "shot.png"));
    assert.equal(byMime["image/png"]?.taken, new Date(Math.trunc(pngStat.mtimeMs)).toISOString());
    assert.equal(byMime["image/png"]?.width, 12);
    assert.equal(byMime["image/webp"]?.width, 6);
    assert.equal(byMime["image/heic"]?.width, 8);
    assert.equal(listed.items.some((item) => item.kind !== "photo"), false);
    assert.equal(
      byMime["image/png"]?.guid,
      fileGuid("nested/shot.png", pngStat.size, Math.trunc(pngStat.mtimeMs)),
    );
    const again = await source.list({ signal: new AbortController().signal });
    assert.deepEqual(
      again.items.map((item) => item.guid),
      listed.items.map((item) => item.guid),
    );
    await utimes(join(root, "nested", "shot.png"), new Date("2021-01-02T03:04:05.000Z"), new Date("2021-01-02T03:04:05.000Z"));
    const moved = await source.list({ signal: new AbortController().signal });
    const movedPng = moved.items.find((item) => item.mime === "image/png");
    assert.notEqual(movedPng?.guid, byMime["image/png"]?.guid);

    const jpeg = listed.items.find((item) => item.mime === "image/jpeg");
    assert.ok(jpeg);
    const opened = await source.open(jpeg, { variant: "full" });
    assert.ok("stream" in opened);
    const bytes = await readStream(opened.stream);
    assert.equal(bytes.subarray(0, 2).toString("hex"), "ffd8");
    await rm(join(root, "taken.jpg"));
    await symlink(join(outside, "secret.jpg"), join(root, "taken.jpg"));
    const escaped = await source.open(jpeg, { variant: "large" }).then(
      () => null,
      (caught) => caught,
    );
    assert.ok(escaped instanceof Error);
    assert.match(escaped.message, /leaves the folder/);
    assert.equal(escaped.message.includes("secret"), false);
    const unknown = await source.open({ guid: "deadbeef" }, { variant: "full" }).then(
      () => null,
      (caught) => caught,
    );
    assert.ok(unknown instanceof Error);
    assert.match(unknown.message, /not in the last listing/);
    assertClean(log.text(), [PASSWORD]);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("WebDAV lists with Depth 1, ignores paths that leave the collection, and does not log the password", async (t) => {
  const jpeg = await sharp({
    create: { width: 12, height: 9, channels: 3, background: "green" },
  })
    .jpeg()
    .toBuffer();
  const png = await sharp({
    create: { width: 5, height: 7, channels: 3, background: "white" },
  })
    .png()
    .toBuffer();
  const server = await listen((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (req.method === "PROPFIND") {
      const xml =
        path === "/photos/sub/" || path === "/photos/sub"
          ? propfind([
              entry("/photos/sub/", { collection: true }),
              entry("/photos/sub/b.png", {
                length: png.length,
                type: "image/png",
                etag: "etag-b",
              }),
            ])
          : propfind([
              entry("/photos/", { collection: true }),
              entry("/photos/a.jpg", {
                length: jpeg.length,
                type: "image/jpeg",
                etag: "etag-a",
              }),
              entry("/photos/sub/", { collection: true }),
              entry("/photos/notes.txt", { length: 4, type: "text/plain" }),
              entry("/photos/../secret.jpg", { length: 9, type: "image/jpeg" }),
              entry("/photos/%2e%2e/secret.jpg", { length: 9, type: "image/jpeg" }),
              entry("http://evil.example/secret.jpg", { length: 9, type: "image/jpeg" }),
              entry("/etc/passwd", { length: 9, type: "image/jpeg" }),
            ]);
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(xml);
      return;
    }
    if (path === "/photos/a.jpg") {
      res.writeHead(200, { "content-type": "image/jpeg" });
      res.end(jpeg);
      return;
    }
    if (path === "/photos/sub/b.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  const log = captureLog();
  const source = folder.create(
    {
      link: `${server.origin}/photos/`,
      username: USER,
      credential: { name: "nas" },
    },
    deps(log, { PIXDCON_SRC_NAS: PASSWORD }),
  );
  assert.equal(source.describe().status, "ready");
  assert.equal(source.describe().link.includes(PASSWORD), false);
  assert.match(source.describe().link, /^http:\/\/127\.0\.0\.1:\d+\/photos\/$/);
  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.complete, true);
  assert.equal(listed.items.length, 2);
  const photo = listed.items.find((item) => item.mime === "image/jpeg");
  const nested = listed.items.find((item) => item.mime === "image/png");
  assert.equal(photo?.width, 12);
  assert.equal(photo?.height, 9);
  assert.equal(photo?.etag, "etag-a");
  assert.equal(photo?.guid, fileGuid("a.jpg", jpeg.length, MODIFIED_MS));
  assert.equal(nested?.guid, fileGuid("sub/b.png", png.length, MODIFIED_MS));
  const again = await source.list({ signal: new AbortController().signal });
  assert.deepEqual(
    again.items.map((item) => item.guid).sort(),
    listed.items.map((item) => item.guid).sort(),
  );
  const gets = server.requests.filter((request) => request.method === "GET").map((request) => request.url);
  assert.deepEqual(gets.sort(), ["/photos/a.jpg", "/photos/sub/b.png"].sort());
  for (const request of server.requests) {
    if (request.headers.authorization !== basic(USER, PASSWORD)) {
      assert.fail("WebDAV request was not authenticated to the configured host");
    }
    if (request.method === "PROPFIND" && request.headers.depth !== "1") {
      assert.fail("WebDAV listing was not Depth 1");
    }
  }
  assert.ok(photo);
  const opened = await source.open(photo, { variant: "full" });
  assert.ok("stream" in opened);
  assert.equal((await readStream(opened.stream)).equals(jpeg), true);
  assertClean(`${source.describe().link}\n${log.text()}`, [PASSWORD, basic(USER, PASSWORD)]);
});

test("a missing WebDAV password fails before any request", async (t) => {
  let hits = 0;
  const server = await listen((_req, res) => {
    hits += 1;
    res.writeHead(401);
    res.end();
  });
  t.after(() => server.close());
  const log = captureLog();
  const source = folder.create(
    { link: `${server.origin}/photos/`, username: USER, credential: { name: "nas" } },
    deps(log, {}),
  );
  assert.equal(source.describe().status, "auth-missing");
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(hits, 0);
  assert.ok(error instanceof Error);
  assert.match(error.message, /authentication is required/);
  assertClean(`${error.message}\n${log.text()}`, [PASSWORD]);
});

test("reads a WebDAV password from a file and never echoes it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pixd189-secret-"));
  const file = join(dir, "pixdcon-nas");
  const server = await listen((req, res) => {
    if ((req.url ?? "").startsWith("/photos") && req.method === "PROPFIND") {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(propfind([entry("/photos/", { collection: true })]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(file, `${PASSWORD}\n`);
  const log = captureLog();
  const config = {
    link: `${server.origin}/photos/`,
    username: USER,
    credential: { name: "nas" },
  };
  const before = JSON.stringify(config);
  const source = folder.create(config, deps(log, {}, { secretsDir: dir }));
  const listed = await source.list({ signal: new AbortController().signal });
  assert.deepEqual(listed.items, []);
  assert.equal(JSON.stringify(config), before);
  assert.equal(server.requests[0]?.headers.authorization, basic(USER, PASSWORD));
  assertClean(`${JSON.stringify(source.describe())}\n${log.text()}`, [PASSWORD, basic(USER, PASSWORD)]);
});

test("a redirect to another host is not followed with the password", async () => {
  const seen = { auth: /** @type {string[]} */ ([]), hits: 0 };
  const other = await listen((req, res) => {
    seen.hits += 1;
    seen.auth.push(req.headers.authorization ?? "");
    res.writeHead(204);
    res.end();
  });
  const home = await listen((_req, res) => {
    res.writeHead(302, { location: `${other.origin}/stolen` });
    res.end();
  });
  try {
    const log = captureLog();
    const source = folder.create(
      { link: `${home.origin}/photos/`, username: USER, credential: { name: "nas" } },
      deps(log, { PIXDCON_SRC_NAS: PASSWORD }),
    );
    const error = await source.list({ signal: new AbortController().signal }).then(
      () => null,
      (caught) => caught,
    );
    assert.equal(seen.hits, 0);
    assert.deepEqual(seen.auth, []);
    assert.ok(error instanceof Error);
    assert.match(error.message, /another host/);
    assertClean(`${error.message}\n${log.text()}`, [PASSWORD, basic(USER, PASSWORD)]);
  } finally {
    await home.close();
    await other.close();
  }
});

test("a transport error and a refused password do not echo the secret", async () => {
  const log = captureLog();
  let thrown = false;
  const blowing = folder.create(
    { link: "https://nas.example/photos/", username: USER, credential: { name: "nas" } },
    {
      ...deps(log, { PIXDCON_SRC_NAS: PASSWORD }, { host: "nas.example" }),
      fetch() {
        thrown = true;
        return Promise.reject(new Error(`dial failed ${PASSWORD} ${basic(USER, PASSWORD)}`));
      },
    },
  );
  const failed = await blowing.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(thrown, true);
  assert.ok(failed instanceof Error);
  assert.match(failed.message, /request failed/);
  assertClean(`${failed.message}\n${log.text()}`, [PASSWORD, basic(USER, PASSWORD)]);

  const refusedLog = captureLog();
  const refused = folder.create(
    { link: "https://nas.example/photos/", username: USER, credential: { name: "nas" } },
    {
      ...deps(refusedLog, { PIXDCON_SRC_NAS: PASSWORD }, { host: "nas.example" }),
      fetch: async () => new Response("denied", { status: 401 }),
    },
  );
  const error = await refused.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /refused the credential/);
  assertClean(`${error.message}\n${refusedLog.text()}`, [PASSWORD, basic(USER, PASSWORD)]);
});

test("FTP, SFTP and SMB are not implemented, and a password in the link is refused", () => {
  const log = captureLog();
  const ftp = () =>
    folder.create({ link: "ftp://nas.example/photos" }, deps(log, {}));
  assert.throws(ftp, /mount FTP, SFTP or SMB/);
  const planted = () =>
    folder.create(
      { link: `webdavs://pixd:${PASSWORD}@nas.example/photos/` },
      deps(log, {}),
    );
  assert.throws(planted, (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /must not contain a password/);
    assertClean(error.message, [PASSWORD]);
    return true;
  });
  const plain = () =>
    folder.create({ link: "http://nas.example/photos/" }, deps(log, {}));
  assert.throws(plain, /requires HTTPS/);
});

test("a WebDAV answer that is not multistatus is a format error", async () => {
  const log = captureLog();
  const source = folder.create(
    { link: "https://nas.example/photos/", username: USER, credential: { name: "nas" } },
    {
      ...deps(log, { PIXDCON_SRC_NAS: PASSWORD }, { host: "nas.example" }),
      fetch: async () =>
        new Response("<html>changed</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    },
  );
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /format changed/);
  assertClean(`${error.message}\n${log.text()}`, [PASSWORD]);
});

test("a second local listing does not open the files again", async () => {
  const root = await mkdtemp(join(tmpdir(), "pixd189-cache-"));
  try {
    const jpeg = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "red" },
    })
      .jpeg()
      .toBuffer();
    await writeFile(join(root, "one.jpg"), jpeg);
    let opens = 0;
    const fs = nodeFs();
    const log = captureLog();
    const source = folder.create({ root }, {
      ...deps(log),
      fs: {
        ...fs,
        open(file, flags) {
          opens += 1;
          return fs.open(file, flags);
        },
      },
    });
    await source.list({ signal: new AbortController().signal });
    const afterFirst = opens;
    assert.ok(afterFirst > 0);
    await source.list({ signal: new AbortController().signal });
    assert.equal(opens, afterFirst);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local listing skips NAS system folders and dotfiles, and keeps ..Urlaub", async () => {
  const root = await mkdtemp(join(tmpdir(), "pixd189-nas-"));
  try {
    const jpeg = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "navy" },
    })
      .jpeg()
      .toBuffer();
    await writeFile(join(root, "keep.jpg"), jpeg);
    await mkdir(join(root, "..Urlaub"));
    await writeFile(join(root, "..Urlaub", "trip.jpg"), jpeg);
    for (const name of ["@eaDir", "#snapshot", "#recycle", ".snapshot", "@Recycle", ".Trashes", ".@__thumb"]) {
      await mkdir(join(root, name));
      await writeFile(join(root, name, "thumb.jpg"), jpeg);
    }
    await writeFile(join(root, ".hidden.jpg"), jpeg);
    const source = folder.create({ root }, deps(captureLog()));
    const listed = await source.list({ signal: new AbortController().signal });
    assert.equal(listed.items.length, 2);
    assert.equal(listed.complete, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("EXIF wall time has no Z, and OffsetTimeOriginal is kept", () => {
  const plain = exifBuffer("2024:05:01 10:00:00", null);
  assert.equal(takenFromExif(plain), "2024-05-01T10:00:00.000");
  const zoned = exifBuffer("2024:05:01 23:30:00", "+02:00");
  assert.equal(takenFromExif(zoned), "2024-05-01T23:30:00.000+02:00");
  assert.equal(new Date(/** @type {string} */ (takenFromExif(zoned))).toISOString(), "2024-05-01T21:30:00.000Z");
});

test("WebDAV at / lists the children, encodes # % and ?, and ignores a double-encoded ..", async (t) => {
  const jpeg = await sharp({
    create: { width: 4, height: 4, channels: 3, background: "olive" },
  })
    .jpeg()
    .toBuffer();
  const server = await listen((req, res) => {
    const path = req.url ?? "";
    if (req.method === "PROPFIND" && (path === "/" || path === "")) {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(
        propfind([
          entry("/", { collection: true }),
          entry("/a.jpg", { length: jpeg.length, type: "image/jpeg" }),
          entry("/IMG%20%231.jpg", { length: jpeg.length, type: "image/jpeg" }),
          entry("/what%3F.jpg", { length: jpeg.length, type: "image/jpeg" }),
          entry("/100%25%20Urlaub/", { collection: true }),
          entry("/%252e%252e/secret.jpg", { length: jpeg.length, type: "image/jpeg" }),
        ]),
      );
      return;
    }
    if (req.method === "PROPFIND" && path.startsWith("/100%25%20Urlaub")) {
      res.writeHead(207, { "content-type": "application/xml" });
      res.end(propfind([entry("/100%25%20Urlaub/", { collection: true })]));
      return;
    }
    if (req.method === "GET" && (path === "/a.jpg" || path === "/IMG%20%231.jpg" || path === "/what%3F.jpg")) {
      res.writeHead(200, { "content-type": "image/jpeg" });
      res.end(jpeg);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  const source = folder.create(
    { link: `${server.origin}/`, username: USER, credential: { name: "nas" } },
    deps(captureLog(), { PIXDCON_SRC_NAS: PASSWORD }),
  );
  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.complete, true);
  assert.equal(listed.items.length, 3);
  const urls = server.requests.map((request) => request.url);
  assert.equal(urls.includes("/IMG%20%231.jpg"), true);
  assert.equal(urls.includes("/what%3F.jpg"), true);
  assert.equal(urls.some((url) => url.startsWith("/100%25%20Urlaub")), true);
  assert.equal(urls.includes("/secret.jpg"), false);
  assert.equal(urls.some((url) => url.includes("/../") || url.includes("/%2e%2e/")), false);
});

test("a WebDAV octet-stream JPEG stays in the listing when the prefix read fails", async () => {
  const log = captureLog();
  const source = folder.create(
    { link: "https://nas.example/photos/", username: USER, credential: { name: "nas" } },
    {
      ...deps(log, { PIXDCON_SRC_NAS: PASSWORD }, { host: "nas.example" }),
      fetch: async (_input, init) => {
        if (init?.method === "PROPFIND") {
          return new Response(
            propfind([
              entry("/photos/", { collection: true }),
              entry("/photos/a.jpg", { length: 20, type: "application/octet-stream" }),
            ]),
            { status: 207, headers: { "content-type": "application/xml" } },
          );
        }
        return new Response("no", { status: 404 });
      },
    },
  );
  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.complete, true);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.mime, "image/jpeg");
});

test("a credential cannot name an env var, a path, or /dev/zero, and is not read for another host", async () => {
  /** @type {string[]} */
  const touched = [];
  /** @type {string[]} */
  const envReads = [];
  let fetched = 0;
  const fs = nodeFs();
  const log = captureLog();
  /** @type {import("../../../src/frames/sources/deps.js").SourceDeps} */
  const bundle = {
    ...deps(log, {}, { host: "nas.example" }),
    fs: {
      ...fs,
      lstat(file) {
        touched.push(String(file));
        return fs.lstat(file);
      },
      readFile(file) {
        touched.push(String(file));
        return fs.readFile(file);
      },
    },
    env: {
      get(name) {
        envReads.push(name);
        if (name === "SYNCBOX_BEARER_TOKEN") return "token-value-pixd189-secret";
        if (name === "PIXDCON_SRC_NAS") return PASSWORD;
        return undefined;
      },
    },
    fetch() {
      fetched += 1;
      return Promise.resolve(new Response("no", { status: 500 }));
    },
  };
  for (const credential of [
    { env: "SYNCBOX_BEARER_TOKEN" },
    { file: "/tmp/not-the-secret" },
    { file: "/dev/zero" },
  ]) {
    const source = folder.create(
      { link: "https://nas.example/photos/", username: USER, credential },
      bundle,
    );
    const error = await source.list({ signal: new AbortController().signal }).then(
      () => null,
      (caught) => caught,
    );
    assert.ok(error instanceof Error);
    assert.match(error.message, /authentication is required/);
  }
  const foreign = folder.create(
    { link: "https://evil.example/photos/", username: USER, credential: { name: "nas" } },
    bundle,
  );
  const blocked = await foreign.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(blocked instanceof Error);
  assert.match(blocked.message, /authentication is required/);
  assert.equal(fetched, 0);
  assert.deepEqual(envReads, []);
  assert.equal(touched.some((file) => file.includes("/dev/zero") || file.includes("/tmp/")), false);
  assertClean(`${log.text()}`, ["token-value-pixd189-secret", PASSWORD]);
});

test("an oversized response body is cancelled", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(stream, { headers: { "content-length": "9000000" } });
  const error = await readBody(response, 1024, {
    label: "Ordner",
    origin: "https://nas.example",
    secrets: [],
  }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /too large/);
  assert.equal(cancelled, true);
});

test("a huge or unclosed WebDAV multistatus is refused quickly", () => {
  const one = `<d:response><d:href>/photos/a.jpg</d:href></d:response>`;
  const started = Date.now();
  assert.equal(
    parseMultistatus(`<d:multistatus>${one.repeat(20002)}</d:multistatus>`, new URL("https://nas.example/photos/")),
    null,
  );
  assert.equal(
    parseMultistatus(
      `<d:multistatus>${"<d:response><d:href>/photos/a.jpg</d:href>".repeat(2000)}`,
      new URL("https://nas.example/photos/"),
    ),
    null,
  );
  assert.ok(Date.now() - started < 1000);
});

/**
 * Minimal EXIF blob: DateTimeOriginal, and OffsetTimeOriginal when set.
 * @param {string} date
 * @param {string | null} offset
 */
function exifBuffer(date, offset) {
  const stamp = Buffer.from(`${date}\0`, "ascii");
  const zone = offset == null ? null : Buffer.from(`${offset}\0`, "ascii");
  const entries = zone == null ? 1 : 2;
  const exifAt = 26;
  const dataAt = exifAt + 2 + entries * 12 + 4;
  const tiff = Buffer.alloc(dataAt + stamp.length + (zone?.length ?? 0));
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x8769, 10);
  tiff.writeUInt16LE(4, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(exifAt, 18);
  tiff.writeUInt16LE(entries, exifAt);
  let cursor = exifAt + 2;
  const writeAscii = (/** @type {number} */ tag, /** @type {Buffer} */ text, /** @type {number} */ at) => {
    tiff.writeUInt16LE(tag, cursor);
    tiff.writeUInt16LE(2, cursor + 2);
    tiff.writeUInt32LE(text.length, cursor + 4);
    tiff.writeUInt32LE(at, cursor + 8);
    cursor += 12;
    text.copy(tiff, at);
  };
  writeAscii(0x9003, stamp, dataAt);
  if (zone != null) writeAscii(0x9011, zone, dataAt + stamp.length);
  return Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiff]);
}

/**
 * @param {ReturnType<typeof captureLog>} log
 * @param {Record<string, string>} [env]
 * @param {{ host?: string, secretsDir?: string, credentialHosts?: Record<string, string>, fs?: import("../../../src/frames/sources/deps.js").SourceFs }} [options]
 */
function deps(log, env = {}, options = {}) {
  return {
    fetch: globalThis.fetch,
    fs: options.fs ?? nodeFs(),
    path: nodePath,
    log: log.log,
    clock: clockAt(),
    secretsDir: options.secretsDir,
    credentialHosts: options.credentialHosts ?? { nas: options.host ?? "127.0.0.1" },
    env: {
      /** @param {string} name */
      get(name) {
        return Object.hasOwn(env, name) ? env[name] : undefined;
      },
    },
  };
}

/** @param {string} user @param {string} password */
function basic(user, password) {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

/**
 * @param {string} href
 * @param {{ collection?: boolean, length?: number, type?: string, etag?: string }} [fields]
 */
function entry(href, fields = {}) {
  const collection = fields.collection
    ? "<d:resourcetype><d:collection/></d:resourcetype>"
    : "<d:resourcetype/>";
  const length =
    fields.length == null ? "" : `<d:getcontentlength>${String(fields.length)}</d:getcontentlength>`;
  const type = fields.type == null ? "" : `<d:getcontenttype>${fields.type}</d:getcontenttype>`;
  const etag = fields.etag == null ? "" : `<d:getetag>&quot;${fields.etag}&quot;</d:getetag>`;
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${collection}${length}${type}<d:getlastmodified>${MODIFIED}</d:getlastmodified>${etag}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

/** @param {string[]} responses */
function propfind(responses) {
  return `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`;
}
