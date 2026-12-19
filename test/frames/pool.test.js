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
