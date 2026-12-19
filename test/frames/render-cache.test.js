import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RenderCache } from "../../src/frames/render-cache.js";
import { RenderJobs } from "../../src/frames/render-jobs.js";
import { availableMemory, MIN_RESEARCH_MEMORY } from "../../src/frames/render-guard.js";
import { RenderPool } from "../../src/frames/render-pool.js";
import { manualClock } from "../../src/core/clock.js";

/** @param {string} guid */
const variant = (guid) => ({
  guid,
  look: "natural",
  mixing: "feedback",
  kind: "photo",
  at: 123,
  key: createHash("sha256").update(guid).digest("hex"),
});
test("Spectra disk cache: LRU by bytes, touches, restart, corruption, per-photo, clear and upgrade", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "spectra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [a, b, c] = ["a", "b", "c"].map(variant);
  const bytes = Buffer.alloc(1000, 37);
  const cache = new RenderCache(dir, "1", 3100);
  await cache.start();
  assert.equal(await cache.get(a.key), null);
  await cache.put(a, bytes);
  await cache.put(b, bytes);
  assert.deepEqual(await cache.get(a.key), bytes);
  await cache.put(c, bytes);
  assert.equal(await cache.get(b.key), null);
  assert.equal(cache.stats().entries, 2);
  assert.ok(cache.bytes <= cache.limitBytes);
  const restart = new RenderCache(dir, "1", 3100);
  await restart.start();
  assert.deepEqual(await restart.get(a.key), bytes);
  await writeFile(restart.file(c.key), Buffer.alloc(1512));
  assert.equal(await restart.get(c.key), null);
  await restart.put(c, bytes);
  assert.deepEqual(await restart.clear("a"), { deleted: 1 });
  assert.equal(await restart.get(a.key), null);
  assert.deepEqual(await restart.get(c.key), bytes);
  assert.deepEqual(await restart.clear(), { deleted: 1 });
  assert.equal(restart.bytes, 0);
  await restart.put(a, bytes, "initial-crop");
  assert.deepEqual(await restart.get(a.key, "initial-crop"), bytes);
  assert.equal(await restart.get(a.key, "changed-crop"), null);
  assert.equal(restart.bytes, 0);
  await restart.put(b, bytes);
  const upgrade = new RenderCache(dir, "2");
  await upgrade.start();
  assert.equal(upgrade.stats().entries, 0);
  assert.equal(await upgrade.get(b.key), null);
});

test("Spectra jobs: promotion shares one progress stream, delete wins an in-flight write", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "spectra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = manualClock(),
    logger = { info() {}, debug() {}, warn() {}, error() {} };
  const jobs = new RenderJobs({ dir, clock, logger }, "v1");
  await jobs.start();
  const request = { ...variant("a"), frame: "desk" };
  const started = Promise.withResolvers(),
    gate = Promise.withResolvers();
  let calls = 0;
  /** @param {import("../../src/frames/render-pool.js").RenderControl} control */
  const render = async (control) => {
    calls++;
    control.progress(0.25);
    started.resolve(undefined);
    await gate.promise;
    assert.equal(control.background, false);
    return Buffer.from("ok");
  };
  const first = jobs.run(request, true, render);
  await started.promise;
  const second = jobs.run(request, false, render);
  await clock.advance(1000);
  assert.equal(jobs.stats().queue[0].etaMs, 3000);
  await jobs.clear("a");
  gate.resolve(undefined);
  assert.deepEqual(await first, await second);
  assert.equal(calls, 1);
  assert.equal(jobs.stats().entries, 0);
});

test("Spectra memory: Linux uses MemAvailable in KiB, other and unreadable hosts use freemem", async () => {
  const read = async () => "MemFree: 1 kB\nMemAvailable:     614400 kB\nCached: 99 kB\n";
  const fallback = () => 123;
  assert.equal(await availableMemory("linux", read, fallback), MIN_RESEARCH_MEMORY);
  assert.equal(await availableMemory("darwin", read, fallback), 123);
  assert.equal(await availableMemory("linux", async () => "MemFree: 5 kB", fallback), 123);
  assert.equal(await availableMemory("linux", async () => { throw new Error(); }, fallback), 123);
});

test("Spectra jobs: low memory counts at dispatch, queued work and cancellation leave no interruption", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "spectra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deps = { dir, clock: manualClock(), logger: { info() {}, debug() {}, warn() {}, error() {} } };
  const jobs = new RenderJobs(deps, "v1");
  await jobs.start();
  const pool = new RenderPool(deps);
  t.after(() => pool.stop());
  const request = { ...variant("a"), frame: "desk" };
  const run = () => jobs.run(request, true, control => pool.renderSpectra("unused", {}, control));
  jobs.guard.memory = async () => MIN_RESEARCH_MEMORY - 1;
  await assert.rejects(run(), { code: "RENDER_LOW_MEMORY" });
  assert.equal(pool.worker, null);
  assert.equal(jobs.failures.get(request.key)?.kind, "Not enough memory");
  assert.equal(jobs.failures.get(request.key)?.count, 1);
  const admitting = Promise.withResolvers(), resume = Promise.withResolvers();
  jobs.guard.memory = async () => {
    admitting.resolve(undefined);
    await resume.promise;
    return MIN_RESEARCH_MEMORY;
  };
  const interrupted = assert.rejects(run(), /cancelled/);
  await admitting.promise;
  const queued = assert.rejects(jobs.run({ ...variant("b"), frame: "desk" }, true,
    control => pool.renderSpectra("unused", {}, control)), /Cancelled|cancelled/);
  jobs.retain("desk", new Set());
  resume.resolve(undefined);
  await Promise.all([interrupted, queued]);
  assert.deepEqual(await readdir(jobs.cache.dir), []);
  assert.equal(jobs.failures.size, 1);
  assert.equal(jobs.failures.get(request.key)?.count, 1);
  let reads = 0;
  jobs.guard.memory = async () => { reads++; return MIN_RESEARCH_MEMORY; };
  await jobs.run(request, false, async control => {
    assert.ok(control.research);
    await control.research.start();
    assert.deepEqual(await readdir(jobs.cache.dir), [request.key + ".running"]);
    control.research.pause();
    await control.research.start();
    return Buffer.from("ok");
  });
  assert.equal(reads, 2);
  assert.deepEqual(await readdir(jobs.cache.dir), [request.key + ".s6"]);
  assert.equal(jobs.failures.size, 0);
});
