/** Shared work for the preview, delivery and look-ahead paths. An
 * interactive consumer promotes an existing job instead of starting a copy. */
import { createHash } from "node:crypto";
import { RenderCache } from "./render-cache.js";
import { POOL_UNAVAILABLE, promote } from "./render-pool.js";
import { RenderGuard } from "./render-guard.js";
import { RESEARCH } from "./looks.js";
import { HttpError } from "../core/errors.js";
/** @typedef {import("./render-pool.js").RenderControl} Control */
/** @typedef {(control:Control,geometry:object)=>Promise<Buffer>} Render */
/** @typedef {(control:Control)=>Promise<object>} Geometry */
/** What a render is for, said in the queue: the frame's picture ("current"), the one rendered ahead ("next"), a
 * frame that is fetching ("fetch"), the page's preview ("preview") or a sample for the look cards ("sample").
 * @typedef {"current"|"next"|"fetch"|"preview"|"sample"} Reason */
/** @typedef {Omit<import("./render-cache.js").Variant,"at"> & {frame:string,calibrated?:boolean,reason?:Reason}} Request */
/** `released`: the page took back what it asked for (a comparison that ended): the job stops although it is not
 * rendered ahead, and whoever still waited for it has moved on with the frame.
 * @typedef {Request & {control:Control, work: Promise<Buffer>, startedAt:number|null, progress:number|null, discard:boolean,shared?:boolean,late?:boolean,released?:boolean}} Job */
/** @typedef {{id:string,guid:string,look:string,mixing:string,kind:string,frame:string,ms:number,at:number,ok:boolean,error?:string}} Recent */
/** @typedef {{guid:string,count:number,last:number,kind:string}} Failure */
const MAX_FAILED_KEYS = 4096;
export const FALLBACK_AFTER = 3;
const FAILURE_KINDS = new Map([
  ["RENDER_TIMEOUT", "Render timed out"],
  ["ERR_WORKER_OUT_OF_MEMORY", "Render worker out of memory"],
  ["RENDER_WORKER_FAILED", "Render worker crashed"],
  ["RENDER_LOW_MEMORY", "Not enough memory"],
  ["RENDER_GUARD_TIMEOUT", "Render could not start"],
  ["RENDER_STORAGE_FAILED", "Cannot store render"],
]);

export class RenderJobs {
  /** @param {{dir:string,clock:import("../types.js").Clock,logger:import("../types.js").Logger}} deps @param {string} version */
  constructor(deps, version) {
    this.deps = deps;
    this.cache = new RenderCache(deps.dir, version);
    this.guard = new RenderGuard(this.cache.dir, deps.logger);
    /** @type {Map<string,Job>} */
    this.pending = new Map();
    /** @type {Map<string,Recent>} */
    this.recent = new Map();
    // Independent of the short UI history. One busy frame must not reset
    // another frame's retry budget by completing unrelated jobs.
    /** @type {Map<string,Failure>} */
    this.failures = new Map();
    // What failed, for the page: beside the failure record, which stays as the retry budget alone. Known for a
    // failure of this process, not for one recovered from an interrupted-render marker; it goes with the record.
    /** @type {Map<string,{look:string,mixing:string,frame:string,kind:string}>} */
    this.failed = new Map();
  }

  async start() {
    await this.cache.start();
    for (const { key, guid, count, started } of await this.guard.recover()) {
      await this.#record(key, {
        guid,
        count,
        last: started,
        kind: "Render interrupted",
      });
    }
  }

  /** @param {string} key @param {Failure} failure */
  async #record(key, failure) {
    this.failures.delete(key);
    this.failures.set(key, failure);
    if (this.failures.size > MAX_FAILED_KEYS)
      await this.#forget(
        /** @type {string} */ (this.failures.keys().next().value),
      );
  }

  /** @param {string} key */
  #forget(key) {
    this.failures.delete(key);
    this.failed.delete(key);
    return this.guard.remove(key, ".interrupted");
  }
  /** @param {Job} job */
  view(job) {
    const { key: id, frame, guid, mixing, look, kind, progress, startedAt } = job;
    const elapsed = startedAt === null ? 0 : this.deps.clock.now() - startedAt;
    return {
      id,
      frame,
      guid,
      mixing,
      look,
      kind,
      reason: job.reason ?? null,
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
      // What a retry is held back for, and what the frames fall back from: newest first.
      failures: [...this.failures]
        .map(([id, failure]) => ({
          id,
          guid: failure.guid,
          look: this.failed.get(id)?.look ?? null,
          mixing: this.failed.get(id)?.mixing ?? null,
          kind: this.failed.get(id)?.kind ?? null,
          frame: this.failed.get(id)?.frame ?? null,
          error: failure.kind,
          count: failure.count,
          at: failure.last,
        }))
        .reverse(),
    };
  }
  /** @param {Request} request */
  status({ key, guid, look, mixing }) {
    const job = this.pending.get(key);
    const ready = this.cache.entries.has(key);
    const error =
      this.failures.get(key)?.kind ?? this.recent.get(key)?.error ?? null;
    if (job && !ready) return { ...this.view(job), error: null };
    return {
      id: key,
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
   * A comparison is its frame's alone and asked for at the page's word:
   * once the frame is to get another picture, nobody waits for it, however
   * it was asked for and however far it is.
   * @param {string} frame @param {Set<string>} wanted */
  retain(frame, wanted) {
    for (const job of this.pending.values()) {
      if (
        job.frame !== frame ||
        job.shared ||
        // A sample is the page's, not the frame's look-ahead: samples() keeps its own set.
        job.reason === "sample" ||
        wanted.has(job.key)
      )
        continue;
      if (job.kind === "comparison") this.#release(job);
      else if (job.control.background) {
        job.discard = true;
        job.control.cancel?.();
      }
    }
  }
  /** @param {Job} job */
  #release(job) {
    job.discard = true;
    job.released = true;
    // Past halfway too: the four quarters hold the one worker for a long time, for a picture nobody gets.
    job.control.cancel?.(true);
  }
  /** The page took back a render it asked for (a comparison ended there): it stops now, whether it waits or
   * runs, unless another frame needs the same picture.
   * @param {string} frame @param {string} key @returns {boolean} true when a render was stopped */
  release(frame, key) {
    const job = this.pending.get(key);
    if (!job || job.frame !== frame || job.shared) return false;
    this.#release(job);
    return true;
  }
  /** Of the frame's sample renders only those stay that someone still asks for (`wanted`: what every page that
   * shows this frame's samples asked for, openpaper-admin.js); the others stop, unless something else took them
   * over meanwhile.
   * @param {string} frame @param {Set<string>} wanted */
  retainSamples(frame, wanted) {
    for (const job of this.pending.values()) {
      if (
        job.frame !== frame ||
        job.reason !== "sample" ||
        !job.control.background ||
        job.shared ||
        wanted.has(job.key)
      )
        continue;
      job.discard = true;
      job.control.cancel?.();
    }
  }

  /** The owner asks again for a render that failed: its failure history and its failed outcome go, so the next
   * request for it renders at once, with the requested method and without the retry delay.
   * @param {string} key @returns {Promise<boolean>} false when nothing of that key had failed */
  async retry(key) {
    const failed = this.failures.has(key) || this.recent.get(key)?.ok === false;
    if (!failed) return false;
    await this.#forget(key);
    if (this.recent.get(key)?.ok === false) this.recent.delete(key);
    return true;
  }

  /** @param {string} [guid] */
  async clear(guid) {
    const cleanup = [];
    for (const [key, failure] of this.failures)
      if (guid === undefined || failure.guid === guid)
        cleanup.push(this.#forget(key));
    for (const [key, outcome] of this.recent)
      if (!outcome.ok && (guid === undefined || outcome.guid === guid))
        this.recent.delete(key);
    for (const job of this.pending.values())
      if (guid === undefined || job.guid === guid) {
        // A caller may still need the result. Never repopulate deleted
        // variants when a render predating DELETE finishes.
        job.discard = true;
        if (job.control.background) job.control.cancel?.();
      }
    const result = await this.cache.clear(guid);
    await Promise.all(cleanup);
    return result;
  }

  /** @param {Request} request @param {boolean} background @param {Render} render @param {Geometry} [prepare] */
  async run(request, background, render, prepare) {
    const { key } = request;
    const existing = this.pending.get(key);
    if (existing) {
      if (existing.frame !== request.frame) existing.shared = true;
      if (request.reason === "fetch") existing.control.delivery = true;
      if (!background) {
        promote(existing.control);
        // Promoted work is said to be for whoever waits for it now.
        if (request.reason) existing.reason = request.reason;
      } else if (existing.reason === "sample" && request.reason && request.reason !== "sample")
        // The frame's own look-ahead wants the same picture: it is no longer only a sample.
        existing.reason = request.reason;
      return existing.work;
    }
    // Reserve room for interactive requests even during a large album sync,
    // and the last places for a frame that fetches: the page cannot take them.
    const room = request.reason === "fetch" ? 64 : background ? 56 : 60;
    if (this.pending.size >= room)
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
        // A frame that fetches now may take a place the pool keeps for frames.
        ...(request.reason === "fetch" ? { delivery: true } : {}),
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
      const geometry = prepare ? await prepare(job.control) : {};
      const identity = createHash("sha256")
        .update(JSON.stringify(geometry))
        .digest("base64url");
      const cached = await this.cache.get(key, identity);
      if (cached) {
        hit = true;
        await this.#forget(key);
        resolve(cached);
        return;
      }
      // Like a job the pool cancelled: it says nothing about the photo, and a
      // frame that waited for it keeps its picture (openpaper.js noRoom).
      if (job.discard && (job.control.background || job.released))
        throw Object.assign(new Error("Cancelled"), { code: POOL_UNAVAILABLE });
      const run = () => render(job.control, geometry);
      const bmp =
        kind === "comparison" || RESEARCH.includes(mixing)
          ? await this.guard.protect(
              job.control,
              () => ({
                key,
                guid,
                started: this.deps.clock.now(),
                count: (this.failures.get(key)?.count ?? 0) + 1,
              }),
              run,
            )
          : await run();
      if (!job.discard) {
        try {
          await this.cache.put(
            { key, look, mixing, guid, kind, at: this.deps.clock.now() },
            bmp,
            identity,
          );
          if (!this.cache.entries.has(key))
            throw new Error("Render exceeds cache limit");
        } catch {
          this.deps.logger.warn("[Frames] Cannot store OpenPaper render");
          if (job.late)
            throw Object.assign(new Error("Cannot store render"), {
              code: "RENDER_STORAGE_FAILED",
            });
        }
      }
      ok = true;
      await this.#forget(key);
      resolve(bmp);
    } catch (error) {
      const code = /** @type {{code?:string}} */ (error)?.code;
      // An immediate error on the deployed JJN path already ends the
      // firmware wake with HTTP 500 and its own backoff. Once a pending
      // response was sent only the server can enforce a retry delay.
      const immediate = job.calibrated && !job.late && !code;
      if (
        !immediate &&
        !job.discard &&
        !(error instanceof HttpError) &&
        code !== POOL_UNAVAILABLE &&
        code !== "PHOTO_DECODE_FAILED"
      ) {
        const count = (this.failures.get(key)?.count ?? 0) + 1;
        await this.#record(key, {
          guid,
          count,
          last: this.deps.clock.now(),
          kind: FAILURE_KINDS.get(code ?? "") ?? "Render failed",
        });
        this.failed.set(key, { look, mixing, frame: job.frame, kind });
      }
      reject(error);
    } finally {
      this.pending.delete(key);
      if (!hit && !job.discard) {
        const at = this.deps.clock.now();
        this.recent.delete(key);
        this.recent.set(key, {
          id: key,
          guid,
          look,
          mixing,
          kind,
          frame: job.frame,
          ms: at - (job.startedAt ?? start),
          at,
          ok,
          ...(!ok
            ? { error: this.failures.get(key)?.kind ?? "Render failed" }
            : {}),
        });
        if (this.recent.size > 32)
          this.recent.delete([...this.recent.keys()][0]);
      }
    }
  }
}
