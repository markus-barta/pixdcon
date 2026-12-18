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
      "2024-05-01T10:00:00.000Z",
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
    const secret = Buffer.from("SECRET-BYTES-NOT-A-PHOTO");
    await writeFile(join(outside, "secret.jpg"), secret);
    await symlink(join(outside, "secret.jpg"), join(root, "escape.jpg"));
    await symlink(outside, join(root, "escape-dir"));
    await symlink(join("..", "..", "secret.jpg"), join(root, "relative.jpg"));
    const mtime = new Date("2020-01-02T03:04:05.000Z");
    await utimes(join(root, "nested", "shot.png"), mtime, mtime);

    const source = folder.create({ root }, deps(log));
    const listed = await source.list({ signal: new AbortController().signal });
    assert.equal(listed.complete, true);
    const byMime = Object.fromEntries(listed.items.map((item) => [item.mime, item]));
    assert.equal(byMime["image/jpeg"]?.taken, "2024-05-01T10:00:00.000Z");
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
    assertClean(log.text(), [PASSWORD, "SECRET-BYTES-NOT-A-PHOTO"]);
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
      credential: { env: "PIXDCON_NAS" },
    },
    deps(log, { PIXDCON_NAS: PASSWORD }),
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
  assert.deepEqual(gets.sort(), ["/photos/a.jpg", "/photos/a.jpg", "/photos/sub/b.png", "/photos/sub/b.png"].sort());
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
    { link: `${server.origin}/photos/`, username: USER, credential: { env: "PIXDCON_NAS" } },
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
    credential: { file },
  };
  const before = JSON.stringify(config);
  const source = folder.create(config, deps(log, {}));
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
      { link: `${home.origin}/photos/`, username: USER, credential: { env: "PIXDCON_NAS" } },
      deps(log, { PIXDCON_NAS: PASSWORD }),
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
    { link: "https://nas.example/photos/", username: USER, credential: { env: "PIXDCON_NAS" } },
    {
      ...deps(log, { PIXDCON_NAS: PASSWORD }),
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
    { link: "https://nas.example/photos/", username: USER, credential: { env: "PIXDCON_NAS" } },
    {
      ...deps(refusedLog, { PIXDCON_NAS: PASSWORD }),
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
    { link: "https://nas.example/photos/", username: USER, credential: { env: "PIXDCON_NAS" } },
    {
      ...deps(log, { PIXDCON_NAS: PASSWORD }),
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

/**
 * @param {ReturnType<typeof captureLog>} log
 * @param {Record<string, string>} [env]
 */
function deps(log, env = {}) {
  return {
    fetch: globalThis.fetch,
    fs: nodeFs(),
    path: nodePath,
    log: log.log,
    clock: clockAt(),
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
