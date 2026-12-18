/**
 * Immich adapter against synthetic API responses. No network.
 */

import assert from "node:assert/strict";
import test from "node:test";
import immich from "../../../src/frames/sources/immich.js";
import {
  IMMICH_API_KEY,
  IMMICH_SHARE,
  IMMICH_VERSION,
  immichAsset,
} from "./fixtures.js";
import { assertClean, captureLog, clockAt, nodeFs, nodePath, readStream } from "./harness.js";

const LINK = `https://photos.example/share/${IMMICH_SHARE}`;
const SECRETS = [IMMICH_SHARE, IMMICH_API_KEY];
const PHOTO = immichAsset();
const VIDEO = immichAsset({
  id: "22222222-2222-4222-8222-222222222222",
  type: "VIDEO",
  originalMimeType: "video/mp4",
  checksum: "checksum-video-2",
  exifInfo: { exifImageWidth: 1920, exifImageHeight: 1080, fileSizeInByte: 50 },
});

/**
 * @param {(url: URL, init: RequestInit | undefined) => Response | Promise<Response>} handler
 * @param {{ apiKey?: string, file?: string }} [credential]
 */
function create(handler, credential = {}) {
  /** @type {string[]} */
  const calls = [];
  const log = captureLog();
  /** @type {import("../../../src/frames/sources/deps.js").SourceDeps} */
  const bundle = {
    fetch(input, init) {
      const url = new URL(String(input));
      const names = [...new Headers(init?.headers).keys()].sort().join(",");
      calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search} [${names}]`);
      return Promise.resolve(handler(url, init));
    },
    fs: nodeFs(),
    path: nodePath,
    log: log.log,
    clock: clockAt(),
    credentialHosts: { immich: "https://photos.example" },
    env: {
      get(name) {
        return name === "PIXDCON_SRC_IMMICH" ? credential.apiKey : undefined;
      },
    },
  };
  const config = {
    link: LINK,
    ...(credential.apiKey != null ? { credential: { name: "immich" } } : {}),
  };
  const before = JSON.stringify(config);
  const source = immich.create(config, bundle);
  return { source, calls, log, before, config };
}

test("matches an Immich share and not a Google or plain http link", () => {
  assert.equal(immich.matches(LINK), true);
  assert.equal(immich.matches(`http://127.0.0.1:9/share/${IMMICH_SHARE}`), true);
  assert.equal(immich.matches("https://photos.google.com/share/abcdefghij?key=abc"), false);
  assert.equal(immich.matches("http://photos.example/share/abcdefghij"), false);
  assert.equal(immich.matches("https://photos.example/albums/abcdefghij"), false);
  assert.equal(immich.id, "immich");
  assert.equal(immich.label, "Immich");
});

test("detects the server version, pages an album, and streams original or preview", async () => {
  const { source, calls, log, before, config } = create((url) => {
    if (url.pathname === "/api/server/version") {
      assert.equal(url.searchParams.has("key"), false);
      return json(IMMICH_VERSION);
    }
    if (url.pathname === "/api/shared-links/me") {
      assert.equal(url.searchParams.get("key"), IMMICH_SHARE);
      return json({
        id: "share-1",
        album: { id: "album-1234-abcd", albumName: "Trip" },
        allowDownload: true,
        assets: [],
      });
    }
    if (url.pathname === "/api/albums/album-1234-abcd") {
      const page = url.searchParams.get("page");
      if (page == null) {
        return json({
          id: "album-1234-abcd",
          assetCount: 2,
          assets: { items: [PHOTO], nextPage: "cursor-2" },
        });
      }
      assert.equal(page, "cursor-2");
      return json({
        id: "album-1234-abcd",
        assetCount: 2,
        assets: { items: [VIDEO], nextPage: null },
      });
    }
    if (url.pathname.endsWith("/original")) return new Response("full-bytes", { status: 200, headers: { "content-type": "image/jpeg" } });
    if (url.pathname.endsWith("/thumbnail")) {
      assert.equal(url.searchParams.get("size"), "preview");
      return new Response("preview-bytes", { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    return json({}, 404);
  });
  assert.equal(source.describe().link, "https://photos.example/share/redacted");
  assert.equal(source.describe().status, "ready");
  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.complete, true);
  assert.deepEqual(
    listed.items.map((item) => [item.guid, item.kind, item.taken, item.width]),
    [
      [PHOTO.id, "photo", "2024-05-01T10:00:00.000Z", 4000],
      [VIDEO.id, "video", "2024-05-01T08:00:00.000Z", 1920],
    ],
  );
  assert.equal(listed.items[0]?.etag, "checksum-photo-1");
  const again = await source.list({ signal: new AbortController().signal });
  assert.deepEqual(
    again.items.map((item) => item.guid),
    listed.items.map((item) => item.guid),
  );
  const full = await source.open(listed.items[0], { variant: "full" });
  const large = await source.open(listed.items[0], { variant: "large" });
  assert.ok("stream" in full && !("url" in full));
  assert.equal((await readStream(/** @type {import("node:stream").Readable} */ (full.stream))).toString(), "full-bytes");
  assert.equal((await readStream(/** @type {import("node:stream").Readable} */ (large.stream))).toString(), "preview-bytes");
  assert.equal(JSON.stringify(config), before);
  assertClean(`${JSON.stringify(source.describe())}\n${log.text()}`, SECRETS);
  assert.equal(calls.some((call) => call.includes(`key=${IMMICH_SHARE}`)), true);
  assert.equal(calls.some((call) => call.includes("x-api-key")), false);
  assert.equal(calls.some((call) => call.includes("/api/server/version")), true);
  assert.equal(calls.some((call) => call.includes("page=cursor-2")), true);
});

test("sends a share password only to the configured host and drops it on a redirect", async () => {
  let other = 0;
  const { source, log, calls } = create((url, init) => {
    if (url.hostname === "evil.example") {
      other += 1;
      const headers = headersOf(init);
      if (headers.get("x-api-key") != null || headers.get("cookie") != null) other += 10;
      return json({ ok: false }, 200);
    }
    if (url.pathname === "/api/server/version") {
      assert.equal(headersOf(init).get("x-api-key"), null);
      assert.equal(headersOf(init).get("x-immich-share-token"), null);
      assert.equal(headersOf(init).get("cookie"), null);
      assert.equal(url.searchParams.has("password"), false);
      return json(IMMICH_VERSION);
    }
    if (url.pathname === "/api/shared-links/me" && url.searchParams.has("password")) {
      assert.equal(init?.method ?? "GET", "GET");
      assert.equal(url.searchParams.get("key"), IMMICH_SHARE);
      assert.equal(url.searchParams.get("password"), IMMICH_API_KEY);
      assert.equal(headersOf(init).get("x-immich-share-token"), null);
      assert.equal(headersOf(init).get("x-api-key"), null);
      return new Response("", {
        status: 302,
        headers: { location: "https://evil.example/api/shared-links/me?key=stolen" },
      });
    }
    return json({}, 500);
  }, { apiKey: IMMICH_API_KEY });
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(other, 0);
  assert.equal(calls.some((call) => call.startsWith("POST ")), false);
  assert.equal(calls.some((call) => call.includes("x-api-key")), false);
  assert.equal(calls.some((call) => call.includes("x-immich-share-token")), false);
  assert.equal(calls.some((call) => call.includes("password=")), true);
  assert.ok(error instanceof Error);
  assert.match(error.message, /another host/);
  assert.equal(source.describe().status, "error");
  assertClean(`${error.message}\n${log.text()}`, SECRETS);
});

test("a missing credential is a clear error and is never requested", async () => {
  let called = 0;
  const log = captureLog();
  const bare = immich.create(
    { link: LINK, credential: { name: "immich" } },
    {
      fetch() {
        called += 1;
        return Promise.resolve(json(IMMICH_VERSION));
      },
      fs: nodeFs(),
      path: nodePath,
      log: log.log,
      clock: clockAt(),
      credentialHosts: { immich: "https://photos.example" },
      env: {
        get() {
          return undefined;
        },
      },
    },
  );
  assert.equal(bare.describe().status, "auth-missing");
  const error = await bare.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(called, 0);
  assert.ok(error instanceof Error);
  assert.match(error.message, /authentication is required/);
  assertClean(`${error.message}\n${log.text()}`, SECRETS);
});

test("401 without a credential asks for authentication; a refused key does not echo it", async () => {
  const noKey = create((url) => json({}, url.pathname.endsWith("version") ? 401 : 200));
  const missing = await noKey.source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(missing instanceof Error);
  assert.match(missing.message, /authentication is required/);
  assert.equal(noKey.source.describe().status, "auth-missing");

  const refused = create((url, init) => {
    if (url.pathname.endsWith("version")) return json(IMMICH_VERSION);
    if (url.searchParams.has("password")) {
      assert.equal(init?.method ?? "GET", "GET");
      return json({}, 401);
    }
    return json({}, 401);
  }, { apiKey: IMMICH_API_KEY });
  const error = await refused.source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /refused the credential/);
  assertClean(`${error.message}\n${refused.log.text()}`, SECRETS);
});

test("a changed payload, an old server, and a thrown URL stay free of the share key", async () => {
  const changed = create((url) =>
    json(url.pathname.endsWith("version") ? IMMICH_VERSION : { unexpected: true }),
  );
  const format = await changed.source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(format instanceof Error);
  assert.match(format.message, /format changed/);

  const old = create((url) =>
    json(url.pathname.endsWith("version") ? { major: 1, minor: 90, patch: 0 } : {}),
  );
  const unsupported = await old.source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(unsupported instanceof Error);
  assert.match(unsupported.message, /not supported/);

  const blown = create(() => {
    throw new Error(`nope ${LINK}?key=${IMMICH_SHARE} ${IMMICH_API_KEY}`);
  }, { apiKey: IMMICH_API_KEY });
  const failed = await blown.source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(failed instanceof Error);
  assert.match(failed.message, /request failed/);
  assertClean(
    `${format.message}\n${unsupported.message}\n${failed.message}\n${changed.log.text()}\n${old.log.text()}\n${blown.log.text()}`,
    SECRETS,
  );
});

test("originals are refused when the share disables download; previews still open", async () => {
  const asset = immichAsset();
  const { source } = create((url) => {
    if (url.pathname === "/api/server/version") return json(IMMICH_VERSION);
    if (url.pathname === "/api/shared-links/me") {
      return json({ album: null, allowDownload: false, assets: [asset], assetCount: 1 });
    }
    if (url.pathname.endsWith("/thumbnail")) return new Response("preview", { status: 200 });
    return new Response("no", { status: 403 });
  });
  const listed = await source.list({ signal: new AbortController().signal });
  const blocked = await source.open(listed.items[0], { variant: "full" }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(blocked instanceof Error);
  assert.match(blocked.message, /does not allow original downloads/);
  const preview = await source.open(listed.items[0], { variant: "large" });
  assert.equal((await readStream(/** @type {import("node:stream").Readable} */ (preview.stream))).toString(), "preview");
});

test("accepts Immich 2.x and a later major when the shared-link endpoints match", async () => {
  for (const version of [
    { major: 2, minor: 4, patch: 0 },
    { major: 3, minor: 1, patch: 0 },
  ]) {
    const asset = immichAsset();
    const { source, calls } = create((url) => {
      if (url.pathname === "/api/server/version") return json(version);
      if (url.pathname === "/api/shared-links/me") {
        return json({ album: null, allowDownload: true, assets: [asset], assetCount: 1 });
      }
      if (url.pathname.endsWith("/original")) return new Response("full", { status: 200, headers: { "content-type": "image/jpeg" } });
      if (url.pathname.endsWith("/thumbnail")) {
        assert.equal(url.searchParams.get("size"), "preview");
        return new Response("preview", { status: 200, headers: { "content-type": "image/jpeg" } });
      }
      return json({}, 404);
    });
    const listed = await source.list({ signal: new AbortController().signal });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.complete, true);
    const opened = await source.open(listed.items[0], { variant: "full" });
    assert.equal((await readStream(/** @type {import("node:stream").Readable} */ (opened.stream))).toString(), "full");
    const preview = await source.open(listed.items[0], { variant: "large" });
    assert.equal((await readStream(/** @type {import("node:stream").Readable} */ (preview.stream))).toString(), "preview");
    assert.equal(calls.some((call) => call.includes("/api/shared-links/me")), true);
    assert.equal(calls.some((call) => call.includes("/original")), true);
    assert.equal(calls.some((call) => call.includes("/thumbnail")), true);
    assert.equal(calls.some((call) => call.includes("x-api-key")), false);
  }
});

test("Immich 2.x with an unexpected payload is a format error, not an unsupported version", async () => {
  const { source } = create((url) =>
    json(url.pathname.endsWith("version") ? { major: 2, minor: 4, patch: 1 } : { unexpected: true }),
  );
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /format changed/);
  assert.equal(error.message.includes("not supported"), false);
});

test("a skipped AUDIO asset still satisfies assetCount", async () => {
  const photo = immichAsset();
  const audio = immichAsset({
    id: "33333333-3333-4333-8333-333333333333",
    type: "AUDIO",
    originalMimeType: "audio/mpeg",
  });
  const { source } = create((url) => {
    if (url.pathname.endsWith("version")) return json(IMMICH_VERSION);
    if (url.pathname.endsWith("/me")) {
      return json({ album: null, assets: [photo, audio], assetCount: 2 });
    }
    return json({}, 404);
  });
  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.complete, true);
  assert.deepEqual(listed.items.map((item) => item.guid), [photo.id]);
});

test("a custom /s/ link is Immich and uses the key the server returns", async () => {
  assert.equal(immich.matches("https://photos.example/s/wedding-day-pixd189"), true);
  const asset = immichAsset();
  /** @type {string[]} */
  const calls = [];
  const log = captureLog();
  const source = immich.create(
    { link: "https://photos.example/s/wedding-day-pixd189" },
    {
      fetch(input) {
        const url = new URL(String(input));
        calls.push(`${url.pathname}${url.search}`);
        if (url.pathname.endsWith("version")) return Promise.resolve(json(IMMICH_VERSION));
        if (url.pathname.endsWith("/me")) {
          assert.equal(url.searchParams.get("slug"), "wedding-day-pixd189");
          assert.equal(url.searchParams.has("key"), false);
          return Promise.resolve(
            json({ key: IMMICH_SHARE, album: null, allowDownload: true, assets: [asset], assetCount: 1 }),
          );
        }
        return Promise.resolve(json({}, 404));
      },
      fs: nodeFs(),
      path: nodePath,
      log: log.log,
      clock: clockAt(),
    },
  );
  assert.equal(source.describe().link, "https://photos.example/s/redacted");
  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.items.length, 1);
  assert.equal(calls.some((call) => call.includes(`key=${IMMICH_SHARE}`)), false);
  assertClean(`${source.describe().link}\n${log.text()}`, [IMMICH_SHARE, "wedding-day-pixd189"]);
});

test("a configured password still lists a share that has no password", async () => {
  const asset = immichAsset();
  const token = "sharetokenpixd189ok";
  const { source, calls } = create((url, init) => {
    if (url.pathname.endsWith("version")) return json(IMMICH_VERSION);
    if (url.pathname.endsWith("/me") && url.searchParams.has("password")) {
      assert.equal(init?.method ?? "GET", "GET");
      assert.equal(headersOf(init).get("x-immich-share-token"), null);
      return json({ album: null, allowDownload: true, assets: [asset], assetCount: 1 });
    }
    return json({}, 404);
  }, { apiKey: IMMICH_API_KEY });
  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.complete, true);
  assert.deepEqual(listed.items.map((item) => item.guid), [asset.id]);
  assert.equal(calls.some((call) => call.startsWith("POST ")), false);
  assert.equal(calls.some((call) => call.includes("x-immich-share-token")), false);
  assert.equal(token.length > 0, true);
});

test("a share token from the cookie is sent only as that cookie and the token query", async () => {
  const asset = immichAsset();
  const token = "sharetokenpixd189ok";
  const { source, calls, log } = create((url, init) => {
    if (url.pathname.endsWith("version")) return json(IMMICH_VERSION);
    if (url.pathname.endsWith("/me") && url.searchParams.has("password")) {
      return new Response(
        JSON.stringify({ album: null, allowDownload: true, assets: [asset], assetCount: 1 }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": `immich_shared_link_token=${token}; Path=/; HttpOnly`,
          },
        },
      );
    }
    if (url.pathname.endsWith("/original")) {
      assert.equal(url.searchParams.get("token"), token);
      assert.equal(headersOf(init).get("cookie"), `immich_shared_link_token=${token}`);
      assert.equal(headersOf(init).get("x-immich-share-token"), null);
      return new Response("full-bytes", { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    return json({}, 404);
  }, { apiKey: IMMICH_API_KEY });
  const listed = await source.list({ signal: new AbortController().signal });
  const opened = await source.open(listed.items[0], { variant: "full" });
  assert.equal((await readStream(/** @type {import("node:stream").Readable} */ (opened.stream))).toString(), "full-bytes");
  assert.equal(calls.some((call) => call.includes("x-immich-share-token")), false);
  assert.equal(calls.some((call) => call.startsWith("POST ")), false);
  assertClean(`${JSON.stringify(source.describe())}\n${log.text()}`, [...SECRETS, token]);
});

test("a later listing asks for the server version without the share token", async () => {
  const asset = immichAsset();
  const token = "sharetokenpixd189ok";
  let unlocks = 0;
  const { source, calls, log } = create((url, init) => {
    if (url.pathname.endsWith("version")) return json(IMMICH_VERSION);
    if (url.pathname.endsWith("/me") && url.searchParams.has("password")) {
      unlocks += 1;
      assert.equal(headersOf(init).get("cookie"), null);
      assert.equal(url.searchParams.has("token"), false);
      if (unlocks === 1) {
        return json({
          token,
          album: null,
          allowDownload: true,
          assets: [asset],
          assetCount: 1,
        });
      }
      if (unlocks === 2) return json({}, 401);
      return json({ album: null, allowDownload: true, assets: [asset], assetCount: 1 });
    }
    if (url.pathname.endsWith("/original")) {
      return new Response("full-bytes", { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    return json({}, 404);
  }, { apiKey: IMMICH_API_KEY });

  const first = await source.list({ signal: new AbortController().signal });
  const opened = await source.open(first.items[0], { variant: "full" });
  assert.equal((await readStream(/** @type {import("node:stream").Readable} */ (opened.stream))).toString(), "full-bytes");
  const firstOriginal = calls.find((call) => call.includes("/original"));
  assert.equal(firstOriginal?.includes(`token=${token}`), true);
  assert.equal(firstOriginal?.includes("cookie"), true);

  const refused = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(refused instanceof Error);
  assert.match(refused.message, /refused the credential/);

  const second = await source.list({ signal: new AbortController().signal });
  assert.equal(second.items.length, 1);
  const again = await source.open(second.items[0], { variant: "full" });
  assert.equal((await readStream(/** @type {import("node:stream").Readable} */ (again.stream))).toString(), "full-bytes");
  const originals = calls.filter((call) => call.includes("/original"));
  assert.equal(originals[1]?.includes("token="), false);
  assert.equal(originals[1]?.includes("cookie"), false);

  const versions = calls.filter((call) => call.includes("/api/server/version"));
  assert.equal(versions.length, 3);
  for (const call of versions) {
    assert.equal(call.includes("token="), false);
    assert.equal(call.includes("key="), false);
    assert.equal(call.includes("cookie"), false);
    assert.equal(call.includes("password="), false);
  }
  assertClean(`${refused.message}\n${JSON.stringify(source.describe())}\n${log.text()}`, [...SECRETS, token]);
});

test("a different port does not receive the Immich password", async () => {
  let fetched = 0;
  /** @type {string[]} */
  const envReads = [];
  const log = captureLog();
  const source = immich.create(
    { link: "https://photos.example:8443/share/" + IMMICH_SHARE, credential: { name: "immich" } },
    {
      fetch() {
        fetched += 1;
        return Promise.resolve(json(IMMICH_VERSION));
      },
      fs: nodeFs(),
      path: nodePath,
      log: log.log,
      clock: clockAt(),
      credentialHosts: { immich: "https://photos.example" },
      env: {
        get(name) {
          envReads.push(name);
          return name === "PIXDCON_SRC_IMMICH" ? IMMICH_API_KEY : undefined;
        },
      },
    },
  );
  assert.equal(source.describe().status, "auth-missing");
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(fetched, 0);
  assert.deepEqual(envReads, []);
  assert.ok(error instanceof Error);
  assert.match(error.message, /authentication is required/);
  assertClean(`${error.message}\n${log.text()}`, SECRETS);
});

test("a truncated album without a next page is a format error", async () => {
  const { source } = create((url) => {
    if (url.pathname.endsWith("version")) return json(IMMICH_VERSION);
    if (url.pathname.endsWith("/me")) {
      return json({
        album: null,
        assets: [immichAsset()],
        assetCount: 5,
      });
    }
    return json({}, 404);
  });
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /format changed/);
});

/** @param {unknown} body @param {number} [status] */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** @param {RequestInit | undefined} init */
function headersOf(init) {
  return new Headers(init?.headers);
}
