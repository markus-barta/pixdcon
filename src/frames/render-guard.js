/** Research renders allocate most of their memory outside the V8 heap.
 * Check host headroom at dispatch and leave evidence if the process dies. */
import { freemem } from "node:os";
import { readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Full-panel process peak on the reference portrait was 334 MiB. Allow
// another 266 MiB for different sources, native buffers and concurrent load.
export const MIN_RESEARCH_MEMORY = 600 * 1024 ** 2;

/** @param {string} [platform] @param {()=>Promise<string>} [read] @param {()=>number} [fallback] */
export async function availableMemory(
  platform = process.platform,
  read = () => readFile("/proc/meminfo", "utf8"),
  fallback = freemem,
) {
  if (platform === "linux") {
    try {
      const match = /^MemAvailable:\s*(\d+)\s+kB$/m.exec(await read());
      if (match) return Number(match[1]) * 1024;
    } catch {
      // A restricted procfs may not expose meminfo.
    }
  }
  return fallback();
}

/** A single worker runs at most one attempt at a time. Only an admitted
 * attempt gets a marker, never queued work or an interrupted warm-up.
 * @typedef {{key:string,guid:string,started:number,count:number}} Attempt */
const MARKER = /^([a-f0-9]{64})\.(running|interrupted)$/;

export class RenderGuard {
  /** @param {string} dir @param {import("../types.js").Logger} logger @param {()=>Promise<number>} [memory] */
  constructor(dir, logger, memory = availableMemory) {
    this.dir = dir;
    this.logger = logger;
    this.memory = memory;
    /** @type {Set<string>} */
    this.recovered = new Set();
  }

  /** @param {string} key @param {string} suffix */
  #path(key, suffix) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid render key");
    return join(this.dir, key + suffix);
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
   * during admission. The pool calls start on every actual dispatch.
   * @param {import("./render-pool.js").RenderControl} control
   * @param {()=>Attempt} attempt @param {()=>Promise<Buffer>} render */
  async protect(control, attempt, render) {
    /** @type {Promise<void>|undefined} */
    let writing;
    let clearing = Promise.resolve();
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
      await this.remove(attempt().key, ".running");
    };
    control.research = {
      start: () => {
        writing = begin();
        return writing;
      },
      pause: () => {
        clearing = finish();
      },
    };
    try {
      return await render();
    } finally {
      await clearing;
      await finish();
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
