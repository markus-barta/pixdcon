/**
 * Google Fotos adapter against synthetic pages. No network.
 */

import assert from "node:assert/strict";
import test from "node:test";
import googlePhotos from "../../../src/frames/sources/google-photos.js";
import {
  GOOGLE_ALBUM,
  GOOGLE_AT,
  GOOGLE_KEY,
  GOOGLE_NEXT,
  GOOGLE_TAKEN_MICROS,
  googleAlbum,
  googleBatch,
  googleBatchChunked,
  googleItem,
  googlePage,
} from "./fixtures.js";
import { assertClean, captureLog, clockAt, nodeFs, nodePath } from "./harness.js";

const SHARE = `https://photos.google.com/share/${GOOGLE_ALBUM}?key=${GOOGLE_KEY}`;
const SHORT = "https://photos.app.goo.gl/ShortLinkPixd189";
const PHOTO_URL = "https://lh3.googleusercontent.com/pw/photo-one=w200-h100";
const VIDEO_URL = "https://lh3.googleusercontent.com/pw/video-two";
const THIRD_URL = "https://lh3.googleusercontent.com/pw/photo-three";
const TAKEN = new Date(GOOGLE_TAKEN_MICROS / 1000).toISOString();
const SECRETS = [GOOGLE_KEY, GOOGLE_ALBUM, GOOGLE_AT, GOOGLE_NEXT];

/**
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {ReturnType<typeof captureLog>} [log]
 */
function deps(fetchImpl, log = captureLog()) {
  return {
    bundle: {
      fetch: fetchImpl,
      fs: nodeFs(),
      path: nodePath,
      log: log.log,
      clock: clockAt(1_700_000_000_000),
    },
    log,
  };
}

test("matches only public Google share links", () => {
  assert.equal(googlePhotos.matches(SHARE), true);
  assert.equal(googlePhotos.matches(SHORT), true);
  assert.equal(googlePhotos.matches("https://photos.google.com/share/Abcd"), true);
  assert.equal(googlePhotos.matches("http://photos.google.com/share/AbcdEf"), false);
  assert.equal(googlePhotos.matches("https://photos.google.com/photo/AbcdEf"), false);
  assert.equal(googlePhotos.matches("https://example.com/share/abcdefghij"), false);
  assert.equal(googlePhotos.matches("https://www.icloud.com/sharedalbum/#B1aToken"), false);
  assert.equal(googlePhotos.id, "google-photos");
  assert.equal(googlePhotos.label, "Google Fotos");
});

test("lists every page, keeps guids, and builds derivative URLs", async () => {
  const first = googleAlbum(
    [
      googleItem("PhotoOne1111", PHOTO_URL, 4000, 3000, GOOGLE_TAKEN_MICROS, "image/jpeg"),
      googleItem("VideoTwo2222", VIDEO_URL, 1920, 1080, null, "video/mp4"),
    ],
    GOOGLE_NEXT,
  );
  const second = googleAlbum(
    [googleItem("PhotoThree333", THIRD_URL, 1024, 768, GOOGLE_TAKEN_MICROS, "image/jpeg")],
    null,
  );
  /** @type {string[]} */
  const urls = [];
  const { bundle, log } = deps(async (input, init) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("batchexecute")) {
      assert.equal(init?.method, "POST");
      const body = String(init?.body ?? "");
      assert.equal(body.includes(GOOGLE_NEXT), true);
      assert.equal(body.includes(GOOGLE_KEY), true);
      assert.equal(new URL(url).searchParams.get("rt"), null);
      const posted = JSON.parse(new URLSearchParams(body).get("f.req") ?? "");
      assert.deepEqual(JSON.parse(posted[0][0][1]), [GOOGLE_ALBUM, GOOGLE_NEXT, null, GOOGLE_KEY]);
      assert.equal(new URL(url).hostname, "photos.google.com");
      return new Response(googleBatch(second), { status: 200 });
    }
    return new Response(googlePage(first), { status: 200 });
  });
  const source = googlePhotos.create({ link: SHARE }, bundle);
  const described = source.describe();
  assert.equal(described.link, "https://photos.google.com/share/redacted");
  assert.equal(described.status, "ready");
  assertClean(JSON.stringify(described), SECRETS);

  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.complete, true);
  assert.deepEqual(
    listed.items.map((item) => item.guid),
    ["PhotoOne1111", "VideoTwo2222", "PhotoThree333"],
  );
  assert.equal(listed.items[0]?.kind, "photo");
  assert.equal(listed.items[0]?.taken, TAKEN);
  assert.equal(listed.items[0]?.width, 4000);
  assert.equal(listed.items[1]?.kind, "video");
  assert.equal(listed.items[1]?.taken, null);
  assert.equal(listed.items[1]?.mime, "video/mp4");
  const again = await source.list({ signal: new AbortController().signal });
  assert.deepEqual(
    again.items.map((item) => item.guid),
    listed.items.map((item) => item.guid),
  );

  const full = await source.open(listed.items[0], { variant: "full" });
  const large = await source.open(listed.items[0], { variant: "large" });
  assert.equal("url" in full && full.url, "https://lh3.googleusercontent.com/pw/photo-one=d");
  assert.equal(
    "url" in large && large.url,
    "https://lh3.googleusercontent.com/pw/photo-one=w2048-h2048",
  );
  assert.equal("url" in full && full.expiresAt, new Date(1_700_000_000_000 + 3_600_000).toISOString());
  assertClean(log.text(), SECRETS);
  assert.equal(urls.every((url) => new URL(url).hostname.endsWith("google.com") || new URL(url).hostname.endsWith("goo.gl")), true);
});

test("follows a short link only to photos.google.com", async () => {
  const album = googleAlbum(
    [googleItem("PhotoOne1111", PHOTO_URL, 800, 600, null, "image/jpeg")],
    null,
  );
  /** @type {string[]} */
  const hosts = [];
  const { bundle } = deps(async (input) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === "photos.app.goo.gl") {
      return new Response("", {
        status: 302,
        headers: { location: SHARE },
      });
    }
    return new Response(googlePage(album), { status: 200 });
  });
  const source = googlePhotos.create({ link: SHORT }, bundle);
  const listed = await source.list({ signal: new AbortController().signal });
  assert.equal(listed.items.length, 1);
  assert.deepEqual(hosts, ["photos.app.goo.gl", "photos.google.com"]);
  assert.equal(source.describe().link, "https://photos.app.goo.gl/redacted");
});

test("does not follow a redirect to another host, and a bad page is a format error", async () => {
  const evil = `https://evil.example/steal?key=${GOOGLE_KEY}`;
  let evilCalled = false;
  const { bundle, log } = deps(async (input) => {
    const url = String(input);
    if (url.includes("evil.example")) {
      evilCalled = true;
      return new Response("no", { status: 200 });
    }
    return new Response("", { status: 302, headers: { location: evil } });
  });
  const source = googlePhotos.create({ link: SHORT }, bundle);
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.equal(evilCalled, false);
  assert.ok(error instanceof Error);
  assert.match(error.message, /another host/);
  assertClean(`${error.message}\n${log.text()}`, SECRETS);
});

test("a changed page format fails clearly and an empty album does not", async () => {
  const { bundle, log } = deps(async () => {
    return new Response(
      `<html><script>AF_initDataCallback({key: 'ds:0', hash: '1', data:["nope"], sideChannel: {}});</script></html>`,
      { status: 200 },
    );
  });
  const source = googlePhotos.create({ link: SHARE }, bundle);
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /format changed/);
  assert.equal(source.describe().status, "error");
  assertClean(`${error.message}\n${log.text()}`, SECRETS);

  const empty = googleAlbum([], null);
  const second = deps(async () => new Response(googlePage(empty), { status: 200 }));
  const blank = googlePhotos.create({ link: SHARE }, second.bundle);
  const listed = await blank.list({ signal: new AbortController().signal });
  assert.deepEqual(listed.items, []);
  assert.equal(listed.complete, true);
});

test("a length-prefixed paging response and the alternate album shape both list", async () => {
  const chunked = googleAlbum(
    [googleItem("PhotoChunk111", PHOTO_URL, 640, 480, null, "image/jpeg")],
    null,
  );
  const loose = [
    GOOGLE_ALBUM,
    [["PhotoLoose2222", ["https://lh3.googleusercontent.com/pw/loose-one", 320, 200], 1_714_543_200, "image/jpeg"]],
    GOOGLE_NEXT,
  ];
  const { bundle } = deps(async (input) => {
    const url = String(input);
    if (url.includes("batchexecute")) return new Response(googleBatchChunked(chunked), { status: 200 });
    return new Response(googlePage(loose), { status: 200 });
  });
  const source = googlePhotos.create({ link: SHARE }, bundle);
  const listed = await source.list({ signal: new AbortController().signal });
  assert.deepEqual(
    listed.items.map((item) => item.guid),
    ["PhotoLoose2222", "PhotoChunk111"],
  );
  assert.equal(listed.items[0]?.width, 320);
  assert.equal(listed.items[1]?.mime, "image/jpeg");
  assert.equal(listed.complete, true);
});

test("an empty loose node does not end the album, and a later page must keep the album id", async () => {
  const first = googleAlbum(
    [googleItem("PhotoKeep1111", PHOTO_URL, 640, 480, null, "image/jpeg")],
    GOOGLE_NEXT,
  );
  const html =
    `<!doctype html><script>AF_initDataCallback({key: 'ds:0', hash: '1', data:${JSON.stringify([first, ["not-the-album", [], null]])}, sideChannel: {}});</script>` +
    `<script>"SNlM0e":"${GOOGLE_AT}"</script>`;
  const other = [
    "OTHERALBUM999",
    [["PhotoDecoy9999", ["https://lh3.googleusercontent.com/pw/decoy-one", 10, 10], null, "image/jpeg"]],
    null,
  ];
  const { bundle } = deps(async (input) => {
    if (String(input).includes("batchexecute")) return new Response(googleBatch(other), { status: 200 });
    return new Response(html, { status: 200 });
  });
  const source = googlePhotos.create({ link: SHARE }, bundle);
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /format changed/);

  const onlyEmpty = deps(async () => new Response(googlePage(["abcd", [], null]), { status: 200 }));
  const blank = googlePhotos.create({ link: SHARE }, onlyEmpty.bundle);
  const emptyError = await blank.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(emptyError instanceof Error);
  assert.match(emptyError.message, /format changed/);
});

test("a transport error cannot carry the share key", async () => {
  const { bundle, log } = deps(async (input) => {
    throw new Error(`connect failed ${String(input)}`);
  });
  const source = googlePhotos.create({ link: SHARE }, bundle);
  const error = await source.list({ signal: new AbortController().signal }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /request failed/);
  assertClean(`${error.message}\n${log.text()}`, [GOOGLE_KEY, SHARE]);
});
