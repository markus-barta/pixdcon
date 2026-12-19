/** Research renders allocate most of their memory outside the V8 heap.
 * Check headroom at dispatch and leave evidence if the process dies. */
import { freemem, totalmem } from "node:os";
import { readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Full-panel process peak on the reference portrait was 334 MiB. Allow
// another 266 MiB for different sources, native buffers and concurrent load.
export const MIN_RESEARCH_MEMORY = 600 * 1024 ** 2;
/** The longest one admission (memory check, marker write) or one marker
 * removal may hold the renderer. A volume that stalls longer fails the
 * attempt, which counts, instead of stopping every other job. */
export const GUARD_TIMEOUT_MS = 5000;
/** One read of a kernel file (meminfo, the cgroup's files). */
const READ_TIMEOUT_MS = 1000;

/** @param {string} path */
const readBounded = (path) =>
  readFile(path, { encoding: "utf8", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });

/** @param {unknown} value @returns {number|null} */
const bytes = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** File pages of the process's own cgroup (v2) the kernel drops before it
 * refuses an allocation. They count in the cgroup's usage; 0 when unknown.
 * @param {(path:string)=>Promise<string>} read */
async function reclaimable(read) {
  try {
    const group = /^0::(\/.*)$/m.exec(await read("/proc/self/cgroup"))?.[1];
    if (group === undefined || group.includes("..")) return 0;
    const stat = await read(`/sys/fs/cgroup${group === "/" ? "" : group}/memory.stat`);
    return Number(/^inactive_file (\d+)$/m.exec(stat)?.[1] ?? 0);
  } catch {
    return 0; // cgroup v1, no cgroup file system, or a restricted one.
  }
}

/**
 * What a research render may still take, in bytes: the lower of two figures.
 *
 * The process's own (`process.availableMemory()`, Node 22 and later) comes
 * first. On Linux it knows a container's limit, which /proc/meminfo does
 * not. On macOS it counts what the system frees on demand, where the free
 * pages alone (`os.freemem()`) are a few MiB on a healthy machine. Under a
 * cgroup limit Node reports limit minus usage, and usage includes the page
 * cache of every file the service read. The cache the kernel gives back
 * first (`inactive_file`) is added again, or a long-running service with a
 * large album would refuse every render.
 *
 * On Linux the host's MemAvailable counts as well when it is lower: a
 * container without a limit, or a host fuller than its container's limit.
 * A source that answers nothing is left out. With none, the free pages.
 *
 * @param {{platform?: string, own?: () => unknown, limit?: () => unknown, total?: () => number,
 *   read?: (path: string) => Promise<string>, fallback?: () => number}} [sources] the real ones by default
 * @returns {Promise<number>}
 */
export async function availableMemory(sources = {}) {
  const platform = sources.platform ?? process.platform;
  const read = sources.read ?? readBounded;
  const linux = platform === "linux";
  let own = bytes((sources.own ?? (() => process.availableMemory?.()))());
  if (linux && own !== null) {
    const limit = bytes((sources.limit ?? (() => process.constrainedMemory?.()))());
    if (limit !== null && limit > 0 && limit <= (sources.total ?? totalmem)())
      own += await reclaimable(read);
  }
  let host = null;
  if (linux) {
    try {
      const match = /^MemAvailable:\s*(\d+)\s+kB$/m.exec(await read("/proc/meminfo"));
      if (match) host = Number(match[1]) * 1024;
    } catch {
      // A restricted or stalled procfs may not expose meminfo.
    }
  }
  if (own !== null && host !== null) return Math.min(own, host);
  return own ?? host ?? (sources.fallback ?? freemem)();
}

/** A single worker runs at most one attempt at a time. Only an admitted
 * attempt gets a marker, never queued work or an interrupted warm-up.
 * @typedef {{key:string,guid:string,started:number,count:number}} Attempt */
const MARKER = /^([a-f0-9]{64})\.(running|interrupted)$/;

export class RenderGuard {
  /** @param {string} dir @param {import("../types.js").Logger} logger @param {()=>Promise<number>} [memory]
   * @param {number} [timeoutMs] see GUARD_TIMEOUT_MS */
  constructor(dir, logger, memory = availableMemory, timeoutMs = GUARD_TIMEOUT_MS) {
    this.dir = dir;
    this.logger = logger;
    this.memory = memory;
    this.timeoutMs = timeoutMs;
    /** @type {Set<string>} */
    this.recovered = new Set();
    /** Marker changes a finished attempt still owes, by key: its marker's
     * removal, when a stalled volume held it past the timeout. The next
     * attempt of that key waits for it, so no late removal takes a newer
     * marker. @type {Map<string, Promise<void>>} */
    this.owed = new Map();
  }

  /** @param {string} key @param {string} suffix */
  #path(key, suffix) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid render key");
    return join(this.dir, key + suffix);
  }

  /** Wait for guard I/O, at most the timeout. The I/O itself cannot be
   * taken back: it goes on, and what it leaves is cleared when it lets go.
   * @template T @param {Promise<T>} work @returns {Promise<T>} */
  #bounded(work) {
    /** @type {NodeJS.Timeout|undefined} */
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            Object.assign(new Error("Render guard timed out"), {
              code: "RENDER_GUARD_TIMEOUT",
            }),
          ),
        this.timeoutMs,
      );
      timer.unref();
    });
    return /** @type {Promise<T>} */ (
      Promise.race([work, late]).finally(() => clearTimeout(timer))
    );
  }

  /** @param {Attempt} attempt */
  async begin(attempt) {
    if ((await this.memory()) < MIN_RESEARCH_MEMORY)
      throw Object.assign(new Error("Not enough memory"), {
        code: "RENDER_LOW_MEMORY",
      });
    const path = this.#path(attempt.key, ".running");
    // Never dispatch if the restart guard cannot be published.
    try {
      await writeFile(path + ".tmp", JSON.stringify(attempt));
      await rename(path + ".tmp", path);
    } catch (error) {
      await this.remove(attempt.key, ".running.tmp");
      throw error;
    }
  }

  /** Serialize marker changes across preemption, resumption and cancellation
   * during admission. The pool calls start on every actual dispatch. Neither
   * the pool nor the job waits longer than the timeout for a marker.
   * @param {import("./render-pool.js").RenderControl} control
   * @param {()=>Attempt} attempt @param {()=>Promise<Buffer>} render */
  async protect(control, attempt, render) {
    const { key } = attempt();
    /** @type {Promise<void>|undefined} */
    let writing;
    let stalled = false;
    let clearing = this.owed.get(key) ?? Promise.resolve();
    const begin = async () => {
      await clearing;
      await this.begin(attempt());
    };
    const finish = async () => {
      if (!writing) return;
      const current = writing;
      writing = undefined;
      try {
        await current;
      } catch {
        return; // Admission failed, no marker was published.
      }
      await this.remove(key, ".running");
    };
    control.research = {
      start: async () => {
        const admitted = (writing = begin());
        try {
          await this.#bounded(admitted);
        } catch (error) {
          stalled ||= /** @type {{code?:string}} */ (error)?.code === "RENDER_GUARD_TIMEOUT";
          throw error;
        }
      },
      pause: () => {
        clearing = finish();
      },
    };
    try {
      return await render();
    } finally {
      const owed = clearing.then(finish);
      this.owed.set(key, owed);
      void owed.then(() => {
        if (this.owed.get(key) === owed) this.owed.delete(key);
      });
      // An admission that timed out has waited already.
      if (!stalled) await this.#bounded(owed).catch(() => {});
    }
  }

  /** @param {string} key @param {".running"|".running.tmp"|".interrupted"} suffix */
  async remove(key, suffix) {
    if (suffix === ".interrupted" && !this.recovered.delete(key)) return;
    try {
      await unlink(this.#path(key, suffix));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT")
        this.logger.warn("[Frames] Cannot clear OpenPaper render marker");
    }
  }

  /** Atomically consume each running marker once. Its count includes
   * this attempt, so another restart cannot lose or double-count it.
   * @returns {Promise<Attempt[]>} */
  async recover() {
    const attempts = [];
    const names = new Set(await readdir(this.dir));
    for (const name of names) {
      if (/^[a-f0-9]{64}\.running\.tmp$/.test(name)) {
        await this.remove(name.slice(0, 64), ".running.tmp");
        continue;
      }
      const match = MARKER.exec(name);
      if (!match) continue;
      const [, key, state] = match;
      if (state === "interrupted" && names.has(key + ".running")) continue;
      const path = join(this.dir, name);
      try {
        const row = JSON.parse(await readFile(path, "utf8"));
        if (
          row.key !== key ||
          typeof row.guid !== "string" ||
          !Number.isFinite(row.started) ||
          !Number.isSafeInteger(row.count) ||
          row.count < 1
        )
          throw new Error("Invalid render marker");
        if (state === "running")
          await rename(path, this.#path(key, ".interrupted"));
        this.recovered.add(key);
        attempts.push(row);
      } catch {
        this.logger.warn("[Frames] Cannot recover OpenPaper render marker");
      }
    }
    return attempts.sort((a, b) => a.started - b.started);
  }
}
