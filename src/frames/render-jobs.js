/** Shared work for the preview, delivery and look-ahead paths. An
 * interactive consumer promotes an existing job instead of starting a copy.
 *
 * Who needs a render (PIXD-192). A render is one picture under one key, and
 * it is nobody's: any number of frames and pages may need the same one. Who
 * needs it holds a claim on its key, in one of three ways:
 *
 *  - by saying what it needs (`hold`): a frame its picture now and next, or
 *    its card or comparison (`retain`); a page the samples it shows, for as
 *    long as its lease lasts (openpaper-admin.js). What a holder says
 *    replaces what it said before.
 *  - by a request (`run`): the frame it is made for claims that picture
 *    until the frame next says what it needs. A frame's fetch, the page's
 *    preview and the look-ahead come this way. A sample request claims
 *    nothing: the pages' leases do.
 *  - by a caller that waits for the picture at once (`run`, not in the
 *    background: a frame's fetch, the page's preview): for that frame, until
 *    the render ends or the frame is removed. What the frame says it needs
 *    meanwhile does not end it, the caller still waits. A comparison is not
 *    kept by a caller alone.
 *
 * These are all there is: every claim is on a holder or on the job in
 * `pending`, where `retain`, `release` and `forget` reach it. No request
 * waits outside a job.
 *
 * A render that waits or runs is let go when the last claim on its key is
 * gone, whoever started it and for whichever frame (`#sweep`): a comparison
 * stops for good; anything else stops as the pool allows (not past
 * halfway). A claim that is there keeps it, also one that came after the
 * render started, from another frame or another page.
 *
 * No render starts, or starts again, without a claim (`#admit`): asked
 * before every step that takes work. Those are its start, the render
 * itself, and each time the pool dispatches a research render (the pool may
 * interrupt one for a frame that fetches, and then starts it from nothing).
 *
 * Whether a render's result is kept is asked when it ends, of the claims as
 * they are then: so a render that could not be stopped any more and is
 * needed again meanwhile is not thrown away. A render the pool did stop is
 * on its way out (`stopped`: its promise rejects; its marker is cleared by
 * then, or its removal is owed to the guard). Whoever needs that picture
 * then gets a render in its place at once (`run`): a job like any other,
 * with its requests' claims, that starts when the stopped one is gone. One
 * render per key at a time.
 *
 * A job's `frame` and `reason` are what the queue says of it, nothing more. */
import { createHash } from "node:crypto";
import { RenderCache } from "./render-cache.js";
import { POOL_UNAVAILABLE, promote } from "./render-pool.js";
import { RenderGuard } from "./render-guard.js";
import { RESEARCH } from "./looks.js";
import { PHOTO_DECODE_FAILED, PHOTO_READ_FAILED } from "./photo-layout.js";
import { HttpError } from "../core/errors.js";
/** @typedef {import("./render-pool.js").RenderControl} Control */
/** @typedef {(control:Control,geometry:object)=>Promise<Buffer>} Render */
/** @typedef {(control:Control)=>Promise<object>} Geometry */
/** What a render is for, said in the queue: the frame's picture ("current"), the one rendered ahead ("next"), a
 * frame that is fetching ("fetch"), the page's preview ("preview") or a sample for the look cards ("sample").
 * @typedef {"current"|"next"|"fetch"|"preview"|"sample"} Reason */
/** @typedef {Omit<import("./render-cache.js").Variant,"at"> & {frame:string,calibrated?:boolean,reason?:Reason}} Request */
/** `waits`: the frames a request claimed this render for. `callers`: the frames a caller waits for it at once for.
 * `cleared`: the cache was cleared under it, its result is never stored. `stopped`: let go and stopped by the pool,
 * on its way out.
 * @typedef {Request & {control:Control, work: Promise<Buffer>, startedAt:number|null, progress:number|null, waits:Set<string>, callers:Set<string>, cleared?:boolean, stopped?:boolean, late?:boolean}} Job */
/** Who says what it needs: a frame (`page` false) or a page that shows a frame's samples.
 * @typedef {{frame:string, page:boolean, keys:Set<string>}} Holder */
/** @typedef {{id:string,guid:string,look:string,mixing:string,kind:string,frame:string,ms:number,at:number,ok:boolean,error?:string}} Recent */
/** `unread`: how many of the `count` attempts could not read the photo's file. They hold a retry back like any other
 * failure and say nothing about the method (`methodFailures`). `other`: the last of the others, once one of them came after it.
 * @typedef {{guid:string,count:number,last:number,kind:string,unread?:number,other?:{last:number,kind:string}}} Failure */
/** A frame's own holder. A frame's name has no slash (clients.js NAME), so no page's holder is taken for it.
 * @param {string} frame */
export const frameHolder = (frame) => `frame/${frame}`;
const MAX_FAILED_KEYS = 4096;
export const FALLBACK_AFTER = 3;
/** The cache and a frame's last offer must compare exactly the same geometry.
 * @param {object} geometry */
export const geometryId = geometry =>
  createHash("sha256").update(JSON.stringify(geometry)).digest("base64url");
/** Comparisons run the research methods whatever the fourth quarter uses.
 * @param {Pick<Request, "kind"|"mixing">} request */
export const researchRender = ({ kind, mixing }) =>
  kind === "comparison" || RESEARCH.includes(mixing);
const FAILURE_KINDS = new Map([
  ["RENDER_TIMEOUT", "Render timed out"],
  ["ERR_WORKER_OUT_OF_MEMORY", "Render worker out of memory"],
  ["RENDER_WORKER_FAILED", "Render worker crashed"],
  ["RENDER_LOW_MEMORY", "Not enough memory"],
  ["RENDER_GUARD_TIMEOUT", "Render could not start"],
  ["RENDER_STORAGE_FAILED", "Cannot store render"],
  [PHOTO_READ_FAILED, "Photo file could not be read"],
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
    // Who said what it needs, by holder: the frames, and the pages' leases (a bounded number: openpaper-admin.js).
    /** @type {Map<string,Holder>} */
    this.holders = new Map();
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

  /** Failed attempts that count against the method of a render: after three the frame gets the photo in JJN.
   * An unreadable file would fail there too, and the chosen look would stay away once it is back (PIXD-178).
   * @param {string} key */
  methodFailures(key) {
    const failure = this.failures.get(key);
    return failure ? failure.count - (failure.unread ?? 0) : 0;
  }

  /** Did the last failed attempt on record not get to read the photo's file?
   * @param {string} key */
  lastUnread(key) {
    return this.failures.get(key)?.kind === FAILURE_KINDS.get(PHOTO_READ_FAILED);
  }

  /** The photo's file can be read again: the attempts that could not read it go, with the delay they caused. What
   * else failed still counts against the method, and waits out its own delay.
   * @param {string} key */
  async readable(key) {
    const failure = this.failures.get(key);
    const count = this.methodFailures(key);
    if (failure && count) this.failures.set(key, { guid: failure.guid, count, ...(failure.other ?? { last: failure.last, kind: failure.kind }) });
    else await this.retry(key);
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
      // A render on its way out is nobody's any more.
      queue: [...this.pending.values()]
        .filter((job) => !job.stopped)
        .map((job) => this.view(job)),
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
          ...(failure.unread ? { unread: failure.unread } : {}),
          at: failure.last,
        }))
        .reverse(),
    };
  }
  /** @param {Request} request */
  status({ key, guid, look, mixing }) {
    const job = this.active(key);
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
  /** The render of a key that waits or runs for someone: also the one that took a stopped render's place and waits
   * for it to be gone. None while a stopped one, on its way out, is all there is.
   * @param {string} key @returns {Job|undefined} */
  active(key) {
    const job = this.pending.get(key);
    return job?.stopped ? undefined : job;
  }

  /** Who needs the picture of a key: every holder that named it, the frames a request claimed it for, and the
   * frames a caller waits for it (#callers). A render on its way out is nobody's: its claims are not said.
   * @param {string} key @returns {Array<{id:string, frame:string, page:boolean}>} */
  claims(key) {
    const claims = [];
    for (const [id, { frame, page, keys }] of this.holders)
      if (keys.has(key)) claims.push({ id, frame, page });
    const job = this.active(key);
    for (const frame of job ? [...job.waits, ...this.#callers(job)] : [])
      if (!claims.some((claim) => claim.id === frameHolder(frame)))
        claims.push({ id: frameHolder(frame), frame, page: false });
    return claims;
  }

  /** The frames a caller's wait keeps this render for. A comparison is asked for at the page's word and holds the
   * one worker for a long time: a caller alone does not keep it, however it was asked for.
   * @param {Job} job @returns {Set<string>} */
  #callers(job) {
    return job.kind === "comparison" ? new Set() : job.callers;
  }

  /** @param {Job} job */
  #claimed(job) {
    if (job.waits.size || this.#callers(job).size) return true;
    for (const holder of this.holders.values())
      if (holder.keys.has(job.key)) return true;
    return false;
  }

  /** Nobody is to get this picture and nobody waits for it: it may stop, and its result is not kept.
   * @param {Job} job */
  #unwanted(job) {
    return !this.#claimed(job);
  }

  /** Asked before every step of a render that takes work: its start, the render itself, and each dispatch of a
   * research render. One nobody is to get does not take that step. It ends like a job the pool cancelled: that says
   * nothing about the photo, and a frame that waited for it keeps its picture (openpaper.js noRoom).
   * @param {Job} job */
  #admit(job) {
    if (job.stopped || this.#unwanted(job) || (job.cleared && !job.callers.size))
      throw Object.assign(new Error("Cancelled"), { code: POOL_UNAVAILABLE });
  }

  /** The pool asks a research render's `start` at every dispatch: the first, and each one after it interrupted the
   * render for a frame that fetches. It starts from nothing then, a render past halfway too, which the pool had
   * kept when its last claim went: so it is asked here whether anyone still needs it.
   * @param {Job} job */
  #atDispatch(job) {
    const research = job.control.research;
    if (!research) return;
    job.control.research = {
      start: async () => {
        this.#admit(job);
        await research.start();
      },
      pause: research.pause,
    };
  }

  /** Asked once, when a render ends: is its result thrown away, and does how it ended say nothing? So it is when
   * the cache was cleared under it, when it was stopped, and when nobody is to get it. A render that ends so is
   * on its way out from here on: nobody joins it for a picture that is not kept.
   * @param {Job} job */
  #discarded(job) {
    if (!job.stopped && this.#unwanted(job)) job.stopped = true;
    return !!job.cleared || !!job.stopped;
  }

  /** Every render nobody is to get any more is let go. Asked of all of them each time a claim went: a claim knows
   * no job, and a render the pool could not stop then (past halfway) may be stoppable now (it started anew).
   * A render that stays is said to be of someone who still needs it. */
  #sweep() {
    for (const job of this.pending.values()) {
      if (job.stopped) continue;
      if (!this.#unwanted(job)) {
        this.#relabel(job);
        continue;
      }
      // A comparison past halfway too: the four quarters hold the one worker for a long time, for a picture
      // nobody gets. The pool says whether it stopped the job; one that has not reached the pool yet ends at
      // its next step (#execute), unless it is needed again by then.
      if (job.control.cancel?.(job.kind === "comparison") === true)
        job.stopped = true;
    }
  }

  /** @param {Job} job */
  #relabel(job) {
    const claims = this.claims(job.key);
    if (!claims.length) return;
    if (!claims.some((claim) => claim.frame === job.frame))
      job.frame = claims[0].frame;
    if (claims.every((claim) => claim.page)) job.reason = "sample";
  }

  /** A holder says what it needs: exactly these renders, in place of what it said before. What nobody needs any
   * more stops.
   * @param {string} id the holder: `frameHolder(frame)`, or a page's own name for itself
   * @param {string} frame the frame it is about @param {Iterable<string>} keys render keys; none: the holder is gone
   * @param {boolean} [page] a page's lease on samples, not the frame's own need */
  hold(id, frame, keys, page = false) {
    const wanted = new Set(keys);
    if (wanted.size) this.holders.set(id, { frame, page, keys: wanted });
    else this.holders.delete(id);
    this.#sweep();
  }

  /** A frame says what it is to get: these pictures, and nothing else that was asked for in its name. A slider
   * or a photo choice may supersede many speculative variants; what another frame or a page needs as well stays.
   * @param {string} frame @param {Set<string>} wanted */
  retain(frame, wanted) {
    for (const job of this.pending.values())
      if (!wanted.has(job.key)) job.waits.delete(frame);
    this.hold(frameHolder(frame), frame, wanted);
  }

  /** A frame takes back one render it needed (its comparison ended): the render stops now, whether it waits or
   * runs, unless someone else needs the same picture.
   * @param {string} frame @param {string} key */
  release(frame, key) {
    this.pending.get(key)?.waits.delete(frame);
    const own = this.holders.get(frameHolder(frame));
    if (own?.keys.delete(key) && !own.keys.size)
      this.holders.delete(frameHolder(frame));
    this.#sweep();
  }

  /** A frame is gone: so is everything that was needed in its name, by itself, by the pages that showed it and by
   * a caller that still waits for its picture (that one is answered as for a job the pool cancelled).
   * @param {string} frame */
  forget(frame) {
    for (const [id, holder] of this.holders)
      if (holder.frame === frame) this.holders.delete(id);
    for (const job of this.pending.values()) {
      job.waits.delete(frame);
      job.callers.delete(frame);
    }
    this.#sweep();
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
        job.cleared = true;
        if (!job.callers.size && job.control.cancel?.() === true)
          job.stopped = true;
      }
    const result = await this.cache.clear(guid);
    await Promise.all(cleanup);
    return result;
  }

  /** @param {Request} request @param {boolean} background @param {Render} render @param {Geometry} [prepare]
   * @returns {Promise<Buffer>} */
  async run(request, background, render, prepare) {
    const { key } = request;
    const existing = this.pending.get(key);
    // Stopped and on its way out: the picture is needed after all, so a render takes its place in the queue now and
    // starts when that one is gone (#execute). Nothing is awaited here: the request's claims are on a job from its
    // first moment, where `retain`, `release` and `forget` find them.
    const leaving = existing?.stopped ? existing : undefined;
    // The frame this is asked for needs the picture, until it next says what it needs. A sample is the pages'.
    const waits = request.reason === "sample" ? [] : [request.frame];
    if (existing && !leaving) {
      for (const frame of waits) existing.waits.add(frame);
      if (!background) {
        existing.callers.add(request.frame);
        promote(existing.control, false, request.reason === "fetch");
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
    // The one on its way out gives its place to this one.
    if (this.pending.size - (leaving ? 1 : 0) >= room)
      throw new HttpError(503, "render_pending", "Render queue full");
    const { promise, resolve, reject } =
      /** @type {PromiseWithResolvers<Buffer>} */ (Promise.withResolvers());
    /** @type {Job} */
    const job = {
      ...request,
      work: promise,
      waits: new Set(waits),
      callers: new Set(background ? [] : [request.frame]),
      // What was said of the one that went holds for the one in its place: a frame was told to wait for it.
      ...(leaving?.late ? { late: true } : {}),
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
    void this.#execute(job, render, resolve, reject, prepare, leaving);
    return promise;
  }

  /** @param {Job} job @param {Render} render @param {(bmp:Buffer)=>void} resolve @param {(e:unknown)=>void} reject @param {Geometry} [prepare]
   * @param {Job} [after] the stopped render of the same key that is still on its way out */
  async #execute(job, render, resolve, reject, prepare, after) {
    const { key, look, mixing, guid, kind } = job;
    let start = this.deps.clock.now();
    let hit = false,
      ok = false;
    // Whether the result is thrown away: decided once, when the render ends (#discarded).
    /** @type {boolean|undefined} */
    let discarded;
    try {
      if (after) {
        // One render per key at a time. The stopped one has settled then: its marker is removed, or the removal is
        // owed to the guard (a volume that stalled), which a research attempt's own admission waits for.
        await after.work.catch(() => {});
        start = this.deps.clock.now();
      }
      // It waited as a job: what was said meanwhile (`retain`, `release`, `forget`, `clear`) was said of it.
      this.#admit(job);
      const geometry = prepare ? await prepare(job.control) : {};
      const identity = geometryId(geometry);
      const cached = await this.cache.get(key, identity);
      if (cached) {
        hit = true;
        await this.#forget(key);
        resolve(cached);
        return;
      }
      // The geometry and the cache were asked meanwhile.
      this.#admit(job);
      const run = () => render(job.control, geometry);
      const bmp =
        researchRender(job)
          ? await this.guard.protect(
              job.control,
              () => ({
                key,
                guid,
                started: this.deps.clock.now(),
                count: this.methodFailures(key) + 1,
              }),
              () => {
                this.#atDispatch(job);
                return run();
              },
            )
          : await run();
      discarded = this.#discarded(job);
      if (!discarded) {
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
      discarded ??= this.#discarded(job);
      if (
        !immediate &&
        !discarded &&
        !(error instanceof HttpError) &&
        code !== POOL_UNAVAILABLE &&
        code !== PHOTO_DECODE_FAILED
      ) {
        const before = this.failures.get(key);
        const unread = (before?.unread ?? 0) + (code === PHOTO_READ_FAILED ? 1 : 0);
        const other = !before || code !== PHOTO_READ_FAILED ? undefined
          : this.lastUnread(key) ? before.other : { last: before.last, kind: before.kind };
        await this.#record(key, {
          guid,
          count: (before?.count ?? 0) + 1,
          last: this.deps.clock.now(),
          kind: FAILURE_KINDS.get(code ?? "") ?? "Render failed",
          ...(unread ? { unread } : {}),
          ...(other ? { other } : {}),
        });
        this.failed.set(key, { look, mixing, frame: job.frame, kind });
      }
      reject(error);
    } finally {
      // Unless a render took its place already (it was stopped, and the picture was needed after all).
      if (this.pending.get(key) === job) this.pending.delete(key);
      if (!hit && !discarded) {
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
