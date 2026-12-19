import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RenderCache } from "../../src/frames/render-cache.js";
import { RenderJobs } from "../../src/frames/render-jobs.js";
import { availableMemory, MIN_RESEARCH_MEMORY, RenderGuard } from "../../src/frames/render-guard.js";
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

test("Spectra memory: the process's own figure first, the host's MemAvailable when it is lower, a container's page cache given back, the free pages last", async () => {
  const GiB = 1024 ** 3;
  const meminfo = (/** @type {number} */ kB) => `MemFree: 1 kB\nMemAvailable:     ${kB} kB\nCached: 99 kB\n`;
  /** @type {string[]} */
  let asked = [];
  /** What a host answers: the files it has, by path. @param {Record<string, string>} files */
  const host = (files) => async (/** @type {string} */ path) => {
    asked.push(path);
    if (!(path in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return files[path];
  };
  const fallback = () => 123;
  const none = host({});
  // macOS and every other host: what the process may take (Node counts what the system frees on demand), never the
  // free pages, which are a few MiB on a healthy Mac; no file is read.
  assert.equal(await availableMemory({ platform: "darwin", own: () => 25 * GiB, read: none, fallback }), 25 * GiB);
  assert.deepEqual(asked, []);
  // Linux without a limit: both say the host's figure; the lower one counts, whichever it is.
  const plain = { "/proc/meminfo": meminfo(614400) };
  assert.equal(await availableMemory({ platform: "linux", own: () => 2 * GiB, limit: () => 0, read: host(plain), fallback }), MIN_RESEARCH_MEMORY);
  assert.equal(await availableMemory({ platform: "linux", own: () => 500 * 1024 ** 2, limit: () => 0, read: host(plain), fallback }), 500 * 1024 ** 2);
  // A container's limit (the host's meminfo does not know it): the process's figure is the lower one and counts.
  asked = [];
  const container = { "/proc/meminfo": meminfo(6 * 1024 ** 2), "/proc/self/cgroup": "0::/\n", "/sys/fs/cgroup/memory.stat": "anon 280000000\ninactive_file 524288000\nactive_file 99\n" };
  const limited = { platform: "linux", limit: () => 2 * GiB, total: () => 8 * GiB, fallback };
  assert.equal(await availableMemory({ ...limited, own: () => 300 * 1024 ** 2, read: host(container) }), 800 * 1024 ** 2, "limit minus usage, and the page cache the kernel gives back first");
  assert.deepEqual(asked, ["/proc/self/cgroup", "/sys/fs/cgroup/memory.stat", "/proc/meminfo"]);
  // … in a cgroup of its own below the root, the same; without the cgroup's files (v1, none mounted) nothing is added.
  const nested = { ...container, "/proc/self/cgroup": "0::/system.slice/pixdcon.service\n", "/sys/fs/cgroup/system.slice/pixdcon.service/memory.stat": "inactive_file 1048576\n" };
  assert.equal(await availableMemory({ ...limited, own: () => 300 * 1024 ** 2, read: host(nested) }), 301 * 1024 ** 2);
  assert.equal(await availableMemory({ ...limited, own: () => 300 * 1024 ** 2, read: host({ "/proc/meminfo": meminfo(6 * 1024 ** 2), "/proc/self/cgroup": "9:memory:/docker/abc\n" }) }), 300 * 1024 ** 2);
  assert.equal(await availableMemory({ ...limited, own: () => 300 * 1024 ** 2, read: host({ "/proc/meminfo": meminfo(6 * 1024 ** 2), "/proc/self/cgroup": "0::/../../etc\n" }) }), 300 * 1024 ** 2, "a path that leaves the cgroup tree is not read");
  // No limit in force (none, or one above the machine's memory): the page cache is the host's already, nothing is added.
  for (const limit of [() => 0, () => 64 * GiB, () => undefined])
    assert.equal(await availableMemory({ ...limited, limit, own: () => 300 * 1024 ** 2, read: host(container) }), 300 * 1024 ** 2);
  // The host is fuller than the container's limit allows: its MemAvailable counts.
  assert.equal(await availableMemory({ ...limited, own: () => GiB, read: host({ ...container, "/proc/meminfo": meminfo(204800) }) }), 204800 * 1024);
  // A source that answers nothing is left out: no meminfo (restricted procfs), or a Node without the figure.
  assert.equal(await availableMemory({ platform: "linux", own: () => GiB, limit: () => 0, read: none, fallback }), GiB);
  assert.equal(await availableMemory({ platform: "linux", own: () => GiB, limit: () => 0, read: host({ "/proc/meminfo": "MemFree: 5 kB" }), fallback }), GiB);
  for (const own of [() => undefined, () => NaN, () => -1])
    assert.equal(await availableMemory({ platform: "linux", own, read: host(plain), fallback }), MIN_RESEARCH_MEMORY);
  // Neither: the free pages, as before.
  assert.equal(await availableMemory({ platform: "linux", own: () => undefined, read: none, fallback }), 123);
  assert.equal(await availableMemory({ platform: "darwin", own: () => undefined, read: none, fallback }), 123);
  // The real sources answer on this host, with room for a render on a machine that runs the tests at all.
  assert.ok((await availableMemory()) > 0);
});

test("Spectra guard: a stalled volume fails the attempt within the timeout, holds neither the pool nor the job, and its late marker is cleared", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "spectra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logger = { info() {}, debug() {}, warn() {}, error() {} };
  const key = variant("a").key;
  const attempt = () => ({ key, guid: "a", started: 1, count: 1 });
  // The memory check never answers (a hung procfs or volume): admission gives up after the timeout, and so does
  // the wait for the marker's removal; the render is never started.
  const stalled = Promise.withResolvers();
  const guard = new RenderGuard(dir, logger, () => stalled.promise, 40);
  /** @type {import("../../src/frames/render-pool.js").RenderControl} */
  const control = { background: false, progress() {} };
  let rendered = 0;
  const began = Date.now();
  await assert.rejects(
    guard.protect(control, attempt, async () => {
      await control.research?.start();
      rendered += 1;
      return Buffer.from("never");
    }),
    { code: "RENDER_GUARD_TIMEOUT" },
  );
  assert.equal(rendered, 0);
  assert.ok(Date.now() - began < 2000, "bounded: the pool and the job go on");
  assert.equal(guard.owed.has(key), true, "what the stalled attempt still owes is remembered");
  // The next attempt of that key waits for it, so no late removal can take its marker: it times out too.
  /** @type {import("../../src/frames/render-pool.js").RenderControl} */
  const second = { background: false, progress() {} };
  await assert.rejects(guard.protect(second, attempt, async () => {
    await second.research?.start();
    return Buffer.from("never");
  }), { code: "RENDER_GUARD_TIMEOUT" });
  // The volume lets go: the late marker is written and cleared by itself, and the key is free again.
  stalled.resolve(MIN_RESEARCH_MEMORY);
  await guard.owed.get(key);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(await readdir(dir), []);
  assert.equal(guard.owed.size, 0);
  /** @type {import("../../src/frames/render-pool.js").RenderControl} */
  const third = { background: false, progress() {} };
  guard.memory = async () => MIN_RESEARCH_MEMORY;
  assert.equal(String(await guard.protect(third, attempt, async () => {
    await third.research?.start();
    assert.deepEqual(await readdir(dir), [key + ".running"]);
    return Buffer.from("ok");
  })), "ok");
  assert.deepEqual(await readdir(dir), []);
  // Through the jobs it counts as a failure of its own kind, so the retry delay and the fallback apply.
  const jobs = new RenderJobs({ dir, clock: manualClock(), logger }, "v1");
  await jobs.start();
  jobs.guard.timeoutMs = 40;
  jobs.guard.memory = () => new Promise(() => {});
  const request = { ...variant("b"), frame: "desk" };
  await assert.rejects(jobs.run(request, false, async (job) => {
    await job.research?.start();
    return Buffer.from("never");
  }), { code: "RENDER_GUARD_TIMEOUT" });
  assert.deepEqual([jobs.failures.get(request.key)?.kind, jobs.failures.get(request.key)?.count, jobs.pending.size], ["Render could not start", 1, 0]);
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

test("PIXD-192 render claims: a render is let go with the last claim on its key, whoever started it; one past halfway that is needed again is kept; one that was stopped is rendered anew behind it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "spectra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deps = { dir, clock: manualClock(), logger: { info() {}, debug() {}, warn() {}, error() {} } };
  const jobs = new RenderJobs(deps, "v1");
  await jobs.start();
  const turn = () => new Promise((done) => setImmediate(done));
  /** A render that runs until it is let go, and answers a cancellation as the pool does: true when it stopped the
   * job; false past halfway (`half`) unless told to stop for good. `slow`: stopped, but its promise rejects only
   * when `gone()` is called (as while the guard still clears its marker).
   * @param {{key: string, frame: string, kind?: string}} request @param {boolean} [background] */
  const start = async (request, background = true) => {
    const mine = { cancels: /** @type {boolean[]} */ ([]), done: /** @type {PromiseWithResolvers<Buffer>} */ (Promise.withResolvers()), half: false, slow: false, started: false, gone: () => {} };
    const work = jobs.run(/** @type {any} */ (request), background, async (control) => {
      mine.started = true;
      control.cancel = (stopping = false) => {
        mine.cancels.push(stopping);
        if (mine.half && !stopping) return false;
        mine.gone = () => mine.done.reject(Object.assign(new Error("render cancelled"), { code: "POOL_UNAVAILABLE" }));
        if (!mine.slow) mine.gone();
        return true;
      };
      return mine.done.promise;
    });
    work.catch(() => {});
    for (let round = 0; round < 200 && !mine.started && jobs.pending.has(request.key); round++) await turn();
    return { ...mine, mine, work };
  };
  const of = (/** @type {string} */ guid, frame = "desk", kind = "photo") => ({ ...variant(guid), kind, frame });

  // Started for one frame, needed by a page of another: the starter letting go changes nothing; the page's lease does.
  const a = await start(of("a"));
  assert.deepEqual(jobs.claims(of("a").key), [{ id: "frame/desk", frame: "desk", page: false }]);
  jobs.hold("page/hall/p1", "hall", [of("a").key], true);
  jobs.retain("desk", new Set());
  await turn();
  assert.deepEqual([a.mine.cancels, jobs.pending.size], [[], 1], "hall's page holds it");
  assert.deepEqual([jobs.pending.get(of("a").key)?.frame, jobs.pending.get(of("a").key)?.reason], ["hall", "sample"], "said to be of who needs it now");
  jobs.hold("page/hall/p1", "hall", [], true);
  await assert.rejects(a.work, { code: "POOL_UNAVAILABLE" });
  await turn();
  assert.deepEqual([a.mine.cancels, jobs.pending.size, jobs.failures.size, jobs.recent.size, jobs.holders.size], [[false], 0, 0, 0, 0], "the last claim went: stopped, and no failure");

  // Past halfway the pool keeps a render. Nobody needs it at its end: thrown away, as ever.
  const b = await start(of("b"));
  b.mine.half = true;
  jobs.retain("desk", new Set());
  assert.deepEqual([b.mine.cancels, jobs.pending.get(of("b").key)?.stopped ?? false], [[false], false]);
  b.mine.done.resolve(Buffer.from("b"));
  await b.work;
  await turn();
  assert.deepEqual([jobs.cache.entries.has(of("b").key), jobs.recent.size], [false, 0]);
  // Needed again before its end (by another frame): the same render, kept. It was thrown away and rendered twice.
  const c = await start(of("c"));
  c.mine.half = true;
  jobs.retain("desk", new Set());
  jobs.hold("frame/hall", "hall", [of("c").key]);
  c.mine.done.resolve(Buffer.from("c"));
  assert.deepEqual(await c.work, Buffer.from("c"));
  await turn();
  assert.deepEqual([c.mine.cancels, jobs.cache.entries.has(of("c").key), jobs.recent.get(of("c").key)?.ok], [[false], true, true]);

  // Stopped by the pool and still on its way out: it is no render of anyone's (not in the queue, not joined), and
  // whoever needs the picture then gets a render of its own once that one is gone. One at a time per key.
  const d = await start(of("d"));
  d.mine.slow = true;
  jobs.retain("desk", new Set());
  assert.deepEqual([d.mine.cancels, jobs.pending.get(of("d").key)?.stopped, jobs.active(of("d").key), jobs.stats().queue.length, jobs.status(of("d")).state], [[false], true, undefined, 0, "missing"]);
  const again = start(of("d", "hall"));
  await turn();
  assert.equal(jobs.pending.get(of("d").key)?.frame, "desk", "the one on its way out, alone");
  d.mine.gone();
  const anew = await again;
  assert.deepEqual([anew.mine.started, jobs.pending.get(of("d").key)?.frame, jobs.active(of("d").key)?.frame], [true, "hall", "hall"]);
  anew.mine.done.resolve(Buffer.from("d2"));
  assert.deepEqual(await anew.work, Buffer.from("d2"));
  await turn();
  assert.equal(jobs.cache.entries.has(of("d").key), true);

  // What a request was promoted for finishes without a claim, and is kept: someone waited for it.
  const e = await start(of("e"), false);
  jobs.retain("desk", new Set());
  assert.deepEqual(e.mine.cancels, []);
  e.mine.done.resolve(Buffer.from("e"));
  await e.work;
  await turn();
  assert.equal(jobs.cache.entries.has(of("e").key), true);

  // A comparison is stopped for good with its last claim, asked for interactively or not, past halfway or not.
  const f = await start(of("f", "desk", "comparison"), false);
  f.mine.half = true;
  jobs.hold("frame/hall", "hall", [of("f").key]);
  jobs.release("desk", of("f").key);
  assert.deepEqual([f.mine.cancels, jobs.claims(of("f").key).map((claim) => claim.frame)], [[], ["hall"]]);
  jobs.release("hall", of("f").key);
  assert.deepEqual(f.mine.cancels, [true]);
  await assert.rejects(f.work, { code: "POOL_UNAVAILABLE" });
  await turn();
  // A frame that is gone needs nothing: its own claim, its pages' and what was asked for in its name.
  const g = await start(of("g"));
  jobs.hold("frame/desk", "desk", [of("g").key]);
  jobs.hold("page/desk/p2", "desk", [of("g").key], true);
  jobs.forget("desk");
  await assert.rejects(g.work, { code: "POOL_UNAVAILABLE" });
  await turn();
  assert.deepEqual([jobs.pending.size, jobs.failures.size, jobs.holders.size], [0, 0, 0], "no claim outlives its holder");
});

test("PIXD-192 render pool: cancel says whether it stopped the job", async (t) => {
  const deps = { clock: manualClock(), logger: { info() {}, debug() {}, warn() {}, error() {} } };
  const pool = new RenderPool(deps);
  t.after(() => pool.stop());
  /** @type {import("../../src/frames/render-pool.js").RenderControl} */
  const control = { background: true, progress() {} };
  const work = pool.renderSpectraCard({}, control);
  work.catch(() => {});
  assert.equal(control.cancel?.(), true, "it waited or had just started: out of the pool");
  await assert.rejects(work, { code: "POOL_UNAVAILABLE" });
  assert.equal(control.cancel?.(), false, "nothing left to stop");
});

test("PIXD-192 (6) Spectra guard: a cleanup that stalls does not fail the attempt: the render is returned and stored, the marker's removal stays owed and is done when the volume lets go", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "spectra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logger = { info() {}, debug() {}, warn() {}, error() {} };
  const turn = () => new Promise((done) => setImmediate(done));
  /** Everything a key's attempts still owe is done: each debt in turn, however long the volume takes.
   * @param {RenderGuard} guard @param {string} key */
  const settled = async (guard, key) => {
    for (let owed = guard.owed.get(key); owed; owed = guard.owed.get(key)) {
      await owed;
      await turn();
    }
  };
  /** The volume holds every removal of a running marker until it is let go. @param {RenderGuard} guard */
  const stall = (guard) => {
    const held = Promise.withResolvers();
    const remove = guard.remove.bind(guard);
    guard.remove = async (key, suffix) => {
      if (suffix === ".running") await held.promise;
      return remove(key, suffix);
    };
    return held;
  };
  const key = variant("a").key;
  const attempt = () => ({ key, guid: "a", started: 1, count: 1 });
  const guard = new RenderGuard(dir, logger, async () => MIN_RESEARCH_MEMORY, 40);
  const held = stall(guard);
  /** @type {import("../../src/frames/render-pool.js").RenderControl} */
  const control = { background: false, progress() {} };
  const began = Date.now();
  // Admission goes through and the render runs. Its marker's removal hangs: the wait for it ends after the timeout,
  // and the attempt ends as its render ended. (The admission's timeout is the other case: that one fails the attempt.)
  const bmp = await guard.protect(control, attempt, async () => {
    await control.research?.start();
    assert.deepEqual(await readdir(dir), [key + ".running"]);
    return Buffer.from("rendered");
  });
  assert.equal(String(bmp), "rendered", "the render is the attempt's result");
  assert.ok(Date.now() - began < 2000, "bounded: the pool and the job go on");
  assert.deepEqual([await readdir(dir), guard.owed.has(key)], [[key + ".running"], true], "the removal is still owed");
  // The next attempt of that key waits for the owed removal, inside its own admission: that timeout does count.
  /** @type {import("../../src/frames/render-pool.js").RenderControl} */
  const second = { background: false, progress() {} };
  let rendered = 0;
  await assert.rejects(guard.protect(second, attempt, async () => {
    await second.research?.start();
    rendered += 1;
    return Buffer.from("never");
  }), { code: "RENDER_GUARD_TIMEOUT" });
  assert.equal(rendered, 0);
  // The volume lets go: what was owed is done, in order, and nothing is left.
  held.resolve(undefined);
  await settled(guard, key);
  assert.deepEqual([await readdir(dir), guard.owed.size], [[], 0]);

  // Through the jobs: the picture is delivered and stored, nothing is counted against its key, and the outcome is a
  // success. (W5.json said a cleanup timeout fails the attempt and spends its retry budget; it never did.)
  const jobs = new RenderJobs({ dir, clock: manualClock(), logger }, "v1");
  await jobs.start();
  jobs.guard.timeoutMs = 40;
  jobs.guard.memory = async () => MIN_RESEARCH_MEMORY;
  const stuck = stall(jobs.guard);
  const request = { ...variant("b"), frame: "desk" };
  const out = await jobs.run(request, false, async (job) => {
    await job.research?.start();
    return Buffer.from("picture");
  });
  assert.equal(String(out), "picture");
  await turn();
  assert.deepEqual(
    [jobs.failures.size, jobs.cache.entries.has(request.key), jobs.recent.get(request.key)?.ok, jobs.pending.size, jobs.guard.owed.has(request.key)],
    [0, true, true, 0, true],
  );
  assert.deepEqual(await jobs.cache.get(request.key, createHash("sha256").update("{}").digest("base64url")), Buffer.from("picture"));
  assert.ok((await readdir(jobs.cache.dir)).includes(request.key + ".running"), "its marker is still there: cleanup is deferred, not skipped");
  stuck.resolve(undefined);
  await settled(jobs.guard, request.key);
  assert.deepEqual([(await readdir(jobs.cache.dir)).some((name) => name.endsWith(".running")), jobs.guard.owed.size], [false, 0]);
  // A render that failed keeps its own failure when its cleanup stalls as well: one failure, of the render's kind.
  const again = stall(jobs.guard);
  const failing = { ...variant("c"), frame: "desk" };
  await assert.rejects(jobs.run(failing, false, async (job) => {
    await job.research?.start();
    throw Object.assign(new Error("worker out of memory"), { code: "ERR_WORKER_OUT_OF_MEMORY" });
  }), { code: "ERR_WORKER_OUT_OF_MEMORY" });
  assert.deepEqual([jobs.failures.get(failing.key)?.kind, jobs.failures.get(failing.key)?.count], ["Render worker out of memory", 1]);
  again.resolve(undefined);
  await settled(jobs.guard, failing.key);
  assert.equal(jobs.guard.owed.size, 0);
});
