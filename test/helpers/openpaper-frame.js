/** Strict offline firmware double (format facts in PIXD-173, no vendor code).
 * Every wake sends a body-dropping unconditional probe and then the real
 * GET. Its persisted string is "etag:<tag>"; any error clears it. Firmware
 * also compares Last-Modified with that string, including empty == empty.
 */
import assert from "node:assert/strict";
import { request } from "node:http";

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
  /** @param {string} url @param {string} user @param {string} password */
  constructor(url, user, password) {
    assert.ok(url.length <= 128);
    this.url = url;
    this.user = user;
    this.password = password;
    this.validator = "";
    this.bmp = /** @type {Buffer|null} */ (null);
    this.sleep = 0;
    this.draws = 0;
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
      "X-OpenPaper-Display": "epd13",
      "X-OpenPaper-Wakeup": options.wake ?? "timer",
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
          if (status >= 400) this.error();
          // destroy() is deliberate, not a transfer error for this leg.
          res.destroy();
          resolve({ status, headers: response });
        },
      );
      req.on("error", (error) => {
        this.error();
        reject(error);
      });
      req.end();
    });
  }
  /** @param {{wake?: string, method?: string, failDownload?: boolean, headers?: Record<string, string>, forced?: boolean, between?: () => Promise<void>}} [options] */
  async wake(options = {}) {
    try {
      await this.probe(options);
      await options.between?.();
      return await this.real(options);
    } catch (error) {
      this.error();
      throw error;
    }
  }
  /** Exposed to test a restart or a missing real leg, not to skip probes in schedule tests.
   * @param {{wake?: string, method?: string, failDownload?: boolean, headers?: Record<string, string>, forced?: boolean}} [options]
   */
  async real(options = {}) {
    const method = options.method ?? "GET";
    const headers = {
      ...this.headers(options),
      ...(this.etag && !options.forced ? { "If-None-Match": this.etag } : {}),
    };
    const response = await fetch(this.url, { method, headers });
    this.requests.push({
      headers,
      status: response.status,
      response: response.headers,
    });
    const body = Buffer.from(await response.arrayBuffer());
    if (response.status === 200 || response.status === 304) {
      const sleep = response.headers.get("x-openpaper-sleep-seconds");
      assert.match(sleep ?? "", /^\d+$/);
      this.sleep = Number(sleep);
      assert.ok(this.sleep >= 60 && this.sleep <= 86400);
      if (response.status === 304) {
        assert.ok(this.bmp);
        assert.equal(body.length, 0);
      } else if (method !== "HEAD" && !options.failDownload) {
        const modified = response.headers.get("last-modified") ?? "";
        const etag = response.headers.get("etag");
        const validator = etag ? `etag:${etag}` : modified;
        if (validator === this.validator || modified === this.validator)
          return { status: response.status, headers: response.headers, body };
        readOpenPaperBmp(body);
        this.bmp = body;
        this.validator = validator;
        this.draws++;
      }
    } else this.error();
    if (options.failDownload) this.error();
    return { status: response.status, headers: response.headers, body };
  }
}
