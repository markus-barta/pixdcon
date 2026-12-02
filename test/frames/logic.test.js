/**
 * Photo frames: playlist rounds, time-zone edges, the render cache under
 * concurrent setting changes, bounded background work, contained background
 * failures, and revisions of settings that change with a frame's choices
 * (PIXD-136, review gate round 1).
 *
 * Owner: frames worker.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { manualClock } from "../../src/core/clock.js";
import { buildPlaylist, nextLocalTime, zonedEpoch } from "../../src/frames/playlist.js";
import { FramesService } from "../../src/frames/service.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const TOKEN = "logic-token-0123456789abcdefABCD";

test("zonedEpoch: a wall time in the spring gap is the moment the clocks jump; in the autumn overlap the earlier instant", () => {
  const tz = "Europe/Vienna";
  assert.equal(new Date(zonedEpoch(2026, 3, 29, 2, 30, tz)).toISOString(), "2026-03-29T01:00:00.000Z");
  assert.equal(new Date(zonedEpoch(2026, 10, 25, 2, 30, tz)).toISOString(), "2026-10-25T00:30:00.000Z");
  assert.equal(new Date(zonedEpoch(2026, 12, 3, 3, 30, tz)).toISOString(), "2026-12-03T02:30:00.000Z");
  assert.equal(new Date(zonedEpoch(2026, 7, 1, 3, 30, tz)).toISOString(), "2026-07-01T01:30:00.000Z");
});

test("nextLocalTime: a 02:30 sync on the spring-forward day runs that night at 03:00, not a day later", () => {
  const tz = "Europe/Vienna";
  const at = nextLocalTime(Date.parse("2026-03-29T00:45:00Z"), "02:30", tz);
  assert.equal(new Date(at).toISOString(), "2026-03-29T01:00:00.000Z");
  const autumn = nextLocalTime(Date.parse("2026-10-24T23:00:00Z"), "02:30", tz);
  assert.equal(new Date(autumn).toISOString(), "2026-10-25T00:30:00.000Z");
});

/** @param {string[]} guids */
const photos = (guids) => guids.map((guid, i) => ({ guid, taken: `2024-01-${String(i + 1).padStart(2, "0")}` }));

test("buildPlaylist random: across a wrap every photo still comes once per round", () => {
  const all = photos(["a", "b", "c", "d", "e"]);
  let state = { seed: "r1", rounds: /** @type {string[][]} */ ([]), handed: /** @type {Array<{guid: string, round: number}>} */ ([]) };
  /** @type {string[]} */
  const shown = [];
  let last = null;
  // Many syncs of 3 pictures each; the frame shows each list completely.
  for (let sync = 0; sync < 20; sync++) {
    const { items, state: next } = buildPlaylist({ photos: all, order: "random", state, lastShown: last, count: 3 });
    assert.equal(new Set(items.map((i) => i.guid)).size, items.length, "no repeats inside a list");
    shown.push(...items.map((i) => i.guid));
    last = items.at(-1)?.guid ?? null;
    state = next;
  }
  // Cut the sequence into rounds of five: each round holds each photo once.
  for (let start = 0; start + 5 <= shown.length; start += 5)
    assert.deepEqual([...shown.slice(start, start + 5)].sort(), ["a", "b", "c", "d", "e"], `round at ${start}: ${shown.slice(start, start + 5)}`);
});

test("buildPlaylist: a frame still in the old round continues there; removed photos drop out, new ones join the round's end", () => {
  const all = photos(["a", "b", "c", "d", "e"]);
  const first = buildPlaylist({ photos: all, order: "random", state: { seed: "s", rounds: [], handed: [] }, lastShown: null, count: 4 });
  const round = first.state.rounds[0];
  // The frame showed only the first two; the next list continues after the second.
  const second = buildPlaylist({ photos: all, order: "random", state: first.state, lastShown: first.items[1].guid, count: 2 });
  assert.deepEqual(second.items.map((i) => i.guid), round.slice(2, 4));
  // A photo leaves the album and one joins.
  const changed = [...photos(["a", "b", "c", "d", "e"]).filter((p) => p.guid !== round[3]), { guid: "f", taken: "2025-01-01" }];
  const third = buildPlaylist({ photos: changed, order: "random", state: second.state, lastShown: round[2], count: 2 });
  assert.deepEqual(third.items.map((i) => i.guid), [round[4], "f"]);
});

test("buildPlaylist date order: oldest first, and a wrap starts again at the oldest without repeats in the list", () => {
  const all = photos(["a", "b", "c", "d", "e"]);
  const { items } = buildPlaylist({ photos: all, order: "date", state: { seed: "x", rounds: [], handed: [] }, lastShown: "c", count: 5 });
  assert.deepEqual(items.map((i) => i.guid), ["d", "e", "a", "b", "c"]);
});

/**
 * @param {import('node:test').TestContext} t
 * @param {Partial<import("../../src/frames/service.js").RenderLike>} [render]
 */
async function service(t, render = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pixd136-logic-"));
  const clock = manualClock(Date.parse("2026-12-02T10:00:00Z"));
  const list = ["11111111-AAAA-4000-8000-000000000001", "22222222-BBBB-4000-8000-000000000002", "33333333-CCCC-4000-8000-000000000003"]
    .map((guid, i) => ({ guid, taken: `2024-0${i + 1}-01`, width: 4000, height: 3000, file: `/nowhere/${guid}.jpg`, bytes: 1 }));
  /** @type {string[]} */
  const warnings = [];
  const frames = new FramesService({
    dir,
    clock,
    logger: { ...quiet, warn: (/** @type {string} */ m) => warnings.push(m) },
    zone: "Europe/Vienna",
    album: {
      photos: () => list, photo: (guid) => list.find((p) => p.guid === guid),
      setSource() {}, hasSource: () => true, syncNow: async () => ({ ok: true, photos: 3, added: 0, removed: 0 }),
      start() {}, stop() {}, status: () => ({ set: true }),
    },
    render: {
      renderEink: async (_file, options) => Buffer.from(JSON.stringify(options)),
      renderWedge: async () => Buffer.from("wedge"),
      focus: async () => ({ box: null, faces: 0 }),
      thumbnail: async () => Buffer.from("jpeg"),
      ...render,
    },
  });
  await frames.start();
  t.after(async () => {
    await frames.stop();
    await rm(dir, { recursive: true, force: true });
  });
  frames.clients.requestPairing("inkplate6", TOKEN, { type: "inkplate", code: "123456" });
  frames.clients.acceptPairing("inkplate6", "123456");
  return { frames, dir, clock, warnings, list };
}

test("render cache: a setting changed while faces are found does not put that picture under the old id", async (t) => {
  /** @type {(value: {box: null, faces: number}) => void} */
  let release = () => {};
  /** @type {() => void} */
  let called = () => {};
  const focusCalled = new Promise((resolve) => { called = () => resolve(undefined); });
  const { frames } = await service(t, {
    focus: () => new Promise((resolve) => { release = resolve; called(); }),
  });
  const { images } = /** @type {any} */ (frames.sync("inkplate6", new URLSearchParams()));
  const pending = frames.image("inkplate6", `${images[0].id}.png`);
  await focusCalled; // the render waits for its face box now
  frames.clients.update("inkplate6", { settings: { orientation: 90 } });
  release({ box: null, faces: 0 });
  const png = JSON.parse((await pending).toString());
  assert.equal(png.orientation, 0, "rendered with the settings its id was made for");
  frames.clients.update("inkplate6", { settings: { orientation: 0 } });
  const again = JSON.parse((await frames.image("inkplate6", `${images[0].id}.png`)).toString());
  assert.equal(again.orientation, 0);
});

test("warm queue: repeated syncs keep one playlist per frame, not one per sync", async (t) => {
  const { frames } = await service(t, { focus: () => new Promise(() => {}) });
  for (let i = 0; i < 10; i++) frames.sync("inkplate6", new URLSearchParams());
  assert.ok(frames.warmPending() <= 3, `${frames.warmPending()} pictures queued for 3 photos`);
});

test("background failures are logged, never unhandled: faces.json write and pruning", async (t) => {
  const { frames, dir, warnings } = await service(t);
  /** @type {unknown[]} */
  const unhandled = [];
  const onUnhandled = (/** @type {unknown} */ reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  // faces.json cannot be written: its directory becomes read-only.
  await chmod(dir, 0o500);
  const { images } = /** @type {any} */ (frames.sync("inkplate6", new URLSearchParams()));
  await frames.image("inkplate6", `${images[0].id}.png`); // the picture itself is fine (render/ stays writable)
  await frames.facesSaving;
  // Pruning a render folder that cannot be read.
  await chmod(dir, 0o700);
  await mkdir(join(dir, "render", "inkplate6"), { recursive: true });
  await chmod(join(dir, "render", "inkplate6"), 0o000);
  try {
    frames.sync("inkplate6", new URLSearchParams());
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await chmod(join(dir, "render", "inkplate6"), 0o700);
  }
  assert.deepEqual(unhandled, []);
  assert.ok(warnings.some((w) => w.includes("faces.json")), warnings.join(" | "));
});

test("settings: a value changed by the frame's new choices raises settings_rev and its key revision", async (t) => {
  const { frames } = await service(t);
  frames.clients.requestPairing("ipad-wz", `${TOKEN}x`, { type: "ipad", code: "654321" });
  frames.clients.acceptPairing("ipad-wz", "654321");
  const before = frames.clients.get("ipad-wz");
  assert.equal(before.settings.interval, 60);
  const rev = before.rev;
  const client = frames.clients.report("ipad-wz", { capabilities: { settings: { interval: [10, 20] } } });
  assert.equal(client.settings.interval, 10);
  assert.equal(client.rev, rev + 1);
  assert.equal(client.keyRev.interval, rev + 1);
  // A frame change based on the old revision does not overwrite it.
  frames.clients.report("ipad-wz", { changed: { interval: 20 }, base_rev: rev });
  assert.equal(frames.clients.get("ipad-wz").settings.interval, 10);
});

test("buildPlaylist: a retried sync from the same photo gives the same list, also at the end of a random round", () => {
  const all = photos(["a", "b", "c", "d", "e"]);
  /** @type {import("../../src/frames/playlist.js").PlaylistState} */
  let state = { seed: "r1", order: "random", rounds: [], handed: [], at: null };
  let last = null;
  for (let sync = 0; sync < 7; sync++) {
    const first = buildPlaylist({ photos: all, order: "random", state, lastShown: last, count: 3 });
    const retried = buildPlaylist({ photos: all, order: "random", state: first.state, lastShown: last, count: 3 });
    assert.deepEqual(retried.items.map((i) => i.guid), first.items.map((i) => i.guid), `sync ${sync}`);
    state = retried.state;
    last = retried.items.at(-1)?.guid ?? null;
  }
});

test("buildPlaylist: switching from date to random starts a shuffled round at once", () => {
  const all = photos(["a", "b", "c", "d", "e", "f", "g", "h"]);
  const dated = buildPlaylist({ photos: all, order: "date", state: { seed: "q", rounds: [], handed: [] }, lastShown: null, count: 2 });
  assert.deepEqual(dated.items.map((i) => i.guid), ["a", "b"]);
  const shuffled = buildPlaylist({ photos: all, order: "random", state: dated.state, lastShown: "b", count: 6 });
  assert.notDeepEqual(shuffled.items.map((i) => i.guid), ["c", "d", "e", "f", "g", "h"], "not the rest of the date round");
  assert.equal(shuffled.state.order, "random");
});

test("faces: a busy or failing render pool is retried; only the third failure renders without faces for good", async (t) => {
  let calls = 0;
  /** @type {Array<"fail"|"box">} */
  const script = ["fail", "box"];
  const { frames } = await service(t, {
    focus: async () => {
      calls++;
      if (script.shift() === "fail") throw new Error("render pool busy");
      return { box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, faces: 1 };
    },
  });
  const { images } = /** @type {any} */ (frames.sync("inkplate6", new URLSearchParams()));
  frames.warmQueue.clear();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const id = images.at(-1).id;
  calls = 0;
  script.splice(0, script.length, "fail", "box");
  await assert.rejects(frames.image("inkplate6", `${id}.png`), /busy/);
  const png = JSON.parse((await frames.image("inkplate6", `${id}.png`)).toString());
  assert.deepEqual(png.focus, { x: 0.1, y: 0.1, w: 0.2, h: 0.2 });
  assert.equal(calls, 2);
});

test("settings: a setting the frame no longer offers is removed through the revisions", async (t) => {
  const { frames } = await service(t);
  frames.clients.requestPairing("ipad-wz", `${TOKEN}y`, { type: "ipad", code: "777777" });
  frames.clients.acceptPairing("ipad-wz", "777777");
  frames.clients.report("ipad-wz", { capabilities: { settings: { interval: [10, 20], brightness: { from: 0, to: 1 } } } });
  const rev = frames.clients.get("ipad-wz").rev;
  const client = frames.clients.report("ipad-wz", { capabilities: { settings: { interval: [10, 20] } } });
  assert.equal("brightness" in client.settings, false);
  assert.equal(client.rev, rev + 1);
  assert.equal(client.keyRev.brightness, rev + 1);
});

test("buildPlaylist: an album smaller than a day's list comes round completely, and retries stay the same", () => {
  const all = photos(["a", "b", "c", "d", "e"]);
  for (const order of /** @type {Array<"date"|"random">} */ (["date", "random"])) {
    /** @type {import("../../src/frames/playlist.js").PlaylistState} */
    let state = { seed: "s9", order, rounds: [], handed: [], at: null };
    let last = null;
    for (let sync = 0; sync < 6; sync++) {
      const first = buildPlaylist({ photos: all, order, state, lastShown: last, count: 40 });
      assert.deepEqual([...first.items.map((i) => i.guid)].sort(), ["a", "b", "c", "d", "e"], `${order} sync ${sync}: the whole album`);
      const retried = buildPlaylist({ photos: all, order, state: first.state, lastShown: last, count: 40 });
      assert.deepEqual(retried.items, first.items, `${order} sync ${sync}: retried`);
      state = retried.state;
      last = retried.items.at(-2)?.guid ?? null; // the frame stopped somewhere inside the list
    }
  }
});

test("buildPlaylist: a frame that plays every full-album list keeps getting new random rounds", () => {
  const all = photos(["a", "b", "c", "d", "e"]);
  /** @type {import("../../src/frames/playlist.js").PlaylistState} */
  let state = { seed: "r1", order: "random", rounds: [], handed: [], at: null };
  let last = null;
  /** @type {string[]} */
  const lists = [];
  for (let sync = 0; sync < 6; sync++) {
    const { items, state: next } = buildPlaylist({ photos: all, order: "random", state, lastShown: last, count: 5, elapsed: 24 });
    assert.deepEqual([...items.map((i) => i.guid)].sort(), ["a", "b", "c", "d", "e"]);
    lists.push(items.map((i) => i.guid).join(""));
    state = next;
    last = items.at(-1)?.guid ?? null; // played to the end
  }
  assert.ok(new Set(lists.slice(1)).size > 1, `the order changes: ${lists.join(" ")}`);
});

test("faces: an unavailable render pool never counts against the photo; detection runs once the pool is back", async (t) => {
  const { POOL_UNAVAILABLE } = await import("../../src/frames/render-pool.js");
  let busy = 5;
  const { frames } = await service(t, {
    focus: async () => {
      if (busy-- > 0) throw Object.assign(new Error("render pool busy"), { code: POOL_UNAVAILABLE });
      return { box: { x: 0.2, y: 0.2, w: 0.1, h: 0.1 }, faces: 1 };
    },
  });
  const { images } = /** @type {any} */ (frames.sync("inkplate6", new URLSearchParams()));
  frames.warmQueue.clear();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const id = images.at(-1).id;
  while (busy > 0) await assert.rejects(frames.image("inkplate6", `${id}.png`), /busy/);
  const png = JSON.parse((await frames.image("inkplate6", `${id}.png`)).toString());
  assert.deepEqual(png.focus, { x: 0.2, y: 0.2, w: 0.1, h: 0.1 });
});
