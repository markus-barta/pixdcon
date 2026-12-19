/** Shared work for the preview, delivery and look-ahead paths. An
 * interactive consumer promotes an existing job instead of starting a copy. */
import { createHash } from "node:crypto";
import { RenderCache } from "./render-cache.js";
import { HttpError } from "../core/errors.js";
/** @typedef {import("./render-pool.js").RenderControl} Control */
/** @typedef {(control:Control,geometry:object)=>Promise<Buffer>} Render */
/** @typedef {()=>Promise<object>} Geometry */
/** @typedef {Omit<import("./render-cache.js").Variant,"at"> & {frame:string}} Request */
/** @typedef {Request & {control:Control, work: Promise<Buffer>, startedAt:number|null, progress:number|null, discard:boolean,shared?:boolean}} Job */
/** @typedef {{guid:string,look:string,mixing:string,ms:number,at:number,ok:boolean,error?:string}} Recent */

export class RenderJobs {
  /** @param {{dir:string,clock:import("../types.js").Clock,logger:import("../types.js").Logger}} deps @param {string} version */
  constructor(deps, version) {
    this.deps = deps;
    this.cache = new RenderCache(deps.dir, version);
    /** @type {Map<string,Job>} */
    this.pending = new Map();
    /** @type {Map<string,Recent>} */
    this.recent = new Map();
  }
  /** @param {Job} job */
  view(job) {
    const { key: id, frame, guid, mixing, look, progress, startedAt } = job;
    const elapsed = startedAt === null ? 0 : this.deps.clock.now() - startedAt;
    return {
      id,
      frame,
      guid,
      mixing,
      look,
      state: startedAt === null ? "queued" : "rendering",
      progress,
      startedAt,
      etaMs:
        progress && elapsed > 0
          ? Math.round((elapsed * (1 - progress)) / progress)
          : null,
    };
  }
  stats() {
    return {
      ...this.cache.stats(),
      queue: [...this.pending.values()].map((job) => this.view(job)),
      recent: [...this.recent.values()].reverse(),
    };
  }
  /** @param {Request} request */
  status({ key, guid, look, mixing }) {
    const job = this.pending.get(key);
    const ready = this.cache.entries.has(key);
    const error = this.recent.get(key)?.error ?? null;
    if (job && !ready) return { ...this.view(job), error: null };
    return {
      guid,
      mixing,
      look,
      state: ready ? "ready" : error ? "failed" : "missing",
      progress: ready ? 1 : null,
      etaMs: null,
      error: ready ? null : error,
    };
  }
  /** A slider or photo choice may supersede many speculative variants.
   * Keep the two useful keys per frame and any shared or promoted work.
   * @param {string} frame @param {Set<string>} wanted */
  retain(frame, wanted) {
    for (const job of this.pending.values()) {
      if (
        job.frame !== frame ||
        !job.control.background ||
        job.shared ||
        wanted.has(job.key)
      )
        continue;
      job.discard = true;
      job.control.cancel?.();
    }
  }

  /** @param {string} [guid] */
  clear(guid) {
    for (const job of this.pending.values())
      if (guid === undefined || job.guid === guid) {
        // A caller may still need the result. Never repopulate deleted
        // variants when a render predating DELETE finishes.
        job.discard = true;
        if (job.control.background) job.control.cancel?.();
      }
    return this.cache.clear(guid);
  }

  /** @param {Request} request @param {boolean} background @param {Render} render @param {Geometry} [prepare] */
  async run(request, background, render, prepare) {
    const { key } = request;
    const existing = this.pending.get(key);
    if (existing) {
      if (existing.frame !== request.frame) existing.shared = true;
      if (!background) {
        existing.control.background = false;
        existing.control.promote?.();
      }
      return existing.work;
    }
    // Reserve room for interactive requests even during a large album sync.
    if (this.pending.size >= (background ? 56 : 64))
      throw new HttpError(503, "render_pending", "Render queue full");
    const { promise, resolve, reject } =
      /** @type {PromiseWithResolvers<Buffer>} */ (Promise.withResolvers());
    /** @type {Job} */
    const job = {
      ...request,
      work: promise,
      discard: false,
      progress: null,
      startedAt: null,
      control: {
        background,
        progress: (value) => {
          job.progress = value;
          job.startedAt =
            value === null ? null : (job.startedAt ?? this.deps.clock.now());
        },
      },
    };
    this.pending.set(key, job);
    // Keep the shared promise observed even if this caller is speculative.
    void this.#execute(job, render, resolve, reject, prepare);
    return promise;
  }

  /** @param {Job} job @param {Render} render @param {(bmp:Buffer)=>void} resolve @param {(e:unknown)=>void} reject @param {Geometry} [prepare] */
  async #execute(job, render, resolve, reject, prepare) {
    const { key, look, mixing, guid, kind } = job;
    const start = this.deps.clock.now();
    let hit = false,
      ok = false;
    try {
      const geometry = prepare ? await prepare() : {};
      const identity = createHash("sha256")
        .update(JSON.stringify(geometry))
        .digest("base64url");
      const cached = await this.cache.get(key, identity);
      if (cached) {
        hit = true;
        resolve(cached);
        return;
      }
      if (job.discard && job.control.background) throw new Error("Cancelled");
      const bmp = await render(job.control, geometry);
      if (!job.discard) {
        try {
          await this.cache.put(
            { key, look, mixing, guid, kind, at: this.deps.clock.now() },
            bmp,
            identity,
          );
        } catch {
          this.deps.logger.warn("[Frames] Cannot store OpenPaper render");
        }
      }
      ok = true;
      resolve(bmp);
    } catch (error) {
      reject(error);
    } finally {
      this.pending.delete(key);
      if (!hit && !job.discard) {
        const at = this.deps.clock.now();
        this.recent.delete(key);
        this.recent.set(key, {
          guid,
          look,
          mixing,
          ms: at - (job.startedAt ?? start),
          at,
          ok,
          ...(!ok ? { error: "Render failed" } : {}),
        });
        if (this.recent.size > 32)
          this.recent.delete([...this.recent.keys()][0]);
      }
    }
  }
}
