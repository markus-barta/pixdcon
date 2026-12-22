/**
 * Render pool of the photo frames: one worker thread (render-worker.js) for
 * face detection and e-ink rendering, so that CPU work never runs on the
 * controller's event loop (PIXD-136).
 *
 *  - the worker starts with the first job and is reused
 *  - at most `maxPending` jobs wait; one more is refused at once ("busy"),
 *    so a frame that retries cannot pile up work
 *  - the last `reserve` of those places are a frame's alone (its own fetch:
 *    `delivery`, or an Inkplate GET): whatever the page asks for, and
 *    however much of it, a frame that fetches finds room
 *  - who goes first is asked in one place (`#first`): when the worker is
 *    free, when a job runs, and once a long render or an upload's decode
 *    may start. The decode of an uploaded photo (`sent-photo`) goes after
 *    whatever a frame fetches, also with a probe and also a long render,
 *    and before the rest
 *  - a job that takes longer than `timeoutMs` fails, and the worker is
 *    ended and started again with the next job (a picture that hangs the
 *    renderer cannot block the others for ever)
 *  - a worker that dies fails only its active job, queued jobs survive
 *  - stop() fails what waits and ends the worker
 *
 * Owner: frames worker.
 */

import { Worker } from "node:worker_threads";

/** @typedef {import("../types.js").Clock} Clock */
/** @typedef {import("../types.js").Logger} Logger */

/** Control stays on the controller. Only the options cross the thread boundary.
 * `delivery`: the job is for a frame that fetches its picture now (OpenPaper's
 * current.bmp); with `inkplate` (an Inkplate GET) it may take a reserved place.
 * `cancel`: true when the job is out of the pool and its promise rejects; false when the pool keeps it (it is
 * past halfway and was not told to stop for good, or it is through already).
 * @typedef {{background:boolean, inkplate?:boolean, delivery?:boolean, progress:(fraction:number|null)=>void, promote?:()=>void, cancel?:(stopping?:boolean)=>boolean|void, research?:{start:()=>Promise<void>,pause:()=>void}}} RenderControl */

/** @param {RenderControl} control @param {boolean} [inkplate] @param {boolean} [delivery] */
export function promote(control, inkplate = false, delivery = false) {
  if (!control.background && (!inkplate || control.inkplate) && (!delivery || control.delivery)) return;
  control.background = false;
  if (inkplate) control.inkplate = true;
  if (delivery) control.delivery = true;
  control.promote?.();
}
/** A frame needs initial bytes within this request. Its short render and
 * shared focus may interrupt even foreground research. Never let a long
 * delivery interrupt another long render (including itself).
 * @param {RenderControl} [control] */
const urgent = (control) => control?.inkplate || (control?.delivery && !control.research);
/** Is it for a frame that fetches? With the probe (in the background) or the real GET, a short render or a long one.
 * @param {RenderControl} [control] */
const fetched = (control) => !!(control?.inkplate || control?.delivery);
/** The decode of an upload (sent-photos.js): no render, and nobody's picture yet. */
const UPLOAD = "sent-photo";
const WORKER_URL = new URL("./render-worker.js", import.meta.url);
// Full-panel research renders sampled below 40 MiB of live JS heap.
// Leave room for face detection and varied inputs. V8 limits exclude
// ArrayBuffers and native allocations, so this is not a process RSS cap.
export const RENDER_WORKER_LIMITS = Object.freeze({
  maxOldGenerationSizeMb: 96,
  maxYoungGenerationSizeMb: 16,
});

/**
 * The pool could not run the job (busy, stopped, or the job failed with a
 * worker that was replaced for another job's sake). Says nothing about the
 * photo: callers try again later.
 */
export const POOL_UNAVAILABLE = "POOL_UNAVAILABLE";

/** @param {string} message @returns {Error & {code: string}} */
function unavailable(message) {
  return Object.assign(new Error(message), { code: POOL_UNAVAILABLE });
}

export class RenderPool {
  /**
   * @param {{clock: Clock, logger: Logger, maxPending?: number, reserve?: number, timeoutMs?: number}} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.maxPending = deps.maxPending ?? 64;
    // An eighth of the queue, eight places at most: a few frames' fetches
    // (one at a time per frame: a face job and a render each).
    this.reserve = deps.reserve ?? Math.min(8, Math.floor(this.maxPending / 8));
    this.timeoutMs = deps.timeoutMs ?? 60_000;
    /** @type {Worker|null} */
    this.worker = null;
    /** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void, timer: AbortController, op:string, args:Record<string,unknown>, control?:RenderControl}>} */
    this.pending = new Map();
    this.nextId = 1;
    this.active = 0;
    this.progress = 0;
    this.preparing = false;
    /** @type {Promise<number>|null} */
    this.retiring = null;
    this.stopped = false;
  }

  /** @param {string} reason */
  #failAll(reason) {
    this.active = 0;
    for (const [id, job] of this.pending) {
      this.pending.delete(id);
      job.timer.abort();
      job.reject(unavailable(reason));
    }
  }

  /** @returns {Worker} */
  #start() {
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_URL, {
      resourceLimits: RENDER_WORKER_LIMITS,
    });
    worker.unref();
    worker.on(
      "message",
      (
        /** @type {{id: number, ok: boolean, progress?:number, bytes?: ArrayBuffer, value?: unknown, error?: string, code?: string}} */ message,
      ) => {
        const job = this.pending.get(message.id);
        if (!job || this.worker !== worker || message.id !== this.active)
          return;
        if (message.progress !== undefined) {
          this.progress = message.progress;
          job.control?.progress(message.progress);
          return;
        }
        this.active = 0;
        this.pending.delete(message.id);
        job.timer.abort();
        if (!message.ok)
          job.reject(
            Object.assign(new Error(message.error ?? "render failed"), {
              code: message.code,
            }),
          );
        else
          job.resolve(
            message.bytes ? Buffer.from(message.bytes) : message.value,
          );
        this.#pump();
      },
    );
    worker.on("error", (error) => {
      this.deps.logger.error(`[Frames] render worker failed: ${error.message}`);
      // A worker that was already replaced (timeout) has no jobs any more;
      // its late error must not fail the jobs of its successor.
      if (this.worker !== worker) return;
      this.#failActive(error);
    });
    worker.on("exit", (code) => {
      if (this.worker !== worker) return;
      this.#failActive(new Error(`render worker ended (exit code ${code})`));
    });
    this.worker = worker;
    return worker;
  }

  /** @param {Error} error */
  #failActive(error) {
    const job = this.pending.get(this.active);
    this.pending.delete(this.active);
    job?.timer.abort();
    job?.reject(
      Object.assign(error, {
        code:
          /** @type {NodeJS.ErrnoException} */ (error).code ??
          "RENDER_WORKER_FAILED",
      }),
    );
    void this.#interrupt();
  }

  /** Focus is needed before a cold request can even submit its render.
   * Preserve more advanced work for this short first step. An Inkplate GET
   * has no pending/retry protocol and takes priority over research work.
   * @param {string} op @param {RenderControl} [control] */
  #canPreempt(op, control) {
    const active = this.pending.get(this.active);
    if (urgent(control) && active?.control?.research) return true;
    return (
      active?.control?.background &&
      active.op !== "focus" &&
      // A decode is over sooner than a worker is replaced.
      active.op !== "spectra-preview" &&
      this.progress < (op === "focus" ? 0.2 : 0.5) &&
      op !== "spectra-preview"
    );
  }

  // A CPU-bound JS sweep cannot receive a cancel message. Retire that
  // worker before starting another, keeping speculative work in the queue.
  async #interrupt() {
    const worker = this.worker;
    if (!worker) return;
    const job = this.pending.get(this.active);
    job?.timer.abort();
    job?.control?.research?.pause();
    job?.control?.progress(null);
    this.active = 0;
    this.worker = null;
    this.retiring = worker.terminate();
    try {
      await this.retiring;
    } finally {
      this.retiring = null;
      this.#pump();
    }
  }

  /** Who goes first, of all that is here, a running job included. Every
   * question about the order is this one: with two answers, two jobs can
   * each wait for the other for ever.
   * An upload's decode goes after what frames fetch and before the rest:
   * while one is here, what nobody waits for comes last. A render the page
   * waits for keeps its place before a frame's long one (a probe's, or one
   * that came later), and so then before the upload too. */
  #first() {
    let entries = [...this.pending];
    const upload = entries.find(([, j]) => j.op === UPLOAD);
    if (upload) {
      if (!entries.some(([, j]) => fetched(j.control))) return upload;
      entries = entries.filter(([, j]) => fetched(j.control) || (!j.control?.background && j.op !== UPLOAD));
    }
    // Of what nobody waits for, a small picture's decode goes before a
    // render: it is short, bounded in number by who asks for it
    // (openpaper-admin.js), and shows a render that is there already.
    return (
      entries.find(([, j]) => j.control?.inkplate) ??
      entries.find(([, j]) => urgent(j.control)) ??
      entries.find(([, j]) => !j.control?.background) ??
      entries.find(([, j]) => j.op === "spectra-preview") ??
      entries[0]
    );
  }

  /** Does the running job stop for others? Only when it is not the first any
   * more. An upload's decode is over sooner than any other render, so it
   * stops for nothing but a frame's fetch: for any that waits, also behind
   * a render of the page, as that one would start later too. */
  #givesWay() {
    if (this.#first()[0] === this.active) return false;
    const upload = this.pending.get(this.active)?.op === UPLOAD;
    if (upload) return [...this.pending.values()].some((j) => fetched(j.control));
    return [...this.pending.values()].some(
      (j) => !j.control?.background && this.#canPreempt(j.op, j.control),
    );
  }

  /** @returns {Promise<void>} */
  async #pump() {
    if (this.stopped || this.retiring || this.preparing || !this.pending.size)
      return;
    if (this.active) {
      if (this.#givesWay()) void this.#interrupt();
      return;
    }
    const [id, job] = this.#first();
    if (job.control?.research) {
      // Check at dispatch, including on resumption. Never mark a queued
      // job as running while another render occupies the worker.
      this.preparing = true;
      try {
        await job.control.research.start();
      } catch (error) {
        this.pending.delete(id);
        job.reject(/** @type {Error} */ (error));
      } finally {
        this.preparing = false;
      }
      if (!this.pending.has(id)) return this.#pump();
      if (this.#first()[0] !== id) {
        job.control.research.pause();
        return this.#pump();
      }
    }
    let worker;
    try {
      worker = this.#start();
    } catch (error) {
      this.pending.delete(id);
      job.reject(/** @type {Error} */ (error));
      return this.#pump();
    }
    this.active = id;
    this.progress = 0;
    const timer = (job.timer = new AbortController());
    job.control?.progress(0);
    void this.deps.clock.sleep(this.timeoutMs, timer.signal).then((elapsed) => {
      if (!elapsed || this.active !== id || job.timer !== timer) return;
      this.deps.logger.warn(
        "[Frames] render worker restarted after a job ran too long",
      );
      this.#failActive(
        Object.assign(
          new Error(`rendering took longer than ${this.timeoutMs} ms`),
          { code: "RENDER_TIMEOUT" },
        ),
      );
    });
    try {
      worker.postMessage({ id, op: job.op, args: job.args });
    } catch (error) {
      this.#failActive(/** @type {Error} */ (error));
    }
  }

  /** @param {string} op @param {Record<string,unknown>} args
   * @param {RenderControl} [control] @returns {Promise<any>} */
  #call(op, args, control) {
    if (this.stopped) return Promise.reject(unavailable("render pool stopped"));
    // The page's work and what is rendered ahead share the queue up to the
    // reserve. Only a frame's own fetch takes the places beyond it.
    const room =
      control?.delivery || control?.inkplate
        ? this.maxPending
        : this.maxPending - this.reserve;
    // At capacity, shed the newest speculative job before refusing a
    // preview, card or device fetch. Prefer a job that hasn't started.
    if (this.pending.size >= room && !control?.background) {
      // An upload sheds nothing that goes before it.
      const candidates = [...this.pending]
        .reverse()
        .filter(([, job]) => job.control?.background && (op !== UPLOAD || !fetched(job.control)));
      const victim =
        candidates.find(([id]) => id !== this.active) ??
        (this.#canPreempt(op, control) ? candidates[0] : undefined);
      victim?.[1].control?.cancel?.();
    }
    if (this.pending.size >= room)
      return Promise.reject(unavailable("render pool busy"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject,
        op,
        args,
        control,
        timer: new AbortController(),
      });
      if (control) {
        control.promote = () => {
          control.background = false;
          this.#pump();
        };
        control.cancel = (stopping = false) => {
          if (!this.pending.has(id)) return false;
          if (!stopping && this.active === id && this.progress >= 0.5) return false;
          if (this.active === id) void this.#interrupt();
          this.pending.delete(id);
          reject(unavailable("render cancelled"));
          return true;
        };
        control.progress(null);
      }
      this.#pump();
    });
  }

  /** @param {string} file JPEG/PNG path @param {Record<string, unknown>} options see eink.js @param {RenderControl} [control] @returns {Promise<Buffer>} */
  renderEink(file, options, control) {
    return this.#call("render", { file, options }, control);
  }

  /** @param {Record<string, unknown>} options @returns {Promise<Buffer>} */
  renderWedge(options) {
    return this.#call("wedge", { options });
  }

  /** @param {string} file @param {Record<string, unknown>} options @param {RenderControl} [control] @returns {Promise<Buffer>} */
  renderSpectra(file, options, control) {
    return this.#call("spectra", { file, options }, control);
  }
  /** @param {Record<string, unknown>} options @param {RenderControl} [control] @returns {Promise<Buffer>} */
  renderSpectraCard(options, control) {
    return this.#call("spectra-card", { options }, control);
  }
  /** @param {string} file @param {Record<string, unknown>} options @param {RenderControl} [control] @returns {Promise<Buffer>} */
  renderSpectraComparison(file, options, control) {
    return this.#call("spectra-comparison", { file, options }, control);
  }
  /** @param {Buffer} bmp @param {RenderControl} [control] @returns {Promise<Buffer>} */
  spectraPreview(bmp, control) {
    return this.#call("spectra-preview", { bmp }, control);
  }

  /** An uploaded photo as it is kept (sent-photos.js decodeSent). @param {string} file @param {RenderControl} [control] @returns {Promise<Buffer>} */
  sentPhoto(file, control) {
    return this.#call(UPLOAD, { file }, control);
  }

  /**
   * Face box of a photo (faces.js focusBox over detectFaces).
   *
   * @param {string} file @param {number} width @param {number} height @param {RenderControl} [control]
   * @returns {Promise<{box: {x: number, y: number, w: number, h: number}|null, faces: number, detections?: import("./faces.js").Face[]}>}
   */
  focus(file, width, height, control) {
    return this.#call("focus", { file, width, height }, control);
  }

  async stop() {
    this.stopped = true;
    this.#failAll("render pool stopped");
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.terminate();
    await this.retiring;
  }
}
