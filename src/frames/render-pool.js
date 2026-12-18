/**
 * Render pool of the photo frames: one worker thread (render-worker.js) for
 * face detection and e-ink rendering, so that CPU work never runs on the
 * controller's event loop (PIXD-136).
 *
 *  - the worker starts with the first job and is reused
 *  - at most `maxPending` jobs wait; one more is refused at once ("busy"),
 *    so a frame that retries cannot pile up work
 *  - a job that takes longer than `timeoutMs` fails, and the worker is
 *    ended and started again with the next job (a picture that hangs the
 *    renderer cannot block the others for ever)
 *  - a worker that dies fails its jobs; the next job starts a new one
 *  - stop() fails what waits and ends the worker
 *
 * Owner: frames worker.
 */

import { Worker } from "node:worker_threads";

/** @typedef {import("../types.js").Clock} Clock */
/** @typedef {import("../types.js").Logger} Logger */

const WORKER_URL = new URL("./render-worker.js", import.meta.url);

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
   * @param {{clock: Clock, logger: Logger, maxPending?: number, timeoutMs?: number}} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.maxPending = deps.maxPending ?? 64;
    this.timeoutMs = deps.timeoutMs ?? 60_000;
    /** @type {Worker|null} */
    this.worker = null;
    /** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void, timer: AbortController}>} */
    this.pending = new Map();
    this.nextId = 1;
    this.stopped = false;
  }

  /** @param {string} reason */
  #failAll(reason) {
    for (const [id, job] of this.pending) {
      this.pending.delete(id);
      job.timer.abort();
      job.reject(unavailable(reason));
    }
  }

  /** @returns {Worker} */
  #start() {
    if (this.worker) return this.worker;
    const worker = new Worker(WORKER_URL);
    worker.unref();
    worker.on("message", (/** @type {{id: number, ok: boolean, bytes?: ArrayBuffer, value?: unknown, error?: string, code?: string}} */ message) => {
      const job = this.pending.get(message.id);
      if (!job) return; // timed out or failed already
      this.pending.delete(message.id);
      job.timer.abort();
      if (!message.ok) job.reject(Object.assign(new Error(message.error ?? "render failed"), {code:message.code}));
      else job.resolve(message.bytes ? Buffer.from(message.bytes) : message.value);
    });
    worker.on("error", (error) => {
      this.deps.logger.error(`[Frames] render worker failed: ${error.message}`);
      // A worker that was already replaced (timeout) has no jobs any more;
      // its late error must not fail the jobs of its successor.
      if (this.worker !== worker) return;
      this.worker = null;
      this.#failAll(`render worker failed: ${error.message}`);
    });
    worker.on("exit", (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      if (!this.stopped) this.#failAll(`render worker ended (exit code ${code})`);
    });
    this.worker = worker;
    return worker;
  }

  /**
   * @param {string} op @param {Record<string, unknown>} args
   * @returns {Promise<any>}
   */
  #call(op, args) {
    if (this.stopped) return Promise.reject(unavailable("render pool stopped"));
    if (this.pending.size >= this.maxPending)
      return Promise.reject(unavailable("render pool busy"));
    const worker = this.#start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = new AbortController();
      this.pending.set(id, { resolve, reject, timer });
      void this.deps.clock.sleep(this.timeoutMs, timer.signal).then((elapsed) => {
        if (!elapsed || !this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`rendering took longer than ${this.timeoutMs} ms`));
        this.deps.logger.warn("[Frames] render worker restarted after a job ran too long");
        if (this.worker === worker) {
          this.worker = null;
          // Its other jobs fail with it; the next job starts a new worker.
          for (const [other, job] of this.pending) {
            this.pending.delete(other);
            job.timer.abort();
            job.reject(unavailable("render worker restarted"));
          }
          void worker.terminate();
        }
      });
      worker.postMessage({ id, op, args });
    });
  }

  /** @param {string} file JPEG/PNG path @param {Record<string, unknown>} options see eink.js @returns {Promise<Buffer>} */
  renderEink(file, options) {
    return this.#call("render", { file, options });
  }

  /** @param {Record<string, unknown>} options @returns {Promise<Buffer>} */
  renderWedge(options) {
    return this.#call("wedge", { options });
  }

  /** @param {string} file @param {Record<string, unknown>} options @returns {Promise<Buffer>} */
  renderSpectra(file, options) { return this.#call("spectra", { file, options }); }
  /** @param {Record<string, unknown>} options @returns {Promise<Buffer>} */
  renderSpectraCard(options) { return this.#call("spectra-card", { options }); }
  /** @param {string} file @param {Record<string, unknown>} options @returns {Promise<Buffer>} */
  renderSpectraComparison(file, options) { return this.#call("spectra-comparison", { file, options }); }
  /** @param {Buffer} bmp @returns {Promise<Buffer>} */
  spectraPreview(bmp) { return this.#call("spectra-preview", { bmp }); }

  /**
   * Face box of a photo (faces.js focusBox over detectFaces).
   *
   * @param {string} file @param {number} width @param {number} height
   * @returns {Promise<{box: {x: number, y: number, w: number, h: number}|null, faces: number, detections?: import("./faces.js").Face[]}>}
   */
  focus(file, width, height) {
    return this.#call("focus", { file, width, height });
  }

  async stop() {
    this.stopped = true;
    this.#failAll("render pool stopped");
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.terminate();
  }
}
