#!/usr/bin/env node
/**
 * One FIFO for the Ordner secret-file test.
 *
 * dev/net-guard.js refuses every program except Node, so a guarded test
 * cannot run mkfifo. This file runs first. It prints the FIFO path.
 * `--cleanup <path>` removes only the temp directory that holds that FIFO.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const marker = "pixd189-fifo-";

/**
 * @param {string} fifo
 */
function cleanup(fifo) {
  if (fifo.length === 0) return;
  let dir;
  let root;
  try {
    dir = realpathSync(dirname(fifo));
    root = realpathSync(tmpdir());
  } catch {
    return;
  }
  const nested = dir.startsWith(`${root}/`) && dir.includes(`/${marker}`);
  if (!nested) return;
  rmSync(dir, { recursive: true, force: true });
}

if (process.argv[2] === "--cleanup") {
  cleanup(typeof process.argv[3] === "string" ? process.argv[3] : "");
} else {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), marker));
  const fifo = join(dir, "fifo");
  try {
    execFileSync("mkfifo", [fifo], { stdio: "ignore" });
  } catch (error) {
    cleanup(fifo);
    throw error;
  }
  process.stdout.write(fifo);
}
