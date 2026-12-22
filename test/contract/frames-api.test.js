/**
 * Contract of the photo frame client API (PIXD-136; PAIMOS knowledge
 * `guideline photo-frame-client-api`): pairing, sync, pictures, commands,
 * state and the page's frame routes, through the real HTTP server on
 * loopback. Album and renderer are fakes; the clock is manual, so command
 * expiry and the long poll run without waiting.
 *
 * Owner: frames worker.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HttpServer } from "../../src/api/http-server.js";
import { manualClock, systemClock } from "../../src/core/clock.js";
import { DERIVE_AT_ONCE, DERIVE_WAITING } from "../../src/frames/openpaper-admin.js";
import { RenderPool } from "../../src/frames/render-pool.js";
import { registerFrameRoutes } from "../../src/frames/routes.js";
import { FrameClients } from "../../src/frames/clients.js";
import { FramesService } from "../../src/frames/service.js";
import { decodeSent } from "../../src/frames/sent-photos.js";
import { PRESETS_REV, preset } from "../../src/frames/looks.js";
import { fingerprint } from "../../src/frames/smart-crop.js";
import { looksView } from "../../src/frames/openpaper-admin.js";
import { CLIENT_TYPES, defaultsOf } from "../../src/frames/schema.js";
import { requireNetGuard, waitFor } from "../helpers/harness.js";
import { wholePhoto } from "../helpers/openpaper-frame.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const webRoot = resolve(fileURLToPath(new URL("../../web", import.meta.url)));
const TOKEN_A = "inkplate-token-0123456789abcdef";
const TOKEN_B = "ipad-token-0123456789abcdefghij";

/**
 * Three photos, guids in iCloud form (with dashes), and `extra` more taken
 * one day apart from 2010-01-01 on.
 * @param {number} [extra]
 */
function fakeAlbum(extra = 0) {
  const more = Array.from({ length: extra }, (_, i) => ({
    guid: `${String(i).padStart(8, "0")}-DDDD-4000-8000-000000000000`,
    taken: new Date(Date.UTC(2010, 0, 1 + i)).toISOString().slice(0, 10),
  }));
  const photos = [
    { guid: "11111111-AAAA-4000-8000-000000000001", taken: "2023-07-01" },
    { guid: "22222222-BBBB-4000-8000-000000000002", taken: "2021-02-14" },
    { guid: "33333333-CCCC-4000-8000-000000000003", taken: "2024-05-17" },
    ...more,
  ].map((p) => ({ ...p, width: 4032, height: 3024, file: `/nowhere/${p.guid}.jpg`, bytes: 1 }));
  // An album with photos has its link set, as pixdcon's has (an album without a link is empty); a test removes it with setSource(null).
  /** @type {string|null} */
  let source = "https://www.icloud.com/sharedalbum/#fake";
  return {
    /** take a photo out of the album (a test's deletion) @param {string} guid */
    remove(guid) {
      photos.splice(photos.findIndex((p) => p.guid === guid), 1);
    },
    photos: () => photos,
    photo: (/** @type {string} */ guid) => photos.find((p) => p.guid === guid),
    setSource: (/** @type {string|null} */ url) => {
      if (url !== null && !url.includes("#")) throw new Error("invalid album link");
      source = url;
    },
    hasSource: () => source !== null,
    syncNow: async () => ({ ok: true, photos: photos.length, added: 0, removed: 0 }),
    start() {},
    stop() {},
    status: () => ({ set: source !== null, photos: photos.length, lastSyncAt: null, lastOkAt: null, lastError: null, syncing: false, url: source }),
  };
}

function fakeRender() {
  /** @type {Array<Record<string, unknown>>} */
  const calls = [];
  return {
    calls,
    renderEink: async (/** @type {unknown} */ file, /** @type {Record<string, unknown>} */ options) => {
      calls.push({ file, ...options });
      return Buffer.from(`PNG ${JSON.stringify({ file, ...options })}`);
    },
    renderWedge: async (/** @type {Record<string, unknown>} */ options) => Buffer.from(`WEDGE ${options.gamma}`),
    sentPhoto: decodeSent,
    focus: async (/** @type {string} */ _file, /** @type {number} */ width, /** @type {number} */ height) => ({ box: { x: 0.4, y: 0.3, w: 0.2, h: 0.2 }, faces: 1, decisions: wholePhoto(width, height) }),
    thumbnail: async (/** @type {unknown} */ file) => Buffer.from(`JPEG ${file}`),
  };
}

/** @param {import('node:test').TestContext} t @param {{photos?: number, logger?: any}} [options] extra album photos; a logger to read */
async function stack(t, options = {}) {
  requireNetGuard();
  const dir = await mkdtemp(join(tmpdir(), "pixd136-frames-"));
  const clock = manualClock(Date.parse("2026-12-02T10:00:00Z"));
  const render = fakeRender();
  const album = fakeAlbum(options.photos);
  const frames = new FramesService({
    dir,
    clock,
    logger: options.logger ?? quiet,
    album,
    render,
    zone: "Europe/Vienna",
  });
  await frames.start();
  const server = new HttpServer({ port: 0, host: "127.0.0.1", webRoot, logger: quiet, position: () => "e-0" });
  registerFrameRoutes(server, frames);
  const { port } = await server.start();
  t.after(async () => {
    await frames.stop();
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  /**
   * @param {string} method @param {string} path
   * @param {{token?: string, body?: unknown, headers?: Record<string, string>}} [options]
   */
  const call = async (method, path, options = {}) => {
    /** @type {Record<string, string>} */
    const headers = { ...options.headers };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (method !== "GET") headers["Content-Type"] = "application/json";
    const response = await fetch(base + path, {
      method,
      headers,
      body: method === "GET" ? undefined : JSON.stringify(options.body ?? {}),
    });
    const type = response.headers.get("content-type") ?? "";
    const body = type.includes("json") ? await response.json() : Buffer.from(await response.arrayBuffer());
    return { status: response.status, body: /** @type {any} */ (body), headers: response.headers };
  };
  /** @param {string} name @param {"inkplate"|"ipad"} type @param {string} token */
  const pair = async (name, type, token) => {
    const asked = await call("POST", `/api/v2/clients/${name}/pair`, { token, body: { type, code: "482913", release: "1.0" } });
    assert.equal(asked.status, 202);
    const accepted = await call("POST", `/api/v2/frames/pairing/${name}/accept`, { body: { code: "482913" } });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  };
  return { dir, clock, frames, render, call, pair, base, album };
}

test("frames: a picture asked for with the way a frame hangs (PIXD-201) is one made for that way, or none, however the frame turns meanwhile", async (t) => {
  const { call, frames, pair, render } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const ask = async (/** @type {string} */ name, /** @type {string} */ query) => {
    const answer = await call("GET", `/api/v2/frames/clients/${name}/preview.png${query}`);
    return answer.status === 200 ? Number(/"orientation":(\d+)/.exec(String(answer.body))?.[1]) : [answer.status, answer.body.code];
  };
  const turn = (/** @type {string} */ name, /** @type {number} */ orientation) => frames.clients.update(name, { settings: { orientation } });
  const refused = [409, "turned"];
  assert.deepEqual([await ask("inkplate6", ""), await ask("inkplate6", "?h=0"), await ask("inkplate6", "?h=90"), await ask("inkplate6", "?h=x")], [0, 0, refused, refused]);
  turn("inkplate6", 90);
  assert.deepEqual([await ask("inkplate6", "?h=0"), await ask("inkplate6", "?h=90"), await ask("inkplate6", "")], [refused, 90, 90]);
  // It turns while its picture is drawn: the picture is still for the way asked for.
  const draw = render.renderEink;
  let drawn = 0;
  render.renderEink = async (file, options) => {
    drawn += 1;
    turn("inkplate6", 180);
    return draw(file, options);
  };
  turn("inkplate6", 270);
  assert.equal(await ask("inkplate6", "?h=270"), 270);
  assert.equal(drawn, 1, "the picture was drawn, and the frame turned meanwhile");
  render.renderEink = draw;

  // OpenPaper reads its photos' shapes first. It turns during that wait and back while the picture is drawn: what
  // counts is the way in the render's own settings, not the one before or after.
  assert.equal((await call("POST", "/api/v2/frames/openpaper", { body: { name: "paper" } })).status, 201);
  const paper = /** @type {any} */ (frames.openpaper);
  let made = 0;
  paper.refreshAspects = async () => void turn("paper", 90);
  paper.rendered = async (/** @type {string} */ name, /** @type {string} */ guid) => {
    made += 1;
    const { orientation } = paper.options(name, guid);
    turn("paper", 0);
    return Buffer.from(JSON.stringify({ orientation }));
  };
  /** @type {any} */ (render).spectraPreview = async (/** @type {Buffer} */ bmp) => bmp;
  turn("paper", 0);
  assert.deepEqual(await ask("paper", "?h=0"), refused);
  assert.equal(made, 0, "refused before anything is drawn");
  turn("paper", 0);
  assert.equal(await ask("paper", "?h=90"), 90);
});

test("frames: a small photo asked for with its crop's version (PIXD-201) is that version, or none", async (t) => {
  const { call, render, album } = await stack(t);
  const photo = album.photos()[0];
  const at = `/api/v2/frames/photos/${photo.guid}.jpg`;
  const ask = async (/** @type {string} */ source) => {
    const answer = await call("GET", `${at}?source=${source}`);
    return answer.status === 200 ? 200 : [answer.status, answer.body.code];
  };
  const refused = [409, "photo_changed"];
  const first = fingerprint(photo);
  assert.deepEqual([await ask(first), await ask("other"), (await call("GET", at)).status], [200, refused, 200]);
  // Replaced under the same guid, before it is asked for and while it is read.
  photo.bytes = 2;
  assert.deepEqual([await ask(first), await ask(fingerprint(photo))], [refused, 200]);
  const read = render.thumbnail;
  render.thumbnail = async (file) => {
    photo.bytes = 3;
    return read(file);
  };
  assert.deepEqual(await ask(fingerprint(photo)), refused);
});

test("frames: test-mode route summary qualifies the first normal wake by a fetch in test mode", () => {
  const server = new HttpServer({ port: 0, webRoot, logger: quiet });
  registerFrameRoutes(server, /** @type {any} */ ({ clients: {} }));
  const route = server.routes().find(({ method, path }) => method === "POST" && path === "/api/v2/frames/clients/:name/test-mode");
  assert.match(route?.meta.summary ?? "", /First normal wake holds its picture only if the frame fetched in test mode; otherwise its existing schedule stays due\./);
});

test("frames: OpenPaper test-mode action and view have strict shapes; other types reject it", async (t) => {
  const { call, clock, frames, pair } = await stack(t);
  const created = await call("POST", "/api/v2/frames/openpaper", { body: { name: "paper" } });
  assert.equal(created.status, 201);
  const view = () => frames.clients.view("paper");
  assert.deepEqual([view().testMode, view().nextFetchAt, view().pictureActions], [null, null, []]);
  const now = clock.now();
  const enabled = await call("POST", "/api/v2/frames/clients/paper/test-mode", { body: { enabled: true } });
  assert.equal(enabled.status, 200);
  assert.deepEqual(enabled.body.testMode, { startedAt: now, until: now + 15 * 60_000 });
  assert.equal(enabled.body.nextFetchAt, null);
  assert.deepEqual(enabled.body.pictureActions, []);
  assert.equal(enabled.body.settingsRev, 1, "mode switches do not alter render revisions or ETags");
  assert.equal("tokenSha256" in enabled.body, false);
  for (const body of [{}, { enabled: "true" }, { enabled: 1 }, { enabled: null }]) {
    const invalid = await call("POST", "/api/v2/frames/clients/paper/test-mode", { body });
    assert.deepEqual([invalid.status, invalid.body.code], [400, "invalid_request"]);
    assert.deepEqual(view().testMode, enabled.body.testMode);
  }
  await clock.advance(60_000);
  const changedAt = clock.now();
  await call("PATCH", "/api/v2/frames/clients/paper", { body: { settings: { dither: "sierra-2" } } });
  const paper = (await call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "paper");
  assert.deepEqual(paper.testMode, { startedAt: now, until: changedAt + 15 * 60_000 });
  // (A new frame's method is Feedback on the ink mixtures, PIXD-193: a classic method brings the calibrated inks.)
  assert.deepEqual(paper.pictureActions, [{ id: 1, kind: "Settings: dither, prepare", at: changedAt, sentAt: null, deliveredAt: null, status: "pending" }]);
  const normal = await call("POST", "/api/v2/frames/clients/paper/test-mode", { body: { enabled: false } });
  assert.equal(normal.status, 200);
  assert.equal(normal.body.testMode, null);
  for (const [name, type, token] of [["ink", "inkplate", TOKEN_A], ["pad", "ipad", TOKEN_B]]) {
    await pair(name, /** @type {"inkplate"|"ipad"} */ (type), token);
    const refused = await call("POST", `/api/v2/frames/clients/${name}/test-mode`, { body: { enabled: true } });
    assert.deepEqual([refused.status, refused.body.code], [409, "wrong_type"]);
    assert.match(refused.body.error, /OpenPaper/);
    const other = frames.clients.view(name);
    for (const key of ["testMode", "nextFetchAt", "pictureActions"]) assert.equal(key in other, false);
  }
});

test("frames: pairing needs the frame's token, waits for the code in the page, and never stores the token", async (t) => {
  const { call } = await stack(t);
  const noToken = await call("POST", "/api/v2/clients/inkplate6/pair", { body: { type: "inkplate", code: "482913" } });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.body.code, "unauthorized");
  const badCode = await call("POST", "/api/v2/clients/inkplate6/pair", { token: TOKEN_A, body: { type: "inkplate", code: "12ab56" } });
  assert.equal(badCode.status, 400);
  const asked = await call("POST", "/api/v2/clients/inkplate6/pair", { token: TOKEN_A, body: { type: "inkplate", code: "482913", release: "2612" } });
  assert.deepEqual([asked.status, asked.body], [202, { status: "pending" }]);
  const early = await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A });
  assert.deepEqual([early.status, early.body.code], [401, "pairing_pending"]);
  const listed = await call("GET", "/api/v2/frames");
  assert.deepEqual(listed.body.pairing.map((/** @type {any} */ p) => [p.name, p.type, p.code]), [["inkplate6", "inkplate", "482913"]]);
  assert.equal(JSON.stringify(listed.body).includes(TOKEN_A), false);
  const wrong = await call("POST", "/api/v2/frames/pairing/inkplate6/accept", { body: { code: "000000" } });
  assert.deepEqual([wrong.status, wrong.body.code], [404, "unknown_pairing"]);
  const accepted = await call("POST", "/api/v2/frames/pairing/inkplate6/accept", { body: { code: "482913" } });
  assert.equal(accepted.status, 200);
  const again = await call("POST", "/api/v2/clients/inkplate6/pair", { token: TOKEN_A, body: { type: "inkplate", code: "482913" } });
  assert.deepEqual([again.status, again.body], [200, { status: "paired" }]);
  const other = await call("GET", "/api/v2/clients/inkplate6/sync", { token: "another-token-0123456789abcdef" });
  assert.deepEqual([other.status, other.body.code], [401, "unauthorized"]);
  const unknown = await call("GET", "/api/v2/clients/nobody/sync", { token: TOKEN_A });
  assert.deepEqual([unknown.status, unknown.body.code], [401, "unauthorized"]);
  await call("DELETE", "/api/v2/frames/clients/inkplate6");
  const removed = await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A });
  assert.deepEqual([removed.status, removed.body.code], [401, "unauthorized"]);
});

test("PIXD-158: accepting and rejecting a pairing, changing a frame and removing it answer only once clients.json holds the change; a failed write answers with a warning (the change is in effect) and the next save writes it", async (t) => {
  const { call, dir, clock } = await stack(t);
  const file = join(dir, "clients.json");
  const onDisk = async () => JSON.parse(await readFile(file, "utf8"));
  /** The debounced save writes in the background: wait for it. @param {(disk: any) => boolean} check */
  const written = async (check) => {
    for (let tries = 0; tries < 200; tries++) {
      if (check(await onDisk().catch(() => null) ?? {})) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("the debounced save did not write");
  };
  // The clock stands still: the debounced save cannot have run. What is on
  // disk after an answer was written for that answer.
  await call("POST", "/api/v2/clients/inkplate6/pair", { token: TOKEN_A, body: { type: "inkplate", code: "482913" } });
  const accepted = await call("POST", "/api/v2/frames/pairing/inkplate6/accept", { body: { code: "482913" } });
  assert.equal(accepted.status, 200);
  assert.ok((await onDisk()).clients.inkplate6, "the paired frame is on disk");
  const patched = await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { room: "Küche" } });
  assert.equal(patched.status, 200);
  assert.equal((await onDisk()).clients.inkplate6.room, "Küche");
  await call("POST", "/api/v2/clients/ipad-wz/pair", { token: TOKEN_B, body: { type: "ipad", code: "482913" } });
  await clock.advance(1000); // the pairing request is written
  await written((disk) => disk.pairing?.length === 1);
  const rejected = await call("POST", "/api/v2/frames/pairing/ipad-wz/reject");
  assert.equal(rejected.status, 200);
  assert.equal((await onDisk()).pairing.length, 0, "the rejection is on disk");
  // A write that fails: the temp file's path is taken by a directory.
  const { mkdir, rmdir } = await import("node:fs/promises");
  const blocked = `${file}.tmp-${process.pid}`;
  await mkdir(blocked);
  const failed = await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { room: "Bad" } });
  // The change is in effect (gate r1): the answer says so, and that it is not on disk yet.
  assert.equal(failed.status, 200);
  assert.equal(failed.body.room, "Bad");
  assert.match(failed.body.warning, /could not write it to disk yet/);
  assert.equal((await onDisk()).clients.inkplate6.room, "Küche");
  await rmdir(blocked);
  await clock.advance(1000); // the debounced save writes it after all
  await written((disk) => disk.clients?.inkplate6?.room === "Bad");
  const removed = await call("DELETE", "/api/v2/frames/clients/inkplate6");
  assert.equal(removed.status, 200);
  assert.equal((await onDisk()).clients.inkplate6, undefined, "the removed frame's token is off disk");
});

test("PIXD-158 (gate r1): an admin change answers with its own view, taken before its write; a change or removal that comes in while it writes is its own request's", async (t) => {
  const { call, pair, frames } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const clients = frames.clients;
  const save = clients.save.bind(clients);
  /** @type {Array<(value: unknown) => void>} */
  const waiting = [];
  // Each write waits until the test lets it go (until the test ends: stop() writes too).
  clients.save = () => new Promise((resolve) => waiting.push(resolve)).then(save);
  t.after(() => {
    clients.save = save;
  });
  const first = call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { room: "A", settings: { gamma: 0.7 } } });
  while (waiting.length < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const second = call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { room: "B", settings: { gamma: 0.8 } } });
  while (waiting.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  const removal = call("DELETE", "/api/v2/frames/clients/inkplate6");
  while (waiting.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  clients.save = save;
  for (const go of waiting) go(undefined);
  const [a, b, removed] = await Promise.all([first, second, removal]);
  assert.deepEqual([a.status, a.body.room, a.body.settings.gamma], [200, "A", 0.7], "the first answer is the first change, not the second (gate r2: also its settings)");
  assert.deepEqual([b.status, b.body.room, b.body.settings.gamma], [200, "B", 0.8]);
  assert.equal(removed.status, 200, "a removal while a change writes does not turn that change into a 404");
});

test("frames: at most five pairing requests are open; they expire after 15 minutes", async (t) => {
  const { call, clock } = await stack(t);
  for (let i = 0; i < 5; i++) {
    const asked = await call("POST", `/api/v2/clients/frame-${i}/pair`, { token: `${TOKEN_A}${i}`, body: { type: "ipad", code: "111111" } });
    assert.equal(asked.status, 202);
  }
  const sixth = await call("POST", "/api/v2/clients/frame-5/pair", { token: `${TOKEN_A}5`, body: { type: "ipad", code: "111111" } });
  assert.deepEqual([sixth.status, sixth.body.code], [409, "pairing_closed"]);
  await clock.advance(15 * 60_000 + 1);
  const later = await call("POST", "/api/v2/clients/frame-5/pair", { token: `${TOKEN_A}5`, body: { type: "ipad", code: "111111" } });
  assert.equal(later.status, 202);
  assert.equal((await call("GET", "/api/v2/frames")).body.pairing.length, 1);
});

test("frames: an inkplate sync answers api 1, POSIX and IANA zone, its settings, the next sync_at and a playlist of rendered pictures", async (t) => {
  const { call, pair, render } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const sync = await call("GET", "/api/v2/clients/inkplate6/sync?battery=3.91&pct=78&fw=2612", { token: TOKEN_A });
  assert.equal(sync.status, 200);
  const s = sync.body;
  assert.equal(s.api, 1);
  assert.equal(s.tz, "CET-1CEST,M3.5.0,M10.5.0/3");
  assert.equal(s.tz_name, "Europe/Vienna");
  assert.equal(s.now, Date.parse("2026-12-02T10:00:00Z") / 1000);
  assert.deepEqual(s.settings, {
    interval_min: 60, night: { start: "23:00", end: "07:00" }, sync_at: "03:30", battery_mah: 1200,
    order: "date", fit: "fill", orientation: 0, date: "month", gamma: 0.65, overlay_style: "soft", number: "off",
    menu_previews: true, mark_battery: true, mark_charging: true,
  });
  assert.equal(s.settings_rev, 1);
  // 03:30 Vienna on 3 December = 02:30 UTC.
  assert.equal(s.next_sync_at, Date.parse("2026-12-03T02:30:00Z") / 1000);
  assert.equal(s.next_sync_in, s.next_sync_at - s.now);
  // Oldest first, all three photos (fewer photos than the day needs), no repeats.
  assert.deepEqual(s.images.map((/** @type {any} */ i) => i.taken), ["2021-02-14", "2023-07-01", "2024-05-17"]);
  for (const image of s.images) {
    assert.match(image.id, /^[A-Za-z0-9_-]{1,40}$/);
    assert.match(image.id, /^[0-9A-F]{32}-[0-9a-f]{6}$/i);
    assert.equal(image.url, `/api/v2/clients/inkplate6/images/${image.id}.png`);
  }
  const png = await call("GET", s.images[0].url, { token: TOKEN_A });
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  const options = JSON.parse(png.body.toString().slice(4));
  assert.deepEqual(
    [options.width, options.height, options.fit, options.orientation, options.gamma, options.date, options.taken, options.overlay, options.number],
    [800, 600, "fill", 0, 0.65, "month", "2021-02-14", "soft", ""],
  );
  assert.deepEqual(options.focus, { x: 0.4, y: 0.3, w: 0.2, h: 0.2 });
  const etag = png.headers.get("etag");
  assert.ok(etag);
  const again = await call("GET", s.images[0].url, { token: TOKEN_A, headers: { "If-None-Match": etag } });
  assert.equal(again.status, 304);
  assert.ok(render.calls.length >= 1);
  const noToken = await call("GET", s.images[0].url);
  assert.equal(noToken.status, 401);
  const wedge = await call("GET", "/api/v2/clients/inkplate6/images/wedge.png", { token: TOKEN_A });
  assert.deepEqual([wedge.status, wedge.body.toString()], [200, "WEDGE 0.65"]);
  const listed = (await call("GET", "/api/v2/frames")).body.clients[0];
  assert.deepEqual([listed.state.battery.v, listed.state.battery.pct, listed.state.release], [3.91, 78, "2612"]);
});

test("frames: an inkplate gets the whole album as one round (contract 2.0.2), at most 400, after the photo it shows", async (t) => {
  const small = await stack(t, { photos: 27 });
  await small.pair("inkplate6", "inkplate", TOKEN_A);
  const first = (await small.call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  assert.equal(first.images.length, 30, "every photo once");
  assert.equal(new Set(first.images.map((/** @type {any} */ i) => i.id)).size, 30);
  const shown = first.images[9].id;
  const next = (await small.call("GET", `/api/v2/clients/inkplate6/sync?photo=${shown}`, { token: TOKEN_A })).body;
  assert.equal(next.images.length, 30);
  assert.equal(next.images[0].id, first.images[10].id, "the round starts after the photo shown");
  assert.equal(next.images.at(-1).id, shown, "and ends with it");

  const big = await stack(t, { photos: 447 });
  await big.pair("inkplate6", "inkplate", TOKEN_A);
  const capped = (await big.call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  assert.equal(capped.images.length, 400, "at most 400 per sync");
});

test("frames: the overview shows album progress, the newest photos, and face and render progress per inkplate", async (t) => {
  const { call, pair, frames } = await stack(t, { photos: 30 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  await call("GET", s.images[0].url, { token: TOKEN_A });
  const body = (await call("GET", "/api/v2/frames")).body;
  assert.equal(body.album.recent.length, 24);
  assert.deepEqual(body.album.recent[0], { guid: "33333333-CCCC-4000-8000-000000000003", taken: "2024-05-17" });
  const takens = body.album.recent.map((/** @type {any} */ p) => p.taken);
  assert.deepEqual(takens, [...takens].sort().reverse(), "newest first");
  assert.equal(body.render.faces.total, 33);
  assert.ok(body.render.faces.checked >= 1 && body.render.faces.withFaces === body.render.faces.checked);
  assert.deepEqual(Object.keys(body.render.frames), ["inkplate6"], "only frames that get pictures");
  const ink = body.render.frames.inkplate6;
  assert.equal(ink.total, 33);
  assert.ok(ink.ready >= 1 && ink.ready <= 33);
  assert.equal(typeof ink.queued, "number");
  await frames.stop();
});

test("frames: the page's picture is the photo the inkplate reported, stepped on by its schedule until it syncs again", async (t) => {
  const { call, pair, clock } = await stack(t, { photos: 5 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const first = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  const shown = first.images[2];
  const s = (await call("GET", `/api/v2/clients/inkplate6/sync?photo=${shown.id}`, { token: TOKEN_A })).body;
  /** @returns {Promise<any>} */
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.showing;
  /** @returns {Promise<string>} the taken date of the photo the preview drew */
  const previewTaken = async () =>
    JSON.parse((await call("GET", "/api/v2/frames/clients/inkplate6/preview.png")).body.toString().slice(4)).taken;
  let now = await showing();
  assert.deepEqual([now.id, now.estimated], [shown.id, true], "right after the sync: what it reported, not confirmed until its state report");
  assert.equal(now.confirmedAt, null, "no state report yet: nothing confirmed");
  assert.equal(now.nextChangeAt, Date.parse("2026-12-02T11:00:00Z"), "interval_min 60");
  assert.equal(await previewTaken(), shown.taken);
  await clock.advance(61 * 60_000);
  now = await showing();
  assert.deepEqual([now.id, now.estimated], [s.images[0].id, true], "one interval later: the next of its playlist");
  assert.equal(await previewTaken(), s.images[0].taken);
  // Changes at 12:00 … 22:00 Vienna; 23:00 falls into the night (23:00–07:00)
  // and moves to its end, 07:00 Vienna = 06:00 UTC.
  await clock.advance(12 * 60 * 60_000);
  const night = await showing();
  assert.equal(night.nextChangeAt, Date.parse("2026-12-03T06:00:00Z"), "a change due in the night waits for its end");
  await clock.advance(5 * 60 * 60_000);
  assert.equal((await showing()).id, night.id, "no step in the night");
  // Now 05:01 Vienna; at 08:01, 07:00 and 08:00 were two more steps (the rule goes on from the night's end).
  await clock.advance(3 * 60 * 60_000);
  const order = s.images.map((/** @type {any} */ i) => i.id);
  assert.equal((await showing()).id, order[(order.indexOf(night.id) + 2) % order.length]);
});

test("frames: the estimate steps by the schedule the frame got, not by settings changed since; deleted photos keep their place", async (t) => {
  const { call, pair, clock, album } = await stack(t, { photos: 5 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[0].id, shown_at: Date.parse("2026-12-02T10:00:00Z") / 1000 } });
  // The page halves the interval while the frame sleeps: the frame still steps hourly until it syncs.
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { interval_min: 30 } } });
  /** @returns {Promise<any>} */
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.showing;
  assert.equal((await showing()).nextChangeAt, Date.parse("2026-12-02T11:00:00Z"));
  // The photo after the shown one leaves the album: the frame keeps it on its card, so two
  // steps later it shows the third of its list, not the fourth.
  album.remove(album.photos().find((p) => s.images[1].id.startsWith(p.guid.replace(/-/g, "")))?.guid ?? "");
  await clock.advance(2 * 60 * 60_000 + 60_000);
  const after = await showing();
  assert.equal(after.id.split("-")[0], s.images[2].id.split("-")[0]);
});

test("frames: number x/y draws each photo's place in the album by date; a grown or shrunk album makes new pictures", async (t) => {
  const { call, pair, album } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { number: "x/y" } } });
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  /** @param {any} image */
  const drawn = async (image) => JSON.parse((await call("GET", image.url, { token: TOKEN_A })).body.toString().slice(4));
  assert.deepEqual(
    await Promise.all(s.images.map(async (/** @type {any} */ i) => (await drawn(i)).number)),
    ["1/3", "2/3", "3/3"],
    "oldest first: 2021, 2023, 2024",
  );
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { number: "x" } } });
  const x = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  assert.equal((await drawn(x.images.find((/** @type {any} */ i) => i.taken === "2024-05-17"))).number, "#3");
  album.remove("22222222-BBBB-4000-8000-000000000002");
  const stale = await call("GET", x.images.find((/** @type {any} */ i) => i.taken === "2024-05-17").url, { token: TOKEN_A });
  assert.equal(stale.status, 404, "the 2024 photo is #2 now: its old picture is gone");
  const fresh = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  assert.equal((await drawn(fresh.images.find((/** @type {any} */ i) => i.taken === "2024-05-17"))).number, "#2");
});

test("frames: when the reported photo leaves the album, the estimate still steps from its place in the frame's list", async (t) => {
  const { call, pair, clock, album } = await stack(t, { photos: 5 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[2].id, shown_at: Date.parse("2026-12-02T10:00:00Z") / 1000 } });
  album.remove(album.photos().find((p) => s.images[2].id.startsWith(p.guid.replace(/-/g, "")))?.guid ?? "");
  await clock.advance(61 * 60_000);
  /** @returns {Promise<any>} */
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.showing;
  const now = await showing();
  assert.deepEqual([now.id.split("-")[0], now.estimated], [s.images[3].id.split("-")[0], true], "one step after the removed photo");
});

test("frames: without a report the estimate starts at the list's first picture; a full round back, or 14 silent days, is never 'on the frame now'", async (t) => {
  const { call, pair, clock } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  /** @returns {Promise<any>} */
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.showing;
  let now = await showing();
  assert.deepEqual([now.id, now.estimated], [s.images[0].id, true], "no report: the first of the list, worked out");
  await clock.advance(61 * 60_000);
  assert.equal((await showing()).id, s.images[1].id, "one step on: the second, not the first again");
  // A report, then the whole round of 3 back to the same photo: still worked out.
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[1].id, shown_at: Math.floor(clock.now() / 1000) } });
  assert.equal((await showing()).estimated, false, "right after the report: on the frame now");
  await clock.advance(3 * 60 * 60_000 + 60_000);
  now = await showing();
  assert.deepEqual([now.id, now.estimated], [s.images[1].id, true], "round the list back to it: worked out");
  // Silent for more than 14 days: unknown, no next change.
  await clock.advance(15 * 24 * 60 * 60_000);
  now = await showing();
  assert.deepEqual([now.estimated, now.nextChangeAt], [true, null]);
});

test("frames: a state report between syncs (photos stepped in the frame's menu) is 'on the frame now' and restarts the count from its shown_at", async (t) => {
  const { call, pair, clock } = await stack(t, { photos: 6 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  /** @returns {Promise<any>} */
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.showing;
  const wake = Date.parse("2026-12-02T10:00:00Z");
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[0].id, shown_at: wake / 1000 } });
  // 25 minutes later somebody steps three photos on in the menu; the frame
  // reports once when the menu closes, with no sync before it.
  await clock.advance(25 * 60_000);
  const stepped = Math.floor(clock.now() / 1000) - 4;
  const menu = await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[3].id, shown_at: stepped } });
  assert.equal(menu.status, 200);
  assert.equal("images" in menu.body, false, "a state report gets no pictures");
  let now = await showing();
  assert.deepEqual([now.id, now.estimated], [s.images[3].id, false], "the stepped-to photo, on the frame now");
  assert.equal(now.nextChangeAt, stepped * 1000 + 60 * 60_000, "the next change counts from the menu step, not from the wake-up");
  // One interval after the step (not after the wake-up): the next of the handed list.
  await clock.advance(60 * 60_000 - 5_000);
  assert.equal((await showing()).id, s.images[3].id, "just before: still the stepped-to photo");
  await clock.advance(10_000);
  now = await showing();
  assert.deepEqual([now.id, now.estimated], [s.images[4].id, true], "after: the next one, worked out");
});

test("frames: 'on the frame now' only after a state report newer than the last sync (a style change can move the frame within a wake-up)", async (t) => {
  const { call, pair, clock } = await stack(t, { photos: 5 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  /** @returns {Promise<any>} */
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.showing;
  assert.equal((await showing()).estimated, true, "a sync alone confirms nothing");
  await clock.advance(60_000);
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[0].id, shown_at: Math.floor(clock.now() / 1000) } });
  assert.equal((await showing()).estimated, false, "the state report that ends the wake-up confirms");
  // The next wake-up: a sync with new settings; until its state report the frame may show another picture.
  await clock.advance(5 * 60_000);
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { overlay_style: "tint" } } });
  await call("GET", `/api/v2/clients/inkplate6/sync?photo=${s.images[0].id}`, { token: TOKEN_A });
  assert.equal((await showing()).estimated, true, "between the sync and its state report: worked out");
  await clock.advance(60_000);
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[0].id.replace(/-.*/, "-aaaaaa"), shown_at: Math.floor(clock.now() / 1000) - 360 } });
  assert.equal((await showing()).estimated, false, "confirmed again");
  assert.equal((await showing()).confirmedAt, clock.now(), "confirmed at the state report");
  // A state report and then a sync in the same millisecond: the sync comes later, nothing confirmed.
  await call("GET", `/api/v2/clients/inkplate6/sync?photo=${s.images[0].id}`, { token: TOKEN_A });
  assert.equal((await showing()).estimated, true, "order counts, not the clock");
});

test("frames: a change of render settings renders the frame's list at once, before its next sync", async (t) => {
  const { call, pair, render, frames } = await stack(t, { photos: 5 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A });
  for (let i = 0; i < 400 && frames.warmPending() > 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const before = render.calls.length;
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { overlay_style: "tint" } } });
  /** Distinct pictures rendered in the new style (a render the sync's pass started may finish late, so calls are not counted). */
  const tintedFiles = () => new Set(render.calls.slice(before).filter((c) => c.overlay === "tint").map((c) => c.file)).size;
  for (let i = 0; i < 400 && tintedFiles() < 8; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(tintedFiles(), 8, "all 8 pictures of its list, without a sync");
  // A change that is no render setting renders nothing.
  const after = render.calls.length;
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { battery_mah: 1500 } } });
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(render.calls.length, after, "the pictures are there already: only read");
});

test("frames: a settings change while another frame's picture renders keeps its new queue (warm loop reads queues afresh)", async (t) => {
  const { call, pair, render, frames } = await stack(t, { photos: 1 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await pair("inkplate7", "inkplate", TOKEN_B);
  await call("GET", "/api/v2/clients/inkplate7/sync", { token: TOKEN_B });
  for (let i = 0; i < 400 && frames.warmPending() > 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  // Hold every render; inkplate6's sync starts a pass and its first picture waits.
  const original = render.renderEink;
  /** @type {Array<() => void>} */
  const held = [];
  render.renderEink = async (file, options) => {
    await new Promise((resolve) => held.push(() => resolve(undefined)));
    return original(file, options);
  };
  /** @param {number} n */
  const heldReaches = async (n) => {
    for (let i = 0; i < 400 && held.length < n; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(held.length, n);
  };
  // Pass 1 holds inkplate6's first picture; meanwhile inkplate7 gets a 1-entry queue.
  await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A });
  await heldReaches(1);
  frames.warmQueue.set("inkplate7", ["stale-entry"]);
  /** @type {() => void} */ (held.shift())();
  // Pass 2's snapshot holds both frames; inkplate6's next picture renders first, and
  // while it does, inkplate7's settings change and replace its queue.
  await heldReaches(1);
  await call("PATCH", "/api/v2/frames/clients/inkplate7", { body: { settings: { overlay_style: "tint" } } });
  render.renderEink = original;
  while (held.length) /** @type {() => void} */ (held.shift())();
  for (let i = 0; i < 400 && frames.warmPending() > 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const tinted = render.calls.filter((c) => c.overlay === "tint");
  assert.equal(tinted.length, 4, "all 4 of inkplate7's pictures in the new style");
});

test("frames 2.1.0: with caps=captions the frame gets plain pictures plus caption, index and total; a style, date or number change keeps the ids", async (t) => {
  const { call, pair } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { date: "day", number: "x/y" } } });
  const sync = (/** @type {string} */ query) => call("GET", `/api/v2/clients/inkplate6/sync${query}`, { token: TOKEN_A });
  const s = (await sync("?caps=captions")).body;
  assert.equal(s.total, 3);
  assert.deepEqual(
    s.images.map((/** @type {any} */ i) => [i.caption, i.index]),
    [["14. Februar 2021", 1], ["1. Juli 2023", 2], ["17. Mai 2024", 3]],
  );
  /** @param {any} image */
  const drawn = async (image) => JSON.parse((await call("GET", image.url, { token: TOKEN_A })).body.toString().slice(4));
  const plain = await drawn(s.images[0]);
  assert.deepEqual([plain.date, plain.number], ["off", ""], "no date, no number in the picture");
  // Style, date format and number are drawn by the frame: the pictures stay.
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { overlay_style: "tint", date: "month", number: "x" } } });
  const again = (await sync("?caps=captions")).body;
  assert.deepEqual(again.images.map((/** @type {any} */ i) => i.id), s.images.map((/** @type {any} */ i) => i.id));
  assert.equal(again.images[0].caption, "Februar 2021");
  // What changes the picture itself still makes new ones.
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { gamma: 0.7 } } });
  const gamma = (await sync("?caps=captions")).body;
  assert.notEqual(gamma.images[0].id, again.images[0].id);
  // The page's preview shows the picture as the frame does: with date and number.
  const preview = JSON.parse((await call("GET", "/api/v2/frames/clients/inkplate6/preview.png")).body.toString().slice(4));
  assert.equal(preview.date, "month");
  assert.match(preview.number, /^#[1-3]$/);
  assert.equal(preview.overlay, "tint");
  // A sync without the capability: pictures with captions again, no caption fields.
  const old = (await sync("")).body;
  assert.equal(old.total, undefined);
  assert.equal(old.images[0].caption, undefined);
  assert.notEqual(old.images[0].id.split("-")[1], gamma.images[0].id.split("-")[1]);
  assert.equal((await drawn(old.images[0])).date, "month");
});

test("frames 2.1.0: a frame without caps keeps exactly the 2.0 picture ids; the preview key follows what a captions frame draws", async (t) => {
  const { call, pair } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const legacy = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  const { createHash } = await import("node:crypto");
  const settings = legacy.settings;
  const values = ["fit", "orientation", "date", "gamma", "overlay_style", "number"].map((key) => settings[key]);
  const key20 = createHash("sha1").update(JSON.stringify([2, values])).digest("hex").slice(0, 6);
  assert.equal(legacy.images[0].id.split("-")[1], key20, "the 2.0 key, unchanged");
  // A captions frame: the preview key changes with the date format, the picture id does not.
  await call("GET", "/api/v2/clients/inkplate6/sync?caps=captions", { token: TOKEN_A });
  /** @returns {Promise<any>} */
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.showing;
  const before = await showing();
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { date: "day" } } });
  const after = await showing();
  assert.equal(after.id, before.id);
  assert.notEqual(after.previewKey, before.previewKey);
});

test("frames: an iPad reports when its photo went up, when the next comes and how its screen is; a snapshot without next_at means the show stands", async (t) => {
  const { call, pair, clock } = await stack(t);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const now = Math.floor(clock.now() / 1000);
  /** @param {Record<string, unknown>} body */
  const post = (body) => call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body });
  /** @returns {Promise<any>} */
  const state = async () => (await call("GET", "/api/v2/frames")).body.clients[0].state;
  await post({ playing: true, photo: { id: "A3E3DBE9-BD71-4213-9001-9FDFE7B9470E", shown_at: now - 30 }, next_at: now + 90, screen: "dim" });
  let s = await state();
  assert.deepEqual([s.photo.shownAt, s.nextAt, s.screen], [(now - 30) * 1000, (now + 90) * 1000, "dim"]);
  // Only acknowledgements: nothing about the show changes.
  await post({ done: [] });
  s = await state();
  assert.deepEqual([s.nextAt, s.screen], [(now + 90) * 1000, "dim"]);
  // A snapshot without next_at: paused, nothing comes next.
  await post({ playing: false, photo: { id: "A3E3DBE9-BD71-4213-9001-9FDFE7B9470E" }, screen: "on" });
  s = await state();
  assert.deepEqual([s.nextAt, s.screen, s.playing], [undefined, "on", false]);
  // Values that cannot be right are not kept: no number, a time long past or years ahead.
  await post({ playing: true, next_at: "soon", screen: "blinking" });
  s = await state();
  assert.deepEqual([s.nextAt, s.screen], [undefined, undefined]);
  for (const next_at of [Date.parse("2001-09-10T00:00:00Z") / 1000, Date.parse("2200-01-01T00:00:00Z") / 1000, now - 3600, now + 2 * 86_400]) {
    await post({ playing: true, next_at });
    assert.equal((await state()).nextAt, undefined, `next_at ${next_at}`);
  }
  await post({ playing: true, next_at: now + 86_400 });
  assert.equal((await state()).nextAt, (now + 86_400) * 1000, "a day ahead is fine");
});

test("frames: marks hidden at the inkplate (\"Anzeige\"): the state says so, the page's preview has no date and number", async (t) => {
  const { call, pair, base } = await stack(t);
  // What the preview was drawn with is read from its own answer (the fake renderer writes its options into the
  // picture), not from the last render: the sync's warm queue renders ahead meanwhile, and under load one of its
  // renders landed last (PIXD-143).
  const previewDrawn = async () => {
    const drawn = JSON.parse((await (await fetch(`${base}/api/v2/frames/clients/inkplate6/preview.png`)).text()).replace(/^PNG /, ""));
    return [drawn.date, drawn.number];
  };
  await pair("inkplate6", "inkplate", TOKEN_A);
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { date: "day", number: "x/y" } } });
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync?caps=captions", { token: TOKEN_A })).body;
  /** @param {any} body */
  const report = async (body) => {
    await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[0].id, ...body } });
    return (await call("GET", "/api/v2/frames")).body;
  };
  const shown = await report({});
  const before = shown.render.frames.inkplate6.showing.previewKey;
  assert.deepEqual(await previewDrawn(), ["day", "1/3"]);
  const hidden = await report({ marks_hidden: true });
  assert.equal(hidden.clients[0].state.marksHidden, true);
  assert.notEqual(hidden.render.frames.inkplate6.showing.previewKey, before, "the page asks for its preview anew");
  assert.deepEqual(await previewDrawn(), ["off", ""], "the preview as the frame shows it");
  assert.equal((await report({})).clients[0].state.marksHidden, true, "a report without it keeps it");
  assert.equal((await report({ marks_hidden: false })).clients[0].state.marksHidden, false);
});

test("frames: an iPad says what holds its show (held: night | battery); a snapshot without it means nothing does", async (t) => {
  const { call, pair } = await stack(t);
  await pair("ipad-wz", "ipad", TOKEN_B);
  /** @param {any} body */
  const report = async (body) => {
    await call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body });
    return (await call("GET", "/api/v2/frames")).body.clients[0].state;
  };
  assert.equal((await report({ playing: true, screen: "on", held: "battery" })).held, "battery");
  assert.equal((await report({ done: [] })).held, "battery", "a report of done commands only changes nothing");
  assert.equal((await report({ done: [], held: "sleepy" })).held, undefined, "an unknown value in a partial report clears it too");
  assert.equal((await report({ playing: true, screen: "on", held: "battery" })).held, "battery");
  assert.equal((await report({ playing: true, screen: "off", held: "night" })).held, "night");
  assert.equal((await report({ playing: true, screen: "on" })).held, undefined, "a snapshot without it: nothing holds the show");
  assert.equal((await report({ playing: true, screen: "on", held: "sleepy" })).held, undefined, "an unknown value is ignored");
  assert.equal((await report({ playing: true, screen: "on", held: null })).held, undefined);
});

test("frames: iPad settings v2 — choices in the schema's own shapes (int with named presets, range with presets, window, set), and set checks them", async (t) => {
  const { call, pair } = await stack(t);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const choices = {
    interval: { kind: "int", min: 5, max: 86400, presets: [5, 10, 20, 30, 60, 120, 300, 900] },
    night_wake: { kind: "int", min: 1, max: 240, presets: [5, 10, 30, "morning"] },
    night_brightness: { kind: "range", from: 0, to: 0.5, step: 0.01, presets: [0, 0.05, 0.1, 0.2, 0.3] },
    night: { kind: "window", nullable: true, step_minutes: 15, presets: [{ start: "21:00", end: "06:00" }, { start: "22:00", end: "07:00" }, { start: "nonsense" }] },
    range: { kind: "enum", values: ["all", "d30", "years"] },
    range_years: { kind: "set", values: [2014, 2019, 2021, 2026] },
    motion_time: { kind: "int", min: 1, max: 120, presets: [3, 5, 10, "half", "full"] },
    effect: ["none", "fade", "slide"],
    brightness: { from: 0, to: 1 },
    odd: { kind: "sparkle" },
  };
  const settings = { interval: 90, night_wake: "morning", night_brightness: 0.12, night: { start: "21:30", end: "06:45" }, range: "years", range_years: [2019, 2021], motion_time: "half", effect: "fade", brightness: 0.7 };
  await call("POST", "/api/v2/clients/ipad-wz/state", {
    token: TOKEN_B,
    body: { playing: true, settings, capabilities: { commands: ["next", "prev", "pause", "resume", "set", "night_now", "sync"], settings: choices } },
  });
  const view = (await call("GET", "/api/v2/frames")).body.clients[0];
  assert.deepEqual(view.schema.night_wake, { kind: "int", min: 1, max: 240, presets: [5, 10, 30, "morning"], default: 5 });
  assert.deepEqual(view.schema.night_brightness, { kind: "range", from: 0, to: 0.5, step: 0.01, presets: [0, 0.05, 0.1, 0.2, 0.3], default: 0.1 });
  assert.deepEqual(view.schema.night, { kind: "window", nullable: true, presets: [{ start: "21:00", end: "06:00" }, { start: "22:00", end: "07:00" }], step_minutes: 15, default: null }, "an invalid preset is left out");
  assert.deepEqual(view.schema.range_years, { kind: "set", values: [2014, 2019, 2021, 2026], default: [] });
  assert.equal("odd" in view.schema, false, "a kind pixdcon does not know is not offered");
  assert.deepEqual(view.settings, settings, "every reported value fits its choice and is mirrored");
  // set: whole numbers in range or a named preset, a window or null, a subset of a set.
  const ok = await call("PATCH", "/api/v2/frames/clients/ipad-wz", {
    body: { settings: { ...settings, interval: 45, night_wake: 10, night: null, range_years: [2026, 2014, 2014], motion_time: "full" } },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.lastSet.args, { interval: 45, night_wake: 10, night: null, range_years: [2026, 2014], motion_time: "full" });
  for (const bad of [{ night_wake: 241 }, { night_wake: "noon" }, { range_years: [2019, 2030] }, { night: { start: "21:00", end: "21:00" } }, { night_brightness: 0.6 }]) {
    const refused = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { ...settings, ...bad } } });
    assert.deepEqual([refused.status, refused.body.code], [400, "invalid_setting"], JSON.stringify(bad));
  }
  // A range with a step: a change from the page lands on its grid. "Chosen years" needs a year.
  const offGrid = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { night_brightness: 0.371 } } });
  assert.deepEqual([offGrid.status, offGrid.body.code], [400, "invalid_setting"]);
  assert.equal((await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { night_brightness: 0.37 } } })).status, 200);
  // A step finer than three decimals keeps its grid point (Codex round 1 on #70).
  await call("POST", "/api/v2/clients/ipad-wz/state", {
    token: TOKEN_B,
    body: { playing: true, settings: { ...settings, brightness: 0.5 }, capabilities: { commands: ["next", "prev", "pause", "resume", "set", "night_now", "sync"], settings: { ...choices, brightness: { kind: "range", from: 0, to: 1, step: 0.0025 } } } },
  });
  const fine = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { brightness: 0.0075 } } });
  assert.deepEqual([fine.status, fine.body.lastSet.args.brightness], [200, 0.0075]);
  // Exponent-form steps and starts keep their precision (Codex round 2 on #70).
  /** @type {Array<[{from: number, step: number}, number]>} */
  const tinyCases = [[{ from: 0, step: 1e-7 }, 3e-7], [{ from: 1.5e-7, step: 1e-7 }, 4.5e-7]];
  for (const [spec, value] of tinyCases) {
    await call("POST", "/api/v2/clients/ipad-wz/state", {
      token: TOKEN_B,
      body: { playing: true, settings: { ...settings, brightness: spec.from }, capabilities: { commands: ["next", "prev", "pause", "resume", "set", "night_now", "sync"], settings: { ...choices, brightness: { kind: "range", from: spec.from, to: 1, step: spec.step } } } },
    });
    const tiny = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { brightness: value } } });
    assert.deepEqual([tiny.status, tiny.body.lastSet?.args?.brightness], [200, value], JSON.stringify(spec));
  }
  const noYears = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { range: "years", range_years: [] } } });
  assert.deepEqual([noYears.status, noYears.body.code], [400, "invalid_setting"]);
  assert.equal((await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { range: "all", range_years: [] } } })).status, 200);
  assert.equal((await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { range: "years", range_years: [2021] } } })).status, 200);
  // The new commands the frame lists are taken.
  const moon = await call("POST", "/api/v2/frames/clients/ipad-wz/commands", { body: { name: "night_now" } });
  assert.equal(moon.status, 201);
});

test("frames: iPad night mode settings — mixed and yes/no choices are offered and sent as they are; night_until is kept while the night lasts", async (t) => {
  const { call, pair, clock } = await stack(t);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const now = Math.floor(clock.now() / 1000);
  /** @param {Record<string, unknown>} body */
  const post = (body) => call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body });
  await post({
    playing: true,
    settings: { night: "22-7", night_style: "dark", night_wake: "morning", night_weekend: false },
    capabilities: {
      commands: ["next", "prev", "pause", "resume", "set"],
      settings: { night: ["off", "21-6", "22-7", "23-7", "23-8"], night_style: ["dim", "dark"], night_wake: [5, 10, 30, "morning"], night_weekend: [false, true] },
    },
    screen: "off",
    night_until: now + 8 * 3600,
  });
  const view = (await call("GET", "/api/v2/frames")).body.clients[0];
  assert.deepEqual(view.schema.night_weekend, { kind: "enum", values: [false, true], default: false });
  assert.deepEqual(view.schema.night_wake.values, [5, 10, 30, "morning"]);
  assert.deepEqual([view.settings.night_weekend, view.settings.night_wake], [false, "morning"]);
  assert.deepEqual([view.state.screen, view.state.nightUntil], ["off", (now + 8 * 3600) * 1000]);
  // A yes/no change goes to the frame as a boolean; a value outside its choices is refused.
  const patched = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { night_weekend: true, night_wake: 10 } } });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.lastSet.args, { night_weekend: true, night_wake: 10 });
  const refused = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { night_weekend: "yes" } } });
  assert.deepEqual([refused.status, refused.body.code], [400, "invalid_setting"]);
  // Day again: a snapshot without night_until clears it.
  await post({ playing: true, screen: "on", next_at: now + 60 });
  const day = (await call("GET", "/api/v2/frames")).body.clients[0].state;
  assert.deepEqual([day.nightUntil, day.screen], [undefined, "on"]);
});

test("frames: a shown_at outside the last three days (a frame clock that is off) is not used", async (t) => {
  const { call, pair } = await stack(t, { photos: 5 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[0].id, shown_at: Date.parse("2001-09-10T00:00:00Z") / 1000 } });
  const body = (await call("GET", "/api/v2/frames")).body;
  assert.equal(body.clients[0].state.photo.shownAt, undefined);
  assert.equal(body.render.frames.inkplate6.showing.nextChangeAt, Date.parse("2026-12-02T11:00:00Z"), "counted from the sync");
});

test("frames: shown_at in a state report starts the step rule from when the picture went up (contract 2.0.2)", async (t) => {
  const { call, pair, clock } = await stack(t, { photos: 5 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  const shownAt = Date.parse("2026-12-02T09:40:00Z") / 1000; // went up 20 min before this sync
  const posted = await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[0].id, shown_at: shownAt } });
  assert.equal(posted.status, 200);
  /** @returns {Promise<any>} */
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.showing;
  let now = await showing();
  assert.deepEqual([now.id, now.estimated, now.nextChangeAt], [s.images[0].id, false, Date.parse("2026-12-02T10:40:00Z")]);
  await clock.advance(41 * 60_000);
  now = await showing();
  assert.deepEqual([now.id, now.estimated], [s.images[1].id, true]);
  const listed = (await call("GET", "/api/v2/frames")).body.clients[0];
  assert.equal(listed.state.photo.shownAt, shownAt * 1000);
});

test("frames: a setting added to the schema is filled in on load, with a new revision, and written back", async (t) => {
  const { pair, frames, dir, clock } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  await frames.clients.save();
  const file = join(dir, "clients.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  delete raw.clients.inkplate6.settings.overlay_style;
  raw.clients.inkplate6.settings.date = "day"; // kept as it is
  raw.clients.inkplate6.rev = 4;
  await writeFile(file, JSON.stringify(raw));
  const again = new FramesService({ dir, clock, logger: quiet, album: fakeAlbum(), render: fakeRender(), zone: "Europe/Vienna" });
  await again.start();
  const ink = again.clients.authenticate("inkplate6", TOKEN_A);
  assert.equal(ink.settings.overlay_style, "soft");
  assert.equal(ink.rev, 5, "the frame reads its settings again");
  // stop() writes what is dirty (the stack's own cleanup removes the folder after this test).
  await again.stop();
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stored.clients.inkplate6.settings.overlay_style, "soft");
  assert.equal(stored.clients.inkplate6.rev, 5);
  // A second load changes nothing.
  const third = new FramesService({ dir, clock, logger: quiet, album: fakeAlbum(), render: fakeRender(), zone: "Europe/Vienna" });
  await third.start();
  assert.equal(third.clients.authenticate("inkplate6", TOKEN_A).rev, 5);
  assert.equal(third.clients.authenticate("inkplate6", TOKEN_A).settings.date, "day");
  await third.stop();
  // A dropped value (overlay_style "subtle", 2.0.2 drafts) becomes the default the same way.
  const again2 = JSON.parse(await readFile(file, "utf8"));
  again2.clients.inkplate6.settings.overlay_style = "subtle";
  await writeFile(file, JSON.stringify(again2));
  const fourth = new FramesService({ dir, clock, logger: quiet, album: fakeAlbum(), render: fakeRender(), zone: "Europe/Vienna" });
  await fourth.start();
  const mapped = fourth.clients.authenticate("inkplate6", TOKEN_A);
  assert.deepEqual([mapped.settings.overlay_style, mapped.rev], ["soft", 6]);
  await fourth.stop();
});

test("frames: the page chooses the inkplate's next photo; it goes out first with the next sync, until the frame has moved on", async (t) => {
  const { call, pair, clock, base } = await stack(t, { photos: 3 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  // Oldest first: three photos of 2010, then 2021, 2023, 2024.
  const first = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  /** @param {string} guid */
  const idOf = (guid) => first.images.find((/** @type {any} */ i) => i.id.startsWith(guid.replaceAll("-", "").toUpperCase())).id;
  const order = ["00000000-DDDD-4000-8000-000000000000", "00000001-DDDD-4000-8000-000000000000", "00000002-DDDD-4000-8000-000000000000",
    "22222222-BBBB-4000-8000-000000000002", "11111111-AAAA-4000-8000-000000000001", "33333333-CCCC-4000-8000-000000000003"];
  assert.deepEqual(first.images.map((/** @type {any} */ i) => i.id), order.map(idOf));
  const shownAt = Math.floor(clock.now() / 1000);
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: idOf(order[1]), shown_at: shownAt } });
  /** @returns {Promise<any>} */
  const view = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6;
  const choose = async (/** @type {any} */ body) => call("POST", "/api/v2/frames/clients/inkplate6/next", { body });
  assert.equal((await view()).next, null, "nothing chosen: its own order");
  // Steps from the photo it shows now, through its order, and back to it: no choice.
  let r = await choose({ step: 1 });
  assert.deepEqual([r.status, r.body.next.guid, r.body.next.index, r.body.next.handed], [200, order[2], 3, false]);
  assert.equal((await choose({ step: 1 })).body.next.guid, order[3]);
  assert.equal((await choose({ step: -1 })).body.next.guid, order[2]);
  assert.equal((await choose({ step: -1 })).body.next, null, "back on the photo shown now: its own order");
  // A photo by its guid; the page shows it as the device's picture.
  r = await choose({ photo: order[4] });
  assert.deepEqual([r.body.next.guid, r.body.next.taken, r.body.next.id], [order[4], "2023-07-01", idOf(order[4])]);
  const listed = await view();
  assert.equal(listed.next.guid, order[4]);
  assert.equal(typeof listed.next.previewKey, "string");
  const preview = await fetch(`${base}/api/v2/frames/clients/inkplate6/preview.png?photo=${order[4]}`);
  assert.deepEqual([preview.status, preview.headers.get("content-type")], [200, "image/png"]);
  const missing = await fetch(`${base}/api/v2/frames/clients/inkplate6/preview.png?photo=nope`);
  assert.equal(missing.status, 404);
  // The next sync hands the round from it on, without the photo shown now (the firmware does not
  // find its photo and starts at the first).
  const handed = (await call("GET", `/api/v2/clients/inkplate6/sync?photo=${idOf(order[1])}`, { token: TOKEN_A })).body;
  assert.deepEqual(handed.images.map((/** @type {any} */ i) => i.id), [order[4], order[5], order[0], order[2], order[3]].map(idOf));
  assert.equal((await view()).next.handed, true, "went out: it comes at the frame's next change");
  // The state report of that wake-up (the daily sync: the photo shown now stays up, or a download
  // that failed) still shows the old photo: the choice holds, and a sync before the next change
  // (a top-up, "Aktualisieren") gets the same list again.
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: idOf(order[1]), shown_at: shownAt } });
  assert.equal((await view()).next.guid, order[4]);
  const again = (await call("GET", `/api/v2/clients/inkplate6/sync?photo=${idOf(order[1])}`, { token: TOKEN_A })).body;
  assert.deepEqual(again.images.map((/** @type {any} */ i) => i.id), handed.images.map((/** @type {any} */ i) => i.id));
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: idOf(order[1]), shown_at: shownAt } });
  // Its next change is the chosen photo; the page shows it as up, no longer to come.
  await clock.advance(61 * 60_000);
  let after = await view();
  assert.deepEqual([after.showing.guid, after.showing.estimated, after.next], [order[4], true, null]);
  // Next and Previous now step from the photo up (the chosen one), not from the hidden choice.
  assert.equal((await choose({ step: 1 })).body.next.guid, order[5]);
  await choose({ photo: order[4] });
  // The frame says so at its next sync: the choice is done, and by date it goes on from the chosen
  // photo (a choice is a jump; the photo that was on the screen comes again at its date).
  const onward = (await call("GET", `/api/v2/clients/inkplate6/sync?photo=${idOf(order[4])}`, { token: TOKEN_A })).body;
  assert.deepEqual(onward.images.map((/** @type {any} */ i) => i.id), [order[5], order[0], order[1], order[2], order[3], order[4]].map(idOf));
  assert.equal(new Set(onward.images.map((/** @type {any} */ i) => i.id)).size, onward.images.length);
  after = await view();
  assert.equal(after.next, null);
  // A choice made before the frame ever said what it shows ends when it shows it; a frame back on the
  // old photo after a whole round (a picture drawn since the list went out) ends it too.
  await choose({ photo: order[2] });
  await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A });
  await clock.advance(5 * 60_000);
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: idOf(order[5]), shown_at: Math.floor(clock.now() / 1000) } });
  assert.equal((await view()).next, null, "a picture drawn after the list went out");
  // A long press: the frame draws the chosen photo right after the sync and says so.
  await choose({ photo: order[0] });
  await call("GET", `/api/v2/clients/inkplate6/sync?photo=${idOf(order[4])}`, { token: TOKEN_A });
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: idOf(order[0]), shown_at: Math.floor(clock.now() / 1000) } });
  const pressed = await view();
  assert.deepEqual([pressed.next, pressed.showing.guid, pressed.showing.estimated], [null, order[0], false]);
  // What it refuses.
  const bad = await choose({ step: 2 });
  assert.deepEqual([bad.status, bad.body.code], [400, "invalid_choice"]);
  const unknown = await choose({ photo: "nope" });
  assert.deepEqual([unknown.status, unknown.body.code], [404, "unknown_photo"]);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const ipad = await call("POST", "/api/v2/frames/clients/ipad-wz/next", { body: { step: 1 } });
  assert.deepEqual([ipad.status, ipad.body.code], [404, "no_images"]);
});

test("frames: a next photo chosen before the frame ever reported ends when the frame shows it", async (t) => {
  const { call, pair } = await stack(t, { photos: 3 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const guid = "22222222-BBBB-4000-8000-000000000002";
  const chosen = await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: guid } });
  assert.equal(chosen.body.next.guid, guid);
  const s = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  assert.equal(s.images[0].id.startsWith("22222222BBBB"), true, "it comes first");
  // A report naming the old nothing: still to come; naming the chosen photo: done.
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { battery_v: 4.1 } });
  assert.equal((await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.next?.guid, guid);
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: s.images[0].id } });
  assert.equal((await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.next, null);
});

test("frames: a handed choice taken back before the frame moved on: the next sync goes on in the frame's own order", async (t) => {
  for (const order of ["date", "random"]) {
    const { call, pair } = await stack(t, { photos: 3 });
    await pair("inkplate6", "inkplate", TOKEN_A);
    if (order === "random") await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { order: "random" } } });
    const first = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
    const ids = first.images.map((/** @type {any} */ i) => i.id);
    // On the second photo of its list; the next sync without a choice would hand the third on.
    await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: ids[1], shown_at: Math.floor(Date.parse("2026-12-02T10:00:00Z") / 1000) } });
    const plain = (await call("GET", `/api/v2/clients/inkplate6/sync?photo=${ids[1]}`, { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id);
    assert.equal(plain[0], ids[2], order);
    // Choose the fifth, hand it, take it back: the next sync is the plain one again.
    const guidOf = (/** @type {string} */ id) => {
      const flat = id.split("-")[0];
      return `${flat.slice(0, 8)}-${flat.slice(8, 12)}-${flat.slice(12, 16)}-${flat.slice(16, 20)}-${flat.slice(20)}`;
    };
    await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: guidOf(ids[4]) } });
    const handed = (await call("GET", `/api/v2/clients/inkplate6/sync?photo=${ids[1]}`, { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id);
    assert.equal(handed[0], ids[4], order);
    const back = await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: null } });
    assert.equal(back.body.next, null);
    const again = (await call("GET", `/api/v2/clients/inkplate6/sync?photo=${ids[1]}`, { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id);
    assert.deepEqual(again, plain, order);
  }
});

test("frames: a choice taken back while the frame is in its second shuffled round goes on there (Codex round 4)", async (t) => {
  // Two frames with the same history (same clock, same seed); one gets a choice that is taken back.
  /** @param {boolean} choose */
  const run = async (choose) => {
    const { call, pair } = await stack(t, { photos: 3 });
    await pair("inkplate6", "inkplate", TOKEN_A);
    await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { order: "random" } } });
    const sync = async (/** @type {string} */ photo) =>
      (await call("GET", `/api/v2/clients/inkplate6/sync${photo ? `?photo=${photo}` : ""}`, { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id);
    const guidOf = (/** @type {string} */ id) => {
      const flat = id.split("-")[0];
      return `${flat.slice(0, 8)}-${flat.slice(8, 12)}-${flat.slice(12, 16)}-${flat.slice(16, 20)}-${flat.slice(20)}`;
    };
    const a = await sync("");
    await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: a[4] } });
    // On the fifth: this list runs into the next round; the frame plays into it without a sync.
    const b = await sync(a[4]);
    const inSecond = b[2];
    if (choose) {
      await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: guidOf(b[4]) } });
      const handed = await sync(inSecond);
      assert.equal(handed[0], b[4]);
      await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: null } });
    }
    return sync(inSecond);
  };
  assert.deepEqual(await run(true), await run(false));
});

test("frames: a choice taken back after the frame came round its whole list counts from when that list went out (Codex round 5)", async (t) => {
  /** @param {boolean} choose */
  const run = async (choose) => {
    const { call, pair, clock } = await stack(t, { photos: 3 });
    await pair("inkplate6", "inkplate", TOKEN_A);
    await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { order: "random" } } });
    const sync = async (/** @type {string} */ photo) =>
      (await call("GET", `/api/v2/clients/inkplate6/sync${photo ? `?photo=${photo}` : ""}`, { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id);
    const guidOf = (/** @type {string} */ id) => {
      const flat = id.split("-")[0];
      return `${flat.slice(0, 8)}-${flat.slice(8, 12)}-${flat.slice(12, 16)}-${flat.slice(16, 20)}-${flat.slice(20)}`;
    };
    const a = await sync("");
    await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: a[0] } });
    const b = await sync(a[0]);
    // Six hourly changes later the frame stands on the photo that closed its list again.
    await clock.advance(6 * 60 * 60_000 + 60_000);
    if (choose) {
      await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: guidOf(b[2]) } });
      assert.equal((await sync(a[0]))[0], b[2]);
      await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: null } });
    }
    return sync(a[0]);
  };
  assert.deepEqual(await run(true), await run(false));
});

test("frames: the inkplate's menu_previews and permanent marks are JSON booleans, on by default, and switching them loads no picture", async (t) => {
  const { call, pair } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const first = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  const plain = (await call("GET", "/api/v2/clients/inkplate6/sync?caps=captions", { token: TOKEN_A })).body;
  assert.equal(first.settings.menu_previews, true, "on by default, a boolean, not a string");
  assert.deepEqual([first.settings.mark_battery, first.settings.mark_charging], [true, true], "the permanent marks: on, as the firmware draws them today");
  const off = await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { menu_previews: false, mark_battery: false, mark_charging: false } } });
  assert.equal(off.status, 200);
  assert.equal(off.body.settingsRev, 2);
  const view = (await call("GET", "/api/v2/frames")).body.clients[0];
  assert.deepEqual(view.schema.menu_previews, { kind: "enum", values: [false, true], default: true }, "the page draws it as a switch");
  // Not a render key: the same picture ids, drawn by the server or by the frame.
  const second = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  const plain2 = (await call("GET", "/api/v2/clients/inkplate6/sync?caps=captions", { token: TOKEN_A })).body;
  assert.deepEqual([second.settings.menu_previews, second.settings.mark_battery, second.settings.mark_charging, second.settings_rev], [false, false, false, 2]);
  assert.deepEqual(second.images.map((/** @type {any} */ i) => i.id).sort(), first.images.map((/** @type {any} */ i) => i.id).sort());
  assert.deepEqual(plain2.images.map((/** @type {any} */ i) => i.id).sort(), plain.images.map((/** @type {any} */ i) => i.id).sort());
  const state = await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: second.images[0].id } });
  assert.equal(state.body.settings.menu_previews, false, "the state answer carries it too");
  const text = await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { menu_previews: "false" } } });
  assert.deepEqual([text.status, text.body.code], [400, "invalid_setting"], "a string is not a boolean");
});

test("frames: a changed render setting gives every picture a new id; the old ids answer 404", async (t) => {
  const { call, pair } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const first = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  const patched = await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { orientation: 90, interval_min: 30 } } });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.settingsRev, 2);
  const bad = await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { orientation: 45 } } });
  assert.deepEqual([bad.status, bad.body.code], [400, "invalid_setting"]);
  const second = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  assert.equal(second.settings_rev, 2);
  assert.notEqual(first.images[0].id, second.images[0].id);
  assert.equal(first.images[0].id.split("-")[0], second.images[0].id.split("-")[0]);
  const stale = await call("GET", first.images[0].url, { token: TOKEN_A });
  assert.deepEqual([stale.status, stale.body.code], [404, "unknown_image"]);
  assert.equal((await call("GET", second.images[0].url, { token: TOKEN_A })).status, 200);
});

test("frames: the inkplate's POST /state answer carries settings, settings_rev and the next sync, so a frame can load its settings with it (INK's 'Einstellungen laden')", async (t) => {
  const { call, pair } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const sync = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  // A setting changed in the page after the last sync …
  const patched = await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { interval_min: 30, overlay_style: "plate" } } });
  assert.equal(patched.status, 200);
  // … is in the answer to the frame's next state report, with its revision; no playlist.
  const state = await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: sync.images[0].id } });
  assert.equal(state.status, 200);
  assert.equal(state.body.settings_rev, 2);
  assert.deepEqual([state.body.settings.interval_min, state.body.settings.overlay_style], [30, "plate"]);
  assert.deepEqual(Object.keys(state.body.settings).sort(), Object.keys(sync.settings).sort(), "the whole settings object, as in sync");
  assert.equal(typeof state.body.next_sync_at, "number");
  assert.ok(state.body.next_sync_at > state.body.now, "the next sync is ahead");
  // Both are whole seconds rounded down on their own: they agree to a second.
  assert.ok(Math.abs(state.body.next_sync_in - Math.max(5, state.body.next_sync_at - state.body.now)) <= 1);
  assert.deepEqual([state.body.api, typeof state.body.tz, typeof state.body.tz_name], [1, "string", "string"]);
  assert.equal("images" in state.body, false);
});

test("frames: the playlist continues after the photo the inkplate reports; flat state keys are taken", async (t) => {
  const { call, pair } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const first = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  const state = await call("POST", "/api/v2/clients/inkplate6/state", {
    token: TOKEN_A,
    body: { fw: "2612", battery_v: 3.8, battery_pct: 70, battery_left_min: 9000, showing: first.images[0].id, cached: 3, link: "ok" },
  });
  assert.equal(state.status, 200);
  assert.equal(state.body.settings_rev, 1);
  assert.equal("images" in state.body, false);
  const next = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  assert.deepEqual(next.images.map((/** @type {any} */ i) => i.taken), ["2023-07-01", "2024-05-17", "2021-02-14"]);
  const view = (await call("GET", "/api/v2/frames")).body.clients[0].state;
  assert.deepEqual([view.release, view.battery.leftMin, view.cached, view.photo.id], ["2612", 9000, 3, first.images[0].id]);
  // The frame stepped on by itself; sync names the photo it shows now.
  const stepped = (await call("GET", `/api/v2/clients/inkplate6/sync?photo=${next.images[0].id}`, { token: TOKEN_A })).body;
  assert.deepEqual(stepped.images.map((/** @type {any} */ i) => i.taken), ["2024-05-17", "2021-02-14", "2023-07-01"]);
  const unknown = (await call("GET", "/api/v2/clients/inkplate6/sync?photo=nonsense-123456", { token: TOKEN_A })).body;
  assert.equal(unknown.images.length, 3, "an unknown id changes nothing but the pointer it cannot find");
});

test("frames: iPad settings (contract 2.0) — the frame reports them, the page changes them with set, done and ignored close it", async (t) => {
  const { call, pair } = await stack(t);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const choices = {
    interval: [5, 10, 20, 30, 60, 120, 300, 900], order: ["date", "random"], fit: ["fit", "fill"],
    date: ["off", "year", "month", "day"], night: ["off", "20-6", "21-7", "22-7", "23-7"],
    night_brightness: [0.05, 0.1, 0.2, 0.3], orientation: [0, 90, 180, 270], brightness: { from: 0, to: 1 },
  };
  const frameSettings = { interval: 20, order: "random", fit: "fit", date: "month", night: "22-7", night_brightness: 0.2, orientation: 90, brightness: 0.7 };
  const first = await call("POST", "/api/v2/clients/ipad-wz/state", {
    token: TOKEN_B,
    body: { release: "26.12", playing: true, settings: frameSettings, capabilities: { commands: ["next", "prev", "pause", "resume", "set"], settings: choices } },
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.api, 1);
  assert.equal("settings" in first.body, false, "a frame that owns its settings gets none back");
  assert.equal("settings_rev" in first.body, false);
  const view = (await call("GET", "/api/v2/frames")).body.clients[0];
  assert.deepEqual(view.settings, frameSettings);
  assert.equal(view.settingsBy, "frame");
  assert.deepEqual(view.schema.interval.values, choices.interval);
  assert.deepEqual(view.schema.brightness, { kind: "range", from: 0, to: 1, default: 1 });
  assert.deepEqual(view.commands, ["next", "prev", "pause", "resume", "set"]);

  // The page changes two settings: one set command with the changed keys only.
  const waiting = call("GET", "/api/v2/clients/ipad-wz/commands?wait=30", { token: TOKEN_B });
  await new Promise((r) => setTimeout(r, 50));
  const page = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { ...frameSettings, interval: 300, brightness: 0.4 } } });
  assert.equal(page.status, 200);
  assert.equal(page.body.settings.interval, 20, "not stored: the frame's report is the truth");
  assert.equal(page.body.lastSet.status, "pending");
  const delivered = (await waiting).body.commands;
  assert.deepEqual(delivered, [{ id: page.body.lastSet.id, name: "set", args: { interval: 300, brightness: 0.4 } }]);
  const outOfChoice = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { settings: { interval: 7 } } });
  assert.deepEqual([outOfChoice.status, outOfChoice.body.code], [400, "invalid_setting"]);

  // The frame took the interval, not the brightness (say, no backlight control right now).
  const after = await call("POST", "/api/v2/clients/ipad-wz/state", {
    token: TOKEN_B,
    body: { settings: { ...frameSettings, interval: 300 }, done: [delivered[0].id], ignored: ["brightness"] },
  });
  assert.equal(after.status, 200);
  const settled = (await call("GET", "/api/v2/frames")).body.clients[0];
  assert.deepEqual([settled.settings.interval, settled.settings.brightness], [300, 0.7]);
  assert.deepEqual(settled.ignored, ["brightness"]);
  assert.equal(settled.lastSet.status, "done");
  assert.deepEqual((await call("GET", "/api/v2/clients/ipad-wz/commands?wait=0", { token: TOKEN_B })).body, { commands: [], hidden: { rev: 0, all: [], device: [] } });
  // sync is optional for the iPad and carries no settings either.
  const sync = (await call("GET", "/api/v2/clients/ipad-wz/sync", { token: TOKEN_B })).body;
  assert.deepEqual([sync.api, "settings" in sync, "images" in sync], [1, false, false]);
});

test("frames: commands reach a waiting iPad at once, are delivered until done, expire after 30 s, one poll per frame", async (t) => {
  const { call, pair, clock } = await stack(t);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const ink = await call("POST", "/api/v2/clients/inkplate6/pair", { token: TOKEN_A, body: { type: "inkplate", code: "123456" } });
  assert.equal(ink.status, 202);
  await call("POST", "/api/v2/frames/pairing/inkplate6/accept", { body: { code: "123456" } });
  const noCommands = await call("POST", "/api/v2/frames/clients/inkplate6/commands", { body: { name: "next" } });
  assert.deepEqual([noCommands.status, noCommands.body.code], [409, "no_commands"]);
  const invalid = await call("POST", "/api/v2/frames/clients/ipad-wz/commands", { body: { name: "explode" } });
  assert.deepEqual([invalid.status, invalid.body.code], [400, "invalid_command"]);

  const empty = await call("GET", "/api/v2/clients/ipad-wz/commands?wait=0", { token: TOKEN_B });
  assert.deepEqual(empty.body, { commands: [], hidden: { rev: 0, all: [], device: [] } }, "the left-out lists ride along (2.3.0)");

  const waiting = call("GET", "/api/v2/clients/ipad-wz/commands?wait=30", { token: TOKEN_B });
  await new Promise((r) => setTimeout(r, 50));
  const sent = await call("POST", "/api/v2/frames/clients/ipad-wz/commands", { body: { name: "next" } });
  assert.equal(sent.status, 201);
  assert.deepEqual((await waiting).body.commands, [{ id: "c1", name: "next" }]);

  // Not done yet: delivered again.
  assert.deepEqual((await call("GET", "/api/v2/clients/ipad-wz/commands?wait=30", { token: TOKEN_B })).body.commands, [{ id: "c1", name: "next" }]);
  await call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body: { done: ["c1"] } });

  // A second poll ends the first with no commands.
  const firstPoll = call("GET", "/api/v2/clients/ipad-wz/commands?wait=30", { token: TOKEN_B });
  await new Promise((r) => setTimeout(r, 50));
  const secondPoll = call("GET", "/api/v2/clients/ipad-wz/commands?wait=30", { token: TOKEN_B });
  assert.deepEqual((await firstPoll).body.commands, []);
  await new Promise((r) => setTimeout(r, 50));
  await clock.advance(30_000);
  assert.deepEqual((await secondPoll).body.commands, [], "the time is up");

  // A command older than 30 s is dropped.
  await call("POST", "/api/v2/frames/clients/ipad-wz/commands", { body: { name: "pause" } });
  await clock.advance(31_000);
  assert.deepEqual((await call("GET", "/api/v2/clients/ipad-wz/commands?wait=0", { token: TOKEN_B })).body, { commands: [], hidden: { rev: 0, all: [], device: [] } });
});

// --- PIXD-193: pause and resume of an e-paper frame's slideshow, and what Natural sets ------------------------

test("frames (PIXD-193): POST …/commands pauses and resumes an e-paper frame's slideshow, carried out by pixdcon and answered once it is on disk; the view says paused and pauseTaken; an iPad's pause is its own command as before", async (t) => {
  const { call, pair, frames, dir } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  await pair("ipad-wz", "ipad", TOKEN_B);
  assert.equal((await call("POST", "/api/v2/frames/openpaper", { body: { name: "paper" } })).status, 201);
  const clients = async () => Object.fromEntries((await call("GET", "/api/v2/frames")).body.clients.map((/** @type {any} */ c) => [c.name, c]));
  const disk = async () => JSON.parse(await readFile(join(dir, "clients.json"), "utf8")).clients;
  // The view: what the commands route takes for each frame, and for an e-paper frame whether it is paused.
  let view = await clients();
  for (const name of ["inkplate6", "paper"]) {
    assert.deepEqual([view[name].commands, view[name].paused, view[name].pauseTaken, view[name].capabilities.includes("commands")], [["pause", "resume"], false, true, false], name);
    assert.equal("paused" in (await disk())[name], false, `${name}: a frame that runs is stored as before`);
  }
  assert.deepEqual([view["ipad-wz"].commands, "paused" in view["ipad-wz"], "pauseTaken" in view["ipad-wz"]], [["next", "prev", "pause", "resume"], false, false], "the iPad says of itself whether it plays");
  // Pause: 200 with what it is now, and on disk when it is answered. An Inkplate takes it at its next sync.
  const paper = await call("POST", "/api/v2/frames/clients/paper/commands", { body: { name: "pause" } });
  assert.deepEqual([paper.status, paper.body], [200, { name: "pause", paused: true, pauseTaken: true }]);
  const ink = await call("POST", "/api/v2/frames/clients/inkplate6/commands", { body: { name: "pause" } });
  assert.deepEqual([ink.status, ink.body], [200, { name: "pause", paused: true, pauseTaken: false }]);
  assert.deepEqual([(await disk()).paper.paused, (await disk()).inkplate6.paused], [true, true]);
  view = await clients();
  assert.deepEqual([view.paper.paused, view.paper.pauseTaken, view.inkplate6.paused, view.inkplate6.pauseTaken], [true, true, true, false]);
  assert.deepEqual([view.paper.pendingCommands, view.inkplate6.pendingCommands], [0, 0], "nothing is queued for the frame");
  // The same again changes nothing; anything else is still no command of an e-paper frame; a frame nobody knows is 404.
  assert.deepEqual((await call("POST", "/api/v2/frames/clients/paper/commands", { body: { name: "pause" } })).body, paper.body);
  for (const name of ["next", "prev", "set", "stop"]) {
    const other = await call("POST", "/api/v2/frames/clients/inkplate6/commands", { body: { name } });
    assert.deepEqual([other.status, other.body.code], [409, "no_commands"], name);
    assert.match(other.body.error, /takes no commands but pause and resume/);
  }
  assert.equal((await call("POST", "/api/v2/frames/clients/nobody/commands", { body: { name: "pause" } })).status, 404);
  // A write that fails: the pause is in effect and the answer says it is not on disk yet (as every change, PIXD-158).
  const save = frames.clients.save.bind(frames.clients);
  frames.clients.save = async () => {
    throw new Error("disk full");
  };
  const unsaved = await call("POST", "/api/v2/frames/clients/paper/commands", { body: { name: "resume" } });
  frames.clients.save = save;
  assert.deepEqual([unsaved.status, unsaved.body.paused, typeof unsaved.body.warning], [200, false, "string"]);
  assert.equal((await clients()).paper.paused, false);
  // The iPad's pause is the frame's own command: queued, 201, with its id, as before.
  const pad = await call("POST", "/api/v2/frames/clients/ipad-wz/commands", { body: { name: "pause" } });
  assert.deepEqual([pad.status, pad.body.id, pad.body.name, "paused" in pad.body], [201, "c1", "pause", false]);
  assert.equal((await clients())["ipad-wz"].pendingCommands, 1);
  // The route says all of it, and the README the shape.
  const server = new HttpServer({ port: 0, webRoot, logger: quiet });
  registerFrameRoutes(server, /** @type {any} */ ({ clients: {} }));
  const route = server.routes().find(({ method, path }) => method === "POST" && path === "/api/v2/frames/clients/:name/commands");
  assert.match(route?.meta.summary ?? "", /Inkplate and OpenPaper take pause and resume alone, and pixdcon carries them out itself: while paused nothing advances on its own/);
  assert.match(route?.meta.ok ?? "", /200 \{name, paused, pauseTaken, warning\?\} carried out \(Inkplate, OpenPaper/);
  const readme = await readFile(resolve(webRoot, "../README.md"), "utf8");
  assert.match(readme, /\{"name": "pause"\}/);
  assert.match(readme, /`\{name, paused, pauseTaken, warning\?\}`/);
  assert.match(readme, /`paused` \(what the page set\) and\s+`pauseTaken` \(the frame\s+has it/);
  assert.match(readme, /### Pause and resume \(PIXD-193\)/);
});

test("frames (PIXD-193): a paused inkplate gets one picture from its next sync on, the one it shows; a chosen photo still goes out; its rendered round is kept; the sync after Resume goes on in its round; a restart keeps the pause", async (t) => {
  const { call, pair, clock, frames, dir, album, render } = await stack(t, { photos: 3 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const sync = async (/** @type {string} */ photo = "") => (await call("GET", `/api/v2/clients/inkplate6/sync${photo ? `?photo=${photo}` : ""}`, { token: TOKEN_A })).body;
  const first = await sync();
  /** @param {string} guid */
  const idOf = (guid) => first.images.find((/** @type {any} */ i) => i.id.startsWith(guid.replaceAll("-", "").toUpperCase())).id;
  const ids = (/** @type {any} */ answer) => answer.images.map((/** @type {any} */ i) => i.id);
  // Oldest first: three photos of 2010, then 2021, 2023, 2024.
  const order = ["00000000-DDDD-4000-8000-000000000000", "00000001-DDDD-4000-8000-000000000000", "00000002-DDDD-4000-8000-000000000000",
    "22222222-BBBB-4000-8000-000000000002", "11111111-AAAA-4000-8000-000000000001", "33333333-CCCC-4000-8000-000000000003"];
  assert.deepEqual(ids(first), order.map(idOf));
  const report = (/** @type {string} */ guid) => call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: idOf(guid), shown_at: Math.floor(clock.now() / 1000) } });
  await report(order[1]);
  const frame = async () => (await call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "inkplate6");
  const showing = async () => (await call("GET", "/api/v2/frames")).body.render.frames.inkplate6;
  const command = async (/** @type {string} */ name) => (await call("POST", "/api/v2/frames/clients/inkplate6/commands", { body: { name } })).body;
  const rendered = async () => (await readdir(join(dir, "render", "inkplate6"))).filter((file) => file.endsWith(".png")).length;
  // The queue is empty as soon as the last render starts. Wait through
  // its file write before counting the pictures retained during pause.
  await waitFor(() => !frames.warming, "Inkplate finished warming the initial round");
  assert.equal(await rendered(), 6, "its round is rendered");

  // Paused in the page: the frame has its list until it syncs, so it still steps; the view says the pause waits.
  assert.deepEqual(await command("pause"), { name: "pause", paused: true, pauseTaken: false });
  assert.deepEqual([(await frame()).paused, (await frame()).pauseTaken], [true, false]);
  assert.equal(typeof (await showing()).showing.nextChangeAt, "number", "until the sync it steps as it was told");
  // Its next sync: one picture, the one it shows. Its settings are untouched (it wakes as often as before).
  const held = await sync(idOf(order[1]));
  assert.deepEqual(ids(held), [idOf(order[1])]);
  assert.deepEqual([held.settings.interval_min, held.settings_rev, Object.keys(held).includes("paused")], [first.settings.interval_min, first.settings_rev, false], "the frame's contract is as it was: a list, here of one");
  assert.deepEqual([(await frame()).paused, (await frame()).pauseTaken], [true, true]);
  await report(order[1]);
  // The page: that photo, confirmed, with no change due, however long it stands.
  for (const hours of [0, 3, 30]) {
    await clock.advance(hours * 3_600_000);
    const now = (await showing()).showing;
    assert.deepEqual([now.guid, now.nextChangeAt], [order[1], null], `${hours} h later`);
  }
  assert.equal((await showing()).showing.estimated, false);
  // Every sync while paused hands the same one picture; what was rendered of its round is kept for the resume.
  assert.deepEqual(ids(await sync(idOf(order[1]))), [idOf(order[1])]);
  await report(order[1]);
  assert.equal(await rendered(), 6, "nothing of its round was thrown away");
  const drawn = render.calls.length;

  // A photo chosen in the page while paused still goes out: the list is that photo, and the frame then stays on it.
  const chosen = await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { step: 1 } });
  assert.deepEqual([chosen.status, chosen.body.next.guid, chosen.body.next.handed], [200, order[2], false]);
  assert.deepEqual(ids(await sync(idOf(order[1]))), [idOf(order[2])]);
  assert.equal((await showing()).next.handed, true);
  await report(order[2]);
  assert.equal((await showing()).next, null, "the frame moved on to it");
  assert.deepEqual([(await showing()).showing.guid, (await showing()).showing.nextChangeAt], [order[2], null]);
  assert.deepEqual(ids(await sync(idOf(order[2]))), [idOf(order[2])]);
  await report(order[2]);
  // The photo it stands on is left out of the frame: it cannot stay there, so the one picture is the next of its order.
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: order[2], scope: "device" } })).status, 200);
  assert.deepEqual(ids(await sync(idOf(order[2]))), [idOf(order[3])]);
  await report(order[3]);
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/unhide", { token: TOKEN_A, body: { photo: order[2], scope: "device" } })).status, 200);
  assert.deepEqual(ids(await sync(idOf(order[3]))), [idOf(order[3])]);
  await report(order[3]);

  // A restart keeps the pause, and the list.
  await frames.clients.save();
  const again = new FramesService({ dir, clock, logger: quiet, album, render, zone: "Europe/Vienna" });
  await again.start();
  t.after(() => again.stop());
  const revived = /** @type {any} */ (again.clients.view("inkplate6"));
  assert.deepEqual([revived.paused, revived.pauseTaken, again.clients.get("inkplate6").playlist.paused], [true, true, true]);
  assert.deepEqual(/** @type {any} */ (again.sync("inkplate6", new URLSearchParams({ photo: idOf(order[3]) }))).images.map((/** @type {any} */ i) => i.id), [idOf(order[3])]);
  await again.stop();

  // Resume: the frame holds its one picture until it syncs; then it gets a whole round again, from the photo after
  // the one it shows, in the order it had.
  assert.deepEqual(await command("resume"), { name: "resume", paused: false, pauseTaken: false });
  assert.deepEqual([(await frame()).paused, (await frame()).pauseTaken], [false, false]);
  assert.equal((await showing()).showing.nextChangeAt, null, "until the sync it stays");
  const round = await sync(idOf(order[3]));
  assert.deepEqual(ids(round), [order[4], order[5], order[0], order[1], order[2], order[3]].map(idOf), "one whole round, after the photo it shows");
  assert.deepEqual([(await frame()).paused, (await frame()).pauseTaken, frames.clients.get("inkplate6").playlist.paused], [false, true, undefined]);
  await report(order[3]);
  assert.equal(typeof (await showing()).showing.nextChangeAt, "number");
  await waitFor(() => !frames.warming, "Inkplate checked the resumed round");
  assert.equal(render.calls.length, drawn, "its pictures were still there: nothing is rendered again");
});

test("frames (PIXD-193): a new OpenPaper frame is Natural as Natural sets it, with Feedback on the ink mixtures; the looks the page gets say so, and no other look changed", async (t) => {
  const { call, frames, dir } = await stack(t);
  // One source: the preset. The schema's defaults are it, and so is what the page is told each look sets.
  const natural = preset("natural");
  assert.deepEqual([natural.dither, natural.prepare, natural.inks, natural.brightness, natural.contrast, natural.saturation], ["feedback", "mixtures", "calibrated", 1, 1, 1]);
  const defaults = /** @type {Record<string, unknown>} */ (defaultsOf(CLIENT_TYPES.openpaper.settings));
  for (const [key, value] of Object.entries(natural)) assert.deepEqual(defaults[key], value, key);
  const views = looksView();
  assert.deepEqual([views.natural.dither, views.natural.prepare], ["feedback", "mixtures"]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(views).filter(([look]) => look !== "natural").map(([look, sets]) => [look, [/** @type {any} */ (sets).dither, /** @type {any} */ (sets).prepare]])),
    { vivid: ["jarvis-judice-ninke", "calibrated"], bw: ["jarvis-judice-ninke", "calibrated"], poster: ["none", "calibrated"], ink: ["none", "calibrated"], twotone: ["jarvis-judice-ninke", "calibrated"], "twotone-warm": ["jarvis-judice-ninke", "calibrated"], newspaper: ["bayer", "calibrated"], grain: ["blue-noise", "calibrated"] },
  );
  assert.equal((await call("POST", "/api/v2/frames/openpaper", { body: { name: "paper" } })).status, 201);
  const overview = (await call("GET", "/api/v2/frames")).body;
  const paper = overview.clients.find((/** @type {any} */ c) => c.name === "paper");
  assert.deepEqual([paper.settings.look, paper.settings.dither, paper.settings.prepare, paper.settingsRev, paper.pictureActions], ["natural", "feedback", "mixtures", 1, []]);
  assert.deepEqual(overview.types.openpaper.looks.natural, views.natural);
  assert.deepEqual([paper.schema.dither.default, paper.schema.prepare.default], ["feedback", "mixtures"]);
  assert.equal(paper.render.mixing, "feedback", "the picture it gets next is Natural's");
  assert.equal(JSON.parse(await readFile(join(dir, "clients.json"), "utf8")).clients.paper.presetsRev, PRESETS_REV);
  // Jarvis–Judice–Ninke stays selectable in Fine-tune, and brings the calibrated inks.
  const classic = await call("PATCH", "/api/v2/frames/clients/paper", { body: { settings: { dither: "jarvis-judice-ninke" } } });
  assert.deepEqual([classic.status, classic.body.settings.look, classic.body.settings.dither, classic.body.settings.prepare], [200, "natural", "jarvis-judice-ninke", "calibrated"]);
  // The comparison's fourth quarter: with Feedback as the photo's method it is Jarvis–Judice–Ninke.
  assert.equal((await call("PATCH", "/api/v2/frames/clients/paper", { body: { settings: { look: "natural" } } })).status, 200);
  assert.equal((await call("POST", "/api/v2/frames/clients/paper/comparison-card", { body: {} })).status, 200);
  const comparison = frames.renders.comparison("paper");
  assert.deepEqual([comparison?.current, comparison?.methods], ["feedback", ["feedback", "balance", "print", "jarvis-judice-ninke"]]);
  // The README says what Natural is now.
  const readme = await readFile(resolve(webRoot, "../README.md"), "utf8");
  assert.match(readme, /Natural mixes with \*\*Feedback\*\* on the ink mixtures/);
  assert.doesNotMatch(readme, /Natural preserves the previous\s+calibrated JJN rendering|Calibrated JJN remains the default|Jarvis–Judice–Ninke by default/);
});

test("frames (PIXD-194): OpenPaper's caption_font (classic | tiny | small, default tiny) and caption_edge (none | shadow | ring, default ring) are in the schema, the view and clients.json; PATCH takes them and refuses anything else; the README says so", async (t) => {
  const { call, dir } = await stack(t);
  const spec = CLIENT_TYPES.openpaper.settings;
  assert.deepEqual([spec.caption_font, spec.caption_edge], [
    { kind: "enum", values: ["classic", "tiny", "small"], default: "tiny" },
    { kind: "enum", values: ["none", "shadow", "ring"], default: "ring" },
  ]);
  assert.ok(["caption_font", "caption_edge"].every((key) => CLIENT_TYPES.openpaper.renderKeys.includes(key)), "render keys");
  assert.ok(!("caption_font" in CLIENT_TYPES.inkplate.settings) && !("caption_font" in CLIENT_TYPES.ipad.settings), "OpenPaper only");
  assert.equal((await call("POST", "/api/v2/frames/openpaper", { body: { name: "paper" } })).status, 201);
  const view = async () => (await call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "paper");
  const paper = await view();
  assert.deepEqual([paper.settings.caption_font, paper.settings.caption_edge, paper.settings.date, paper.settings.number], ["tiny", "ring", "month", "off"]);
  assert.deepEqual([paper.schema.caption_font, paper.schema.caption_edge], [spec.caption_font, spec.caption_edge]);
  const changed = await call("PATCH", "/api/v2/frames/clients/paper", { body: { settings: { caption_font: "small", caption_edge: "shadow" } } });
  assert.deepEqual([changed.status, changed.body.settings.caption_font, changed.body.settings.caption_edge, changed.body.settingsRev], [200, "small", "shadow", paper.settingsRev + 1]);
  assert.deepEqual(changed.body.pictureActions.at(-1).kind, "Settings: caption_font, caption_edge");
  const disk = JSON.parse(await readFile(join(dir, "clients.json"), "utf8")).clients.paper.settings;
  assert.deepEqual([disk.caption_font, disk.caption_edge], ["small", "shadow"]);
  for (const bad of [{ caption_font: "Tiny" }, { caption_font: 1 }, { caption_edge: "outline" }, { caption_edge: null }]) {
    const refused = await call("PATCH", "/api/v2/frames/clients/paper", { body: { settings: bad } });
    assert.deepEqual([refused.status, refused.body.code], [400, "invalid_setting"], JSON.stringify(bad));
  }
  assert.deepEqual([(await view()).settings.caption_font, (await view()).settings.caption_edge], ["small", "shadow"], "a refused change leaves them");
  // Classic with any stored edge: taken (the edge is the pixel letters' alone).
  assert.equal((await call("PATCH", "/api/v2/frames/clients/paper", { body: { settings: { caption_font: "classic", caption_edge: "none" } } })).status, 200);
  const readme = await readFile(resolve(webRoot, "../README.md"), "utf8");
  assert.match(readme, /- `caption_font` accepts `classic`, `tiny` or `small`/);
  assert.match(readme, /`caption_edge` accepts `none`, `shadow` or `ring`/);
});

test("frames: the album link is accepted, shown to the page, never logged; clients.json holds hashes only", async (t) => {
  const { call, pair, frames, dir } = await stack(t);
  const link = "https://www.icloud.com/sharedalbum/#B0aGWZuqDGKD9Ba";
  const set = await call("PUT", "/api/v2/frames/album", { body: { url: link } });
  assert.equal(set.status, 200);
  assert.equal(set.body.set, true);
  // A public link on the LAN (Markus): the page shows it.
  assert.equal(set.body.url, link);
  assert.equal((await call("GET", "/api/v2/frames")).body.album.url, link);
  const bad = await call("PUT", "/api/v2/frames/album", { body: { url: "https://example.com/no-token" } });
  assert.deepEqual([bad.status, bad.body.code], [400, "invalid_album_link"]);
  await pair("inkplate6", "inkplate", TOKEN_A);
  await frames.clients.save();
  const stored = await readFile(join(dir, "clients.json"), "utf8");
  assert.equal(stored.includes(TOKEN_A), false);
  assert.match(stored, /"tokenSha256": "[0-9a-f]{64}"/);
});

test("frames: hide a photo (PIXD-139, contract 2.3.0): of one frame or of every frame, by photoGuid or image id; the playlists leave it out, the iPad gets the lists, the page shows it again", async (t) => {
  const { call, pair, frames, dir, clock, album } = await stack(t, { photos: 3 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002", C = "33333333-CCCC-4000-8000-000000000003";
  const playlist = async () => (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
  const compactOf = (/** @type {string} */ g) => g.replaceAll("-", "");
  const first = await playlist();
  assert.ok(first.includes(compactOf(A)) && first.includes(compactOf(B)));
  const ipadRev = async () => (await call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body: { playing: true } })).body.hidden;
  assert.deepEqual(await ipadRev(), { rev: 0, all: [], device: [] }, "the iPad gets the lists in its answers");

  // The inkplate leaves A out of itself, by its image id: 200, idempotent, its playlist leaves it out from the next sync on.
  const imageId = `${compactOf(A)}-abc123`;
  const hid = await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: imageId, scope: "device" } });
  assert.deepEqual([hid.status, hid.body], [200, { ok: true, photo: A, scope: "device" }]);
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: imageId, scope: "device" } })).status, 200, "a repeat is fine");
  assert.equal((await playlist()).includes(compactOf(A)), false);
  assert.deepEqual(await ipadRev(), { rev: 1, all: [], device: [] }, "the inkplate's own list is not the iPad's");

  // The iPad leaves B out of every frame, by its photoGuid: gone from the inkplate's playlist too, in the iPad's lists.
  assert.equal((await call("POST", "/api/v2/clients/ipad-wz/hide", { token: TOKEN_B, body: { photo: B.toLowerCase(), scope: "all" } })).body.photo, B, "the album's spelling");
  assert.equal((await playlist()).includes(compactOf(B)), false);
  assert.deepEqual(await ipadRev(), { rev: 2, all: [B], device: [] });
  assert.deepEqual((await call("GET", "/api/v2/clients/ipad-wz/sync", { token: TOKEN_B })).body.hidden, { rev: 2, all: [B], device: [] }, "and in its sync");

  // A photo no longer in the album is taken (a frame's queue drains); a malformed body is refused; another frame's token is not this one's.
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: "99999999-EEEE-4000-8000-000000000009", scope: "device" } })).status, 200);
  for (const body of [{ photo: A }, { photo: A, scope: "everything" }, { photo: "not a photo!", scope: "all" }, { scope: "all" }])
    assert.deepEqual([(await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body })).body.code], ["invalid_request"], JSON.stringify(body));
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_B, body: { photo: C, scope: "all" } })).status, 401);

  // The page lists them, newest first, with the scope and the date the photo was taken.
  const listed = (await call("GET", "/api/v2/frames")).body.hidden;
  assert.deepEqual(listed.map((/** @type {any} */ h) => [h.guid, h.scope, h.frame, h.taken]).sort(), [[A, "frame", "inkplate6", "2023-07-01"], [B, "all", null, "2021-02-14"], ["99999999-EEEE-4000-8000-000000000009", "frame", "inkplate6", null]].sort());

  // Everything left out of a frame: an empty list. No album at all: no list, the frame keeps its pictures.
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: C, scope: "device" } });
  for (const extra of album.photos().filter((p) => p.guid.includes("DDDD")).map((p) => p.guid))
    await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: extra, scope: "device" } });
  assert.deepEqual((await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images, []);
  album.setSource(null);
  const bare = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body;
  assert.equal("images" in bare, false);
  assert.ok(bare.settings && typeof bare.settings_rev === "number", "settings without images: no playlist from the server");
  album.setSource("https://www.icloud.com/sharedalbum/#fake");

  // Shown again: by the frame (its own scope), by the page (in the scope it was left out in); 404 for a frame that is not paired.
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/unhide", { token: TOKEN_A, body: { photo: C, scope: "device" } })).status, 200);
  assert.equal((await call("POST", "/api/v2/frames/hidden/show", { body: { photo: A, scope: "frame", frame: "inkplate6" } })).status, 200);
  assert.equal((await call("POST", "/api/v2/frames/hidden/show", { body: { photo: B, scope: "all" } })).status, 200);
  assert.deepEqual([(await call("POST", "/api/v2/frames/hidden/show", { body: { photo: A, scope: "frame", frame: "no-such-frame" } })).status], [404]);
  assert.deepEqual([(await call("POST", "/api/v2/frames/hidden/show", { body: { photo: A, scope: "inkplate6" } })).body.code], ["invalid_request"], "a frame is named in frame, never in scope");
  assert.deepEqual([(await call("POST", "/api/v2/frames/hidden/show", { body: { photo: "no photo id", scope: "all" } })).body.code], ["invalid_request"]);
  const back = await playlist();
  for (const guid of [A, B, C]) assert.ok(back.includes(compactOf(guid)), `${guid} is back`);
  assert.equal((await ipadRev()).all.length, 0);

  // The lists survive a restart; a removed frame's own list goes with it.
  await call("POST", "/api/v2/clients/ipad-wz/hide", { token: TOKEN_B, body: { photo: C, scope: "all" } });
  await frames.clients.save();
  const again = new FramesService({ dir, clock, logger: quiet, album: fakeAlbum(3), render: fakeRender(), zone: "Europe/Vienna" });
  await again.start();
  t.after(() => again.stop());
  // Kept by key: the photoGuid without dashes, in capitals.
  assert.ok(again.clients.hiddenFor("inkplate6").has(compactOf(C)), "every frame's list after a restart");
  assert.ok(again.clients.hiddenFor("inkplate6").has("99999999EEEE40008000000000000009"), "and the frame's own");
  assert.equal((await call("DELETE", "/api/v2/frames/clients/inkplate6")).status, 200);
  assert.deepEqual(frames.clients.hiddenEntries().map((h) => h.scope), ["all"], "the removed frame's own list is gone, every frame's stays");
});

test("frames: hide a photo (Codex round 1 on #77): one key for every spelling; any id the frames take; the frame keeps its place; Previous and Next skip what it leaves out", async (t) => {
  const { call, pair, album } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const B = "22222222-BBBB-4000-8000-000000000002";
  const ids = async () => (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
  // By date the album is B (2021), A (2023), C (2024). The frame shows A: its list goes on with C, B, A (one round).
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: "11111111AAAA40008000000000000001-abcdef" } });
  assert.deepEqual(await ids(), ["33333333CCCC40008000000000000003", "22222222BBBB40008000000000000002", "11111111AAAA40008000000000000001"]);
  // A, the photo on the frame, is left out (lower case, without dashes): the list goes on after B, the photo
  // before A that is not left out, so C comes next, not the round's start.
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: "11111111aaaa40008000000000000001", scope: "device" } })).body.photo, "11111111-AAAA-4000-8000-000000000001");
  assert.deepEqual(await ids(), ["33333333CCCC40008000000000000003", "22222222BBBB40008000000000000002"]);
  // The same photo in another spelling is the same entry: shown again in upper case with dashes, it is gone from the list.
  assert.equal((await call("POST", "/api/v2/frames/hidden/show", { body: { photo: "11111111-AAAA-4000-8000-000000000001", scope: "frame", frame: "inkplate6" } })).status, 200);
  assert.equal((await call("GET", "/api/v2/frames")).body.hidden.length, 0);
  // An id that is no UUID but one the frames' paths take is taken (a 400 would read as an acknowledged hide).
  // (Only a UUID's image id is read as one; any other name is the photo's own name, round 4.)
  assert.deepEqual((await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: "legacyPhoto-abc123", scope: "device" } })).body, { ok: true, photo: "LEGACYPHOTOABC123", scope: "device" });
  // Next skips a photo the frame leaves out, and a photo it leaves out cannot be chosen.
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: "33333333-CCCC-4000-8000-000000000003", scope: "device" } });
  const next = await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { step: 1 } });
  assert.equal(next.body.next?.guid, B, "after A comes B (C is left out)");
  const refused = await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: "33333333-CCCC-4000-8000-000000000003" } });
  assert.deepEqual([refused.status, refused.body.code], [409, "left_out"]);
  void album;
});

test("frames: hide a photo (Codex round 2 on #77): the photo shown stays the photo shown for a choice; Previous and Next step from its place; a photoGuid ending like an image id is a photoGuid", async (t) => {
  const { call, pair, album } = await stack(t, { photos: 2 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  // By date: D0 (2010), D1 (2010), B (2021), A (2023), C (2024).
  const [D0, , B, A, C] = ["00000000-DDDD-4000-8000-000000000000", "00000001-DDDD-4000-8000-000000000000", "22222222-BBBB-4000-8000-000000000002", "11111111-AAAA-4000-8000-000000000001", "33333333-CCCC-4000-8000-000000000003"];
  const compactOf = (/** @type {string} */ g) => g.replaceAll("-", "");
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: `${compactOf(A)}-abcdef` } });
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: A, scope: "device" } });
  // Next and Previous step from A's place, past what is left out: C after it, B before it.
  assert.equal((await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { step: 1 } })).body.next?.guid, C);
  await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: null } });
  assert.equal((await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { step: -1 } })).body.next?.guid, B);
  // B, the photo before A, chosen: it is the list's first (A, the photo shown, is not B).
  const ids = async () => (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
  assert.equal((await ids())[0], compactOf(B));
  await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: null } });
  // C chosen: B stays in the list.
  await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: C } });
  const listed = await ids();
  assert.equal(listed[0], compactOf(C));
  assert.ok(listed.includes(compactOf(B)) && listed.includes(compactOf(D0)), "every photo not left out is in the round");
  // A photoGuid that ends like an image id ("legacy-abcdef") is that photo, not "LEGACY".
  album.photos().push({ guid: "legacy-abcdef", taken: "2022-01-01", width: 10, height: 10, file: "/nowhere/l.jpg", bytes: 1 });
  assert.deepEqual((await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: "legacy-abcdef", scope: "device" } })).body.photo, "legacy-abcdef");
  assert.equal((await ids()).includes("legacyabcdef"), false, "and it is left out");
});

test("frames: hide a photo (Codex round 3 on #77): the photo the frame stands on left out, its list goes on as before without it, in both orders and on a retry; a left-out name stays one after its photo left the album", async (t) => {
  for (const order of ["date", "random"]) {
    const { call, pair, album } = await stack(t, { photos: 4 });
    await pair("inkplate6", "inkplate", TOKEN_A);
    await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { order } } });
    const ids = async () => (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
    const first = await ids();
    // The frame stands on the list's third photo and syncs (a list of its own from there), then that photo is left out.
    const on = first[2];
    await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: `${on}-abcdef` } });
    const before = await ids();
    await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: on, scope: "device" } });
    const after = await ids();
    assert.deepEqual(after, before.filter((/** @type {string} */ id) => id !== on), `${order}: the same list without it`);
    assert.deepEqual(await ids(), after, `${order}: a retry hands the same list`);
    void album;
  }
  // A left-out photoGuid that left the album is shown again under the same name.
  const { call, pair, album } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  album.photos().push({ guid: "legacy-abcdef", taken: "2022-01-01", width: 10, height: 10, file: "/nowhere/l.jpg", bytes: 1 });
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: "legacy-abcdef", scope: "device" } });
  album.remove("legacy-abcdef");
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/unhide", { token: TOKEN_A, body: { photo: "legacy-abcdef", scope: "device" } })).body.photo, "LEGACYABCDEF");
  assert.equal((await call("GET", "/api/v2/frames")).body.hidden.length, 0, "shown again: nothing left out");
});

test("frames: hide a photo (Codex round 4 on #77): a restart, a choice then a hide by date, the place itself left out, and a name that ends like an image id", async (t) => {
  const { call, pair, frames, dir, clock } = await stack(t, { photos: 4 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const ids = async () => (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
  const hide = (/** @type {string} */ photo) => call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo, scope: "device" } });
  // Shuffled: the frame stands on X; X left out; then another photo (P) left out before it moves: each time the
  // list is the one it had, without what is left out (left-out photos keep their place in the round).
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { order: "random" } } });
  const first = await ids();
  const X = first[3];
  await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: `${X}-abcdef` } });
  const atX = await ids();
  await hide(X);
  const withoutX = await ids();
  assert.deepEqual(withoutX, atX.filter((/** @type {string} */ id) => id !== X));
  const P = withoutX[1];
  await hide(P);
  assert.deepEqual(await ids(), withoutX.filter((/** @type {string} */ id) => id !== P), "a second photo left out: the same list without it");
  // A restart reads the same playlist state back, so the sync after it hands the same list (the builder needs nothing else).
  await ids();
  await frames.clients.save();
  const again = new FrameClients({ dir, clock, logger: quiet });
  await again.load();
  const strip = (/** @type {any} */ playlist) => JSON.parse(JSON.stringify({ ...playlist, handedAt: undefined }));
  assert.deepEqual(strip(again.get("inkplate6").playlist), strip(frames.clients.get("inkplate6").playlist), "the playlist survives a restart");

  // By date, after a choice: the frame shows the chosen photo, then it is left out: the list goes on by date after it.
  const { call: call2, pair: pair2 } = await stack(t, { photos: 4 });
  await pair2("inkplate6", "inkplate", TOKEN_A);
  const ids2 = async () => (await call2("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
  // By date: D0 D1 D2 D3 (2010), B (2021), A (2023), C (2024). Show D1, choose B, show B, leave B out: A, C come next.
  await call2("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: "00000001DDDD40008000000000000000-abcdef" } });
  await ids2();
  await call2("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: "22222222-BBBB-4000-8000-000000000002" } });
  assert.equal((await ids2())[0], "22222222BBBB40008000000000000002");
  await call2("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: "22222222BBBB40008000000000000002-abcdef" } });
  await call2("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: "22222222-BBBB-4000-8000-000000000002", scope: "device" } });
  assert.deepEqual((await ids2()).slice(0, 2), ["11111111AAAA40008000000000000001", "33333333CCCC40008000000000000003"]);

  // A name that ends like an image id is its own photo: left out and shown again (also twice, after it left the album)
  // without touching the photo whose name is its beginning.
  const { call: call3, pair: pair3, album: album3 } = await stack(t);
  await pair3("inkplate6", "inkplate", TOKEN_A);
  for (const guid of ["legacy", "legacy-abcdef"]) album3.photos().push({ guid, taken: "2022-01-01", width: 10, height: 10, file: "/nowhere/l.jpg", bytes: 1 });
  for (const photo of ["legacy", "legacy-abcdef"]) await call3("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo, scope: "device" } });
  album3.remove("legacy-abcdef");
  for (let i = 0; i < 2; i += 1) await call3("POST", "/api/v2/clients/inkplate6/unhide", { token: TOKEN_A, body: { photo: "legacy-abcdef", scope: "device" } });
  assert.deepEqual((await call3("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ h) => h.guid), ["legacy"]);
});

test("frames: hide a photo (Codex round 5 on #77, OMARCHY-IPAD on 2.3.0): an image id of any album photo; a chosen photo left out is taken back as the page takes it back; the iPad's unhide all clears its own entry; the lists ride on /commands and wake its wait", async (t) => {
  // An image id of an album photo whose guid is no UUID is that photo.
  {
    const { call, pair, album } = await stack(t);
    await pair("inkplate6", "inkplate", TOKEN_A);
    album.photos().push({ guid: "legacy-abcdef", taken: "2022-01-01", width: 10, height: 10, file: "/nowhere/l.jpg", bytes: 1 });
    const id = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id).find((/** @type {string} */ i) => i.startsWith("legacyabcdef-"));
    assert.equal((await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: id, scope: "device" } })).body.photo, "legacy-abcdef");
    const after = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id);
    assert.equal(after.some((/** @type {string} */ i) => i.startsWith("legacyabcdef-")), false, "left out");
  }
  // A photo chosen to come next, handed out, then left out before the frame moved: the next list is the one a
  // cancel in the page gives, without that photo.
  const run = async (/** @type {"hide"|"cancel"} */ how) => {
    const { call, pair } = await stack(t, { photos: 4 });
    await pair("inkplate6", "inkplate", TOKEN_A);
    await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { order: "random" } } });
    const ids = async () => (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
    const first = await ids();
    await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: { showing: `${first[2]}-abcdef` } });
    const before = await ids();
    const chosen = before[3];
    await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: chosen } });
    assert.equal((await ids())[0], chosen);
    if (how === "hide") await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: `${chosen}-abcdef`, scope: "device" } });
    else await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: null } });
    return { list: await ids(), chosen, next: (await call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "inkplate6").next };
  };
  const hidden = await run("hide");
  const cancelled = await run("cancel");
  assert.deepEqual(hidden.list, cancelled.list.filter((/** @type {string} */ id) => id !== hidden.chosen));
  assert.equal(hidden.next ?? null, null, "no choice shown any more");
  // The iPad: unhide with scope all clears every frame's entry and its own; another frame's own stays.
  const { call, pair } = await stack(t, { photos: 3 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const B = "22222222-BBBB-4000-8000-000000000002";
  await call("POST", "/api/v2/clients/ipad-wz/hide", { token: TOKEN_B, body: { photo: B, scope: "device" } });
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: B, scope: "device" } });
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: B, scope: "all" } });
  await call("POST", "/api/v2/clients/ipad-wz/unhide", { token: TOKEN_B, body: { photo: B, scope: "all" } });
  const left = (await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ h) => [h.scope, h.frame]);
  assert.deepEqual(left, [["frame", "inkplate6"]], "the iPad's own entry went with every frame's; the inkplate's stays");
  // The lists ride on /commands, and a change wakes a waiting poll at once (the clock is manual: only a wake ends it).
  const waiting = call("GET", "/api/v2/clients/ipad-wz/commands?wait=30", { token: TOKEN_B });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: B, scope: "all" } });
  const woke = await waiting;
  assert.deepEqual([woke.status, woke.body.commands, woke.body.hidden.all], [200, [], [B]]);
  assert.equal((await call("GET", "/api/v2/clients/inkplate6/commands?wait=0", { token: TOKEN_A })).body.hidden, undefined, "an inkplate gets no lists (its playlist leaves the photos out)");
});

test("frames: settings and pairing survive a restart", async (t) => {
  const { call, pair, frames, dir, clock } = await stack(t);
  await pair("ipad-wz", "ipad", TOKEN_B);
  // A frame that has not said it takes set yet refuses the settings, and the name and room stay as they were (Codex round 2 on #75).
  const early = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { displayName: "Early", room: "Office", settings: { interval: 60 } } });
  assert.equal(early.status >= 400, true);
  const untouched = (await call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "ipad-wz");
  assert.deepEqual([untouched.displayName, untouched.room], ["", ""]);
  await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { displayName: "Wohnzimmer" } });
  // The room (Display Admin, PIXD-138): trimmed, shown in the view, "" for none; a non-text or a long one is refused.
  const roomed = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { room: "  Wohnzimmer  " } });
  assert.deepEqual([roomed.status, roomed.body.room, roomed.body.displayName], [200, "Wohnzimmer", "Wohnzimmer"]);
  for (const room of [7, "x".repeat(41)]) {
    const bad = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { room } });
    assert.deepEqual([bad.status, bad.body.code], [400, "invalid_request"]);
  }
  assert.equal((await call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "ipad-wz").room, "Wohnzimmer");
  // A refused patch changes nothing of it (Codex round 1 on #75): not the room, not the name.
  const mixed = await call("PATCH", "/api/v2/frames/clients/ipad-wz", { body: { displayName: "Other", room: "Office", settings: { no_such_setting: true } } });
  assert.equal(mixed.status, 400);
  const after = (await call("GET", "/api/v2/frames")).body.clients.find((/** @type {any} */ c) => c.name === "ipad-wz");
  assert.deepEqual([after.room, after.displayName], ["Wohnzimmer", "Wohnzimmer"]);
  await call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body: { settings: { interval: 120 }, capabilities: { commands: ["next", "set"], settings: { interval: [60, 120] } } } });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await call("PATCH", "/api/v2/frames/clients/inkplate6", { body: { settings: { interval_min: 30 } } });
  await frames.clients.save();
  const again = new FramesService({ dir, clock, logger: quiet, album: fakeAlbum(), render: fakeRender(), zone: "Europe/Vienna" });
  await again.start();
  t.after(() => again.stop());
  const client = again.clients.authenticate("ipad-wz", TOKEN_B);
  assert.equal(client.displayName, "Wohnzimmer");
  assert.equal(client.room, "Wohnzimmer", "the room survives a restart");
  assert.equal(client.settings.interval, 120, "the frame's reported settings");
  assert.equal(again.clients.authenticate("inkplate6", TOKEN_A).room, "", "no room set: empty");
  const ink = again.clients.authenticate("inkplate6", TOKEN_A);
  assert.equal(ink.settings.interval_min, 30);
  assert.equal(ink.rev, 2);
});

test("frames: the controller serves the frames API and page from its data directory (main.js wiring)", async (t) => {
  const { startStack } = await import("../helpers/harness.js");
  const stack = await startStack(t);
  const overview = await fetch(`${stack.base}/api/v2/frames`);
  assert.equal(overview.status, 200);
  const body = /** @type {any} */ (await overview.json());
  assert.deepEqual([body.clients, body.pairing, body.album.set], [[], [], false]);
  const asked = await fetch(`${stack.base}/api/v2/clients/inkplate6/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN_A}` },
    body: JSON.stringify({ type: "inkplate", code: "482913" }),
  });
  assert.equal(asked.status, 202);
  assert.equal((await fetch(`${stack.base}/frames.html`)).status, 200);
});

test("frames: a carried-out command is on disk when the state that reports it is answered (no replay after a crash)", async (t) => {
  const { call, pair, dir } = await stack(t);
  await pair("ipad-wz", "ipad", TOKEN_B);
  await call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body: { capabilities: { commands: ["next"] } } });
  const sent = (await call("POST", "/api/v2/frames/clients/ipad-wz/commands", { body: { name: "next" } })).body;
  const answered = await call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body: { done: [sent.id] } });
  assert.equal(answered.status, 200);
  // Read the file as a restart would, at once, without waiting for any timer.
  const stored = JSON.parse(await readFile(join(dir, "clients.json"), "utf8"));
  assert.deepEqual(stored.clients["ipad-wz"].commands, []);
});

test("frames: every change of the left-out lists is one log line; a repeat says nothing (PIXD-144)", async (t) => {
  /** @type {string[]} */
  const lines = [];
  const logger = { ...quiet, info: (/** @type {string} */ line) => lines.push(line) };
  const { call, pair } = await stack(t, { logger });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const B = "22222222-BBBB-4000-8000-000000000002";
  const hidden = () => lines.filter((line) => /leaves out|shows again/.test(line));
  await call("POST", "/api/v2/clients/ipad-wz/hide", { token: TOKEN_B, body: { photo: B.toLowerCase(), scope: "all" } });
  await call("POST", "/api/v2/clients/ipad-wz/hide", { token: TOKEN_B, body: { photo: B, scope: "all" } });
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: B, scope: "device" } });
  await call("POST", "/api/v2/frames/hidden/show", { body: { photo: B, scope: "all" } });
  await call("POST", "/api/v2/frames/hidden/show", { body: { photo: B, scope: "frame", frame: "inkplate6" } });
  await call("POST", "/api/v2/frames/hidden/show", { body: { photo: B, scope: "all" } });
  assert.deepEqual(hidden(), [
    `[Frames] ipad-wz leaves out ${B} of every frame (rev 1)`,
    `[Frames] inkplate6 leaves out ${B} of itself (rev 2)`,
    `[Frames] the page shows again ${B} on every frame (rev 3)`,
    `[Frames] the page shows again ${B} on inkplate6 (rev 4)`,
  ]);
  assert.ok(lines.every((line) => !line.includes(TOKEN_A) && !line.includes(TOKEN_B)), "no token in a line");
});

test("frames: OpenPaper looks, mixing alias, render progress and cache management", async (t) => {
  const { call, frames, album, pair } = await stack(t);
  const base = "/api/v2/frames";
  const path = base + "/clients/paper";
  const guid = album.photos()[1].guid;
  const photo = base + "/photos/" + guid + "/renders";
  const cache = base + "/render-cache";
  const look = path + "/photos/" + guid + "/look";
  const pause = Promise.withResolvers();
  const started = Promise.withResolvers();
  frames.deps.render.renderSpectraCard = async () => Buffer.from("card");
  frames.deps.render.renderSpectra = async (file, options, control) => {
    if (options.dither === "feedback") {
      control?.progress(0.5);
      started.resolve(undefined);
      await pause.promise;
    }
    return Buffer.from(file);
  };
  await call("POST", base + "/openpaper", { body: { name: "paper" } });
  const patch = (/** @type {Record<string,unknown>} */ settings) =>
    call("PATCH", path, { body: { settings } });
  for (const settings of [
    { look: "unknown" },
    { mixing: "spectra35" },
    { mixing: "print", dither: "feedback" },
    { custom_inks: ["purple"] },
    { brightness: 5 },
  ])
    assert.equal((await patch(settings)).status, 400);
  const settings = (
    await patch({ look: "vivid", mixing: "feedback", brightness: 1.1 })
  ).body.settings;
  assert.equal(settings.prepare, "mixtures");
  assert.equal(settings.saturation, 1.3);
  assert.equal(settings.brightness, 1.1);
  assert.equal(settings.dither, "feedback");
  const op = frames.openpaper;
  try {
    await started.promise;
    const queue = (await call("GET", cache)).body.queue;
    const job = queue.find(
      (/** @type {any} */ q) => q.guid === guid && q.mixing === "feedback",
    );
    assert.equal(job.frame, "paper");
    assert.equal(job.state, "rendering");
    assert.equal(job.progress, 0.5);
    // (PIXD-190 UI added what the page needs to name a job: its kind, what it is for and the day its photo was taken.)
    assert.deepEqual(Object.keys(job).sort(), [
      "etaMs",
      "frame",
      "guid",
      "id",
      "kind",
      "look",
      "mixing",
      "progress",
      "reason",
      "startedAt",
      "state",
      "taken",
    ]);
    const frame = (await call("GET", base)).body.clients[0];
    assert.equal(frame.render.mixing, "feedback");
    assert.equal(frame.render.progress, 0.5);
    assert.equal(frame.render.error, null);
  } finally {
    pause.resolve(undefined);
  }
  await Promise.all([...op.jobs.pending.values()].map((job) => job.work));
  const stats = (await call("GET", cache)).body;
  assert.ok(
    stats.entries >= 2 &&
      stats.photos >= 2 &&
      stats.bytes > 0 &&
      stats.limitBytes >= stats.bytes,
  );
  assert.ok(
    stats.recent.some(
      (/** @type {any} */ r) =>
        r.guid === guid && r.ok && r.mixing === "feedback" && r.ms >= 0,
    ),
  );
  const row = (await call("GET", photo)).body.find(
    (/** @type {any} */ v) => v.mixing === "feedback",
  );
  assert.equal(row.look, "vivid");
  assert.equal(row.kind, "photo");
  assert.deepEqual(row.frames, ["paper"]);
  assert.match(row.key, /^[a-f0-9]{64}$/);
  assert.ok(row.bytes > 0 && row.at > 0);
  assert.equal((await call("GET", base)).body.clients[0].render.state, "ready");
  assert.ok((await call("DELETE", photo)).body.deleted > 0);
  assert.deepEqual((await call("GET", photo)).body, []);
  assert.ok((await call("DELETE", cache)).body.deleted > 0);
  assert.equal((await call("GET", cache)).body.bytes, 0);
  assert.equal(
    (await call("PATCH", look, { body: { look: "unknown" } })).status,
    400,
  );
  assert.deepEqual((await call("PATCH", look, { body: { look: "bw" } })).body, {
    guid,
    look: "bw",
  });
  assert.equal(op.options("paper", guid).inks, "bw");
  assert.deepEqual((await call("PATCH", look, { body: { look: null } })).body, {
    guid,
    look: null,
  });
  assert.equal(op.options("paper", guid).look, "vivid");
  const reset = (await patch({ look: "natural" })).body.settings;
  assert.equal(reset.brightness, 1);
  // PIXD-193: Natural mixes with Feedback, on the ink mixtures that method works from.
  assert.deepEqual([reset.dither, reset.prepare], ["feedback", "mixtures"]);
  for (const [name, type, token] of /** @type {const} */ ([
    ["ink", "inkplate", TOKEN_A],
    ["pad", "ipad", TOKEN_B],
  ])) {
    await pair(name, type, token);
    assert.equal(
      (
        await call("PATCH", look.replace("/paper/", "/" + name + "/"), {
          body: { look: "bw" },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await call("PATCH", base + "/clients/" + name, {
          body: { settings: { look: "bw" } },
        })
      ).status,
      400,
    );
    assert.ok(!("photoLooks" in frames.clients.view(name)));
  }
});

// --- PIXD-190, the page's side of the OpenPaper renders: queue, failures, samples, the cache by photo, a comparison ---

/**
 * An OpenPaper frame "paper" over the fake album, with a stand-in renderer: a
 * render is its options as bytes, and `gate(options)` may hold or fail one.
 * The preview of a render is a real picture (a grey 1200 × 1600 PNG), so the
 * small pictures the page gets of it are made for real.
 *
 * @param {import('node:test').TestContext} t
 * @param {{gate?: (options: Record<string, any>, control: any) => Promise<void>|void}} [hooks]
 */
async function paperStack(t, hooks = {}) {
  const s = await stack(t);
  const { default: sharp } = await import("sharp");
  const panel = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: { r: 120, g: 130, b: 140 } } }).png().toBuffer();
  /** @type {Array<Record<string, any>>} */
  const rendered = [];
  s.frames.deps.render.renderSpectraCard = async () => Buffer.from("card");
  s.frames.deps.render.renderSpectra = async (/** @type {string} */ file, /** @type {Record<string, any>} */ options, /** @type {any} */ control) => {
    await hooks.gate?.(options, control);
    rendered.push({ ...options, file });
    return Buffer.from(JSON.stringify([file, options]));
  };
  s.frames.deps.render.renderSpectraComparison = async (/** @type {string} */ file, /** @type {Record<string, any>} */ options) => Buffer.from(JSON.stringify(["comparison", file, options]));
  s.frames.deps.render.spectraPreview = async () => panel;
  // A frame on the classic method, which is what these tests were written against: its own render is quick, and the
  // three research methods are the samples and the comparison. (A new frame is Natural, which mixes with Feedback
  // since PIXD-193; "frames: a new OpenPaper frame is Natural as Natural sets it" pins that.) The method is set in
  // the store before the frame's first warm-up, so its revision, its picture actions and its renders are a new
  // frame's: no settings change is on record.
  const op = /** @type {any} */ (s.frames.openpaper);
  /** Add such a frame: "paper", and a second one where a test needs two with the same settings. @param {string} name */
  const addPaper = async (name) => {
    op.prewarm = () => {};
    const made = await s.call("POST", "/api/v2/frames/openpaper", { body: { name } });
    assert.equal(made.status, 201);
    Object.assign(s.frames.clients.get(name).settings, { dither: "jarvis-judice-ninke", prepare: "calibrated" });
    delete op.prewarm;
    op.prewarm(name);
    return made;
  };
  const created = await addPaper("paper");
  const base = "/api/v2/frames";
  /** Every render that runs or waits is through. */
  const settled = async () => {
    for (let round = 0; round < 20 && s.frames.openpaper.jobs.pending.size; round++)
      await Promise.allSettled([...s.frames.openpaper.jobs.pending.values()].map((job) => job.work));
    // The jobs' own bookkeeping (recent, failures) follows the work in the same turn of the loop.
    await new Promise((done) => setImmediate(done));
  };
  const paper = async () => (await s.call("GET", base)).body.clients.find((/** @type {any} */ c) => c.name === "paper");
  const patch = (/** @type {Record<string, unknown>} */ settings) => s.call("PATCH", `${base}/clients/paper`, { body: { settings } });
  /** The frame wakes and fetches its picture as its firmware does: a probe without a validator, then the real GET. */
  const fetchPicture = async (/** @type {Record<string, string>} */ headers = {}) => {
    const wake = { Authorization: `Basic ${Buffer.from(`paper:${created.body.password}`).toString("base64")}`, "X-OpenPaper-Wakeup": "timer", "X-OpenPaper-Display": "epd13" };
    await s.call("GET", created.body.path, { headers: wake });
    return s.call("GET", created.body.path, { headers: { ...wake, ...headers } });
  };
  return { ...s, origin: s.base, base, rendered, settled, paper, patch, fetchPicture, addPaper };
}

test("PIXD-190 UI: the queue says what a render is for, outcomes and failures say what failed, and a failed render is tried again", async (t) => {
  let failing = true;
  const held = Promise.withResolvers();
  const running = Promise.withResolvers();
  const s = await paperStack(t, {
    gate: async (options, control) => {
      if (options.dither === "balance" && failing) throw Object.assign(new Error("rendering took longer than 60000 ms"), { code: "RENDER_TIMEOUT" });
      if (options.dither === "feedback") {
        control?.progress(0.25);
        running.resolve(undefined);
        await held.promise;
      }
    },
  });
  await s.settled();
  // A render that runs: its kind, and what it is for (the frame's picture, or the one rendered ahead).
  await s.patch({ dither: "feedback" });
  await running.promise;
  try {
    const queue = (await s.call("GET", `${s.base}/render-cache`)).body.queue;
    assert.ok(queue.length >= 1);
    for (const job of queue) {
      assert.deepEqual(Object.keys(job).sort(), ["etaMs", "frame", "guid", "id", "kind", "look", "mixing", "progress", "reason", "startedAt", "state", "taken"]);
      assert.equal(job.kind, "photo");
      assert.ok(["current", "next"].includes(job.reason), job.reason);
      assert.match(job.taken, /^\d{4}-\d\d-\d\d$/);
    }
    assert.deepEqual([...new Set(queue.map((/** @type {any} */ job) => job.reason))].sort(), ["current", "next"]);
    assert.ok(queue.some((/** @type {any} */ job) => job.state === "rendering" && job.progress === 0.25));
  } finally {
    held.resolve(undefined);
  }
  await s.settled();

  // One that fails: the frame's next picture says so with its key; the cache's answer lists the failure and the outcome.
  await s.patch({ dither: "balance" });
  await s.settled();
  const failed = (await s.paper()).render;
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "Render timed out");
  assert.match(failed.id, /^[a-f0-9]{64}$/);
  const stats = (await s.call("GET", `${s.base}/render-cache`)).body;
  const failure = stats.failures.find((/** @type {any} */ f) => f.id === failed.id);
  assert.deepEqual(Object.keys(failure).sort(), ["at", "count", "error", "frame", "guid", "id", "kind", "look", "mixing", "taken"]);
  assert.deepEqual([failure.frame, failure.kind, failure.look, failure.mixing, failure.error, failure.count], ["paper", "photo", "natural", "balance", "Render timed out", 1]);
  assert.equal(failure.guid, failed.guid);
  assert.match(failure.taken, /^\d{4}-\d\d-\d\d$/);
  const outcome = stats.recent.find((/** @type {any} */ r) => r.id === failed.id);
  assert.deepEqual(Object.keys(outcome).sort(), ["at", "error", "frame", "guid", "id", "kind", "look", "mixing", "ms", "ok", "taken"]);
  assert.deepEqual([outcome.ok, outcome.frame, outcome.kind, outcome.error], [false, "paper", "photo", "Render timed out"]);
  const good = stats.recent.find((/** @type {any} */ r) => r.ok);
  assert.deepEqual(Object.keys(good).sort(), ["at", "frame", "guid", "id", "kind", "look", "mixing", "ms", "ok", "taken"]);

  // Tried again at once: within the retry delay nothing would render by itself.
  const before = s.rendered.length;
  s.frames.openpaper.prewarm("paper");
  await s.settled();
  assert.equal(s.rendered.length, before, "the retry delay holds a failed render back");
  failing = false;
  for (const bad of ["nope", "0".repeat(64)])
    assert.deepEqual([(await s.call("POST", `${s.base}/renders/${bad}/retry`)).status], [404], bad);
  const retried = await s.call("POST", `${s.base}/renders/${failed.id}/retry`);
  assert.deepEqual([retried.status, retried.body], [200, { ok: true }]);
  await s.settled();
  assert.equal((await s.paper()).render.state, "ready");
  const after = (await s.call("GET", `${s.base}/render-cache`)).body;
  assert.equal(after.failures.some((/** @type {any} */ f) => f.id === failed.id), false);
  assert.equal(after.recent.find((/** @type {any} */ r) => r.id === failed.id).ok, true);
  // Nothing failed any more: there is nothing to try again.
  assert.equal((await s.call("POST", `${s.base}/renders/${failed.id}/retry`)).status, 404);
});

test("PIXD-190 UI: samples of the frame's photo in every look and method are the renders choosing them would use; small pictures of a render by its key", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  const route = `${s.base}/clients/paper/samples`;
  for (const query of ["?methods=2", "?methods=1&look=vivid", "?photo=x"]) assert.equal((await s.call("GET", route + query)).status, 400, query);
  await s.pair("ink", "inkplate", TOKEN_A);
  assert.equal((await s.call("GET", `${s.base}/clients/ink/samples`)).status, 409);
  assert.equal((await s.call("GET", `${s.base}/clients/nobody/samples`)).status, 404);

  // The nine looks. Asking starts what is missing, as samples; the selected look is the frame's own picture.
  const first = (await s.call("GET", route)).body;
  assert.deepEqual(Object.keys(first).sort(), ["guid", "looks", "taken", "turn"]);
  assert.deepEqual(Object.keys(first.looks), ["natural", "vivid", "bw", "poster", "ink", "twotone", "twotone-warm", "newspaper", "grain"]);
  assert.equal(first.turn, 0);
  assert.match(first.taken, /^\d{4}-\d\d-\d\d$/);
  const frame = await s.paper();
  assert.equal(first.guid, frame.render.guid, "the photo of the frame's next picture");
  assert.equal(first.looks.natural.id, frame.render.id, "the selected look is the frame's own render");
  for (const sample of Object.values(first.looks)) {
    assert.deepEqual(Object.keys(sample).sort(), ["error", "etaMs", "id", "progress", "state"]);
    assert.match(sample.id, /^[a-f0-9]{64}$/);
  }
  assert.equal(new Set(Object.values(first.looks).map((/** @type {any} */ sample) => sample.id)).size, 9, "nine different renders");
  const queued = (await s.call("GET", `${s.base}/render-cache`)).body.queue;
  assert.ok(queued.length >= 1 && queued.every((/** @type {any} */ job) => job.reason === "sample" && job.frame === "paper"), JSON.stringify(queued.map((/** @type {any} */ job) => job.reason)));
  await s.settled();
  const looks = (await s.call("GET", route)).body.looks;
  assert.ok(Object.values(looks).every((/** @type {any} */ sample) => sample.state === "ready" && sample.progress === 1), JSON.stringify(looks));

  // With the methods: in the first two minutes after a start the three expensive ones are not started by a sample.
  const early = (await s.call("GET", `${route}?methods=1`)).body;
  assert.deepEqual(Object.keys(early.methods), ["jarvis-judice-ninke", "floyd-steinberg", "atkinson", "sierra-2", "feedback", "balance", "print", "none", "bayer", "blue-noise"]);
  assert.equal(early.methods["jarvis-judice-ninke"].id, early.looks.natural.id, "the selected method is the frame's own render too");
  await s.settled();
  const held = (await s.call("GET", `${route}?methods=1`)).body.methods;
  assert.deepEqual(["feedback", "balance", "print"].map((m) => held[m].state), ["missing", "missing", "missing"]);
  assert.ok(["floyd-steinberg", "atkinson", "sierra-2", "none", "bayer", "blue-noise"].every((m) => held[m].state === "ready"));
  // (Awaited: a page's question holds its samples for a while, so a timer is due inside these two minutes, and the
  // manual clock is only where it was sent once its timers ran.)
  await s.clock.advance(121_000);
  await s.call("GET", `${route}?methods=1`);
  await s.settled();
  const methods = (await s.call("GET", `${route}?methods=1`)).body.methods;
  assert.ok(Object.values(methods).every((/** @type {any} */ sample) => sample.state === "ready"), JSON.stringify(methods));
  // A research sample was rendered with the preparation the method brings, like a PATCH of the method.
  assert.ok(s.rendered.some((options) => options.dither === "feedback" && options.prepare === "mixtures" && options.look === "natural"));

  // Choosing what a sample shows finds its render: the same key, ready at once, nothing rendered again.
  const count = s.rendered.length;
  assert.equal((await s.patch({ look: "vivid", accent: "red" })).status, 200);
  await s.settled();
  const vivid = await s.paper();
  assert.equal(vivid.render.id, looks.vivid.id);
  assert.equal(vivid.render.state, "ready");
  assert.equal((await s.patch({ dither: "feedback" })).status, 200);
  await s.settled();
  // (Vivid with Feedback is a new picture: the method samples were made under Natural.)
  // Back to the frame as it started: Natural with the classic method, set with the look (controls in the same
  // request win over the preset, which is Feedback since PIXD-193).
  const start = { look: "natural", accent: "red", dither: "jarvis-judice-ninke" };
  assert.equal((await s.patch(start)).status, 200);
  assert.equal((await s.patch({ dither: "balance" })).status, 200);
  await s.settled();
  assert.equal((await s.paper()).render.id, methods.balance.id);
  const mine = /** @type {any} */ (s.album.photo(first.guid)).file;
  assert.equal(s.rendered.filter((options) => options.dither === "balance" && options.file === mine).length, 1, "Balance was rendered once for this photo: as a sample");
  assert.ok(s.rendered.length > count);

  // A tone change is the frame's own picture alone: the selected look follows it, the methods stay the look's own
  // (compared on equal terms, and not rendered anew with every move of a slider).
  await s.patch(start);
  await s.settled();
  const calm = (await s.call("GET", `${route}?methods=1`)).body;
  assert.equal(calm.looks.natural.id, looks.natural.id);
  assert.deepEqual(calm.methods, methods);
  await s.patch({ brightness: 1.15 });
  const toned = (await s.call("GET", `${route}?methods=1`)).body;
  assert.notEqual(toned.looks.natural.id, looks.natural.id, "the selected look is the frame's picture, fine-tuning included");
  assert.equal(toned.looks.natural.id, (await s.paper()).render.id);
  assert.equal(toned.looks.vivid.id, looks.vivid.id);
  assert.deepEqual(Object.fromEntries(Object.entries(toned.methods).map(([method, sample]) => [method, /** @type {any} */ (sample).id])), Object.fromEntries(Object.entries(methods).map(([method, sample]) => [method, /** @type {any} */ (sample).id])));
  await s.settled();
  // The two-tone sample carries the frame's colour, as choosing the look from the page does.
  await s.patch({ look: "natural", accent: "blue" });
  const blue = (await s.call("GET", route)).body.looks;
  assert.notEqual(blue.twotone.id, looks.twotone.id);
  assert.equal(blue.vivid.id, looks.vivid.id, "a look without the colour is the same render");
  await s.settled();
  await s.patch({ look: "twotone", accent: "blue" });
  assert.equal((await s.paper()).render.id, blue.twotone.id);

  // Small pictures of a render: the panel from a distance, and its dots; upright by the turn.
  const { default: sharp } = await import("sharp");
  const id = looks.vivid.id;
  const view = await s.call("GET", `${s.base}/renders/${id}.webp`);
  assert.equal(view.status, 200);
  assert.equal(view.headers.get("content-type"), "image/webp");
  assert.equal(view.headers.get("cache-control"), "private, max-age=31536000, immutable");
  const upright = await sharp(view.body).metadata();
  assert.deepEqual([upright.format, upright.width, upright.height], ["webp", 480, 640]);
  const across = await sharp((await s.call("GET", `${s.base}/renders/${id}.webp?turn=90`)).body).metadata();
  assert.deepEqual([across.width, across.height], [640, 480]);
  const dots = await s.call("GET", `${s.base}/renders/${id}.png?turn=270`);
  assert.equal(dots.headers.get("content-type"), "image/png");
  const crop = await sharp(dots.body).metadata();
  assert.deepEqual([crop.format, crop.width, crop.height], ["png", 28, 28]);
  assert.equal((await s.call("GET", `${s.base}/renders/${id}.webp`, { headers: { "If-None-Match": /** @type {string} */ (view.headers.get("etag")) } })).status, 304);
  for (const [path, status] of /** @type {Array<[string, number]>} */ ([
    [`${id}.webp?turn=45`, 400],
    [`${id}.jpg`, 404],
    [`${"0".repeat(64)}.webp`, 404],
    ["short.png", 404],
  ]))
    assert.equal((await s.call("GET", `${s.base}/renders/${path}`)).status, status, path);
});

test("PIXD-190 UI: the cache by photo in pages, the chooser's photos with their renders, and what each look sets", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  await s.call("GET", `${s.base}/clients/paper/samples`);
  await s.settled();
  const frame = await s.paper();
  const route = `${s.base}/render-cache/photos`;
  for (const query of ["?limit=0", "?limit=61", "?offset=-1", "?offset=1.5", "?limit=ten"]) assert.equal((await s.call("GET", route + query)).status, 400, query);
  const all = (await s.call("GET", route)).body;
  assert.deepEqual(Object.keys(all).sort(), ["limit", "offset", "photos", "total"]);
  assert.deepEqual([all.offset, all.limit], [0, 20]);
  const stats = (await s.call("GET", `${s.base}/render-cache`)).body;
  assert.equal(all.total, stats.photos);
  assert.equal(all.photos.reduce((/** @type {number} */ n, /** @type {any} */ photo) => n + photo.bytes, 0), stats.bytes);
  assert.equal(all.photos.reduce((/** @type {number} */ n, /** @type {any} */ photo) => n + photo.renders.length, 0), stats.entries);
  // The largest first: the frame's photo has its nine looks, the photo rendered ahead one.
  const [largest, ...rest] = all.photos;
  assert.equal(largest.guid, frame.render.guid);
  assert.equal(largest.renders.length, 9);
  assert.ok(rest.every((/** @type {any} */ photo) => photo.bytes <= largest.bytes));
  for (const photo of all.photos) {
    assert.deepEqual(Object.keys(photo).sort(), ["bytes", "guid", "renders", "taken"]);
    for (const render of photo.renders) assert.deepEqual(Object.keys(render).sort(), ["at", "bytes", "frames", "key", "kind", "look", "mixing"]);
  }
  assert.deepEqual(largest.renders.filter((/** @type {any} */ render) => render.frames.length).map((/** @type {any} */ render) => [render.look, render.frames]), [["natural", ["paper"]]]);
  const page = (await s.call("GET", `${route}?offset=1&limit=1`)).body;
  assert.deepEqual([page.total, page.offset, page.limit, page.photos.length], [all.total, 1, 1, 1]);
  assert.equal(page.photos[0].guid, all.photos[1].guid);
  assert.deepEqual((await s.call("GET", `${route}?offset=99`)).body.photos, []);

  // The chooser's list: the frame's photos as before, and beside them the renders of those that have any.
  const chooser = (await s.call("GET", `${s.base}/clients/paper/photos`)).body;
  assert.deepEqual(Object.keys(chooser).sort(), ["photos", "renders"]);
  assert.ok(chooser.photos.every((/** @type {any} */ photo) => Object.keys(photo).sort().join() === "guid,taken"));
  assert.deepEqual(Object.keys(chooser.renders).sort(), all.photos.map((/** @type {any} */ photo) => photo.guid).sort());
  const mine = chooser.renders[frame.render.guid];
  assert.deepEqual(Object.keys(mine[0]).sort(), ["fits", "kind", "look", "mixing"]);
  assert.deepEqual(mine.filter((/** @type {any} */ render) => render.fits).map((/** @type {any} */ render) => render.look), ["natural"]);
  await s.patch({ look: "grain", accent: "red" });
  const grain = (await s.call("GET", `${s.base}/clients/paper/photos`)).body.renders[frame.render.guid];
  assert.deepEqual(grain.filter((/** @type {any} */ render) => render.fits).map((/** @type {any} */ render) => [render.look, render.mixing]), [["grain", "blue-noise"]]);
  // Another frame type's list is as it was.
  await s.pair("ink", "inkplate", TOKEN_A);
  assert.deepEqual(Object.keys((await s.call("GET", `${s.base}/clients/ink/photos`)).body), ["photos"]);

  // What each look sets, once per type: the page says what was changed from it.
  const types = (await s.call("GET", s.base)).body.types;
  assert.deepEqual(Object.keys(types.openpaper.looks), ["natural", "vivid", "bw", "poster", "ink", "twotone", "twotone-warm", "newspaper", "grain"]);
  assert.deepEqual(types.openpaper.looks.vivid, { inks: "calibrated", accent: "red", custom_inks: ["blue", "green", "red", "yellow"], prepare: "calibrated", brightness: 1, contrast: 1.1, saturation: 1.3, optimize: false, serpentine: true, dither: "jarvis-judice-ninke" });
  assert.equal(types.openpaper.looks.newspaper.dither, "bayer");
  assert.equal("looks" in types.inkplate, false);
});

test("PIXD-191: a picture change's view is {id, kind, at, sentAt, deliveredAt, status}: pending, sent with the time of the fetch that carried it, delivered when a later fetch names that answer", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  /** @returns {Promise<any[]>} */
  const changes = async () => (await s.paper()).pictureActions;
  await s.patch({ dither: "atkinson" });
  const changedAt = s.clock.now();
  assert.deepEqual(await changes(), [{ id: 1, kind: "Settings: dither", at: changedAt, sentAt: null, deliveredAt: null, status: "pending" }]);
  // The frame fetches: its answer carries the change. Nothing yet says the frame has it.
  await s.clock.advance(60_000);
  const sentAt = s.clock.now();
  const first = await s.fetchPicture();
  assert.equal(first.status, 200);
  assert.deepEqual(await changes(), [{ id: 1, kind: "Settings: dither", at: changedAt, sentAt, deliveredAt: null, status: "sent" }]);
  // A change made after that fetch waits beside the one that went out with it: two states at once.
  await s.clock.advance(30_000);
  await s.call("POST", `${s.base}/clients/paper/next`, { body: { step: 1 } });
  const nextAt = s.clock.now();
  assert.deepEqual((await changes()).map((change) => [change.id, change.kind, change.status, change.sentAt]), [[1, "Settings: dither", "sent", sentAt], [2, "Next photo", "pending", null]]);
  // The next fetch names the first answer: delivered. Its own answer carries the second change.
  await s.clock.advance(60_000);
  const deliveredAt = s.clock.now();
  const second = await s.fetchPicture({ "If-None-Match": /** @type {string} */ (first.headers.get("etag")) });
  assert.equal(second.status, 200);
  assert.deepEqual(await changes(), [
    { id: 1, kind: "Settings: dither", at: changedAt, sentAt, deliveredAt, status: "delivered" },
    { id: 2, kind: "Next photo", at: nextAt, sentAt: deliveredAt, deliveredAt: null, status: "sent" },
  ]);
  // The same shape in the answer of the routes that return the frame view, as their contract and the README say.
  const mode = await s.call("POST", `${s.base}/clients/paper/test-mode`, { body: { enabled: false } });
  assert.deepEqual(mode.body.pictureActions, await changes());
  for (const change of await changes()) assert.deepEqual(Object.keys(change), ["id", "kind", "at", "sentAt", "deliveredAt", "status"]);
  const declared = new HttpServer({ port: 0, webRoot, logger: quiet });
  registerFrameRoutes(declared, /** @type {any} */ ({ clients: {} }));
  const route = declared.routes().find(({ method, path }) => method === "POST" && path === "/api/v2/frames/clients/:name/test-mode");
  assert.match(route?.meta.ok ?? "", /pictureActions: \[\{id, kind, at, sentAt, deliveredAt, status: pending\|sent\|delivered\|cancelled\}\]/);
  const readme = await readFile(resolve("README.md"), "utf8");
  assert.match(readme, /`pictureActions: \[\{id, kind, at, sentAt, deliveredAt, status: "pending"\|"sent"\|"delivered"\|"cancelled"\}\]` \(latest 16\)/);
  assert.match(readme, /`sent`[^.]*`sentAt`/, "the README says what sent means and where its time is");
});

test("PIXD-190 UI: a comparison on the frame says how it stands, and Back to the photos ends it without touching the frame's order", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  assert.equal((await s.paper()).comparison, null);
  // The frame has a photo; another one is chosen to come, and stays chosen through the comparison.
  assert.equal((await s.fetchPicture()).status, 200);
  const chosen = s.album.photos()[2].guid;
  await s.call("POST", `${s.base}/clients/paper/next`, { body: { photo: chosen } });
  await s.patch({ dither: "atkinson" });
  assert.equal((await s.call("POST", `${s.base}/clients/paper/comparison-card`)).status, 200);
  await s.settled();
  const sent = (await s.paper()).comparison;
  assert.deepEqual(Object.keys(sent).sort(), ["current", "deliveredAt", "error", "etaMs", "guid", "id", "methods", "offered", "progress", "state", "taken"]);
  assert.equal(sent.guid, chosen);
  assert.deepEqual([sent.methods, sent.current], [["feedback", "balance", "print", "atkinson"], "atkinson"], "the quarters' order, the last one the photo's own method");
  assert.deepEqual([sent.state, sent.offered, sent.deliveredAt, sent.error], ["ready", false, null, null]);
  assert.match(sent.id, /^[a-f0-9]{64}$/);
  // The frame fetches it: offered. Its next request names it: delivered.
  s.clock.advance(60_000);
  const offered = await s.fetchPicture();
  assert.equal(offered.status, 200);
  assert.deepEqual([(await s.paper()).comparison.offered, (await s.paper()).comparison.deliveredAt], [true, null]);
  s.clock.advance(60_000);
  assert.equal((await s.fetchPicture({ "If-None-Match": /** @type {string} */ (offered.headers.get("etag")) })).status, 304);
  assert.equal(typeof (await s.paper()).comparison.deliveredAt, "number");

  // Back to the photos: the comparison ends, as a page picture action; the chosen photo is still to come.
  for (const [name, status] of /** @type {Array<[string, number]>} */ ([["nobody", 404]])) assert.equal((await s.call("DELETE", `${s.base}/clients/${name}/comparison-card`)).status, status);
  const ended = await s.call("DELETE", `${s.base}/clients/paper/comparison-card`);
  assert.deepEqual([ended.status, ended.body], [200, { ok: true, ended: true }]);
  const back = await s.paper();
  assert.equal(back.comparison, null);
  assert.equal(back.testCard, false);
  assert.deepEqual([back.pictureActions.at(-1).kind, back.pictureActions.at(-1).status], ["Photo again", "pending"]);
  assert.equal((await s.call("GET", s.base)).body.render.frames.paper.next.guid, chosen);
  assert.deepEqual((await s.call("DELETE", `${s.base}/clients/paper/comparison-card`)).body, { ok: true, ended: false });
  // A plain test card is not a comparison: it stays.
  await s.call("POST", `${s.base}/clients/paper/test-card`);
  assert.deepEqual((await s.call("DELETE", `${s.base}/clients/paper/comparison-card`)).body, { ok: true, ended: false });
  assert.equal((await s.paper()).testCard, true);
  await s.pair("ink", "inkplate", TOKEN_A);
  assert.equal((await s.call("DELETE", `${s.base}/clients/ink/comparison-card`)).status, 409);
  // The answer of a change carries the comparison too.
  await s.call("POST", `${s.base}/clients/paper/comparison-card`);
  assert.equal((await s.patch({ contrast: 1.05 })).body.comparison.guid, chosen);
});

test("PIXD-190 UI r2 (A4, B1): a comparison's fetch and acknowledgement are its own render's; its quarters never show a method twice", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  assert.equal((await s.fetchPicture()).status, 200);
  await s.patch({ dither: "atkinson" });
  await s.call("POST", `${s.base}/clients/paper/comparison-card`);
  await s.settled();
  // The frame fetches the comparison and names it at its next request: on the frame.
  s.clock.advance(60_000);
  const offered = await s.fetchPicture();
  assert.equal(offered.status, 200);
  s.clock.advance(60_000);
  assert.equal((await s.fetchPicture({ "If-None-Match": /** @type {string} */ (offered.headers.get("etag")) })).status, 304);
  const shown = (await s.paper()).comparison;
  assert.deepEqual([shown.state, shown.offered, typeof shown.deliveredAt], ["ready", true, "number"]);
  // A setting that changes its pixels makes it another render. Nothing the frame did with the earlier one is said of
  // this one: not fetched, not acknowledged, whatever is on the panel (A4: an old acknowledgement read as "on the frame").
  let held = Promise.withResolvers();
  s.frames.deps.render.renderSpectraComparison = async (/** @type {string} */ file, /** @type {Record<string, any>} */ options) => {
    await held.promise;
    return Buffer.from(JSON.stringify(["comparison", file, options]));
  };
  await s.patch({ contrast: 1.1 });
  const anew = (await s.paper()).comparison;
  assert.notEqual(anew.id, shown.id);
  assert.deepEqual([anew.offered, anew.deliveredAt, ["queued", "rendering"].includes(anew.state)], [false, null, true], JSON.stringify(anew));
  held.resolve(undefined);
  await s.settled();
  assert.deepEqual([(await s.paper()).comparison.state, (await s.paper()).comparison.offered, (await s.paper()).comparison.deliveredAt], ["ready", false, null], "rendered, and still to be fetched");
  // The frame fetches the new one: offered. Its next request names it: delivered, with that moment.
  s.clock.advance(60_000);
  const second = await s.fetchPicture({ "If-None-Match": /** @type {string} */ (offered.headers.get("etag")) });
  assert.equal(second.status, 200);
  assert.notEqual(second.headers.get("etag"), offered.headers.get("etag"));
  assert.deepEqual([(await s.paper()).comparison.offered, (await s.paper()).comparison.deliveredAt], [true, null]);
  s.clock.advance(60_000);
  const before = s.clock.now();
  assert.equal((await s.fetchPicture({ "If-None-Match": /** @type {string} */ (second.headers.get("etag")) })).status, 304);
  const again = (await s.paper()).comparison;
  assert.equal(again.id, anew.id);
  assert.ok(again.offered && again.deliveredAt >= before, JSON.stringify(again));

  // B1: with one of the three research methods as the photo's own, the last quarter is the method until now, and
  // `current` says which quarter is the photo's. Rendered so, too (test/frames/spectra-v3.test.js).
  for (const [dither, methods] of /** @type {Array<[string, string[]]>} */ ([
    ["feedback", ["feedback", "balance", "print", "jarvis-judice-ninke"]],
    ["balance", ["feedback", "balance", "print", "jarvis-judice-ninke"]],
    ["print", ["feedback", "balance", "print", "jarvis-judice-ninke"]],
    ["jarvis-judice-ninke", ["feedback", "balance", "print", "jarvis-judice-ninke"]],
    ["bayer", ["feedback", "balance", "print", "bayer"]],
  ])) {
    const view = (await s.patch({ dither })).body.comparison;
    assert.deepEqual([view.methods, view.current], [methods, dither], dither);
    assert.equal(new Set(view.methods).size, 4, dither);
  }
  // A look of the photo's own sets its method: that is the one compared as "current", whatever the frame's is.
  await s.patch({ dither: "feedback" });
  const guid = (await s.paper()).comparison.guid;
  assert.equal((await s.call("PATCH", `${s.base}/clients/paper/photos/${guid}/look`, { body: { look: "newspaper" } })).status, 200);
  const own = (await s.paper()).comparison;
  assert.deepEqual([own.methods, own.current], [["feedback", "balance", "print", "bayer"], "bayer"]);
  await s.settled();
});

test("PIXD-190 UI r2 (A3): ending a comparison stops its render, waiting or running; so does anything else that gives the frame another picture; a render another frame shares stays", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  const jobs = s.frames.openpaper.jobs;
  /** A comparison render that runs until it is let go or cancelled, as the pool cancels one. @type {Array<{options: Record<string, any>, cancelled: boolean[], done: PromiseWithResolvers<void>}>} */
  const running = [];
  s.frames.deps.render.renderSpectraComparison = async (/** @type {string} */ file, /** @type {Record<string, any>} */ options, /** @type {any} */ control) => {
    const mine = { options, cancelled: /** @type {boolean[]} */ ([]), done: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()) };
    running.push(mine);
    control.progress(0.6);
    control.cancel = (/** @type {boolean} */ stopping = false) => {
      mine.cancelled.push(stopping);
      // The pool keeps a render that is past halfway, unless it is told to stop for good.
      if (stopping) mine.done.reject(Object.assign(new Error("render cancelled"), { code: "POOL_UNAVAILABLE" }));
    };
    await mine.done.promise;
    return Buffer.from(JSON.stringify(["comparison", file, options]));
  };
  const comparisons = () => [...jobs.pending.values()].filter((job) => job.kind === "comparison");
  const started = async (/** @type {number} */ n) => {
    for (let round = 0; round < 50 && running.length < n; round++) await new Promise((done) => setImmediate(done));
    assert.equal(running.length, n);
  };

  // Cancel from the page while the four quarters render (asked for interactively: nothing else may stop it).
  assert.equal((await s.call("POST", `${s.base}/clients/paper/comparison-card`)).status, 200);
  await started(1);
  assert.deepEqual([comparisons().length, comparisons()[0].control.background, (await s.paper()).comparison.state], [1, false, "rendering"]);
  const ended = await s.call("DELETE", `${s.base}/clients/paper/comparison-card`);
  assert.deepEqual(ended.body, { ok: true, ended: true });
  await s.settled();
  assert.deepEqual([running[0].cancelled.includes(true), comparisons().length], [true, 0], "stopped for good, past halfway too: it held the one worker for a picture nobody gets");
  assert.equal(jobs.failures.size, 0, "a render taken back is no failure");
  assert.equal((await s.call("GET", `${s.base}/render-cache`)).body.recent.some((/** @type {any} */ row) => row.kind === "comparison"), false);
  assert.equal((await s.paper()).comparison, null);

  // A comparison that only waits (not in the renderer yet) stops as well: it never starts.
  let enter = Promise.withResolvers();
  const geometry = s.frames.openpaper.deps.geometry;
  s.frames.openpaper.deps.geometry = async (...args) => {
    await enter.promise;
    return geometry(...args);
  };
  await s.call("POST", `${s.base}/clients/paper/comparison-card`);
  await new Promise((done) => setImmediate(done));
  assert.equal(comparisons().length, 1);
  await s.call("DELETE", `${s.base}/clients/paper/comparison-card`);
  enter.resolve(undefined);
  await s.settled();
  assert.deepEqual([running.length, comparisons().length, jobs.failures.size], [1, 0, 0], "it was never rendered");
  s.frames.openpaper.deps.geometry = geometry;

  // Another photo chosen while the comparison renders: the frame is to get that photo, the comparison's render stops.
  await s.call("POST", `${s.base}/clients/paper/comparison-card`);
  await started(2);
  assert.equal((await s.call("POST", `${s.base}/clients/paper/next`, { body: { step: 1 } })).status, 200);
  await s.settled();
  assert.deepEqual([running[1].cancelled.includes(true), comparisons().length], [true, 0]);
  // Sent anew with other settings: the earlier render is of a picture nobody gets any more; the new one runs.
  await s.call("POST", `${s.base}/clients/paper/comparison-card`);
  await started(3);
  await s.patch({ contrast: 1.2 });
  await started(4);
  for (let round = 0; round < 50 && comparisons().length > 1; round++) await new Promise((done) => setImmediate(done));
  assert.deepEqual([running[2].cancelled.includes(true), running[3].cancelled, comparisons().length], [true, [], 1]);
  assert.equal(comparisons()[0].key, (await s.paper()).comparison.id);
  // Someone else needs the same picture (a claim on its key, as a second frame with the same settings has one:
  // the two real frames are in the PIXD-192 test below): ending the comparison on the first leaves it running.
  jobs.hold("frame/other", "other", [comparisons()[0].key]);
  await s.call("DELETE", `${s.base}/clients/paper/comparison-card`);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual([running[3].cancelled, comparisons().length], [[], 1], "shared: kept");
  running[3].done.resolve();
  await s.settled();
  assert.equal(jobs.failures.size, 0);
});

test("PIXD-192 (1): a comparison two frames share is rendered once, goes on while one of them needs it, and stops when the last one ends it, whichever started it", async (t) => {
  const s = await paperStack(t);
  const second = await s.addPaper("paper2");
  assert.equal(second.status, 201);
  await s.settled();
  const jobs = s.frames.openpaper.jobs;
  /** @type {Array<{cancelled: boolean[], done: PromiseWithResolvers<void>}>} */
  const running = [];
  s.frames.deps.render.renderSpectraComparison = async (/** @type {string} */ file, /** @type {Record<string, any>} */ options, /** @type {any} */ control) => {
    const mine = { cancelled: /** @type {boolean[]} */ ([]), done: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()) };
    running.push(mine);
    control.progress(0.6);
    // As the pool does: past halfway it stops a render only for good, and says whether it did.
    control.cancel = (/** @type {boolean} */ stopping = false) => {
      mine.cancelled.push(stopping);
      if (!stopping) return false;
      mine.done.reject(Object.assign(new Error("render cancelled"), { code: "POOL_UNAVAILABLE" }));
      return true;
    };
    await mine.done.promise;
    return Buffer.from(JSON.stringify(["comparison", file, options]));
  };
  const comparisons = () => [...jobs.pending.values()].filter((job) => job.kind === "comparison" && !job.stopped);
  const turn = () => new Promise((done) => setImmediate(done));
  const until = async (/** @type {() => boolean} */ check) => {
    for (let round = 0; round < 2000 && !check(); round++) await turn();
  };
  const view = async (/** @type {string} */ name) => (await s.call("GET", s.base)).body.clients.find((/** @type {any} */ c) => c.name === name).comparison;
  const compare = (/** @type {string} */ name) => s.call("POST", `${s.base}/clients/${name}/comparison-card`);
  const end = (/** @type {string} */ name) => s.call("DELETE", `${s.base}/clients/${name}/comparison-card`);
  /** Both frames compare the same photo with the same settings: one picture, one render. @param {string} first @param {string} then @param {number} n */
  const both = async (first, then, n) => {
    assert.equal((await compare(first)).status, 200);
    await until(() => running.length === n);
    assert.equal((await compare(then)).status, 200);
    await until(() => jobs.claims(comparisons()[0].key).length === 2);
    const [a, b] = [await view("paper"), await view("paper2")];
    assert.deepEqual([a.id, a.state, comparisons().length, running.length], [b.id, "rendering", 1, n], "the same render for both");
    assert.deepEqual(jobs.claims(a.id).map((claim) => claim.frame).sort(), ["paper", "paper2"]);
  };

  // Ended on the frame that started it: the other frame still gets that picture. The gate's finding ran the other
  // way: once two frames shared a comparison, ending it on both left the render running, with no cancellation at all.
  await both("paper", "paper2", 1);
  assert.deepEqual((await end("paper")).body, { ok: true, ended: true });
  await turn();
  await turn();
  assert.deepEqual([running[0].cancelled, comparisons().length, (await view("paper")), (await view("paper2")).state], [[], 1, null, "rendering"], "paper2 needs it");
  assert.equal(comparisons()[0].frame, "paper2", "the queue says whose it is now");
  assert.deepEqual((await end("paper2")).body, { ok: true, ended: true });
  await until(() => comparisons().length === 0);
  assert.deepEqual([running[0].cancelled.includes(true), comparisons().length, jobs.failures.size], [true, 0, 0], "nobody needs it: stopped for good, past halfway too");
  await s.settled();
  assert.equal((await s.call("GET", `${s.base}/render-cache`)).body.recent.some((/** @type {any} */ row) => row.kind === "comparison"), false, "taken back, not failed");

  // The other way round, and the last one lets go by being given another photo instead of ending the comparison.
  await both("paper2", "paper", 2);
  await end("paper2");
  await turn();
  await turn();
  assert.deepEqual([running[1].cancelled, comparisons().length], [[], 1], "paper needs it");
  assert.equal((await s.call("POST", `${s.base}/clients/paper/next`, { body: { step: 1 } })).status, 200);
  await until(() => comparisons().length === 0);
  assert.deepEqual([running[1].cancelled.includes(true), comparisons().length, jobs.failures.size], [true, 0, 0]);
  await s.settled();
  await s.call("POST", `${s.base}/clients/paper/next`, { body: { photo: null } });
  await s.settled();

  // A frame that shares it is removed: its need goes with it, the other frame's stays; then that one ends it.
  await both("paper", "paper2", 3);
  assert.equal((await s.call("DELETE", `${s.base}/clients/paper2`)).status, 200);
  await turn();
  assert.deepEqual([running[2].cancelled, comparisons().length, jobs.claims(comparisons()[0].key).map((claim) => claim.frame)], [[], 1, ["paper"]]);
  await end("paper");
  await until(() => comparisons().length === 0);
  assert.equal(running[2].cancelled.includes(true), true);
  await s.settled();
  assert.deepEqual([jobs.failures.size, [...jobs.holders.values()].some((holder) => holder.frame === "paper2")], [0, false]);
});

test("PIXD-192 r2 (1): a comparison asked for again while its stopped render is still on its way out, and taken back before that one is gone (the frame removed, the comparison ended, another photo chosen), is not rendered again", async (t) => {
  const s = await paperStack(t);
  assert.equal((await s.addPaper("paper2")).status, 201);
  await s.settled();
  const jobs = s.frames.openpaper.jobs;
  /** A comparison render the pool stops for good at once, and that is gone only when `gone()` is called: as while
   * the guard still clears its marker. @type {Array<{cancelled: boolean[], done: PromiseWithResolvers<void>, gone: () => void}>} */
  const running = [];
  s.frames.deps.render.renderSpectraComparison = async (/** @type {string} */ file, /** @type {Record<string, any>} */ options, /** @type {any} */ control) => {
    const mine = { cancelled: /** @type {boolean[]} */ ([]), done: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()), gone: () => {} };
    running.push(mine);
    control.progress(0.6);
    control.cancel = (/** @type {boolean} */ stopping = false) => {
      mine.cancelled.push(stopping);
      if (!stopping) return false;
      mine.gone = () => mine.done.reject(Object.assign(new Error("render cancelled"), { code: "POOL_UNAVAILABLE" }));
      return true;
    };
    await mine.done.promise;
    return Buffer.from(JSON.stringify(["comparison", file, options]));
  };
  const turn = () => new Promise((done) => setImmediate(done));
  const until = async (/** @type {() => boolean} */ check) => {
    for (let round = 0; round < 2000 && !check(); round++) await turn();
    assert.equal(check(), true);
  };
  const view = async (/** @type {string} */ name) => (await s.call("GET", s.base)).body.clients.find((/** @type {any} */ c) => c.name === name)?.comparison;
  const compare = (/** @type {string} */ name) => s.call("POST", `${s.base}/clients/${name}/comparison-card`);
  const end = (/** @type {string} */ name) => s.call("DELETE", `${s.base}/clients/${name}/comparison-card`);
  const waiting = () => [...jobs.pending.values()].filter((job) => job.kind === "comparison" && !job.stopped);
  /** paper's comparison renders and is ended: stopped, and still on its way out. Then `name` asks for the same
   * picture. @param {string} name @param {number} n the renders that began by then @returns {Promise<string>} its key */
  const behind = async (name, n) => {
    assert.equal((await compare("paper")).status, 200);
    await until(() => running.length === n);
    const key = (await view("paper")).id;
    assert.deepEqual((await end("paper")).body, { ok: true, ended: true });
    await until(() => running[n - 1].cancelled.includes(true));
    assert.deepEqual([jobs.pending.get(key)?.stopped, jobs.claims(key)], [true, []], "stopped, on its way out");
    assert.equal((await compare(name)).status, 200);
    await until(() => jobs.claims(key).some((claim) => claim.frame === name));
    const asked = await view(name);
    // It is in the queue from that moment, as that frame's, and the frame's view says so; it has not begun.
    assert.deepEqual([asked.id, asked.state, waiting().map((job) => job.frame), running.length], [key, "queued", [name], n]);
    return key;
  };
  /** The stopped render is gone, and whatever was to follow it has happened: `began` renders began in all, no more.
   * @param {number} n @param {number} began @param {string} why */
  const gone = async (n, began, why) => {
    running[n - 1].gone();
    for (let round = 0; round < 50; round++) await turn();
    assert.equal(running.length, began, why);
    await s.settled();
  };

  try {
    // The gate's first case: the frame that asked is removed while its request waits.
    let key = await behind("paper2", 1);
    assert.equal((await s.call("DELETE", `${s.base}/clients/paper2`)).status, 200);
    assert.deepEqual(jobs.claims(key), []);
    await gone(1, 1, "not rendered for a frame that is gone");
    assert.deepEqual([waiting().length, jobs.claims(key), jobs.failures.size, [...jobs.holders.values()].some((holder) => holder.frame === "paper2")], [0, [], 0, false]);
    assert.equal((await s.call("GET", `${s.base}/render-cache`)).body.recent.some((/** @type {any} */ row) => row.kind === "comparison"), false);

    // The second: the frame says it needs another picture while its request waits. By ending the comparison,
    key = await behind("paper", 2);
    assert.deepEqual((await end("paper")).body, { ok: true, ended: true });
    assert.deepEqual(jobs.claims(key), []);
    await gone(2, 2, "not rendered: ended while it waited");
    assert.deepEqual([waiting().length, jobs.failures.size], [0, 0]);
    // and by being given another photo.
    key = await behind("paper", 3);
    assert.equal((await s.call("POST", `${s.base}/clients/paper/next`, { body: { step: 1 } })).status, 200);
    await until(() => jobs.claims(key).length === 0);
    await gone(3, 3, "not rendered: another photo chosen while it waited");
    assert.deepEqual([waiting().length, jobs.failures.size, await view("paper")], [0, 0, null]);
    await s.call("POST", `${s.base}/clients/paper/next`, { body: { photo: null } });
    await s.settled();

    // Still asked for when the stopped one is gone: it is rendered then, once, and ends like any comparison.
    key = await behind("paper", 4);
    running[3].gone();
    await until(() => running.length === 5);
    assert.deepEqual([(await view("paper")).state, waiting().map((job) => job.key), jobs.claims(key).map((claim) => claim.frame)], ["rendering", [key], ["paper"]]);
    await end("paper");
    await until(() => running[4].cancelled.includes(true));
    await gone(5, 5, "rendered once");
    assert.deepEqual([waiting().length, jobs.failures.size], [0, 0]);
  } finally {
    // Whatever went wrong above: no render is left running for the service's stop to wait for.
    for (const mine of running) mine.done.reject(Object.assign(new Error("render cancelled"), { code: "POOL_UNAVAILABLE" }));
  }
});

test("PIXD-192 (1): sample renders the pages of two frames ask for are held by both leases: one ending leaves what the other holds, the last one ending stops them", async (t) => {
  /** @type {Array<{name: string, cancelled: boolean, done: PromiseWithResolvers<void>}>} */
  const held = [];
  let hold = false;
  const s = await paperStack(t, {
    gate: async (options, control) => {
      if (!hold) return;
      const mine = { name: `${options.look}/${options.dither}`, cancelled: false, done: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()) };
      held.push(mine);
      if (control)
        control.cancel = () => {
          mine.cancelled = true;
          mine.done.reject(Object.assign(new Error("render cancelled"), { code: "POOL_UNAVAILABLE" }));
          return true;
        };
      await mine.done.promise;
    },
  });
  assert.equal((await s.addPaper("paper2")).status, 201);
  await s.settled();
  await s.clock.advance(121_000);
  const jobs = s.frames.openpaper.jobs;
  const samples = () => [...jobs.pending.values()].filter((job) => job.reason === "sample" && !job.stopped).map((job) => `${job.look}/${job.mixing}`).sort();
  const turn = () => new Promise((done) => setImmediate(done));
  const until = async (/** @type {() => boolean} */ check) => {
    for (let round = 0; round < 2000 && !check(); round++) await turn();
  };
  const ask = (/** @type {string} */ frame, /** @type {string} */ page) => s.call("GET", `${s.base}/clients/${frame}/samples?methods=1&consumer=${page}`);
  hold = true;
  // A page shows paper's samples, Fine-tune unfolded: 17 renders start (the frame's own picture is there already).
  const a = (await ask("paper", "page-aaaaaaaa")).body;
  await until(() => held.length === 17);
  const all = samples();
  assert.equal(all.length, 17);
  // Another page shows paper2: the same photo, the same settings, so the same pictures. Nothing renders twice …
  const b = (await ask("paper2", "page-bbbbbbbb")).body;
  await turn();
  assert.deepEqual([b.guid, Object.values(b.looks).map((/** @type {any} */ look) => look.id), Object.values(b.methods).map((/** @type {any} */ method) => method.id)], [a.guid, Object.values(a.looks).map((/** @type {any} */ look) => look.id), Object.values(a.methods).map((/** @type {any} */ method) => method.id)]);
  assert.deepEqual([held.length, samples()], [17, all], "joined, not started again");
  // … and each is held by both. The page of paper is closed; paper2's keeps asking. When paper's lease ends, the
  // renders go on: paper2's page needs every one of them. (The finding: they were the jobs of the frame that started
  // them, and all of them stopped here, while paper2's lease was alive.)
  for (let second = 0; second < 20; second += 2) {
    await s.clock.advance(2000);
    assert.equal((await ask("paper2", "page-bbbbbbbb")).status, 200);
  }
  await turn();
  assert.deepEqual([samples(), held.filter((job) => job.cancelled).length], [all, 0], "paper's lease ended 5 s ago: paper2's holds them");
  assert.equal([...jobs.pending.values()].filter((job) => job.reason === "sample").every((job) => job.frame === "paper2"), true, "the queue says whose they are now");
  assert.equal((await ask("paper2", "page-bbbbbbbb")).body.methods.feedback.state, "queued", "still on its way (this renderer reports no progress)");
  // paper2's page is closed as well: with the last lease the renders stop, by themselves.
  await s.clock.advance(15_000);
  await until(() => samples().length === 0);
  assert.deepEqual([samples(), held.every((job) => job.cancelled), jobs.failures.size], [[], true, 0]);
  await s.settled();
  // Fine-tune folded on one page while the other frame's page keeps it unfolded: the methods are the other's still.
  held.length = 0;
  await ask("paper", "page-aaaaaaaa");
  await ask("paper2", "page-bbbbbbbb");
  await until(() => held.length === 17);
  await s.call("GET", `${s.base}/clients/paper/samples?consumer=page-aaaaaaaa`);
  await turn();
  assert.deepEqual([samples().length, held.filter((job) => job.cancelled).length], [17, 0], "paper folded: paper2 still shows the methods");
  await s.call("GET", `${s.base}/clients/paper2/samples?consumer=page-bbbbbbbb`);
  await until(() => samples().length === 8);
  assert.deepEqual([samples().length, held.filter((job) => job.cancelled).length], [8, 9], "both folded: the method renders stop, the looks go on");
  // A frame is removed while its page's lease runs: that lease is gone at once; the other page's holds on.
  assert.equal((await s.call("DELETE", `${s.base}/clients/paper2`)).status, 200);
  await turn();
  assert.deepEqual([samples().length, held.filter((job) => job.cancelled).length], [8, 9], "paper's page holds the looks");
  assert.equal([...jobs.holders.values()].some((holder) => holder.frame === "paper2"), false);
  hold = false;
  for (const job of held.splice(0)) job.done.resolve();
});

test("PIXD-190 UI r2 (A2): a page's sample renders are held while that page asks; another page does not take them; a page that stops asking lets go of them", async (t) => {
  /** Every render that runs until it is let go or cancelled, by "<look>/<method>" (the frame's own two share a name). @type {Array<{name: string, cancelled: boolean, done: PromiseWithResolvers<void>}>} */
  const held = [];
  const running = {
    /** @param {string} name @returns {boolean|undefined} whether every render of that name was cancelled; undefined without one */
    cancelled: (name) => (held.some((job) => job.name === name) ? held.filter((job) => job.name === name).every((job) => job.cancelled) : undefined),
    release: () => {
      for (const job of held.splice(0)) job.done.resolve();
    },
  };
  let hold = false;
  const s = await paperStack(t, {
    gate: async (options, control) => {
      if (!hold) return;
      const mine = { name: `${options.look}/${options.dither}`, cancelled: false, done: /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers()) };
      held.push(mine);
      if (control)
        control.cancel = () => {
          mine.cancelled = true;
          mine.done.reject(Object.assign(new Error("render cancelled"), { code: "POOL_UNAVAILABLE" }));
        };
      await mine.done.promise;
    },
  });
  await s.settled();
  await s.clock.advance(121_000);
  const route = `${s.base}/clients/paper/samples`;
  for (const bad of ["short", "has space1", "x".repeat(65), "semi;colon1"]) assert.equal((await s.call("GET", `${route}?consumer=${encodeURIComponent(bad)}`)).status, 400, bad);
  const jobs = s.frames.openpaper.jobs;
  const samples = () => [...jobs.pending.values()].filter((job) => job.reason === "sample").map((job) => `${job.look}/${job.mixing}`).sort();
  const turn = () => new Promise((done) => setImmediate(done));
  /** Wait until it is so (a render reaches the renderer after its cache lookup, which is disk work). @param {() => boolean} check */
  const until = async (check) => {
    for (let round = 0; round < 2000 && !check(); round++) await turn();
  };
  hold = true;
  // Page A has Fine-tune unfolded: the looks and the methods. Its renders start (here: all at once, each held).
  const a = (await s.call("GET", `${route}?methods=1&consumer=page-aaaaaaaa`)).body;
  await until(() => held.length === 17);
  const methodsOnly = ["natural/atkinson", "natural/balance", "natural/bayer", "natural/blue-noise", "natural/feedback", "natural/floyd-steinberg", "natural/none", "natural/print", "natural/sierra-2"];
  const looksOnly = ["bw/jarvis-judice-ninke", "grain/blue-noise", "ink/none", "newspaper/bayer", "poster/none", "twotone-warm/jarvis-judice-ninke", "twotone/jarvis-judice-ninke", "vivid/jarvis-judice-ninke"];
  assert.deepEqual(samples(), [...looksOnly, ...methodsOnly].sort());
  assert.equal(Object.keys(a.methods).length, 10);
  // Page B shows the same frame with Fine-tune folded: the looks alone. Round 1 stopped A's nine method renders here.
  await s.call("GET", `${route}?consumer=page-bbbbbbbb`);
  await turn();
  assert.deepEqual(samples(), [...looksOnly, ...methodsOnly].sort(), "B asks for less: A's are A's");
  assert.equal(held.some((job) => job.cancelled), false);
  // A is closed (or hidden, or on another tab): it asks no more. B keeps asking. When A's lease ends (15 s after its
  // last question) what only A held stops; what B holds goes on.
  for (let second = 0; second < 14; second += 2) {
    await s.clock.advance(2000);
    await s.call("GET", `${route}?consumer=page-bbbbbbbb`);
  }
  await turn();
  assert.deepEqual(samples(), [...looksOnly, ...methodsOnly].sort(), "14 s: A's lease still holds");
  await s.clock.advance(2000);
  await until(() => samples().length === looksOnly.length);
  assert.deepEqual(samples(), looksOnly, "A's lease ended: the renders only A asked for stopped");
  assert.deepEqual(methodsOnly.map((name) => running.cancelled(name)), methodsOnly.map(() => true));
  assert.deepEqual(looksOnly.map((name) => running.cancelled(name)), looksOnly.map(() => false));
  // B folds nothing, asks nothing: the page is gone. Its lease ends by itself and the last sample renders stop;
  // nobody had to ask for anything (round 1 left them running until another question came).
  await s.clock.advance(15_000);
  await until(() => samples().length === 0);
  assert.deepEqual(samples(), []);
  assert.deepEqual(looksOnly.map((name) => running.cancelled(name)), looksOnly.map(() => true));
  assert.equal(jobs.failures.size, 0, "a render nobody asks for any more is no failure");
  // A page that comes back asks again and its renders start again; one that asks for less than before lets go of the rest at once.
  held.length = 0;
  await s.call("GET", `${route}?methods=1&consumer=page-aaaaaaaa`);
  await until(() => held.length === 17);
  assert.equal(samples().length, 17);
  await s.call("GET", `${route}?consumer=page-aaaaaaaa`);
  await until(() => samples().length === looksOnly.length);
  assert.deepEqual(samples(), looksOnly, "Fine-tune folded again: its own method renders stop");
  // The frame's own renders are never a page's to stop: its next picture, asked for by its look-ahead, stays.
  await s.patch({ contrast: 1.15 });
  await until(() => held.filter((job) => !job.cancelled).length === looksOnly.length + 2);
  const own = [...jobs.pending.values()].filter((job) => job.reason !== "sample").map((job) => job.reason);
  assert.deepEqual(own.map(String).sort(), ["current", "next"], JSON.stringify(own));
  await s.clock.advance(16_000);
  await until(() => samples().length === 0);
  assert.deepEqual(samples(), []);
  assert.deepEqual([...jobs.pending.values()].map((job) => String(job.reason)).sort(), ["current", "next"], "the frame's own two go on");
  // Pages that say no name share one lease (an older copy of the page): held, and let go in the same way.
  hold = false;
  running.release();
  await s.settled();
  await s.frames.openpaper.clearCache();
  await s.settled();
  await until(() => jobs.pending.size === 0);
  hold = true;
  await s.call("GET", route);
  await until(() => held.length === 8);
  assert.equal(samples().length, 8);
  await s.clock.advance(15_000);
  await until(() => samples().length === 0);
  assert.deepEqual(samples(), []);
  assert.equal(held.every((job) => job.cancelled), true);
  // The service stops with a lease open: nothing waits for it.
  await s.call("GET", `${route}?consumer=page-cccccccc`);
  hold = false;
  running.release();
});

test("PIXD-192 (4): Try again on a failed sample starts it again at once while a page holds it, and the sample's answer says so; without a holder it waits for the next question", async (t) => {
  /** How often each method was rendered, and which ones fail. */
  const count = /** @type {Record<string, number>} */ ({});
  const failing = new Set(["balance", "print"]);
  const s = await paperStack(t, {
    gate: (options) => {
      count[options.dither] = (count[options.dither] ?? 0) + 1;
      if (failing.has(options.dither)) throw new Error("boom");
    },
  });
  await s.settled();
  await s.clock.advance(121_000);
  const route = `${s.base}/clients/paper/samples?methods=1&consumer=page-aaaaaaaa`;
  // The frame is on Jarvis–Judice–Ninke. A page has Fine-tune unfolded; the samples of Balance and Print fail.
  assert.equal((await s.paper()).settings.dither, "jarvis-judice-ninke");
  await s.call("GET", route);
  await s.settled();
  const first = (await s.call("GET", route)).body;
  await s.settled();
  assert.deepEqual([first.methods.balance.state, first.methods.balance.error, first.methods.print.state, count.balance, count.print], ["failed", "Render failed", "failed", 1, 1], "asking again does not start it: its retry is held back");
  const failures = (await s.call("GET", `${s.base}/render-cache`)).body.failures;
  assert.deepEqual(failures.map((/** @type {any} */ row) => row.mixing).sort(), ["balance", "print"]);
  assert.equal(failures.every((/** @type {any} */ row) => row.frame === "paper" && row.kind === "photo"), true);
  // "Try again" on Balance's render while the page's lease holds it: it is rendered now, by this request, not by the
  // page's next question (which comes a minute later for a sample that failed). The finding: the failure was
  // forgotten, only the frames' own pictures were warmed, and no sample job started.
  failing.delete("balance");
  assert.equal((await s.call("POST", `${s.base}/renders/${first.methods.balance.id}/retry`)).status, 200);
  await s.settled();
  assert.equal(count.balance, 2, "started without another question");
  assert.equal(s.frames.openpaper.cache.entries.has(first.methods.balance.id), true);
  // The sample's answer says how it stands at once: there. Print, not tried again, is as it was.
  const after = (await s.call("GET", route)).body;
  assert.deepEqual([after.methods.balance.state, after.methods.balance.id, after.methods.print.state, count.print], ["ready", first.methods.balance.id, "failed", 1]);
  // While it renders the answer says so: "Try again", then the question, with the render held.
  const held = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const gate = /** @type {NonNullable<typeof s.frames.deps.render.renderSpectra>} */ (s.frames.deps.render.renderSpectra);
  s.frames.deps.render.renderSpectra = async (/** @type {string} */ file, /** @type {Record<string, any>} */ options, /** @type {any} */ control) => {
    if (options.dither === "print") {
      entered.resolve(undefined);
      await held.promise;
    }
    return gate(file, options, control);
  };
  failing.delete("print");
  assert.equal((await s.call("POST", `${s.base}/renders/${first.methods.print.id}/retry`)).status, 200);
  await entered.promise;
  const during = (await s.call("GET", route)).body.methods.print;
  assert.ok(["queued", "rendering"].includes(during.state), JSON.stringify(during));
  const queued = (await s.call("GET", `${s.base}/render-cache`)).body.queue.find((/** @type {any} */ job) => job.id === first.methods.print.id);
  assert.deepEqual([queued?.reason, queued?.frame], ["sample", "paper"]);
  held.resolve(undefined);
  await s.settled();
  assert.equal((await s.call("GET", route)).body.methods.print.state, "ready");
  s.frames.deps.render.renderSpectra = gate;

  // No page holds the sample any more (its lease ended): "Try again" forgets the failure and starts nothing for it;
  // the next question of a page does. A render nobody needs is not rendered because it once failed.
  failing.add("feedback");
  await s.frames.openpaper.clearCache();
  await s.settled();
  const lost = (await s.call("GET", route)).body;
  await s.settled();
  assert.equal((await s.call("GET", route)).body.methods.feedback.state, "failed");
  await s.settled();
  const before = count.feedback;
  await s.clock.advance(16_000);
  assert.equal(s.frames.renders.leases.size, 0, "the lease ended");
  failing.delete("feedback");
  assert.equal((await s.call("POST", `${s.base}/renders/${lost.methods.feedback.id}/retry`)).status, 200);
  await s.settled();
  assert.equal(count.feedback, before, "nobody holds it: not rendered");
  assert.equal((await s.call("GET", route)).body.methods.feedback.id, lost.methods.feedback.id);
  await s.settled();
  assert.deepEqual([count.feedback, (await s.call("GET", route)).body.methods.feedback.state], [before + 1, "ready"], "the page asked: rendered at once, no retry delay left");
  await s.settled();
  // A held sample that is no longer what that page's question gives (the frame changed in something a look does
  // not set, here the photo's number in the corner: every sample is another picture now) is not started: neither
  // under the old key, which is a picture nobody would get, nor under one the page does not hold.
  failing.add("balance");
  await s.frames.openpaper.clearCache();
  await s.settled();
  const old = (await s.call("GET", route)).body;
  await s.settled();
  assert.equal((await s.call("GET", route)).body.methods.balance.state, "failed");
  await s.settled();
  assert.equal((await s.patch({ number: "x" })).status, 200);
  await s.settled();
  failing.delete("balance");
  const tried = count.balance;
  assert.equal((await s.call("POST", `${s.base}/renders/${old.methods.balance.id}/retry`)).status, 200);
  await s.settled();
  assert.deepEqual([count.balance, s.frames.openpaper.cache.entries.has(old.methods.balance.id)], [tried, false]);
  // The page's next question names the samples as they are now, and Balance among them is rendered.
  const now = (await s.call("GET", route)).body;
  await s.settled();
  assert.notEqual(now.methods.balance.id, old.methods.balance.id);
  assert.deepEqual([count.balance, s.frames.openpaper.cache.entries.has(now.methods.balance.id)], [tried + 1, true]);
});

test("PIXD-190 UI r2 (A1): small pictures are made a few at a time behind every frame's fetch; however many pages ask, a frame that fetches gets its picture", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  // The renderer as main.js wires it: one pool, one worker, 64 places. Every small picture's decode is a job of it,
  // and so is the render a frame waits for.
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  const render = s.frames.deps.render;
  const panel = await pool.renderSpectraCard({});
  render.renderSpectra = async () => panel; // every photo's render: a real panel picture, at once
  const seen = { atOnce: 0, most: 0, queue: 0, controls: /** @type {any[]} */ ([]) };
  render.spectraPreview = async (/** @type {Buffer} */ bmp, /** @type {any} */ control) => {
    seen.controls.push(control);
    seen.atOnce += 1;
    seen.most = Math.max(seen.most, seen.atOnce);
    try {
      const work = pool.spectraPreview(bmp, control);
      seen.queue = Math.max(seen.queue, pool.pending.size);
      return await work;
    } finally {
      seen.atOnce -= 1;
    }
  };
  await s.frames.openpaper.clearCache();
  await s.settled();
  assert.equal((await s.fetchPicture()).status, 200);
  await s.clock.advance(121_000);
  // A page with Fine-tune unfolded: nine looks and ten methods of the frame's photo, 18 renders.
  const route = `${s.base}/clients/paper/samples?methods=1&consumer=page-aaaaaaaa`;
  await s.call("GET", route);
  await s.settled();
  const answer = (await s.call("GET", route)).body;
  const keys = [...new Set([...Object.values(answer.looks), ...Object.values(answer.methods)].map((/** @type {any} */ sample) => sample.id))];
  assert.equal(keys.length, 18);
  assert.ok([...Object.values(answer.looks), ...Object.values(answer.methods)].every((/** @type {any} */ sample) => sample.state === "ready"));
  // Four such sets at once (four frames' pages, or one hung four ways): 72 small pictures, each another decode. In
  // round 1 these were 72 interactive jobs for a pool of 64: the pool was full, a frame's cold render was refused,
  // and the frame got HTTP 500.
  const flood = [0, 90, 180, 270].flatMap((turn) => keys.map((key) => s.call("GET", `${s.base}/renders/${key}.webp?turn=${turn}`)));
  // Meanwhile the frame's picture changes (a setting no render exists for yet) and the frame fetches. Its render is
  // a job of the same pool.
  render.renderSpectra = (/** @type {string} */ _file, /** @type {Record<string, any>} */ _options, /** @type {any} */ control) => pool.renderSpectraCard({}, control);
  assert.equal((await s.patch({ contrast: 1.25 })).status, 200);
  await s.clock.advance(60_000);
  const fetched = await s.fetchPicture();
  assert.equal(fetched.status, 200, "the frame gets its picture while the page's pictures are made");
  assert.deepEqual(fetched.body, panel);
  assert.equal(s.frames.openpaper.jobs.failures.size, 0);
  const answers = await Promise.all(flood);
  const by = (/** @type {number} */ status) => answers.filter((each) => each.status === status).length;
  // A few at a time, a bounded number waiting, the rest told to ask again; none of it an error of the server's.
  assert.deepEqual([by(200), by(503), by(500)], [DERIVE_AT_ONCE + DERIVE_WAITING, 72 - DERIVE_AT_ONCE - DERIVE_WAITING, 0]);
  assert.equal(answers.find((each) => each.status === 503)?.body.code, "render_pending");
  assert.ok(seen.most <= DERIVE_AT_ONCE, `${seen.most} decodes in the renderer at once`);
  assert.ok(seen.queue <= DERIVE_AT_ONCE + 4, `the render queue held ${seen.queue} jobs at most, of 64`);
  assert.equal(seen.controls.length, DERIVE_AT_ONCE + DERIVE_WAITING);
  assert.ok(seen.controls.every((control) => control?.background === true && typeof control.progress === "function"), "each decode is work nobody's frame waits for");
  // What was refused is there when asked again (the page does, after a pause): nothing was lost, only put off.
  const refused = flood[answers.findIndex((each) => each.status === 503)];
  assert.ok(refused);
  const turn = [0, 90, 180, 270][Math.floor(answers.findIndex((each) => each.status === 503) / keys.length)];
  const again = await s.call("GET", `${s.base}/renders/${keys[answers.findIndex((each) => each.status === 503) % keys.length]}.webp?turn=${turn}`);
  assert.deepEqual([again.status, again.headers.get("content-type")], [200, "image/webp"]);
  // A decode the pool sheds for a frame's sake, or cannot take, is "ask again" too, never a server error.
  render.spectraPreview = async () => {
    throw Object.assign(new Error("render cancelled"), { code: "POOL_UNAVAILABLE" });
  };
  s.frames.renders.derived.clear();
  const shed = await s.call("GET", `${s.base}/renders/${keys[0]}.png?turn=0`);
  assert.deepEqual([shed.status, shed.body.code], [503, "render_pending"]);
  // … and so is the page's own preview of the frame's picture when the renderer has no room for it.
  const preview = await s.call("GET", `${s.base}/clients/paper/preview.png`);
  assert.deepEqual([preview.status, preview.body.code], [503, "render_pending"]);
});

test("PIXD-174: a photo sent to one OpenPaper frame: POST …/photos takes its bytes, POST …/next sends it, the view's `sent` says how it stands, DELETE removes it", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  await s.pair("inkplate6", "inkplate", TOKEN_A);
  const { default: sharp } = await import("sharp");
  const picture = await sharp({ create: { width: 90, height: 60, channels: 3, background: "#208040" } }).png().toBuffer();
  const at = `${s.base}/clients/paper`;
  /** @param {Record<string, string>} headers @param {Buffer} [body] @param {string} [name] */
  const upload = async (headers, body = picture, name = "paper") => {
    const response = await fetch(`${s.origin}${s.base}/clients/${name}/photos`, { method: "POST", headers, body: new Uint8Array(body) });
    return { status: response.status, body: /** @type {any} */ (await response.json()) };
  };
  const octets = { "Content-Type": "application/octet-stream" };
  const made = await upload(octets);
  assert.equal(made.status, 201);
  assert.deepEqual(Object.keys(made.body), ["guid", "width", "height", "bytes", "look", "cropped"]);
  assert.deepEqual([made.body.look, made.body.cropped], [null, false], "a new photo has neither");
  assert.match(made.body.guid, /^sent-[0-9a-f]{32}$/);
  assert.deepEqual([made.body.width, made.body.height], [90, 60]);
  const { guid } = made.body;
  // Every other type, a JSON body and a picture's own included, is refused; so is another kind of frame, and no picture.
  for (const headers of [{ "Content-Type": "image/png" }, { "Content-Type": "application/json" }, { "Content-Type": "text/plain" }]) {
    const refused = await upload(headers);
    assert.deepEqual([refused.status, refused.body.error?.code ?? refused.body.code], [415, "unsupported_media_type"]);
  }
  assert.equal((await upload(octets, picture, "inkplate6")).status, 409);
  assert.equal((await upload(octets, picture, "nobody")).status, 404);
  const wrong = await upload(octets, Buffer.from("no picture"));
  assert.deepEqual([wrong.status, wrong.body.error?.code ?? wrong.body.code], [415, "unsupported_photo"]);

  /** @returns {Promise<any>} */
  const sent = async () => (await s.paper()).sent;
  const uploadedAt = s.clock.now();
  assert.deepEqual(await sent(), [{ guid, at: uploadedAt, sentAt: null, width: 90, height: 60, state: "draft" }]);
  assert.ok(!(await s.call("GET", `${at}/photos`)).body.photos.some((/** @type {any} */ photo) => photo.guid === guid), "not in the chooser");
  assert.equal((await s.call("GET", `${at}/preview.png?photo=${guid}`)).status, 200);
  assert.equal((await s.call("GET", `${s.base}/clients/inkplate6/crops/${guid}`)).status, 404, "no other frame's");

  await s.clock.advance(60_000);
  const chosen = await s.call("POST", `${at}/next`, { body: { photo: guid } });
  assert.deepEqual([chosen.status, chosen.body.next.guid, chosen.body.next.sent, chosen.body.next.index, chosen.body.next.taken], [200, guid, true, 0, ""]);
  assert.deepEqual((await sent()).map((/** @type {any} */ photo) => [photo.state, photo.sentAt]), [["waiting", s.clock.now()]]);
  assert.deepEqual((await s.paper()).pictureActions.map((/** @type {any} */ one) => [one.kind, one.status]), [["Sent photo", "pending"]]);
  await s.settled();
  assert.equal((await s.fetchPicture()).status, 200);
  assert.deepEqual((await sent()).map((/** @type {any} */ photo) => photo.state), ["showing"]);
  const showing = (await s.call("GET", s.base)).body.render.frames.paper.showing;
  assert.deepEqual([showing.guid, showing.sent], [guid, true]);

  // Used again: a draft of its own. A page that closes lets go of a draft, never of what was sent.
  const copy = await s.call("POST", `${at}/photos/${guid}/copy`);
  assert.deepEqual([copy.status, Object.keys(copy.body)], [201, ["guid", "width", "height", "bytes", "look", "cropped"]]);
  assert.deepEqual((await sent()).map((/** @type {any} */ photo) => [photo.guid, photo.state]), [[copy.body.guid, "draft"], [guid, "showing"]]);
  for (const [photo, discarded] of [[guid, false], [copy.body.guid, true], [copy.body.guid, false]]) {
    const answer = await s.call("DELETE", `${at}/photos/${photo}/draft`);
    assert.deepEqual([answer.status, answer.body], [200, { ok: true, discarded }]);
  }
  assert.equal((await s.call("POST", `${at}/photos/${copy.body.guid}/copy`)).status, 404);
  assert.equal((await s.call("DELETE", `${s.base}/clients/nobody/photos/${guid}/draft`)).status, 404);

  const removed = await s.call("DELETE", `${at}/photos/${guid}`);
  assert.deepEqual([removed.status, removed.body], [200, { ok: true }]);
  assert.deepEqual(await sent(), []);
  assert.equal((await s.call("DELETE", `${at}/photos/${guid}`)).status, 404);
  assert.equal((await s.call("DELETE", `${at}/photos/11111111-AAAA-4000-8000-000000000001`)).status, 404, "an album photo is not removed here");

  const declared = new HttpServer({ port: 0, webRoot, logger: quiet });
  registerFrameRoutes(declared, /** @type {any} */ ({ clients: {} }));
  const route = declared.routes().find(({ method, path }) => method === "POST" && path === "/api/v2/frames/clients/:name/photos");
  assert.equal(route?.meta.takes, "application/octet-stream");
  assert.match(route?.meta.body ?? "", /JPEG, PNG or WebP \(no HEIC\), at most 32 MB and 52 megapixels/);
  assert.match(await readFile(resolve("README.md"), "utf8"), /JPEG, PNG or WebP of at most 32 MB and 52 megapixels/);
});

// --- PIXD-200: the page hides photos and shows them again, several at once ----------------------------------------

test("frames: the page hides photos (PIXD-200): every album photo is listed without a frame; several are hidden for every frame in one step with no frame paired, and the lists change once", async (t) => {
  const { call, pair, clock, dir } = await stack(t, { photos: 3 });
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002", C = "33333333-CCCC-4000-8000-000000000003";
  // No frame is paired: the album's photos are listed all the same, each with its guid and the day taken alone.
  const listed = await call("GET", "/api/v2/frames/photos");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.photos.length, 6);
  assert.deepEqual(listed.body.photos.find((/** @type {any} */ p) => p.guid === A), { guid: A, taken: "2023-07-01" });
  assert.deepEqual((await call("GET", "/api/v2/frames")).body.clients, []);

  // Two photos for every frame, in one request: both are new, and the lists changed once (rev 1, not 2).
  const hid = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }, { photo: B.toLowerCase(), scope: "all" }] } });
  assert.equal(hid.status, 200, JSON.stringify(hid.body));
  const at = hid.body.changed[0].at;
  assert.deepEqual(hid.body, { ok: true, rev: 1, changed: [{ guid: A, scope: "all", frame: null, at, taken: "2023-07-01" }, { guid: B, scope: "all", frame: null, at, taken: "2021-02-14" }] });
  assert.deepEqual((await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ h) => [h.guid, h.scope, h.frame]).sort(), [[A, "all", null], [B, "all", null]]);
  // On disk before the answer, in the form clients.json always had.
  const stored = JSON.parse(await readFile(join(dir, "clients.json"), "utf8"));
  assert.deepEqual([stored.hidden.rev, Object.keys(stored.hidden.all).sort(), stored.hidden.frames], [1, ["11111111AAAA40008000000000000001", "22222222BBBB40008000000000000002"], {}]);

  // A photo hidden already stays as it is, with its time: only the new one is `changed`.
  await clock.advance(5000);
  const more = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }, { photo: C, scope: "all" }] } });
  assert.deepEqual([more.body.rev, more.body.changed.map((/** @type {any} */ h) => [h.guid, h.at])], [2, [[C, at + 5000]]]);
  const again = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }, { photo: C, scope: "all" }] } });
  assert.deepEqual([again.status, again.body.rev, again.body.changed], [200, 2, []], "a repeat changes nothing, and no rev");
  // A frame that is paired afterwards leaves them out from its first list on.
  await pair("inkplate6", "inkplate", TOKEN_A);
  const ids = (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
  assert.equal(ids.length, 3);
  for (const guid of [A, B, C]) assert.equal(ids.includes(guid.replaceAll("-", "")), false, `${guid} is left out`);
});

test("frames: the page hides photos (PIXD-200): for one frame or for all, with the rules of a frame's own hide; one request wakes a waiting frame once; a chosen photo is taken back", async (t) => {
  const { call, pair } = await stack(t, { photos: 3 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await pair("ipad-wz", "ipad", TOKEN_B);
  assert.equal((await call("POST", "/api/v2/frames/openpaper", { body: { name: "paper" } })).status, 201);
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002", C = "33333333-CCCC-4000-8000-000000000003";
  const compactOf = (/** @type {string} */ g) => g.replaceAll("-", "");
  const playlist = async () => (await call("GET", "/api/v2/clients/inkplate6/sync", { token: TOKEN_A })).body.images.map((/** @type {any} */ i) => i.id.split("-")[0]);
  const offered = async (/** @type {string} */ name) => (await call("GET", `/api/v2/frames/clients/${name}/photos`)).body.photos.map((/** @type {any} */ p) => p.guid);
  const ipad = async () => (await call("POST", "/api/v2/clients/ipad-wz/state", { token: TOKEN_B, body: { playing: true } })).body.hidden;

  // For one frame: that frame's list alone leaves the photos out (an OpenPaper frame too, which cannot hide by itself).
  const own = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "frame", frame: "paper" }, { photo: B, scope: "frame", frame: "paper" }] } });
  assert.deepEqual([own.status, own.body.rev, own.body.changed.map((/** @type {any} */ h) => [h.guid, h.scope, h.frame])], [200, 1, [[A, "frame", "paper"], [B, "frame", "paper"]]]);
  assert.deepEqual([(await offered("paper")).includes(A), (await offered("paper")).includes(B), (await offered("paper")).includes(C)], [false, false, true]);
  assert.ok((await offered("inkplate6")).includes(A) && (await playlist()).includes(compactOf(A)), "another frame still shows them");
  assert.deepEqual(await ipad(), { rev: 1, all: [], device: [] }, "nor are they in the iPad's lists");

  // For every frame, three at once, while the iPad waits for commands: its wait ends once, with all three.
  const waiting = call("GET", "/api/v2/clients/ipad-wz/commands?wait=30", { token: TOKEN_B });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const all = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [A, B, C].map((photo) => ({ photo, scope: "all" })) } });
  assert.deepEqual([all.status, all.body.rev, all.body.changed.length], [200, 2, 3], "one rev for the three");
  const woke = await waiting;
  assert.deepEqual([woke.status, woke.body.hidden.rev, woke.body.hidden.all], [200, 2, [A, B, C]]);
  for (const guid of [A, B, C]) assert.equal((await playlist()).includes(compactOf(guid)), false);
  // A photo can be left out of every frame and of one frame at once: both entries are listed.
  const rows = (await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ h) => `${h.guid} ${h.scope} ${h.frame}`).sort();
  assert.deepEqual(rows, [`${A} all null`, `${A} frame paper`, `${B} all null`, `${B} frame paper`, `${C} all null`]);

  // A photo chosen to come next is taken back when the page hides it, as when a frame does.
  const D = "00000002-DDDD-4000-8000-000000000000";
  assert.equal((await call("POST", "/api/v2/frames/clients/inkplate6/next", { body: { photo: D } })).body.next?.guid, D);
  assert.equal((await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.next?.guid, D);
  assert.equal((await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: D, scope: "frame", frame: "inkplate6" }] } })).status, 200);
  assert.equal((await call("GET", "/api/v2/frames")).body.render.frames.inkplate6.next ?? null, null, "no choice any more");
  assert.equal((await playlist()).includes(compactOf(D)), false);
});

test("frames: the page hides photos (PIXD-200): all or nothing: one entry that is not valid changes none; the route has its neighbours' guards", async (t) => {
  const { call, pair, base } = await stack(t, { photos: 3 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002";
  const now = Date.parse("2026-12-02T10:00:00Z");
  const good = { photo: A, scope: "all" };
  /** @type {Array<[unknown, number, string]>} */
  const refused = [
    [{}, 400, "invalid_request"],
    [{ entries: [] }, 400, "invalid_request"],
    [{ entries: good }, 400, "invalid_request"],
    [{ photos: [A], scope: "all" }, 400, "invalid_request"],
    [{ entries: Array.from({ length: 1001 }, () => good) }, 400, "invalid_request"],
    [{ entries: [good, null] }, 400, "invalid_request"],
    [{ entries: [good, "x"] }, 400, "invalid_request"],
    [{ entries: [good, { photo: "not a photo!", scope: "all" }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B, scope: "device" }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B, scope: "inkplate6" }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B, scope: "all", frame: "inkplate6" }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B, scope: "frame" }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B, scope: "frame", frame: 7 }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B, scope: "frame", frame: "no-such-frame" }] }, 404, "unknown_client"],
    [{ entries: [good, { photo: B, scope: "all", at: "yesterday" }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B, scope: "all", at: 0 }] }, 400, "invalid_request"],
    [{ entries: [good, { photo: B, scope: "all", at: now + 1 }] }, 400, "invalid_request"],
  ];
  for (const [body, status, code] of refused) {
    const answer = await call("POST", "/api/v2/frames/hidden/hide", { body });
    assert.deepEqual([answer.status, answer.body.code], [status, code], JSON.stringify(body).slice(0, 120));
  }
  const after = (await call("GET", "/api/v2/frames")).body;
  assert.deepEqual(after.hidden, [], "the valid entry beside an invalid one was not taken either");
  assert.equal((await call("POST", "/api/v2/clients/inkplate6/state", { token: TOKEN_A, body: {} })).status, 200);
  // The largest list is taken, and an entry named twice is one entry.
  const many = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: Array.from({ length: 1000 }, () => good) } });
  assert.deepEqual([many.status, many.body.rev, many.body.changed.length], [200, 1, 1]);
  // Show again takes the same list, checked the same way; a time is for an entry in one place (round 2, finding 1).
  for (const [body, status] of /** @type {Array<[unknown, number]>} */ ([
    [{ entries: [] }, 400], [{ entries: [{ photo: A, scope: "all" }, { photo: "not a photo!" }] }, 400], [{ entries: [{ photo: A, scope: "all" }, { photo: A, scope: "frame", frame: "no-such-frame" }] }, 404],
    [{ entries: [{ photo: A, at: now }] }, 400], [{ entries: [{ photo: A, frame: "inkplate6" }] }, 400], [{ photo: A }, 400], [{ entries: Array.from({ length: 1001 }, () => good) }, 400],
  ]))
    assert.equal((await call("POST", "/api/v2/frames/hidden/show", { body })).status, status, JSON.stringify(body).slice(0, 120));
  assert.equal((await call("GET", "/api/v2/frames")).body.hidden.length, 1, "nothing was shown again by a refused list");

  // The guards of every write of the page: JSON alone (a form of another site cannot send it), and a JSON object.
  for (const path of ["/api/v2/frames/hidden/hide", "/api/v2/frames/hidden/show"]) {
    const form = await fetch(base + path, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ entries: [{ photo: B, scope: "all" }] }) });
    assert.deepEqual([form.status, /** @type {any} */ (await form.json()).code], [415, "unsupported_media_type"], path);
    const list = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "[]" });
    assert.deepEqual([list.status, /** @type {any} */ (await list.json()).code], [400, "json_object_required"], path);
    assert.equal((await fetch(base + path)).status, 405, `${path} takes POST alone`);
  }
  assert.equal((await call("GET", "/api/v2/frames")).body.hidden.length, 1);
  // Both are in the API's description, with what they take and answer.
  const declared = new HttpServer({ port: 0, webRoot, logger: quiet });
  registerFrameRoutes(declared, /** @type {any} */ ({ clients: {} }));
  const meta = (/** @type {string} */ method, /** @type {string} */ path) => declared.routes().find((route) => route.method === method && route.path === path)?.meta;
  for (const path of ["/api/v2/frames/hidden/hide", "/api/v2/frames/hidden/show"]) {
    assert.match(meta("POST", path)?.body ?? "", /\{entries: \[\{photo: <photoGuid>, scope.*\(1 to 1000/, path);
    assert.match(meta("POST", path)?.ok ?? "", /\{ok: true, rev, changed: \[\{guid, scope, frame, at, taken\}\], (?:kept: \[the same\], remaining: \[the same\], )?warning\?\}/, path);
    assert.match(meta("POST", path)?.summary ?? "", /All or nothing.*The lists change once/, path);
    assert.match(meta("POST", path)?.errors ?? "", /^400 invalid_request, 404 unknown_client, 409 step_reused/, path);
  }
  assert.match(meta("GET", "/api/v2/frames/photos")?.ok ?? "", /\{photos: \[\{guid, taken\}\]\}/);
});

test("frames: the page shows photos again (PIXD-200): several at once, wherever each is left out or in one place; what went can be put back exactly as it was; an entry that was there before stays", async (t) => {
  const { call, pair, frames, clock } = await stack(t, { photos: 3 });
  await pair("inkplate6", "inkplate", TOKEN_A);
  await pair("ipad-wz", "ipad", TOKEN_B);
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002", C = "33333333-CCCC-4000-8000-000000000003";
  const hidden = async () => (await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ h) => `${h.guid} ${h.scope} ${h.frame} ${h.at}`).sort();
  const t0 = clock.now();
  // A is left out by the inkplate itself; later the page leaves A and B out of every frame.
  await call("POST", "/api/v2/clients/inkplate6/hide", { token: TOKEN_A, body: { photo: A, scope: "device" } });
  await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }] } });
  await clock.advance(60_000);
  const both = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }, { photo: B, scope: "all" }] } });
  assert.deepEqual(both.body.changed.map((/** @type {any} */ h) => h.guid), [B], "A was left out of every frame before");
  const before = await hidden();
  assert.deepEqual(before, [`${A} all null ${t0}`, `${A} frame inkplate6 ${t0}`, `${B} all null ${t0 + 60_000}`]);

  // Undo of that step: exactly what it added goes; the entries that were there before stay, with their times.
  const undone = await call("POST", "/api/v2/frames/hidden/show", { body: { entries: both.body.changed.map((/** @type {any} */ h) => ({ photo: h.guid, scope: h.scope, ...(h.frame === null ? {} : { frame: h.frame }) })) } });
  assert.deepEqual([undone.status, undone.body.changed.map((/** @type {any} */ h) => `${h.guid} ${h.scope} ${h.at}`)], [200, [`${B} all ${t0 + 60_000}`]]);
  assert.deepEqual(await hidden(), [`${A} all null ${t0}`, `${A} frame inkplate6 ${t0}`]);

  // Show again with the photo alone: wherever it is left out, every frame's list and each frame's own, in one step.
  await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: B, scope: "frame", frame: "ipad-wz" }, { photo: C, scope: "all" }] } });
  const rev = frames.clients.hidden.rev;
  await clock.advance(60_000);
  const shown = await call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: A }, { photo: B.toLowerCase() }, { photo: "99999999-EEEE-4000-8000-000000000009" }] } });
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  assert.equal(shown.body.rev, rev + 1, "one rev for all of it");
  assert.deepEqual(shown.body.changed.map((/** @type {any} */ h) => `${h.guid} ${h.scope} ${h.frame} ${h.at} ${h.taken}`).sort(), [
    `${A} all null ${t0} 2023-07-01`, `${A} frame inkplate6 ${t0} 2023-07-01`, `${B} frame ipad-wz ${t0 + 60_000} 2021-02-14`,
  ]);
  assert.deepEqual(await hidden(), [`${C} all null ${t0 + 60_000}`], "C was not named and stays");
  assert.deepEqual((await call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: A }] } })).body.changed, [], "a repeat changes nothing");
  assert.equal(frames.clients.hidden.rev, rev + 1);

  // Undo of Show again: the entries are put back as they were, each in its place and with the time it had.
  const back = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: shown.body.changed.map((/** @type {any} */ h) => ({ photo: h.guid, scope: h.scope, ...(h.frame === null ? {} : { frame: h.frame }), at: h.at })) } });
  assert.deepEqual([back.status, back.body.rev, back.body.changed.length], [200, rev + 2, 3]);
  assert.deepEqual(await hidden(), [`${A} all null ${t0}`, `${A} frame inkplate6 ${t0}`, `${B} frame ipad-wz ${t0 + 60_000}`, `${C} all null ${t0 + 60_000}`]);
  // In one place only, as before PIXD-200 and now for several: the other entry of the same photo stays.
  const one = await call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: A, scope: "all" }, { photo: C, scope: "all" }] } });
  assert.deepEqual(one.body.changed.map((/** @type {any} */ h) => h.guid).sort(), [A, C]);
  assert.deepEqual(await hidden(), [`${A} frame inkplate6 ${t0}`, `${B} frame ipad-wz ${t0 + 60_000}`]);
  // One photo named in the body itself is taken as it was before (PIXD-139), and answers what went.
  const single = await call("POST", "/api/v2/frames/hidden/show", { body: { photo: A, scope: "frame", frame: "inkplate6" } });
  assert.deepEqual([single.status, single.body.ok, single.body.changed.length], [200, true, 1]);
});

test("frames: the page hides photos (PIXD-200): every change is one log line with the step's one rev; when clients.json cannot be written the answer says so and the change stays", async (t) => {
  /** @type {string[]} */
  const lines = [];
  const logger = { ...quiet, info: (/** @type {string} */ line) => lines.push(line) };
  const { call, pair, frames } = await stack(t, { logger });
  await pair("inkplate6", "inkplate", TOKEN_A);
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002";
  const said = () => lines.filter((line) => /leaves out|shows again/.test(line));
  await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }, { photo: B, scope: "frame", frame: "inkplate6" }] } });
  await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }] } });
  await call("POST", "/api/v2/frames/hidden/show", { body: { entries: [{ photo: A }, { photo: B }] } });
  assert.deepEqual(said(), [
    `[Frames] the page leaves out ${A} of every frame (rev 1)`,
    `[Frames] the page leaves out ${B} of inkplate6 (rev 1)`,
    `[Frames] the page shows again ${A} on every frame (rev 2)`,
    `[Frames] the page shows again ${B} on inkplate6 (rev 2)`,
  ]);
  // The write fails: the photo is left out all the same (the frames get it), and the answer says what is still to do.
  const save = frames.clients.save.bind(frames.clients);
  frames.clients.save = async () => { throw new Error("disk full"); };
  const unsaved = await call("POST", "/api/v2/frames/hidden/hide", { body: { entries: [{ photo: A, scope: "all" }] } });
  frames.clients.save = save;
  assert.deepEqual([unsaved.status, unsaved.body.changed.length, typeof unsaved.body.warning], [200, 1, "string"]);
  assert.match(unsaved.body.warning, /could not write it to disk yet/);
  assert.equal((await call("GET", "/api/v2/frames")).body.hidden.length, 1);
});

// --- PIXD-200, round 2: what the review of the page's hide and show routes found --------------------------------------

test("frames: the page shows photos again (PIXD-200 r2, 1): an entry named with the time it was hidden at goes only while it is still that entry; one that was hidden anew meanwhile stays and is answered as kept", async (t) => {
  const { call, clock, frames } = await stack(t);
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002";
  const hide = "/api/v2/frames/hidden/hide", show = "/api/v2/frames/hidden/show";
  const listed = async () => (await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ h) => `${h.guid} ${h.scope} ${h.at}`).sort();
  // One tab hides A and B.
  const step = (await call("POST", hide, { body: { entries: [{ photo: A, scope: "all" }, { photo: B, scope: "all" }] } })).body.changed;
  const t0 = step[0].at;
  // Another tab shows A again and, a minute later, hides it again: the same photo in the same place, another entry.
  await call("POST", show, { body: { entries: [{ photo: A, scope: "all" }] } });
  await clock.advance(60_000);
  await call("POST", hide, { body: { entries: [{ photo: A, scope: "all" }] } });
  assert.deepEqual(await listed(), [`${A} all ${t0 + 60_000}`, `${B} all ${t0}`]);
  const rev = frames.clients.hidden.rev;
  // The first tab's Undo names each entry with its time: B goes, the other tab's newer A stays and is said.
  const undone = await call("POST", show, { body: { entries: step.map((/** @type {any} */ h) => ({ photo: h.guid, scope: h.scope, at: h.at })) } });
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  assert.deepEqual(undone.body.changed.map((/** @type {any} */ h) => [h.guid, h.at]), [[B, t0]]);
  assert.deepEqual(undone.body.kept, [{ guid: A, scope: "all", frame: null, at: t0 + 60_000, taken: "2023-07-01" }]);
  assert.deepEqual([await listed(), frames.clients.hidden.rev], [[`${A} all ${t0 + 60_000}`], rev + 1]);
  // Nothing went: no change of the lists, and the entry is still answered as kept.
  const again = await call("POST", show, { body: { entries: [{ photo: A, scope: "all", at: t0 }] } });
  assert.deepEqual([again.status, again.body.changed, again.body.kept.length, frames.clients.hidden.rev], [200, [], 1, rev + 1]);
  // An entry that is gone altogether is neither changed nor kept; without a time an entry goes whatever its time.
  const gone = await call("POST", show, { body: { entries: [{ photo: B, scope: "all", at: t0 }] } });
  assert.deepEqual([gone.status, gone.body.changed, gone.body.kept], [200, [], []]);
  // A time belongs to an entry in one place, and it is a time.
  for (const entry of [{ photo: A, at: t0 }, { photo: A, scope: "all", at: "then" }, { photo: A, scope: "all", at: 0 }, { photo: A, scope: "all", at: clock.now() + 1 }])
    assert.deepEqual([(await call("POST", show, { body: { entries: [entry] } })).body.code], ["invalid_request"], JSON.stringify(entry));
  // With its own time it goes.
  const mine = await call("POST", show, { body: { entries: [{ photo: A, scope: "all", at: t0 + 60_000 }] } });
  assert.deepEqual([mine.body.changed.length, mine.body.kept, await listed()], [1, [], []]);
});

test("frames: the page hides photos (PIXD-200 r2, 2): a photo sent to one frame is no photo of these lists: the routes refuse its id in every spelling before anything changes, and its choice stays", async (t) => {
  const s = await paperStack(t);
  await s.settled();
  const { default: sharp } = await import("sharp");
  const picture = await sharp({ create: { width: 90, height: 60, channels: 3, background: "#208040" } }).png().toBuffer();
  const uploaded = await fetch(`${s.origin}${s.base}/clients/paper/photos`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(picture) });
  const { guid } = /** @type {any} */ (await uploaded.json());
  assert.match(guid, /^sent-[0-9a-f]{32}$/);
  // It waits for the frame: the photo chosen to come next.
  assert.equal((await s.call("POST", `${s.base}/clients/paper/next`, { body: { photo: guid } })).body.next.guid, guid);
  const A = "11111111-AAAA-4000-8000-000000000001";
  const state = async () => {
    const view = (await s.call("GET", s.base)).body;
    return [view.hidden.length, s.frames.clients.hidden.rev, view.render.frames.paper.next?.guid ?? null, view.clients.find((/** @type {any} */ c) => c.name === "paper").sent.map((/** @type {any} */ p) => p.state)];
  };
  const before = await state();
  assert.deepEqual(before, [0, 0, guid, ["waiting"]]);
  // Its guid, and every spelling that comes to the same key in the lists.
  const key = guid.replace("-", "").toUpperCase();
  for (const photo of [guid, key, key.toLowerCase(), guid.toUpperCase(), `${guid.slice(0, 10)}-${guid.slice(10)}`])
    for (const entry of [{ photo, scope: "all" }, { photo, scope: "frame", frame: "paper" }]) {
      // In a list with an album photo: that one is not hidden either.
      const hid = await s.call("POST", `${s.base}/hidden/hide`, { body: { entries: [{ photo: A, scope: "all" }, entry] } });
      assert.deepEqual([hid.status, hid.body.code], [400, "invalid_request"], JSON.stringify(entry));
      assert.match(hid.body.error, /sent to one frame/);
      const shown = await s.call("POST", `${s.base}/hidden/show`, { body: { entries: [{ photo: A }, { photo: entry.photo }] } });
      assert.deepEqual([shown.status, shown.body.code], [400, "invalid_request"], JSON.stringify(entry));
    }
  assert.deepEqual(await state(), before, "nothing changed: no entry, no rev, and the photo still waits for the frame");
});

test("frames: the page hides photos (PIXD-200 r2, 6): a step asked for again under its id is answered with its first answer and carried out once; pixdcon remembers a bounded number of steps", async (t) => {
  const { call, frames } = await stack(t, { photos: 3 });
  const { MAX_HIDDEN_STEPS } = /** @type {any} */ (await import("../../src/frames/service.js"));
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002";
  const hide = "/api/v2/frames/hidden/hide", show = "/api/v2/frames/hidden/show";
  const listed = async () => (await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ h) => h.guid).sort();
  const entries = [{ photo: A, scope: "all" }, { photo: B, scope: "all" }];
  const first = await call("POST", hide, { body: { entries, step: "step-0001-hide" } });
  assert.deepEqual([first.status, first.body.rev, first.body.changed.length], [200, 1, 2]);
  // The answer got lost: the page asks for the same step again. It gets the first answer, and nothing happens twice.
  const repeat = await call("POST", hide, { body: { entries, step: "step-0001-hide" } });
  assert.deepEqual([repeat.status, repeat.body], [200, first.body]);
  assert.equal(frames.clients.hidden.rev, 1);
  // Also when the lists moved on meanwhile: another tab showed A again. The step is not carried out a second time.
  await call("POST", show, { body: { entries: [{ photo: A }] } });
  assert.deepEqual([(await call("POST", hide, { body: { entries, step: "step-0001-hide" } })).body, await listed(), frames.clients.hidden.rev], [first.body, [B], 2]);
  // Show again likewise; a step of the one route is not the other's.
  const shown = await call("POST", show, { body: { entries: [{ photo: B }], step: "step-0001-hide" } });
  assert.deepEqual([shown.status, shown.body.changed.map((/** @type {any} */ h) => h.guid), await listed()], [200, [B], []]);
  assert.deepEqual((await call("POST", show, { body: { entries: [{ photo: B }], step: "step-0001-hide" } })).body, shown.body);
  // A step that was refused is not remembered: asked for again, it is checked again.
  assert.equal((await call("POST", hide, { body: { entries: [{ photo: "not a photo!", scope: "all" }], step: "step-0002-hide" } })).status, 400);
  assert.equal((await call("POST", hide, { body: { entries: [{ photo: A, scope: "all" }], step: "step-0002-hide" } })).body.changed.length, 1);
  // What is no step id is refused, and nothing is hidden with it.
  for (const step of [7, "", "short", "x".repeat(65), "no spaces in it"])
    assert.deepEqual([(await call("POST", hide, { body: { entries: [{ photo: B, scope: "all" }], step } })).body.code], ["invalid_request"], JSON.stringify(step));
  assert.deepEqual(await listed(), [A]);
  // Bounded: after as many further steps as pixdcon remembers, the oldest is forgotten, and asked for again it is a new step.
  assert.ok(Number.isInteger(MAX_HIDDEN_STEPS) && MAX_HIDDEN_STEPS >= 16 && MAX_HIDDEN_STEPS <= 256, `a small memory: ${MAX_HIDDEN_STEPS}`);
  for (let i = 0; i < MAX_HIDDEN_STEPS; i += 1) await call("POST", hide, { body: { entries: [{ photo: A, scope: "all" }], step: `step-fill-${String(i).padStart(4, "0")}` } });
  const forgotten = await call("POST", hide, { body: { entries, step: "step-0001-hide" } });
  assert.deepEqual([forgotten.status, forgotten.body.changed.map((/** @type {any} */ h) => h.guid)], [200, [B]], "carried out now: B was not hidden any more");
  // The API's description says so, with the number.
  const declared = new HttpServer({ port: 0, webRoot, logger: quiet });
  registerFrameRoutes(declared, /** @type {any} */ ({ clients: {} }));
  const metas = declared.routes().filter(({ path }) => path.startsWith("/api/v2/frames/hidden/")).map(({ meta }) => meta);
  assert.match(metas.map((meta) => meta.summary).join(" "), new RegExp(`remembers the last ${MAX_HIDDEN_STEPS} steps`));
  assert.ok(metas.every((meta) => /step\?\}/.test(meta.body ?? "")), "both routes take a step");
  assert.doesNotMatch(JSON.stringify(metas), /\$\{/, "no placeholder left in a text");
});

test("frames: the page shows photos again (PIXD-200 r2, 7): the bound is on the entries a step changes, so every step that is taken can be undone; one that would change more is refused before anything changes", async (t) => {
  const { call, pair, frames } = await stack(t, { photos: 501 });
  const { MAX_HIDDEN_ENTRIES } = /** @type {any} */ (await import("../../src/frames/service.js"));
  assert.equal(MAX_HIDDEN_ENTRIES, 1000);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const hide = "/api/v2/frames/hidden/hide", show = "/api/v2/frames/hidden/show";
  const photos = Array.from({ length: 501 }, (_, i) => `${String(i).padStart(8, "0")}-DDDD-4000-8000-000000000000`);
  // 501 photos, each hidden for all frames and for one frame: 1002 entries.
  assert.equal((await call("POST", hide, { body: { entries: photos.map((photo) => ({ photo, scope: "all" })) } })).body.changed.length, 501);
  assert.equal((await call("POST", hide, { body: { entries: photos.map((photo) => ({ photo, scope: "frame", frame: "inkplate6" })) } })).body.changed.length, 501);
  const rev = frames.clients.hidden.rev;
  // Shown again wherever they are hidden, the 501 photos would take 1002 entries away: more than a step may change.
  const many = await call("POST", show, { body: { entries: photos.map((photo) => ({ photo })) } });
  assert.deepEqual([many.status, many.body.code], [400, "invalid_request"]);
  assert.match(many.body.error, /more than 1000/);
  assert.deepEqual([frames.clients.hiddenEntries().length, frames.clients.hidden.rev], [1002, rev], "nothing went");
  // 500 photos: 1000 entries, taken; and what it answers undoes it in one step.
  const most = await call("POST", show, { body: { entries: photos.slice(0, 500).map((photo) => ({ photo })) } });
  assert.deepEqual([most.status, most.body.changed.length, frames.clients.hiddenEntries().length], [200, 1000, 2]);
  const undo = await call("POST", hide, { body: { entries: most.body.changed.map((/** @type {any} */ h) => ({ photo: h.guid, scope: h.scope, ...(h.frame === null ? {} : { frame: h.frame }), at: h.at })) } });
  assert.deepEqual([undo.status, undo.body.changed.length, frames.clients.hiddenEntries().length], [200, 1000, 1002]);
});

// --- PIXD-200, round 3 -----------------------------------------------------------------------------------------------

test("frames: the page hides photos (PIXD-200 r3, 2): a step id asked for again with another body is refused with 409; the same body is the same step", async (t) => {
  const { call, frames } = await stack(t, { photos: 3 });
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002";
  const hide = "/api/v2/frames/hidden/hide", show = "/api/v2/frames/hidden/show";
  const listed = async () => (await call("GET", "/api/v2/frames")).body.hidden.map((/** @type {any} */ h) => h.guid).sort();
  const first = await call("POST", hide, { body: { entries: [{ photo: A, scope: "all" }], step: "step-0001-hide" } });
  assert.deepEqual([first.status, first.body.changed.length], [200, 1]);
  // The same body: the same step, answered as before.
  assert.deepEqual((await call("POST", hide, { body: { entries: [{ photo: A, scope: "all" }], step: "step-0001-hide" } })).body, first.body);
  // Another body under that id is no repeat: refused, and not answered with the first step's success.
  for (const body of [{ entries: [{ photo: B, scope: "all" }], step: "step-0001-hide" }, { entries: [{ photo: "not a photo!", scope: "all" }], step: "step-0001-hide" }, { entries: [{ photo: A, scope: "all" }, { photo: B, scope: "all" }], step: "step-0001-hide" }]) {
    const reused = await call("POST", hide, { body });
    assert.deepEqual([reused.status, reused.body.code, reused.body.changed], [409, "step_reused", undefined], JSON.stringify(body));
  }
  assert.deepEqual([await listed(), frames.clients.hidden.rev], [[A], 1], "nothing of them was carried out");
  // Show again likewise.
  const shown = await call("POST", show, { body: { entries: [{ photo: A }], step: "step-0002-show" } });
  assert.equal(shown.body.changed.length, 1);
  assert.deepEqual((await call("POST", show, { body: { entries: [{ photo: A }], step: "step-0002-show" } })).body, shown.body);
  assert.deepEqual([(await call("POST", show, { body: { entries: [{ photo: B }], step: "step-0002-show" } })).status], [409]);
  const declared = new HttpServer({ port: 0, webRoot, logger: quiet });
  registerFrameRoutes(declared, /** @type {any} */ ({ clients: {} }));
  for (const path of [hide, show]) assert.match(declared.routes().find((route) => route.path === path)?.meta.errors ?? "", /409 step_reused/, path);
});

test("frames: the page shows photos again (PIXD-208): the answer lists every entry the named photos still have, in any place and whoever made it, and no other photo's", async (t) => {
  const { call, clock, pair, frames } = await stack(t);
  await pair("inkplate6", "inkplate", TOKEN_A);
  const A = "11111111-AAAA-4000-8000-000000000001", B = "22222222-BBBB-4000-8000-000000000002", C = "33333333-CCCC-4000-8000-000000000003";
  const hide = "/api/v2/frames/hidden/hide", show = "/api/v2/frames/hidden/show";
  const mine = { scope: "frame", frame: "inkplate6" };
  // One window hides A and B for one frame; another then hides A and C for all frames.
  const step = (await call("POST", hide, { body: { entries: [{ photo: A, ...mine }, { photo: B, ...mine }] } })).body.changed;
  const t0 = step[0].at;
  await clock.advance(60_000);
  await call("POST", hide, { body: { entries: [{ photo: A, scope: "all" }, { photo: C, scope: "all" }] } });
  const undone = await call("POST", show, { body: { entries: step.map((/** @type {any} */ h) => ({ photo: h.guid, ...mine, at: h.at })) } });
  assert.deepEqual([undone.status, undone.body.changed.map((/** @type {any} */ h) => h.guid), undone.body.kept], [200, [A, B], []]);
  assert.deepEqual(undone.body.remaining, [{ guid: A, scope: "all", frame: null, at: t0 + 60_000, taken: "2023-07-01" }], "A still, C is not of this step");
  // An entry that is kept is one of them; a photo shown again wherever it is hidden has none.
  const kept = await call("POST", show, { body: { entries: [{ photo: A, scope: "all", at: t0 }] } });
  assert.deepEqual([kept.body.changed, kept.body.kept.length, kept.body.remaining], [[], 1, kept.body.kept]);
  const all = await call("POST", show, { body: { entries: [{ photo: A }] } });
  assert.deepEqual([all.body.changed.length, all.body.remaining], [1, []]);
  // Nothing was there to take away: what is left is said all the same, also for one photo in the body itself.
  const one = await call("POST", show, { body: { photo: C, ...mine } });
  assert.deepEqual([one.body.changed, one.body.remaining.map((/** @type {any} */ h) => `${h.guid} ${h.scope}`), frames.clients.hiddenEntries().length], [[], [`${C} all`], 1]);
});
