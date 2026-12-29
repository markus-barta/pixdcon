/** Serialized, cancellable transport shared by the two HTTP drivers. */
import { DeviceError } from "../core/errors.js";

/** @param {import('./driver.js').DriverOptions} options @param {string} label */
export function createTransport(options, label) {
  let closed = false;
  let ready = false;
  let unanswered = 0;
  let tail = Promise.resolve();
  const lifetime = new AbortController();
  const timeoutMs = options.timeoutMs ?? 5000;

  /** @template T @param {() => Promise<T>} task @returns {Promise<T>} */
  function queue(task) {
    const result = tail.then(async () => {
      try {
        if (closed) throw new DeviceError(`${label} driver closed`);
        return await task();
      } catch (cause) {
        ready = false;
        if (cause instanceof DeviceError) throw cause;
        throw new DeviceError(`${label} HTTP: ${cause instanceof Error ? cause.message : String(cause)}`, {
          device: options.name, cause,
        });
      }
    });
    tail = result.then(() => {}, () => {});
    return result;
  }

  /**
   * @param {string} path @param {unknown} [body] @param {AbortSignal} [signal]
   * @param {"GET"|"POST"|"PUT"|"PATCH"|"DELETE"} [method] default GET without a body, POST with one (AWTRIX NG needs PUT, PATCH and DELETE)
   * @returns {Promise<unknown>}
   */
  async function request(path, body, signal, method) {
    if (closed || signal?.aborted) throw new DeviceError(`${label} HTTP cancelled`, { device: options.name, op: path });
    // Before anything is on its way: what cannot be written was never sent.
    const payload = body === undefined || typeof body === "string" ? body : JSON.stringify(body);
    /** The display said no: it is there, also when the rest of that answer does not come. */
    let refused = false;
    const deadline = new AbortController();
    const abort = new AbortController();
    const combined = AbortSignal.any([lifetime.signal, abort.signal, ...(signal ? [signal] : [])]);
    const cancellation = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
    let onAbort = () => {};
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(new DeviceError(`${label} HTTP cancelled`, { device: options.name, op: path }));
      cancellation.addEventListener("abort", onAbort, { once: true });
    });
    const expired = options.clock.sleep(timeoutMs, deadline.signal).then((elapsed) => {
      if (!elapsed) return new Promise(() => {});
      abort.abort();
      if (!refused) unanswered += 1;
      throw new DeviceError(`${label} HTTP timeout after ${timeoutMs}ms`, {
        device: options.name, op: path, timeout: true,
      });
    });
    const url = `http://${options.address}${path}`;
    try {
      // The race covers the body as well as the headers. A late answer has no side effects.
      return await Promise.race([expired, interrupted, (async () => {
        let response, text;
        try {
          response = await fetch(url, {
            method: method ?? (body === undefined ? "GET" : "POST"),
            headers: { "Content-Type": "application/json" },
            body: payload,
            signal: combined,
          });
          refused = !response.ok;
          text = await response.text();
        } catch (error) {
          // An address that is none (192.168.1.999) was never asked.
          if (!combined.aborted && !refused && URL.canParse(url)) unanswered += 1;
          throw error;
        }
        if (!response.ok) throw new DeviceError(`${label} HTTP ${response.status}`, { device: options.name, op: path });
        try { return JSON.parse(text); } catch { return null; }
      })()]);
    } finally {
      deadline.abort();
      cancellation.removeEventListener("abort", onAbort);
    }
  }
  return {
    queue, request,
    async pause(/** @type {number} */ ms) {
      if (!await options.clock.sleep(ms, lifetime.signal)) throw new DeviceError(`${label} driver closed`);
    },
    get ready() { return ready; },
    set ready(value) { ready = value && !closed; },
    get unanswered() { return unanswered; },
    /** The display is being taken back: what it missed until now is made up for by that. */
    taken() { unanswered = 0; },
    async close() { closed = true; ready = false; lifetime.abort(); },
  };
}

/** @param {import('../types.js').Frame} frame @param {number} width @param {number} height */
export function copyFrame(frame, width, height) {
  if (frame.width !== width || frame.height !== height || !(frame.rgb instanceof Uint8Array) || frame.rgb.length !== width * height * 3)
    throw new DeviceError(`Frame must contain ${width}x${height} RGB bytes`);
  return { width, height, rgb: frame.rgb.slice() };
}

/** @param {number} value @param {number} min @param {number} max */
export function brightness(value, min, max) {
  if (!Number.isFinite(value)) throw new DeviceError("Brightness must be finite");
  return Math.round(Math.max(min, Math.min(max, value)));
}
