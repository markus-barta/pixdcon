/**
 * Shared pieces for the album-source tests. Loopback only; no live service.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { open, readdir, readFile, realpath, lstat, stat } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

export const nodePath = path;

/** @returns {import("../../../src/frames/sources/deps.js").SourceFs} */
export function nodeFs() {
  return {
    readdir: (dir) => readdir(dir, { withFileTypes: true }),
    stat,
    lstat,
    realpath,
    readFile: (file) => readFile(file),
    open: (file, flags) => open(file, flags),
  };
}

/** @param {number} [now] */
export function clockAt(now = Date.UTC(2026, 4, 1, 10, 0, 0)) {
  return { now: () => now };
}

export function captureLog() {
  /** @type {string[]} */
  const lines = [];
  const log = {
    /** @param {string} message @param {unknown} [error] */
    error(message, error) {
      lines.push(`${message} ${errorText(error)}`);
    },
    /** @param {string} message */
    warn(message) {
      lines.push(message);
    },
    /** @param {string} message */
    info(message) {
      lines.push(message);
    },
    /** @param {string} message */
    debug(message) {
      lines.push(message);
    },
  };
  return {
    log,
    lines,
    text() {
      return lines.join("\n");
    },
  };
}

/**
 * Fails without echoing the secret or the captured text.
 * @param {string} text
 * @param {readonly string[]} secrets
 */
export function assertClean(text, secrets) {
  if (/[?&#](?:amp;)?(?:key|password|token)=/i.test(text)) {
    assert.fail("output contains a query credential");
  }
  if (/immich_shared_link_token=/i.test(text)) {
    assert.fail("output contains a share token");
  }
  if (/\bauthorization:\s*basic\s+\S+/i.test(text)) {
    assert.fail("output contains an authorization header");
  }
  if (/\bx-api-key:\s*\S+/i.test(text)) assert.fail("output contains an API key header");
  for (const secret of secrets) {
    if (secret.length >= 8 && text.includes(secret)) assert.fail("output contains a secret");
    const encoded = encodeURIComponent(secret);
    if (encoded.length >= 8 && text.includes(encoded)) assert.fail("output contains a secret");
  }
}

/**
 * @param {import("node:stream").Readable | AsyncIterable<Uint8Array | string>} stream
 */
export async function readStream(stream) {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * @param {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, body: string) => void | Promise<void>} handler
 * @returns {Promise<{ origin: string, requests: Array<{ method: string, url: string, headers: import("node:http").IncomingHttpHeaders }>, close: () => Promise<void> }>}
 */
export function listen(handler) {
  /** @type {Array<{ method: string, url: string, headers: import("node:http").IncomingHttpHeaders }>} */
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = /** @type {Buffer[]} */ ([]);
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
      });
      Promise.resolve(handler(req, res, Buffer.concat(chunks).toString("utf8"))).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address == null || typeof address === "string") {
        throw new Error("test server has no port");
      }
      resolve({
        origin: `http://127.0.0.1:${String(address.port)}`,
        requests,
        close: () =>
          /** @type {Promise<void>} */ (
            new Promise((done, reject) => {
              server.close((error) => (error ? reject(error) : done()));
            })
          ),
      });
    });
  });
}

/**
 * A tiny JPEG whose EXIF DateTimeOriginal sharp will hand back.
 * @param {string} date `YYYY:MM:DD HH:MM:SS`
 * @param {number} width
 * @param {number} height
 */
export async function jpegWithExif(date, width = 16, height = 10) {
  const stamp = Buffer.from(`${date}\0`, "ascii");
  const tiff = Buffer.concat([
    Buffer.from("II"),
    u16(0x2a),
    u32(8),
    u16(1),
    u16(0x8769),
    u16(4),
    u32(1),
    u32(26),
    u32(0),
    u16(1),
    u16(0x9003),
    u16(2),
    u32(stamp.length),
    u32(44),
    u32(0),
    stamp,
  ]);
  const exifHeader = Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiff]);
  const app1Length = exifHeader.length + 2;
  const app1 = Buffer.concat([
    Buffer.from([0xff, 0xe1, (app1Length >> 8) & 0xff, app1Length & 0xff]),
    exifHeader,
  ]);
  const base = await sharp({
    create: { width, height, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .jpeg()
    .toBuffer();
  return Buffer.concat([base.subarray(0, 2), app1, base.subarray(2)]);
}

/** @param {number} value */
function u16(value) {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value);
  return buffer;
}

/** @param {number} value */
function u32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

/** @param {unknown} error */
function errorText(error) {
  if (error == null) return "";
  return error instanceof Error ? error.message : "";
}
