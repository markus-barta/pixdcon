/**
 * Worker thread of the photo frames' render pool (render-pool.js, PIXD-136).
 *
 * Face detection (YuNet in WASM, about 100 ms per photo, more on the first
 * call) and the e-ink renderer's dithering and PNG encoding are CPU work in
 * JavaScript and WebAssembly. Here they run off the controller's event loop,
 * so the display render loops, MQTT and the HTTP server never wait for them.
 *
 * A photo somebody sends to a frame is decoded here too (PIXD-174): the one
 * worker is what keeps its pixels and a render's from being in memory at the
 * same time.
 *
 * Messages in:  {id, op: "render"|"wedge"|"focus"|"sent-photo"|…, args}
 * Messages out: {id, ok: true, bytes: ArrayBuffer} for a PNG (transferred),
 *               {id, ok: true, value} for a face box, {id, ok: false, error}
 *
 * Owner: frames worker.
 */

import { renderSpectra, renderSpectraCard, renderSpectraComparison, spectraPreview } from "./spectra.js";
import { parentPort } from "node:worker_threads";
import { renderEink, renderWedge } from "./eink.js";
import { detectFaces, focusBox } from "./faces.js";
import { decodeSent } from "./sent-photos.js";

if (!parentPort) throw new Error("render-worker.js runs as a worker thread");
const port = parentPort;

/** @param {Buffer} buffer @returns {ArrayBuffer} a copy that can be transferred */
function own(buffer) {
  const copy = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(copy).set(buffer);
  return copy;
}

port.on("message", async (/** @type {{id: number, op: string, args: any}} */ message) => {
  const { id, op, args } = message;
  try {
    if (op === "render") {
      const bytes = own(await renderEink(args.file, args.options));
      port.postMessage({ id, ok: true, bytes }, [bytes]);
    } else if (op === "wedge") {
      const bytes = own(await renderWedge(args.options));
      port.postMessage({ id, ok: true, bytes }, [bytes]);
    } else if (["spectra", "spectra-card", "spectra-comparison", "spectra-preview"].includes(op)) {
      if (args.options) args.options.progress = (/** @type {number} */ progress) => port.postMessage({id,progress});
      const result = op === "spectra" ? await renderSpectra(args.file, args.options)
        : op === "spectra-comparison" ? await renderSpectraComparison(args.file, args.options)
        : op === "spectra-card" ? await renderSpectraCard(args.options) : await spectraPreview(Buffer.from(args.bmp));
      const bytes = own(result);
      port.postMessage({ id, ok: true, bytes }, [bytes]);
    } else if (op === "sent-photo") {
      const bytes = own(await decodeSent(args.file));
      port.postMessage({ id, ok: true, bytes }, [bytes]);
    } else if (op === "focus") {
      const faces = await detectFaces(args.file);
      port.postMessage({
        id,
        ok: true,
        value: { box: focusBox(faces, args.width, args.height), faces: faces.length, ...(faces.length ? { detections: faces } : {}) },
      });
    } else {
      port.postMessage({ id, ok: false, error: `unknown operation ${op}` });
    }
  } catch (error) {
    port.postMessage({ id, ok: false, code: error && typeof error === "object" && "code" in error ? error.code : undefined, error: error instanceof Error ? error.message : String(error) });
  }
});
