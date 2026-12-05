/**
 * Write all of a text to a file descriptor, synchronously (PIXD-131).
 *
 * One writeSync can write only part of a large buffer: on a pipe it writes
 * what fits (64 KiB on Linux and macOS), and on a pipe that is full it
 * throws EAGAIN when the descriptor does not block. A result line that is
 * cut, while the process still exits 0, breaks every reader that parses it.
 * This writes the rest until every byte is out, and waits a moment while
 * the pipe is full.
 *
 * @module tools/write-all
 */

import { writeSync } from "node:fs";

/** A pause while the pipe is full, without leaving the synchronous path. */
const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * @param {number} fd
 * @param {string} text
 */
export function writeAll(fd, text) {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EAGAIN")
        throw error;
      Atomics.wait(pause, 0, 0, 2);
    }
  }
}
