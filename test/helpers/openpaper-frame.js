/** Strict offline firmware double (format facts in PIXD-173, no vendor code).
 * Every wake sends a body-dropping unconditional probe and then the real
 * GET, with fresh RSSI and orientation measurements on each leg. The probe
 * ignores HTTP errors; only transport failures/incomplete bodies retry, up
 * to three attempts, 1–3 s apart. An HTTP error ends the wake immediately.
 * With an injected test clock, a 200 body takes 9 s (`bodyMs` on slower
 * Wi-Fi); a download can fail inside that body or after a stall. Only a failed update clears the
 * "etag:<tag>" validator. Firmware also compares Last-Modified with that
 * string, including empty == empty.
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import { SMART_VERSION } from "../../src/frames/smart-crop.js";

export const BODY_TRANSFER_MS = 9000;

/** A photo that is only a name has no file for Smart fill to look at (PIXD-198),
 * so its double of the face detection also says what Smart fill makes of it:
 * the whole photo.
 * @param {number} width @param {number} height */
export function wholePhoto(width, height) {
  /** @type {import("../../src/frames/smart-crop.js").Decision} */
  const whole = {
    image: { width, height }, faces: [], confidence: null, largest: 0, exceptions: [], rule: "fit", eyesOnThird: false,
    mode: "fit", crop: { left: 0, top: 0, width, height }, share: 1, fallback: null,
  };
  return { [`${SMART_VERSION}/3x4`]: whole, [`${SMART_VERSION}/4x3`]: whole };
}

/** Face detection where a photo is a name ("a") or, in some tests, a path to a real file.
 * @param {string} file @param {number} width @param {number} height @returns {Promise<import("../../src/frames/service.js").FaceEntry>} */
export const noFaces = async (file, width, height) =>
  ({ box: null, faces: 0, ...(file.includes("/") ? {} : { decisions: wholePhoto(width, height) }) });
class TransportFailure extends Error {}

/** @param {Buffer} bmp */
export function readOpenPaperBmp(bmp) {
  assert.equal(bmp.toString("ascii", 0, 2), "BM");
  assert.equal(bmp.readUInt32LE(2), bmp.length);
  assert.equal(bmp.readUInt32LE(10), 118);
  assert.equal(bmp.readUInt32LE(14), 40);
  assert.equal(bmp.readInt32LE(18), 1200);
  assert.equal(bmp.readInt32LE(22), -1600);
  assert.equal(bmp.readUInt16LE(26), 1);
  assert.equal(bmp.readUInt16LE(28), 4);
  assert.equal(bmp.readUInt32LE(30), 0);
  assert.equal(bmp.readUInt32LE(46), 16);
  assert.equal(bmp.length, 118 + 600 * 1600);
  const legal = new Set([0, 1, 2, 3, 5, 6]);
  const pixels = new Uint8Array(1200 * 1600);
  for (let i = 118; i < bmp.length; i++) {
    const left = bmp[i] >> 4;
    const right = bmp[i] & 15;
    assert.ok(
      legal.has(left) && legal.has(right),
      "firmware accepts only its six ink indices",
    );
    pixels[(i - 118) * 2] = left;
    pixels[(i - 118) * 2 + 1] = right;
  }
  return pixels;
}

export class FakeOpenPaper {
  /** @param {string} url @param {string} user @param {string} password
   * @param {(ms: number) => Promise<void>} [delay] advance the test clock instead of wall time
   */
  constructor(url, user, password, delay) {
    assert.ok(url.length <= 128);
    this.url = url;
    this.user = user;
    this.password = password;
    this.validator = "";
    this.bmp = /** @type {Buffer|null} */ (null);
    this.sleep = 0;
    this.draws = 0;
    this.wakes = 0;
    this.delay =
      delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    // Real-clock integration tests use loopback's actual transfer duration.
    this.transferDelay = delay ?? (async () => {});
    /** @type {Array<{headers: Record<string, string>, status: number, response: Headers}>} */
    this.requests = [];
  }
  get etag() {
    return this.validator.startsWith("etag:") ? this.validator.slice(5) : null;
  }
  error() {
    this.validator = "";
    this.bmp = null; // Firmware paints an error instead of keeping the photo.
  }
  /** @param {{wake?: string, method?: string, headers?: Record<string, string>}} options */
  headers(options = {}) {
    return {
      Authorization: `Basic ${Buffer.from(`${this.user}:${this.password}`).toString("base64")}`,
      "X-OpenPaper-Battery-Millivolts": "4800",
      "X-OpenPaper-USB-Connected": "0",
      "X-OpenPaper-Charging": "0",
      "X-OpenPaper-Firmware-Version": "0.1.41",
      "X-OpenPaper-Display": "epd13",
      "X-OpenPaper-Wakeup": options.wake ?? "timer",
      "X-OpenPaper-WiFi-RSSI": "-68",
      "X-OpenPaper-Orientation": "0",
      ...options.headers,
    };
  }
  /** Drop the socket as soon as response headers arrive, without reading data.
   * @param {{wake?: string, method?: string, headers?: Record<string, string>}} [options]
   */
  async probe(options = {}) {
    const headers = Object.fromEntries(
      Object.entries(this.headers(options)).filter(
        ([key]) => key.toLowerCase() !== "if-none-match",
      ),
    );
    // Keep explicit malformed telemetry malformed on both legs. Normal wakes
    // alternate between orientation appearing on the real GET and changing.
    headers["X-OpenPaper-WiFi-RSSI"] = String(
      Number(headers["X-OpenPaper-WiFi-RSSI"]) + 1,
    );
    if (this.wakes % 2 && !options.headers?.["X-OpenPaper-Orientation"])
      delete headers["X-OpenPaper-Orientation"];
    else {
      const orientation = Number(headers["X-OpenPaper-Orientation"]);
      headers["X-OpenPaper-Orientation"] = String(
        orientation >= 0 && orientation <= 3
          ? (orientation + 1) % 4
          : orientation + 1,
      );
    }
    return new Promise((resolve, reject) => {
      const req = request(
        this.url,
        { method: options.method ?? "GET", headers },
        (res) => {
          const response = new Headers();
          for (const [key, value] of Object.entries(res.headers))
            if (value !== undefined) response.set(key, String(value));
          const status = res.statusCode ?? 0;
          this.requests.push({ headers, status, response });
          // destroy() is deliberate, not a transfer error for this leg.
          res.destroy();
          resolve({ status, headers: response });
        },
      );
      req.on("error", reject);
      req.end();
    });
  }
  /** @param {{wake?: string, method?: string, failDownload?: boolean|number, failAtMs?: number, stallMs?: number, bodyMs?: number, headers?: Record<string, string>, forced?: boolean, between?: () => Promise<void>}} [options] */
  async wake(options = {}) {
    this.wakes++;
    try {
      // getRedirect does not decide whether the update failed.
      await this.probe(options).catch(() => {});
      await options.between?.();
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await this.real({
            ...options,
            failDownload:
              options.failDownload === true ||
              (typeof options.failDownload === "number" &&
                attempt < options.failDownload),
            headers: {
              ...options.headers,
              "X-OpenPaper-WiFi-RSSI": String(
                Number(options.headers?.["X-OpenPaper-WiFi-RSSI"] ?? -68) -
                  attempt,
              ),
            },
          });
          if (!response.retryable || attempt === 2) {
            if (response.failed) this.error();
            return response;
          }
        } catch (error) {
          if (!(error instanceof TransportFailure) || attempt === 2)
            throw error;
        }
        await this.delay(attempt === 0 ? 1000 : 3000);
      }
    } catch (error) {
      this.error();
      throw error;
    }
  }
  /** Exposed to test a restart or a missing real leg, not to skip probes in schedule tests.
   * @param {{wake?: string, method?: string, failDownload?: boolean, failAtMs?: number, stallMs?: number, bodyMs?: number, headers?: Record<string, string>, forced?: boolean}} [options]
   */
  async real(options = {}) {
    const method = options.method ?? "GET";
    const headers = {
      ...this.headers(options),
      ...(this.etag && !options.forced ? { "If-None-Match": this.etag } : {}),
    };
    let response;
    let body;
    try {
      response = await fetch(this.url, { method, headers });
      this.requests.push({
        headers,
        status: response.status,
        response: response.headers,
      });
      if (response.status === 200 || response.status === 304)
        body = Buffer.from(await response.arrayBuffer());
      else {
        // HTTP status ends the update, even if its error body is broken.
        await response.body?.cancel().catch(() => {});
        body = Buffer.alloc(0);
      }
    } catch (error) {
      throw new TransportFailure("OpenPaper transfer failed", { cause: error });
    }
    const incomplete =
      response.status === 200 && method !== "HEAD" && !!options.failDownload;
    if (response.status === 200 && method !== "HEAD") {
      const bodyMs = options.bodyMs ?? BODY_TRANSFER_MS;
      const elapsed = incomplete ? (options.failAtMs ?? 7500) : bodyMs;
      assert.ok(elapsed > 0 && elapsed <= bodyMs);
      await this.transferDelay(
        elapsed + (incomplete ? (options.stallMs ?? 0) : 0),
      );
      if (incomplete)
        body = body.subarray(
          0,
          Math.floor((body.length * elapsed) / bodyMs),
        );
    }
    if (response.status === 200 || response.status === 304) {
      const sleep = response.headers.get("x-openpaper-sleep-seconds");
      assert.match(sleep ?? "", /^\d+$/);
      this.sleep = Number(sleep);
      assert.ok(this.sleep >= 60 && this.sleep <= 86400);
      if (response.status === 304) {
        assert.ok(this.bmp);
        assert.equal(body.length, 0);
      } else if (method !== "HEAD" && !incomplete) {
        const modified = response.headers.get("last-modified") ?? "";
        const etag = response.headers.get("etag");
        const validator = etag ? `etag:${etag}` : modified;
        if (
          !options.forced &&
          (validator === this.validator || modified === this.validator)
        )
          return {
            status: response.status,
            headers: response.headers,
            body,
            failed: false,
            retryable: false,
          };
        readOpenPaperBmp(body);
        this.bmp = body;
        this.validator = validator;
        this.draws++;
      }
    }
    return {
      status: response.status,
      headers: response.headers,
      body,
      failed:
        incomplete || (response.status !== 200 && response.status !== 304),
      retryable: incomplete,
    };
  }
}
