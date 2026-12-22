/**
 * The photo frames' render pool (src/frames/render-pool.js, PIXD-136): face
 * detection and rendering in a worker thread, bounded, restartable.
 *
 * Owner: frames worker.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { manualClock, systemClock } from "../../src/core/clock.js";
import { RenderPool, promote } from "../../src/frames/render-pool.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** @param {import('node:test').TestContext} t */
async function photo(t) {
  const dir = await mkdtemp(join(tmpdir(), "pixd136-pool-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "photo.jpg");
  await writeFile(
    file,
    await sharp({ create: { width: 1200, height: 900, channels: 3, background: { r: 140, g: 100, b: 70 } } }).jpeg().toBuffer(),
  );
  return { dir, file };
}

test("render pool: renders, finds no face on a plain picture, and refuses a broken file — in a worker thread", async (t) => {
  const { dir, file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  const png = await pool.renderEink(file, { orientation: 90, fit: "fill", date: "month", taken: "2024-05-17" });
  const meta = await sharp(png).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [800, 600, "png"]);
  const wedge = await pool.renderWedge({ gamma: 0.65 });
  assert.equal((await sharp(wedge).metadata()).width, 800);
  assert.deepEqual(await pool.focus(file, 1200, 900), { box: null, faces: 0 });
  const broken = join(dir, "broken.jpg");
  await writeFile(broken, "not a picture");
  await assert.rejects(pool.renderEink(broken, {}));
  // The worker survives a failed job.
  assert.ok((await pool.renderWedge({ gamma: 0.8 })).length > 1000);
});

test("render pool: at most maxPending jobs wait; one more is refused at once", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet, maxPending: 2 });
  t.after(() => pool.stop());
  const a = pool.renderEink(file, {});
  const b = pool.renderEink(file, {});
  await assert.rejects(pool.renderEink(file, {}), /busy/);
  await Promise.all([a, b]);
});

test("render pool: a job that runs too long fails, the worker is replaced, the next job works", async (t) => {
  const { file } = await photo(t);
  const clock = manualClock();
  const pool = new RenderPool({ clock, logger: quiet, timeoutMs: 1000 });
  t.after(() => pool.stop());
  const slow = assert.rejects(pool.focus(file, 1200, 900), /longer than 1000 ms/);
  const first = pool.worker;
  await clock.advance(1001);
  await slow;
  assert.equal(pool.worker, null);
  assert.ok((await pool.renderWedge({})).length > 1000);
  assert.notEqual(pool.worker, first);
});

test("render pool: stop fails what waits and refuses new jobs", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  const waiting = assert.rejects(pool.focus(file, 1200, 900), /stopped/);
  await pool.stop();
  await waiting;
  await assert.rejects(pool.renderWedge({}), /stopped/);
});

test("render pool: a late error of a worker replaced after a timeout does not fail its successor's jobs", async (t) => {
  const { file } = await photo(t);
  const clock = manualClock();
  const pool = new RenderPool({ clock, logger: quiet, timeoutMs: 1000 });
  t.after(() => pool.stop());
  const slow = assert.rejects(pool.focus(file, 1200, 900), /longer than 1000 ms/);
  const retired = /** @type {import("node:worker_threads").Worker} */ (pool.worker);
  await clock.advance(1001);
  await slow;
  const next = pool.renderWedge({});
  retired.emit("error", new Error("late failure of the retired worker"));
  assert.ok((await next).length > 1000);
});

test("render pool: a full speculative queue cannot refuse an interactive request", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet, maxPending: 1 });
  t.after(() => pool.stop());
  const warm = assert.rejects(pool.renderSpectra(file, {}, { background: true, progress() {} }), /cancelled/);
  const preview = pool.renderWedge({});
  await warm;
  assert.ok((await preview).length > 1000);
});

test("render pool: interrupt speculative rendering, finish interactive work first and resume", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  /** @type {Array<number|null>} */
  const events = [];
  const started = Promise.withResolvers();
  const work = pool.renderSpectra(
    file,
    { dither: "atkinson" },
    {
      background: true,
      progress(value) {
        events.push(value);
        if (value !== null && value > 0) started.resolve(undefined);
      },
    },
  );
  await started.promise;
  const retired = pool.worker;
  await pool.renderWedge({});
  assert.notEqual(pool.worker, retired);
  assert.ok(events.lastIndexOf(null) > 1);
  assert.equal((await work).length, 960118);
  assert.equal(events.filter((n) => n === 0).length, 2);
});

for (const reason of ["timeout", "worker OOM"]) {
  test(`render pool: ${reason} rejects only the active job and drains the queue`, async (t) => {
    const clock = manualClock();
    const pool = new RenderPool({ clock, logger: quiet, timeoutMs: 1000 });
    t.after(() => pool.stop());
    const failed = assert.rejects(pool.renderWedge({}), {
      code: reason === "timeout" ? "RENDER_TIMEOUT" : "ERR_WORKER_OUT_OF_MEMORY",
    });
    const first = pool.worker;
    const queued = pool.renderWedge({});
    if (reason === "timeout") await clock.advance(1001);
    else first?.emit("error", Object.assign(new Error("synthetic"), { code: "ERR_WORKER_OUT_OF_MEMORY" }));
    await failed;
    assert.ok((await queued).length > 1000);
    assert.notEqual(pool.worker, first);
  });
}

test("render pool: focus at 20%, background work and interactive renders at halfway do not interrupt", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  const warm = pool.renderSpectra(file, {}, { background: true, progress() {} });
  const first = pool.worker;
  first?.emit("message", { id: pool.active, progress: 0.2 });
  const focus = pool.focus(file, 1200, 900);
  const next = pool.renderEink(file, {}, { background: true, progress() {} });
  assert.equal(pool.worker, first);
  first?.emit("message", { id: pool.active, progress: 0.5 });
  const wedge = pool.renderWedge({});
  assert.equal(pool.worker, first);
  await Promise.all([warm, focus, next, wedge]);
  assert.equal(pool.worker, first);
});

test("render pool: promoting shared focus preempts a warm-up below 20%", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  const warm = pool.renderSpectra(file, {}, { background: true, progress() {} });
  const first = pool.worker;
  first?.emit("message", { id: pool.active, progress: 0.19 });
  const control = { background: true, progress() {} };
  const focus = pool.focus(file, 1200, 900, control);
  assert.equal(pool.worker, first);
  promote(control);
  assert.notEqual(pool.worker, first);
  assert.equal((await focus).faces, 0);
  assert.equal((await warm).length, 960118);
});

test("render pool: an Inkplate GET jumps queued research and interrupts even advanced research", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  const started = Promise.withResolvers();
  /** @type {string[]} */
  const order = [];
  const research = (/** @type {string} */ name) => pool.renderSpectra(file, {}, {
    background: false,
    research: { start: async () => { order.push(name); }, pause() {} },
    progress(value) { if (value === 0) started.resolve(undefined); },
  });
  const a = research("a"), b = research("b");
  await started.promise;
  pool.worker?.emit("message", { id: pool.active, progress: 0.8 });
  const control = { background: true, progress(/** @type {number|null} */ value) {
    if (value === 0) order.push("inkplate");
  } };
  const png = pool.renderEink(file, {}, control);
  promote(control, true);
  await Promise.all([a, b, png]);
  assert.deepEqual(order, ["a", "inkplate", "a", "b"]);
});

test("render pool: the last places are a frame's alone; the page's work, however much, leaves a frame's fetch its room (PIXD-190 A1)", async (t) => {
  const pool = new RenderPool({ clock: systemClock(), logger: quiet, maxPending: 16 });
  t.after(() => pool.stop());
  assert.equal(pool.reserve, 2, "an eighth of the queue");
  assert.equal(new RenderPool({ clock: systemClock(), logger: quiet }).reserve, 8, "eight places of the default 64");
  // The page fills what it may: interactive work (previews, wedges), none of it to be shed.
  const page = Array.from({ length: 14 }, () => pool.renderWedge({}));
  await assert.rejects(pool.renderWedge({}), { code: "POOL_UNAVAILABLE" }, "the page's fifteenth is refused: two places are kept");
  await assert.rejects(pool.spectraPreview(Buffer.alloc(8), { background: true, progress() {} }), { code: "POOL_UNAVAILABLE" }, "what nobody waits for is refused too");
  // A frame that fetches finds room, and so does an Inkplate GET; then the queue is full for everyone.
  const fetch = pool.renderSpectraCard({}, { background: false, delivery: true, progress() {} });
  const ink = pool.renderSpectraCard({}, { background: false, inkplate: true, progress() {} });
  assert.equal(pool.pending.size, 16);
  await assert.rejects(pool.renderSpectraCard({}, { background: false, delivery: true, progress() {} }), { code: "POOL_UNAVAILABLE" });
  // … and they are served before the page's queue, which is all interactive too: the Inkplate first, then in order.
  assert.equal((await ink).length, 960118);
  await Promise.all(page);
  assert.equal((await fetch).length, 960118);
});

test("render pool: a small picture's decode waits behind what a frame or the page waits for, goes before a render nobody waits for, and is never interrupted (PIXD-190 A1)", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  const card = await pool.renderSpectraCard({});
  /** @type {string[]} */
  const order = [];
  const mark = (/** @type {string} */ name) => ({ background: name !== "fetch", delivery: name === "fetch", progress(/** @type {number|null} */ value) {
    if (value === 0) order.push(name);
  } });
  // A warm-up runs; then, in this order: another warm-up, a small picture, a frame's fetch.
  const running = pool.renderSpectra(file, {}, mark("warm-1"));
  const first = pool.worker;
  const queued = pool.renderSpectra(file, {}, mark("warm-2"));
  const small = pool.spectraPreview(card, mark("small"));
  first?.emit("message", { id: pool.active, progress: 0.6 });
  const fetch = pool.renderSpectraCard({}, mark("fetch"));
  await Promise.all([running, queued, small, fetch]);
  assert.deepEqual(order, ["warm-1", "fetch", "small", "warm-2"]);
  assert.equal(pool.worker, first, "nothing was interrupted");
  // While a decode runs, a frame's fetch waits for it (it is over sooner than a worker is replaced) and goes next.
  order.length = 0;
  const decode = pool.spectraPreview(card, mark("small"));
  const urgent = pool.renderSpectraCard({}, mark("fetch"));
  assert.equal(pool.worker, first);
  await Promise.all([decode, urgent]);
  assert.deepEqual(order, ["small", "fetch"]);
  assert.equal(pool.worker, first);
  // A full queue sheds a waiting decode for a frame's fetch, like any work nobody waits for.
  const tight = new RenderPool({ clock: systemClock(), logger: quiet, maxPending: 2, reserve: 0 });
  t.after(() => tight.stop());
  const busy = tight.renderWedge({});
  const shed = assert.rejects(tight.spectraPreview(card, { background: true, progress() {} }), /cancelled/);
  const served = tight.renderSpectraCard({}, { background: false, delivery: true, progress() {} });
  await shed;
  await Promise.all([busy, served]);
});

test("render pool: a photo that is sent is decoded in the same worker, never beside a render; a frame's fetch goes first and the photo still comes (PIXD-174)", async (t) => {
  const { dir } = await photo(t);
  const large = join(dir, "large.jpg");
  await writeFile(large, await sharp({ create: { width: 6000, height: 4500, channels: 3, background: { r: 140, g: 100, b: 70 } } }).jpeg({ progressive: true }).toBuffer());
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  /** @type {string[]} */
  const order = [];
  let asked = 0;
  let enough = true;
  const upload = () => ({
    background: false,
    progress(/** @type {number|null} */ value) { if (value === 0) order.push("photo"); },
    research: {
      start: async () => {
        asked++;
        if (!enough) throw Object.assign(new Error("synthetic"), { code: "NO_MEMORY" });
      },
      pause() { order.push("interrupted"); },
    },
  });
  const mark = (/** @type {string} */ name, /** @type {boolean} */ delivery) => ({ background: false, delivery, progress(/** @type {number|null} */ value) {
    if (value === 0) order.push(name);
  } });
  // The page waits for a render: the photo comes after it.
  await Promise.all([pool.renderSpectraCard({}, mark("page", false)), pool.sentPhoto(large, upload())]);
  assert.deepEqual([order, asked], [["page", "photo"], 1]);
  // A frame fetches while the photo is decoded: its render first, then the photo again, memory asked anew.
  order.length = 0;
  const decoding = pool.sentPhoto(large, upload());
  while (!order.length) await new Promise((resolve) => setImmediate(resolve));
  const [kept] = await Promise.all([decoding, pool.renderSpectraCard({}, mark("fetch", true))]);
  assert.deepEqual([order, asked], [["photo", "interrupted", "fetch", "photo"], 3]);
  const meta = await sharp(kept).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["jpeg", 3200, 2400]);
  // Not enough memory at its turn: it is not even started.
  order.length = 0;
  enough = false;
  await assert.rejects(pool.sentPhoto(large, upload()), { code: "NO_MEMORY" });
  assert.deepEqual(order, []);
  // What is no photo says so with a code of its own.
  enough = true;
  const broken = join(dir, "broken.jpg");
  await writeFile(broken, "not a picture");
  await assert.rejects(pool.sentPhoto(broken, upload()), { code: "PHOTO_DECODE_FAILED" });
});

test("render pool: whatever a frame fetches goes before an upload's decode, a long render too: one that waits, one that runs, one about to run again; two long renders keep their order (PIXD-197)", async (t) => {
  const { file } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  /** @type {string[]} */
  let order = [];
  /** What the admission of an upload waits for. @type {() => Promise<void>|void} */
  let admission = () => {};
  /** @param {string} name @param {{delivery?: boolean, inkplate?: boolean, research?: boolean}} [how] */
  const control = (name, { delivery = false, inkplate = false, research = true } = {}) => ({
    background: false, delivery, inkplate,
    progress(/** @type {number|null} */ value) { if (value === 0) order.push(name); },
    ...(research ? { research: { start: async () => { if (name === "upload") await admission(); }, pause() { order.push(`${name} stops`); } } } : {}),
  });
  const upload = () => pool.sentPhoto(file, control("upload"));
  const long = (/** @type {string} */ name, delivery = false) => pool.renderSpectra(file, {}, control(name, { delivery }));
  const started = async (/** @type {string} */ name) => {
    while (!order.includes(name)) await new Promise((resolve) => setImmediate(resolve));
  };

  // It waits, and the fetch comes after it: an Inkplate has the worker meanwhile.
  await Promise.all([pool.renderEink(file, {}, control("inkplate", { inkplate: true, research: false })), upload(), long("fetch", true)]);
  assert.deepEqual(order, ["inkplate", "fetch", "upload"]);

  // It runs: it stops for the fetch and runs again after it. A comparison is as long a render.
  order = [];
  const decoding = upload();
  await started("upload");
  await Promise.all([decoding, pool.renderSpectraComparison(file, {}, control("fetch", { delivery: true }))]);
  assert.deepEqual(order, ["upload", "upload stops", "fetch", "upload"]);

  // It was let in and is about to run (again) when the fetch comes.
  order = [];
  const asked = Promise.withResolvers(), gate = Promise.withResolvers();
  admission = async () => {
    asked.resolve(undefined);
    await gate.promise;
  };
  const admitted = upload();
  await asked.promise;
  const fetch = long("fetch", true);
  gate.resolve(undefined);
  await Promise.all([admitted, fetch]);
  assert.deepEqual(order, ["upload stops", "fetch", "upload"]);

  // Two long renders: the fetch neither stops the page's nor goes before one that waited longer; the upload is last.
  order = [];
  const first = long("page 1");
  await started("page 1");
  pool.worker?.emit("message", { id: pool.active, progress: 0.1 });
  const worker = pool.worker;
  await Promise.all([first, long("page 2"), upload(), long("fetch", true)]);
  assert.deepEqual(order, ["page 1", "page 2", "fetch", "upload"]);
  assert.equal(pool.worker, worker);
});

test("render pool: with a probe's long render in the background the order is one, whoever came first: something always runs, and nothing is asked twice (PIXD-197 round 2)", async (t) => {
  const { dir } = await photo(t);
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  const missing = join(dir, "missing.jpg"); // Fails as soon as it runs: the order is all that is asked here.
  /** @type {string[]} */
  let order = [];
  let asked = 0;
  /** @type {() => Promise<void>|void} */
  let gate = () => {};
  const KINDS = /** @type {const} */ ({
    ink: { background: false, inkplate: true },
    probe: { background: true, delivery: true },
    fetch: { background: false, delivery: true },
    page: { background: false },
    ahead: { background: true },
    upload: { background: false },
  });
  /** @param {keyof typeof KINDS} name */
  const add = (name) => {
    const control = { ...KINDS[name],
      progress(/** @type {number|null} */ value) { if (value === 0) order.push(name); },
      research: {
        start: async () => {
          if (name === "ink") return void (await gate());
          await new Promise((resolve) => setImmediate(resolve));
          // Two jobs that each let the other go first would ask for ever.
          if (++asked > 40) throw new Error("nobody goes first");
        },
        pause() {},
      } };
    return name === "upload" ? pool.sentPhoto(missing, control) : pool.renderSpectra(missing, {}, control);
  };
  /** @param {string[]} names @returns {string[][]} */
  const orders = (names) => names.length < 2 ? [names] : names.flatMap((name) => orders(names.filter((one) => one !== name)).map((rest) => [name, ...rest]));

  for (const [jobs, expected] of /** @type {Array<[Array<keyof typeof KINDS>, (came: string[]) => string[]]>} */ ([
    [["upload", "probe"], () => ["probe", "upload"]],
    [["upload", "probe", "ahead"], () => ["probe", "upload", "ahead"]],
    [["upload", "fetch", "ahead"], () => ["fetch", "upload", "ahead"]],
    [["upload", "page", "ahead"], () => ["upload", "page", "ahead"]],
    // Between two long renders it is as without an upload: what somebody waits for before a probe's, else who came first.
    [["probe", "page"], () => ["page", "probe"]],
    [["upload", "probe", "page"], () => ["page", "probe", "upload"]],
    [["upload", "fetch", "page"], (came) => came.indexOf("page") < came.indexOf("fetch") ? ["page", "fetch", "upload"] : ["fetch", "upload", "page"]],
  ])) {
    for (const came of orders(jobs)) {
      order = [];
      asked = 0;
      const { promise, resolve } = Promise.withResolvers();
      gate = () => promise;
      // The worker is another's while they come.
      const done = [add("ink"), ...came.map((name) => add(/** @type {keyof typeof KINDS} */ (name)))].map((work) => work.catch((error) => error.message));
      resolve(undefined);
      await Promise.all(done);
      assert.deepEqual(order, ["ink", ...expected(came)], `came as ${came}`);
      assert.equal(asked, came.length, `each was let in once: ${came}`);
    }
  }
});

test("render pool: an upload's decode that runs, or is about to run again, stops for a probe's long render, and never the other way round (PIXD-197 round 2)", async (t) => {
  const { dir, file } = await photo(t);
  const large = join(dir, "large.jpg");
  await writeFile(large, await sharp({ create: { width: 6000, height: 4500, channels: 3, background: { r: 140, g: 100, b: 70 } } }).jpeg({ progressive: true }).toBuffer());
  const pool = new RenderPool({ clock: systemClock(), logger: quiet });
  t.after(() => pool.stop());
  /** @type {string[]} */
  let order = [];
  let asked = 0;
  /** What the upload's admission waits for, by how often it was asked. @type {(time: number) => Promise<void>|void} */
  let admission = () => {};
  /** @param {string} name @param {boolean} background @param {boolean} delivery */
  const control = (name, background, delivery) => ({
    background, delivery,
    progress(/** @type {number|null} */ value) { if (value === 0) order.push(name); },
    research: {
      start: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        if (name === "upload") await admission(++asked);
        if (asked > 20) throw new Error("nobody goes first");
      },
      pause() { order.push(`${name} stops`); },
    },
  });
  const upload = () => pool.sentPhoto(large, control("upload", false, false));
  const probe = () => pool.renderSpectra(file, {}, control("probe", true, true));
  const ahead = () => pool.renderSpectra(file, {}, control("ahead", true, false));
  const until = async (/** @type {() => boolean} */ check) => {
    while (!check()) await new Promise((resolve) => setImmediate(resolve));
  };

  // It runs, with what the frame may want later behind it: only the probe goes before it.
  let work = [upload(), ahead()];
  await until(() => order.includes("upload"));
  await Promise.all([...work, probe()]);
  assert.deepEqual(order, ["upload", "upload stops", "probe", "upload", "ahead"]);

  // It was stopped once and is let in again when the next frame's probe comes.
  order = [];
  asked = 0;
  const again = Promise.withResolvers(), gate = Promise.withResolvers();
  admission = async (time) => {
    if (time !== 2) return;
    again.resolve(undefined);
    await gate.promise;
  };
  work = [upload()];
  await until(() => order.includes("upload"));
  work.push(probe());
  await again.promise;
  work.push(probe());
  gate.resolve(undefined);
  await Promise.all(work);
  assert.deepEqual(order, ["upload", "upload stops", "probe", "upload stops", "probe", "upload"]);
  admission = () => {};

  // The probe's render has begun, however little of it is done: the upload waits.
  order = [];
  asked = 0;
  work = [probe()];
  await until(() => order.includes("probe"));
  pool.worker?.emit("message", { id: pool.active, progress: 0.1 });
  const worker = pool.worker;
  await Promise.all([...work, upload(), ahead()]);
  assert.deepEqual(order, ["probe", "upload", "ahead"]);
  assert.equal(pool.worker, worker, "nothing was interrupted");

  // A page's render keeps its place before a frame's long one, the probe's or the real GET's. The upload that runs
  // stops all the same: the frame would wait for its decode as well.
  for (const [name, frame] of /** @type {const} */ ([["probe", probe], ["fetch", () => pool.renderSpectra(file, {}, control("fetch", false, true))]])) {
    order = [];
    asked = 0;
    work = [upload(), pool.renderSpectra(file, {}, control("page", false, false))];
    await until(() => order.includes("upload"));
    await Promise.all([...work, frame()]);
    assert.deepEqual(order, ["upload", "upload stops", "page", name, "upload"]);
    assert.equal(asked, 2, "the upload was let in twice, not more");
  }

  // Without a frame it stops for nobody.
  order = [];
  asked = 0;
  work = [upload()];
  await until(() => order.includes("upload"));
  await Promise.all([...work, pool.renderSpectra(file, {}, control("page", false, false))]);
  assert.deepEqual(order, ["upload", "page"]);

  // A full queue: an upload is refused rather than taking a probe's place.
  const tight = new RenderPool({ clock: systemClock(), logger: quiet, maxPending: 2, reserve: 0 });
  t.after(() => tight.stop());
  const kept = [tight.renderWedge({}), tight.renderSpectraCard({}, { background: true, delivery: true, progress() {} })];
  await assert.rejects(tight.sentPhoto(file, { background: false, progress() {} }), /busy/);
  await Promise.all(kept);
});
