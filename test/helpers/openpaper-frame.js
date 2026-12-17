/** Strict offline firmware double (format facts in PIXD-173, no vendor code).
 * It retains an ETag only after a fully accepted BMP. A failed transfer keeps
 * the old image/tag, and the next retry is a timer request with that old tag.
 */
import assert from "node:assert/strict";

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
    this.etag = /** @type {string|null} */ (null);
    this.bmp = /** @type {Buffer|null} */ (null);
    this.sleep = 0;
  }
  /** @param {{wake?: string, method?: string, failDownload?: boolean, headers?: Record<string, string>, forced?: boolean}} [options] */
  async wake(options = {}) {
    const method = options.method ?? "GET";
    const headers = {
      Authorization: `Basic ${Buffer.from(`${this.user}:${this.password}`).toString("base64")}`,
      "X-OpenPaper-Display": "epd13",
      "X-OpenPaper-Wakeup": options.wake ?? "timer",
      ...options.headers,
      ...(this.etag && !options.forced ? { "If-None-Match": this.etag } : {}),
    };
    const response = await fetch(this.url, { method, headers });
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
        readOpenPaperBmp(body);
        this.bmp = body;
        this.etag = response.headers.get("etag");
        assert.ok(this.etag);
      }
    }
    return { status: response.status, headers: response.headers, body };
  }
}
