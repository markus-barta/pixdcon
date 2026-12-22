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
import { buildPlaylist, framePosition, nextLocalTime, zonedEpoch } from "../../src/frames/playlist.js";
import { FramesService } from "../../src/frames/service.js";
import { wholePhoto } from "../helpers/openpaper-frame.js";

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

test("buildPlaylist startAt: the list is the round from the chosen photo on, without the photo shown now", () => {
  const all = photos(["a", "b", "c", "d", "e", "f"]);
  const empty = { seed: "r1", rounds: /** @type {string[][]} */ ([]), handed: /** @type {Array<{guid: string, round: number}>} */ ([]) };
  const guids = (/** @type {any} */ r) => r.items.map((/** @type {any} */ i) => i.guid);
  // Shown now c; chosen e (after it) or a (before it). The firmware does not find c and starts at the first.
  assert.deepEqual(guids(buildPlaylist({ photos: all, order: "date", state: empty, lastShown: "c", count: 6, startAt: "e" })), ["e", "f", "a", "b", "d"]);
  const r = buildPlaylist({ photos: all, order: "date", state: empty, lastShown: "c", count: 6, startAt: "a" });
  assert.deepEqual(guids(r), ["a", "b", "d", "e", "f"]);
  // The handed list says the same (the page's estimate steps through it); the round the frame is in
  // is the list, the photo shown now at its end; the frame stood on c.
  assert.deepEqual(r.state.handed.map((h) => h.guid), ["a", "b", "d", "e", "f"]);
  assert.deepEqual(r.state.rounds, [["a", "b", "d", "e", "f", "c"]]);
  assert.equal(r.state.at, "c");
  // Choosing the photo shown now, or one not in the album, changes nothing.
  const plain = guids(buildPlaylist({ photos: all, order: "date", state: empty, lastShown: "c", count: 6 }));
  assert.deepEqual(plain, ["d", "e", "f", "a", "b", "c"]);
  assert.deepEqual(guids(buildPlaylist({ photos: all, order: "date", state: empty, lastShown: "c", count: 6, startAt: "c" })), plain);
  assert.deepEqual(guids(buildPlaylist({ photos: all, order: "date", state: empty, lastShown: "c", count: 6, startAt: "zz" })), plain);
  // A shorter list; no report yet.
  assert.deepEqual(guids(buildPlaylist({ photos: all, order: "date", state: empty, lastShown: "c", count: 3, startAt: "e" })), ["e", "f", "a"]);
  assert.deepEqual(guids(buildPlaylist({ photos: all, order: "date", state: empty, lastShown: null, count: 6, startAt: "d" })), ["d", "e", "f", "a", "b", "c"]);
  // Shuffled: from the chosen photo on in the round, the photo shown now left out.
  const first = buildPlaylist({ photos: all, order: "random", state: empty, lastShown: null, count: 6 });
  const round = first.items.map((i) => i.guid);
  const again = guids(buildPlaylist({ photos: all, order: "random", state: first.state, lastShown: round[2], count: 6, startAt: round[4] }));
  assert.deepEqual(again, [round[4], round[5], round[0], round[1], round[3]]);
});

test("buildPlaylist startAt: the next sync goes on from where the frame stands, nothing twice before the round is through", () => {
  // By date a choice is a jump: shown c, chosen a -> [a, b, d, e, f]; the frame goes on by date from
  // where it stands, and c comes again at its date.
  const six = photos(["a", "b", "c", "d", "e", "f"]);
  const chosen = buildPlaylist({ photos: six, order: "date", state: { seed: "r1", rounds: [], handed: [] }, lastShown: "c", count: 6, startAt: "a" });
  const fromE = buildPlaylist({ photos: six, order: "date", state: chosen.state, lastShown: "e", count: 6, elapsed: 3 }).items.map((i) => i.guid);
  assert.deepEqual(fromE, ["f", "a", "b", "c", "d", "e"]);
  for (const seed of ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"]) {
    const all = photos(["a", "b", "c"]);
    const first = buildPlaylist({ photos: all, order: "random", state: { seed, rounds: [], handed: [] }, lastShown: null, count: 3 });
    const round = first.items.map((i) => i.guid);
    // Codex round 1: [c, a, b], showing a, choose b.
    const picked = buildPlaylist({ photos: all, order: "random", state: first.state, lastShown: round[1], count: 3, startAt: round[2] });
    const list = picked.items.map((i) => i.guid);
    assert.deepEqual(list, [round[2], round[0]], seed);
    // Played to its end: the photo that was on the screen closes the round, then a new round.
    const after = buildPlaylist({ photos: all, order: "random", state: picked.state, lastShown: list[1], count: 3, elapsed: 1 }).items.map((i) => i.guid);
    assert.equal(after[0], round[1], seed);
    assert.deepEqual([...after].sort(), ["a", "b", "c"], seed);
    // Stopped on the first: it goes on with the second.
    const half = buildPlaylist({ photos: all, order: "random", state: picked.state, lastShown: list[0], count: 3, elapsed: 0 });
    assert.equal(half.items[0].guid, list[1], seed);
  }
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

test("shared detection on replacement: only smart rejects a stale fingerprint, fill retries", async (t) => {
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let calls = 0;
  const { frames, list } = await service(t, {
    focus: async (_file, width, height) => {
      if (++calls === 1) {
        started.resolve(undefined);
        await resume.promise;
      }
      return { faces: 0, box: null, decisions: wholePhoto(width, height) };
    },
  });
  const { guid } = list[0];
  const fill = frames.preview("inkplate6", guid);
  await started.promise;
  const smart = assert.rejects(frames.crop("inkplate6", guid), { statusCode: 409, code: "photo_changed" });
  list[0].bytes++;
  resume.resolve(undefined);
  await smart;
  assert.equal(JSON.parse((await fill).toString()).fit, "fill");
  assert.equal(calls, 2);
  assert.equal((await frames.crop("inkplate6", guid)).source, frames.faces[guid].source);
  assert.equal(calls, 2);
});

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

for (const stage of ["focus", "PNG"]) {
  test(`Inkplate GET promotes the warm-up during ${stage} without duplicating work`, async (t) => {
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let promotions = 0, calls = 0;
    /** @param {import("../../src/frames/render-pool.js").RenderControl|undefined} control */
    const pause = async (control) => {
      if (++calls > 1) return;
      assert.ok(control?.background);
      control.promote = () => { promotions++; };
      started.resolve(undefined);
      await resume.promise;
      assert.equal(control.background, false);
      assert.equal(control.inkplate, true);
    };
    const { frames } = await service(t, {
      async focus(_file, _width, _height, control) {
        if (stage === "focus") await pause(control);
        return { box: null, faces: 0 };
      },
      async renderEink(_file, _options, control) {
        if (stage === "PNG") await pause(control);
        else if (calls === 1) assert.equal(control?.background, false);
        return Buffer.from("shared");
      },
    });
    const { images } = /** @type {any} */ (frames.sync("inkplate6", new URLSearchParams()));
    frames.warmQueue.clear();
    await started.promise;
    const get = frames.image("inkplate6", `${images[0].id}.png`);
    resume.resolve(undefined);
    assert.equal((await get).toString(), "shared");
    assert.equal(promotions, 1);
    assert.equal(calls, 1);
  });
}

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

test("settings of a frame that owns them (iPad): what it reports is the truth; the page sends a set and sees whether it arrived", async (t) => {
  const { frames, clock } = await service(t);
  frames.clients.requestPairing("ipad-wz", `${TOKEN}z`, { type: "ipad", code: "888888" });
  frames.clients.acceptPairing("ipad-wz", "888888");
  assert.deepEqual(frames.clients.get("ipad-wz").settings, {}, "nothing until the frame reports");
  const choices = { interval: [10, 20, 60], brightness: { from: 0, to: 1 } };
  frames.clients.report("ipad-wz", {
    settings: { interval: 20, brightness: 0.5, nonsense: 7 },
    capabilities: { commands: ["next", "set"], settings: choices },
  });
  assert.deepEqual(frames.clients.get("ipad-wz").settings, { interval: 20, brightness: 0.5 });
  // The page changes the interval: a set goes out, nothing is stored.
  frames.clients.update("ipad-wz", { settings: { interval: 60, brightness: 0.5 } });
  const client = frames.clients.get("ipad-wz");
  assert.equal(client.settings.interval, 20, "unchanged until the frame reports it");
  assert.deepEqual(client.commands.map((c) => [c.name, c.args]), [["set", { interval: 60 }]], "only the changed key");
  assert.equal(client.lastSet?.status, "pending");
  assert.throws(() => frames.clients.update("ipad-wz", { settings: { interval: 7 } }), /interval: one of 10, 20, 60/);
  // The frame carries it out and reports the new value.
  frames.clients.report("ipad-wz", { settings: { interval: 60, brightness: 0.5 }, done: [client.lastSet?.id ?? ""], ignored: [] });
  assert.equal(frames.clients.get("ipad-wz").settings.interval, 60);
  assert.equal(frames.clients.get("ipad-wz").lastSet?.status, "done");
  // A set the frame never fetches expires after 30 s.
  frames.clients.update("ipad-wz", { settings: { brightness: 0.2 } });
  await clock.advance(31_000);
  assert.deepEqual(await frames.clients.waitForCommands("ipad-wz", 0), []);
  assert.equal(frames.clients.get("ipad-wz").lastSet?.status, "expired");
  // A frame that owns its settings gets none back in an answer.
  assert.equal("settings" in frames.answer("ipad-wz"), false);
  assert.equal("settings" in frames.answer("inkplate6"), true);
});

test("set: refused for a frame that does not offer it, without args, or with a value outside the frame's choices", async (t) => {
  const { frames } = await service(t);
  frames.clients.requestPairing("ipad-wz", `${TOKEN}w`, { type: "ipad", code: "999999" });
  frames.clients.acceptPairing("ipad-wz", "999999");
  frames.clients.report("ipad-wz", { capabilities: { commands: ["next"], settings: { interval: [10] } } });
  assert.throws(() => frames.clients.enqueue("ipad-wz", "set", { interval: 10 }), /Commands: next/);
  frames.clients.report("ipad-wz", { capabilities: { commands: ["next", "set"], settings: { interval: [10] } } });
  assert.throws(() => frames.clients.enqueue("ipad-wz", "set", {}), /set needs args/);
  assert.throws(() => frames.clients.enqueue("ipad-wz", "set", { interval: 30 }), /interval/);
  assert.throws(() => frames.clients.enqueue("inkplate6", "set", { interval_min: 30 }), /takes no commands/);
  assert.equal(frames.clients.enqueue("ipad-wz", "set", { interval: 10 }).args?.interval, 10);
});

test("command log (PIXD-154): one info line when a command is queued, done (with the time it took and a set's ignored keys), expired or pushed out; setting keys, never values", async (t) => {
  const { frames, clock } = await service(t);
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const all = [];
  frames.clients.deps = { ...frames.clients.deps, logger: { ...quiet, info: (/** @type {string} */ m) => { lines.push(m); all.push(m); } } };
  frames.clients.requestPairing("ipad-wz", `${TOKEN}l`, { type: "ipad", code: "151515" });
  frames.clients.acceptPairing("ipad-wz", "151515");
  frames.clients.report("ipad-wz", {
    settings: { interval: 20, brightness: 0.5 },
    capabilities: { commands: ["next", "pause", "set"], settings: { interval: [10, 20, 60], brightness: [0.2, 0.5, 1] } },
  });
  lines.length = 0;
  const set = frames.clients.enqueue("ipad-wz", "set", { interval: 60, brightness: 0.2 });
  const next = frames.clients.enqueue("ipad-wz", "next");
  assert.deepEqual(lines, [
    `[Frames] ipad-wz command ${set.id} set (interval, brightness) queued`,
    `[Frames] ipad-wz command ${next.id} next queued`,
  ]);
  // Done 1.2 s later; the same report says the frame could not take brightness.
  lines.length = 0;
  await clock.advance(1200);
  frames.clients.report("ipad-wz", { done: [set.id, next.id], ignored: ["brightness"] });
  assert.deepEqual(lines, [
    `[Frames] ipad-wz command ${set.id} set (interval, brightness) done after 1.2 s; ignored: brightness`,
    `[Frames] ipad-wz command ${next.id} next done after 1.2 s`,
  ]);
  // A repeated done (the frame lists it until its answer) logs nothing more;
  // a done without `ignored` says nothing about the set's keys.
  lines.length = 0;
  frames.clients.report("ipad-wz", { done: [set.id, next.id] });
  const quick = frames.clients.enqueue("ipad-wz", "set", { interval: 10 });
  frames.clients.report("ipad-wz", { done: [quick.id] });
  const none = frames.clients.enqueue("ipad-wz", "set", { interval: 20 });
  frames.clients.report("ipad-wz", { done: [none.id], ignored: [] });
  assert.deepEqual(lines, [
    `[Frames] ipad-wz command ${quick.id} set (interval) queued`,
    `[Frames] ipad-wz command ${quick.id} set (interval) done after 0.0 s`,
    `[Frames] ipad-wz command ${none.id} set (interval) queued`,
    `[Frames] ipad-wz command ${none.id} set (interval) done after 0.0 s; ignored: none`,
  ]);
  // Not done within 30 s: one expiry line, also when the page looks first.
  lines.length = 0;
  const late = frames.clients.enqueue("ipad-wz", "pause");
  await clock.advance(31_000);
  frames.clients.view("ipad-wz");
  assert.deepEqual(await frames.clients.waitForCommands("ipad-wz", 0), []);
  assert.deepEqual(lines, [
    `[Frames] ipad-wz command ${late.id} pause queued`,
    `[Frames] ipad-wz command ${late.id} pause expired: not done within 30 s`,
  ]);
  // A full queue pushes out its oldest command, and says so.
  lines.length = 0;
  const queued = Array.from({ length: 17 }, () => frames.clients.enqueue("ipad-wz", "next"));
  assert.equal(lines.length, 18);
  assert.equal(lines.at(-1), `[Frames] ipad-wz command ${queued[0].id} next dropped: queue full (16)`);
  // No setting value appears in any line (values sent: 60, 0.2, 10, 20).
  assert.equal(all.filter((line) => / command /.test(line)).some((line) => /\b(60|0\.2|10|20)\b(?! s)/.test(line.replace(/ c\d+ /, " "))), false);
});

test("command log (PIXD-154 gate r1): a frame's own words are logged only when plain; ignored keys only for the last set and only its own keys; an expiry is not found again after a restart", async (t) => {
  const { frames, clock, dir, list } = await service(t);
  /** @type {string[]} */
  const lines = [];
  const logger = { ...quiet, info: (/** @type {string} */ m) => lines.push(m) };
  frames.clients.deps = { ...frames.clients.deps, logger };
  frames.clients.requestPairing("ipad-wz", `${TOKEN}g`, { type: "ipad", code: "161616" });
  frames.clients.acceptPairing("ipad-wz", "161616");
  // A frame names its own commands (setting keys are pixdcon's schema's):
  // one with a line break is not logged as it is.
  frames.clients.report("ipad-wz", {
    capabilities: { commands: ["next", "set", "next\n[Frames] forged"], settings: { interval: [10, 60], brightness: [0.2, 1] } },
  });
  lines.length = 0;
  const odd = frames.clients.enqueue("ipad-wz", "next\n[Frames] forged");
  assert.deepEqual(lines, [`[Frames] ipad-wz command ${odd.id} ? queued`]);
  // Two sets in one report: `ignored` speaks for the last one only, and only
  // of its own keys; anything else the frame says there is not logged.
  lines.length = 0;
  const first = frames.clients.enqueue("ipad-wz", "set", { interval: 60 });
  const last = frames.clients.enqueue("ipad-wz", "set", { brightness: 0.2 });
  frames.clients.report("ipad-wz", { done: [odd.id, first.id, last.id], ignored: ["brightness", "interval", "secret=1", "x\ny"] });
  assert.deepEqual(lines.slice(2), [
    `[Frames] ipad-wz command ${odd.id} ? done after 0.0 s`,
    `[Frames] ipad-wz command ${first.id} set (interval) done after 0.0 s`,
    `[Frames] ipad-wz command ${last.id} set (brightness) done after 0.0 s; ignored: brightness`,
  ]);
  assert.equal(lines.some((line) => /secret|\n|forged/.test(line)), false);
  // A command that lapses is logged once, and its removal is written: a
  // restart does not find it, nor log its expiry, again.
  lines.length = 0;
  const lapsed = frames.clients.enqueue("ipad-wz", "next");
  await clock.advance(31_000);
  frames.clients.view("ipad-wz");
  await frames.stop();
  const again = new FramesService({
    dir, clock, logger, zone: "Europe/Vienna",
    album: { photos: () => list, photo: () => undefined, setSource() {}, hasSource: () => true, syncNow: async () => ({ ok: true, photos: 0, added: 0, removed: 0 }), start() {}, stop() {}, status: () => ({}) },
    render: { renderEink: async () => Buffer.alloc(0), renderWedge: async () => Buffer.alloc(0), focus: async () => ({ box: null, faces: 0 }), thumbnail: async () => Buffer.alloc(0) },
  });
  await again.start();
  again.clients.view("ipad-wz");
  assert.deepEqual(await again.clients.waitForCommands("ipad-wz", 0), []);
  await again.stop();
  assert.deepEqual(lines, [
    `[Frames] ipad-wz command ${lapsed.id} next queued`,
    `[Frames] ipad-wz command ${lapsed.id} next expired: not done within 30 s`,
  ]);
});

test("set: never before the frame reported it takes set; a set nobody fetches shows as expired on the page; a pending set survives a restart", async (t) => {
  const { frames, clock, dir, list } = await service(t);
  frames.clients.requestPairing("ipad-wz", `${TOKEN}v`, { type: "ipad", code: "121212" });
  frames.clients.acceptPairing("ipad-wz", "121212");
  // Not reported yet: no set, whatever the defaults say.
  assert.throws(() => frames.clients.enqueue("ipad-wz", "set", { interval: 60 }), /Commands: next, prev, pause, resume/);
  frames.clients.report("ipad-wz", { settings: { interval: 20 }, capabilities: { commands: ["next", "set"], settings: { interval: [20, 60] } } });
  frames.clients.update("ipad-wz", { settings: { interval: 60 } });
  // A restart one second later: the set is still delivered.
  await clock.advance(1000);
  await frames.clients.save();
  const again = new FramesService({
    dir, clock, logger: quiet, zone: "Europe/Vienna",
    album: { photos: () => list, photo: () => undefined, setSource() {}, hasSource: () => true, syncNow: async () => ({ ok: true, photos: 0, added: 0, removed: 0 }), start() {}, stop() {}, status: () => ({}) },
    render: { renderEink: async () => Buffer.alloc(0), renderWedge: async () => Buffer.alloc(0), focus: async () => ({ box: null, faces: 0 }), thumbnail: async () => Buffer.alloc(0) },
  });
  await again.start();
  t.after(() => again.stop());
  const delivered = await again.clients.waitForCommands("ipad-wz", 0);
  assert.deepEqual(delivered.map((c) => [c.name, c.args]), [["set", { interval: 60 }]]);
  assert.equal(again.clients.view("ipad-wz").lastSet?.status, "pending");
  // Nobody fetches it: the page sees it expire without any poll.
  await clock.advance(30_000);
  assert.equal(again.clients.view("ipad-wz").lastSet?.status, "expired");
  // The lapse is written (PIXD-154): stop before the folder goes.
  await again.stop();
});

test("acknowledged commands: a duplicate done waits for the running write; a failed write stays pending and fails the report", async (t) => {
  const { frames } = await service(t);
  frames.clients.requestPairing("ipad-wz", `${TOKEN}u`, { type: "ipad", code: "343434" });
  frames.clients.acceptPairing("ipad-wz", "343434");
  frames.clients.report("ipad-wz", { capabilities: { commands: ["next"] } });
  const command = frames.clients.enqueue("ipad-wz", "next");
  // A write that takes a while: the duplicate must not answer before it.
  /** @type {() => void} */
  let finish = () => {};
  const realSave = frames.clients.save.bind(frames.clients);
  let saves = 0;
  frames.clients.save = () => {
    saves++;
    return new Promise((resolve, reject) => { finish = () => realSave().then(resolve, reject); });
  };
  frames.clients.report("ipad-wz", { done: [command.id] });
  const first = frames.clients.saveIfNeeded();
  frames.clients.report("ipad-wz", { done: [command.id] });
  let duplicateDone = false;
  const duplicate = frames.clients.saveIfNeeded().then(() => { duplicateDone = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(duplicateDone, false, "the duplicate waits for the running write");
  finish();
  await Promise.all([first, duplicate]);
  assert.equal(saves, 1);
  // A failing write: the report fails, and the next one writes again.
  const second = frames.clients.enqueue("ipad-wz", "next");
  frames.clients.save = () => Promise.reject(new Error("disk full"));
  frames.clients.report("ipad-wz", { done: [second.id] });
  await assert.rejects(frames.clients.saveIfNeeded(), /disk full/);
  frames.clients.save = realSave;
  frames.clients.report("ipad-wz", { done: [second.id] });
  await frames.clients.saveIfNeeded();
  assert.equal(frames.clients.ackPending, false);
});

test("acknowledged commands: overlapping batches — every report answers only after a write that holds its acknowledgement", async (t) => {
  const { frames } = await service(t);
  frames.clients.requestPairing("ipad-wz", `${TOKEN}t`, { type: "ipad", code: "565656" });
  frames.clients.acceptPairing("ipad-wz", "565656");
  frames.clients.report("ipad-wz", { capabilities: { commands: ["next"] } });
  const c1 = frames.clients.enqueue("ipad-wz", "next");
  const c2 = frames.clients.enqueue("ipad-wz", "next");
  /** @type {Array<() => void>} */
  const finish = [];
  /** @type {Array<() => void>} */
  const fail = [];
  /** @type {string[][]} */
  const written = [];
  frames.clients.save = () => {
    written.push(frames.clients.get("ipad-wz").commands.map((c) => c.id));
    return new Promise((resolve, reject) => { finish.push(() => resolve(undefined)); fail.push(() => reject(new Error("disk full"))); });
  };
  frames.clients.report("ipad-wz", { done: [c1.id] });
  const a = frames.clients.saveIfNeeded(); // write A: c1
  await new Promise((r) => setTimeout(r, 5));
  frames.clients.report("ipad-wz", { done: [c2.id] });
  const b = frames.clients.saveIfNeeded(); // waits for A, then writes B: c2
  frames.clients.report("ipad-wz", { done: [c2.id] });
  let duplicateAnswered = false;
  const duplicate = frames.clients.saveIfNeeded().then(() => { duplicateAnswered = true; }, () => { duplicateAnswered = true; });
  finish[0]();
  await a;
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(written.length, 2, "write B started");
  assert.equal(duplicateAnswered, false, "the duplicate waits for B");
  fail[1](); // B fails
  await assert.rejects(b, /disk full/);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(written.length, 3, "the duplicate's check writes again");
  assert.equal(duplicateAnswered, false);
  finish[2]();
  await duplicate;
  assert.deepEqual(written[2], [], "c2's acknowledgement is in the write the duplicate waited for");
});

test("framePosition: steps from the last change, a change due in the night waits for its end", () => {
  const tz = "Europe/Vienna";
  const night = { start: "23:00", end: "07:00" };
  // Shown 21:19 Vienna (20:19 UTC), every 60 min: 22:19, then 23:19 is night → 07:00, then 08:00.
  const shownAt = Date.parse("2026-12-02T20:19:00Z");
  const at = (/** @type {string} */ iso) => framePosition({ shownAt, now: Date.parse(iso), intervalMin: 60, night, tz });
  assert.deepEqual(at("2026-12-02T20:30:00Z"), { steps: 0, nextAt: Date.parse("2026-12-02T21:19:00Z") });
  assert.deepEqual(at("2026-12-02T21:30:00Z"), { steps: 1, nextAt: Date.parse("2026-12-03T06:00:00Z") });
  assert.deepEqual(at("2026-12-03T06:30:00Z"), { steps: 2, nextAt: Date.parse("2026-12-03T07:00:00Z") });
});

test("framePosition: in the autumn overlap a night end of 02:30 is the later 02:30 when the earlier one has passed", () => {
  // 2026-10-25 Vienna: 03:00 CEST becomes 02:00 CET at 01:00 UTC. Shown 02:50 CEST (00:50 UTC);
  // +20 min is 02:10 CET, in the night again (23:00–02:30): it waits for 02:30 CET = 01:30 UTC.
  const position = framePosition({
    shownAt: Date.parse("2026-10-25T00:50:00Z"),
    now: Date.parse("2026-10-25T01:15:00Z"),
    intervalMin: 20,
    night: { start: "23:00", end: "02:30" },
    tz: "Europe/Vienna",
  });
  assert.deepEqual(position, { steps: 0, nextAt: Date.parse("2026-10-25T01:30:00Z") });
  assert.equal(nextLocalTime(Date.parse("2026-10-25T01:10:00Z"), "02:30", "Europe/Vienna", 0), Date.parse("2026-10-25T01:30:00Z"));
  assert.equal(nextLocalTime(Date.parse("2026-10-25T00:10:00Z"), "02:30", "Europe/Vienna", 0), Date.parse("2026-10-25T00:30:00Z"), "before the first 02:30: the first");
});

test("framePosition: long offline stretches never stop short of now", () => {
  const shownAt = Date.parse("2026-12-01T00:00:00Z");
  const now = shownAt + 12 * 24 * 60 * 60_000 + 60_000;
  const plain = framePosition({ shownAt, now, intervalMin: 5, night: null, tz: "Europe/Vienna" });
  assert.equal(plain.steps, 12 * 24 * 12);
  assert.ok((plain.nextAt ?? 0) > now);
  const nights = framePosition({ shownAt, now, intervalMin: 5, night: { start: "23:00", end: "07:00" }, tz: "Europe/Vienna" });
  assert.ok((nights.nextAt ?? 0) > now, "the next change lies ahead");
  assert.equal(nights.steps, 12 * 16 * 12, "16 day hours of 12 changes, 12 days");
  // Not heard of for more than 14 days: not followed, and no long walk.
  const started = Date.now();
  const lost = framePosition({ shownAt: Date.parse("2001-09-10T00:00:00Z"), now, intervalMin: 5, night: { start: "23:00", end: "07:00" }, tz: "Europe/Vienna" });
  assert.deepEqual(lost, { steps: 0, nextAt: null });
  assert.ok(Date.now() - started < 50, "answered at once");
});

test("buildPlaylist leftOut (PIXD-139): left-out photos keep their place; a whole round is the list without them, from wherever the frame stands, also on a left-out photo and after a choice", () => {
  let checked = 0;
  for (let n = 2; n <= 9; n += 1) {
    const all = Array.from({ length: n }, (_, i) => ({ guid: `g${i}`, taken: `20${10 + (i % 4)}-0${1 + (i % 7)}-01` }));
    for (const order of /** @type {const} */ (["date", "random"])) {
      for (let seedNo = 0; seedNo < 6; seedNo += 1) {
        // A state as a frame has it: two syncs in, the second from a photo of the first list.
        const empty = { seed: `s${seedNo}`, rounds: [], handed: [] };
        const one = buildPlaylist({ photos: all, order, state: empty, lastShown: null, count: n });
        const state = buildPlaylist({ photos: all, order, state: one.state, lastShown: one.items[seedNo % n]?.guid ?? null, count: n, elapsed: 1 }).state;
        for (let mask = 1; mask < 1 << n; mask += 1 + seedNo) {
          const leftOut = new Set(all.filter((_, i) => mask & (1 << i)).map((p) => p.guid));
          if (leftOut.size === n) continue;
          for (const lastShown of [null, ...all.map((p) => p.guid)]) {
            for (const startAt of [null, all[(mask + seedNo) % n].guid]) {
              const input = { photos: all, order, state, lastShown, count: n, elapsed: 1, startAt };
              const whole = buildPlaylist(input);
              if (startAt && leftOut.has(startAt)) continue; // a left-out photo is never chosen (service: 409)
              const skipped = buildPlaylist({ ...input, leftOut });
              assert.deepEqual(skipped.items, whole.items.filter((item) => !leftOut.has(item.guid)), JSON.stringify({ n, order, seedNo, mask, lastShown, startAt }));
              assert.ok(skipped.items.length > 0, "a photo not left out is always in the list");
              checked += 1;
            }
          }
        }
      }
    }
  }
  assert.ok(checked > 5000, `checked ${checked} cases`);
});

test("Inkplate pause: a choice reached independently before sync is satisfied, never skipped", async (t) => {
  const { frames, list } = await service(t);
  const name = "inkplate6";
  const sync = (/** @type {string} */ photo = "") => /** @type {any} */ (frames.sync(name, new URLSearchParams({ photo }))).images;
  const [a, b] = sync();
  sync(a.id);
  frames.chooseNext(name, { photo: list[1].guid });
  frames.clients.pause(name, true);
  const playlist = () => frames.clients.get(name).playlist;
  assert.equal(playlist().nextHanded, false);
  assert.deepEqual(sync(b.id), [b]);
  assert.deepEqual([playlist().next, playlist().nextHanded, playlist().nextFrom, playlist().nextHandedAt, playlist().beforeChoice],
    [null, false, null, null, null]);
  assert.deepEqual(sync(b.id), [b]);
});

test("Inkplate pause: Next and Previous follow the saved shuffle while the device holds one picture", async (t) => {
  const { frames, list, clock } = await service(t);
  const name = "inkplate6";
  list.push({ ...list[0], guid: "44444444-DDDD-4000-8000-000000000004", taken: "2024-04-01" });
  const [a, b, c, d] = list.map(p => p.guid);
  const client = frames.clients.update(name, { settings: { order: "random" } });
  client.playlist = { seed: "r1", order: "random", rounds: [[c, d, b, a]], handed: [] };
  const id = c.replaceAll("-", "");
  frames.clients.report(name, { showing: id, shown_at: Math.floor(clock.now() / 1000) });
  frames.clients.pause(name, true);
  const sync = () => /** @type {any} */ (frames.sync(name, new URLSearchParams({ photo: id }))).images;
  assert.equal(sync().length, 1);
  assert.equal(client.playlist.handed.length, 1);
  assert.equal(frames.chooseNext(name, { step: 1 })?.guid, d);
  frames.chooseNext(name, { photo: null });
  assert.equal(frames.chooseNext(name, { step: -1 })?.guid, a);
  frames.chooseNext(name, { photo: null });
  frames.clients.hide(name, d.replaceAll("-", ""), "device");
  assert.equal(frames.chooseNext(name, { step: 1 })?.guid, b, "skip hidden in shuffle order");
  frames.chooseNext(name, { photo: null });
  frames.clients.pause(name, false);
  assert.ok(sync()[0].id.startsWith(b.replaceAll("-", "")));
});
